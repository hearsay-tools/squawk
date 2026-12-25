import { rm } from 'node:fs/promises';
import { z, type AgentEvent, type AgentRunResult, type AgentRunSpec, type AgentSession, type ContentBlock, type SessionOptions, productEnv, type UiEvent } from '@hearsay-tools/squawk/plugin';
import { prependSystemPrompt, SessionEndedBeforeAcknowledgement, openingContent, validSkillMessage, spawnSessionLeader, signalSession, SessionDescendants, AUTO_END_DELAY_MS, boundOutputDrainAfterExit, DEFAULT_RUNNER_TIMINGS, squawkToolNames, summarizeRunnerStderr } from '@hearsay-tools/squawk/plugin/runtime';
import { AcpRpcError, AcpSession } from '@hearsay-tools/squawk/plugin/acp';
import { devinEnv } from './runtime-env.ts';
import { devinMcp } from './http-mcp.ts';
import { DEVIN_MCP_NAME } from './mcp-name.ts';
import { permissionPolicy } from './permissions.ts';
import { devinLaunchArgs } from './launch-args.ts';
import { devinWireHooks } from './wire-updates.ts';

const configSchema = z.array(z.object({ id: z.string(), category: z.string().optional() }).passthrough());
const configValuesSchema = z.array(z.object({ value: z.string() }));

const DEVIN_MISSING = 'The Devin CLI is not installed. Install it from https://cli.devin.ai, put `devin` on PATH, or set HSQ_DEVIN_BIN.';

function contentBlocks(content: readonly ContentBlock[]): Record<string, unknown>[] {
  return content
    .filter(block => !(content[0]?.type === 'skill' && block.type === 'text' && !block.text))
    .map(block => {
      if (block.type === 'skill') return { type: 'text', text: `/${block.id}${block.args ? ` ${block.args}` : ''}` };
      if (block.type === 'image') return { type: 'image', data: block.source.data, mimeType: block.source.media_type };
      return block;
    });
}

/** Owns the `devin acp --process-model in-process` child lifetime. AcpSession owns wire parsing. */
export class DevinSession implements AgentSession {
  readonly result: Promise<AgentRunResult>;
  private resolveOpening!: () => void;
  readonly openingReady = new Promise<void>(resolve => { this.resolveOpening = resolve; });
  private readonly runtime;
  private readonly child;
  private readonly descendants;
  private readonly acp: AcpSession;
  private readonly exited: Promise<number | null>;
  private readonly output: AgentRunResult = { text: '', toolCalls: [], tokensUsed: 0 };
  private stderr = '';
  private readonly queue: ContentBlock[][] = [];
  private bridge: Awaited<ReturnType<typeof devinMcp>>;
  private ready = false;
  /** Suppresses historical session/update frames replayed during `session/load`. */
  private suppressingLoadReplay = false;
  private lostSession = false;
  private inflight = 0;
  private get busy(): boolean { return this.inflight > 0; }
  private providerError: string | undefined;
  private accepting = true;
  private requestedClose = false;
  private interrupted = false;
  private timedOut = false;
  private failure: Error | undefined;
  private humanAcks = 0;
  private agentAcks = 0;
  private reportedFailure = false;
  private failedTurn: Extract<UiEvent, { type: 'turn.completed' }> | undefined;
  private readonly humanHolds = new Set<symbol>();
  private configOptions: unknown;
  private autoEnd: NodeJS.Timeout | undefined;
  private term: NodeJS.Timeout | undefined;
  private kill: NodeJS.Timeout | undefined;
  private deadline: NodeJS.Timeout | undefined;
  private readonly limit: number;

  constructor(
    bin: string | undefined,
    private readonly spec: AgentRunSpec,
    private readonly onEvent: ((event: AgentEvent) => void) | undefined,
    private readonly options: SessionOptions,
    timeoutMs?: number,
  ) {
    this.runtime = devinEnv(spec);
    const executable = bin || 'devin';
    this.child = spawnSessionLeader(executable, devinLaunchArgs(), {
      cwd: spec.cwd,
      env: this.runtime.env,
      scope: spec.scope,
      timings: spec.timings,
    });
    this.descendants = new SessionDescendants(this.child);
    boundOutputDrainAfterExit(this.child);
    this.acp = this.createAcp();
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-32_768); });
    this.child.on('error', error => {
      this.failure = new Error((error as NodeJS.ErrnoException).code === 'ENOENT' ? DEVIN_MISSING : error.message);
      this.acp.transport.close(error);
    });
    this.exited = new Promise(resolve => this.child.once('close', resolve));
    this.limit = spec.timeoutMs ?? timeoutMs ?? spec.timings?.runTimeoutMs ?? DEFAULT_RUNNER_TIMINGS.runTimeoutMs;
    if (this.limit > 0) {
      this.deadline = setTimeout(() => {
        this.timedOut = true;
        this.emit({ type: 'error', message: `Devin timed out after ${this.limit}ms` });
        this.interrupt();
      }, this.limit);
    }
    const boot = this.boot().catch(error => this.fail(error));
    this.result = this.settle(boot);
  }

  get pid(): number | undefined { return this.child.pid; }
  get open(): boolean { return this.accepting; }

  private emit(event: AgentEvent): void {
    if (event.type === 'turn-end' && this.failedTurn) return;
    if (event.type === 'text') this.output.text += event.text;
    if (event.type === 'tool-call') this.output.toolCalls.push({ id: event.id, name: event.tool, input: event.input });
    if (event.type === 'session') this.output.sessionId = event.sessionId;
    this.onEvent?.(event);
  }

  private createAcp(): AcpSession {
    const spec = this.spec;
    const trusted = spec.squawkTools ? squawkToolNames(this.runtime.env).map(name => `${DEVIN_MCP_NAME}_${name}`) : [];
    const approvalGate = productEnv('APPROVAL_GATE', this.runtime.env) === '1';
    return new AcpSession({ input: this.child.stdin, output: this.child.stdout }, {
      backend: 'devin',
      clientInfo: { name: 'squawk', version: '0' },
      onActivity: () => this.options.onActivity?.(),
      onPermissionResolved: () => this.onPermissionResolved(),
      event: event => this.acpEvent(event),
      uiEvent: event => this.uiEvent(event),
      hooks: {
        ...devinWireHooks(),
        filterUpdate: () => !this.suppressingLoadReplay,
        normalizeOptions: options => { this.configOptions = options; },
        permissionPolicy: request => permissionPolicy(spec.toolGrant, request, approvalGate, trusted),
      },
    });
  }

  private acpEvent(event: AgentEvent): void {
    if (event.type === 'token-usage') return;
    if (this.suppressingLoadReplay && event.type !== 'session' && event.type !== 'error' && event.type !== 'note') return;
    if (event.type === 'error') {
      this.providerError = event.message;
      this.reportFailure(event.message);
      return;
    }
    this.emit(event);
  }

  private uiEvent(event: UiEvent): void {
    if (this.suppressingLoadReplay && event.type !== 'session.started' && event.type !== 'session.error') return;
    if (event.type === 'turn.started') this.clearAutoEnd();
    if (event.type === 'turn.completed') {
      this.humanHolds.clear();
      if (event.stopReason === 'error' && this.failedTurnEnded(event)) return;
      if (event.usage) {
        this.output.tokensUsed += event.usage.total;
        this.emit({ type: 'token-usage', tokensUsed: this.output.tokensUsed });
      }
    }
    this.options.onUiEvent?.(event);
  }

  private onPermissionResolved(): void {
    if (!this.open || this.acp.hasPendingPermission) return;
    if (!this.humanAcks && !this.agentAcks) {
      this.options.onAgentInputReady?.();
      if (!this.busy) this.scheduleAutoEnd();
    }
  }

  private failedTurnEnded(event: Extract<UiEvent, { type: 'turn.completed' }>): boolean {
    if (!this.reportedFailure) { this.failedTurn = event; return true; }
    if (!this.busy) queueMicrotask(() => this.fail(new Error(this.providerError ?? 'Devin reported an agent execution error')));
    return false;
  }

  private async boot(): Promise<void> {
    this.bridge = await devinMcp(this.spec, this.runtime.env);
    if (!this.open) return;
    await this.acp.initialize();
    await this.openSession(this.bridge ? [this.bridge.descriptor] : []);
    // Keep accept-edits mode so tool grants are enforced via session/request_permission rather than bypassed.
    const configs = configSchema.safeParse(this.configOptions);
    const modeOption = configs.success ? configs.data.find(entry => entry.id === 'mode' || entry.category === 'mode') : undefined;
    if (modeOption) {
      const modeValues = configValuesSchema.safeParse(modeOption.options);
      const targetMode = modeValues.success && modeValues.data.some(item => item.value === 'accept-edits') ? 'accept-edits' : undefined;
      if (targetMode) await this.acp.setConfigOption(modeOption.id, targetMode);
    }
    if (this.spec.model) await this.acp.setConfigOption('model', this.spec.model);
    if (this.spec.effort) {
      const latest = configSchema.safeParse(this.configOptions);
      const option = latest.success ? latest.data.find(entry => entry.category === 'thought_level' || entry.id === 'thought_level') : undefined;
      const levels = configValuesSchema.safeParse(option?.options);
      if (option && (!levels.success || levels.data.some(level => level.value === this.spec.effort))) {
        await this.acp.setConfigOption(option.id, this.spec.effort);
      } else {
        this.emit({
          type: 'note',
          message: `Devin model ${this.spec.model ?? '(default)'} ${option ? `does not offer effort ${this.spec.effort}` : 'has no effort setting'}; ignoring requested effort ${this.spec.effort}.`,
        });
      }
    }
    if (!this.open) return;
    this.ready = true;
    void this.submit(this.opening()).then(() => this.resolveOpening(), error => this.fail(error));
    this.options.onAgentInputReady?.();
  }

  private async openSession(mcpServers: Record<string, unknown>[]): Promise<void> {
    const sessionId = this.spec.resume ? this.spec.sessionId : undefined;
    if (!sessionId) {
      await this.acp.open({ cwd: this.spec.cwd, mcpServers });
      return;
    }
    this.suppressingLoadReplay = true;
    try {
      await this.acp.open({ cwd: this.spec.cwd, sessionId, mcpServers, loadFallback: true });
    } catch (error) {
      this.suppressingLoadReplay = false;
      if (!(error instanceof AcpRpcError)) throw error;
      this.lostSession = true;
      this.emit({ type: 'note', message: `Devin could not resume session ${sessionId} (${error.message}); continuing in a new session.` });
      await this.acp.open({ cwd: this.spec.cwd, mcpServers });
    } finally {
      this.suppressingLoadReplay = false;
    }
  }

  /** Prepend systemPrompt to the opening turn for both fresh and resumed sessions. */
  private opening(): ContentBlock[] {
    const resumed = !!this.spec.resume && !this.lostSession;
    const content = openingContent(this.spec, resumed);
    const systemPrompt = (this.lostSession ? this.spec.resumeFallbackSystemPrompt : undefined) ?? this.spec.systemPrompt;
    if (!systemPrompt) return content;
    const last = content.at(-1);
    if (last?.type !== 'text') return content;
    return [...content.slice(0, -1), { ...last, text: prependSystemPrompt(systemPrompt, last.text) }];
  }

  private submit(content: ContentBlock[], onAcknowledged?: () => void): Promise<void> {
    this.clearAutoEnd();
    const steered = this.acp.promptOpen;
    this.inflight++;
    const operation = steered
      ? this.acp.steer(contentBlocks(content), onAcknowledged)
      : this.acp.prompt(contentBlocks(content), onAcknowledged);
    return operation.then(() => undefined).finally(() => {
      this.inflight--;
      if (this.busy) return;
      if (this.interrupted) this.closeInput();
      if (this.open && this.queue.length) void this.submit(this.queue.shift()!).catch(error => this.fail(error));
      if (this.open && !this.busy) {
        this.options.onAgentInputReady?.();
        this.scheduleAutoEnd();
      }
    });
  }

  sendMessage(content: ContentBlock[]): boolean {
    if (!this.open || !validSkillMessage(content)) return false;
    if (!this.ready) { this.queue.push(content); return true; }
    const hold = Symbol('human-prompt');
    this.humanAcks++;
    this.humanHolds.add(hold);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.humanAcks = Math.max(0, this.humanAcks - 1);
      this.humanHolds.delete(hold);
      if (this.open) this.options.onAgentInputReady?.();
      if (!this.busy) this.scheduleAutoEnd();
    };
    this.submit(content, release).then(release, error => { release(); this.fail(error); });
    return true;
  }

  sendAgentMessage(content: ContentBlock[]): false | Promise<void> {
    if (!this.open || !this.ready || this.humanAcks || this.agentAcks || this.acp.hasPendingPermission || !validSkillMessage(content)) {
      return false;
    }
    this.agentAcks++;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: unknown) => {
        if (settled) { if (error !== undefined) this.fail(error); return; }
        settled = true;
        this.agentAcks--;
        if (this.open) this.options.onAgentInputReady?.();
        if (!this.busy) this.scheduleAutoEnd();
        if (error === undefined) resolve();
        else reject(!this.open && this.requestedClose ? new SessionEndedBeforeAcknowledgement() : error);
      };
      this.submit(content, () => settle()).then(() => settle(), error => settle(error ?? new Error('Devin input failed')));
    });
  }

  respondPermission(id: string, option: string): boolean {
    return this.acp.respondPermission(id, option);
  }

  discardQueuedMessages(): void {
    this.queue.length = 0;
    this.humanHolds.clear();
  }

  holdsHumanInput(): boolean { return this.humanHolds.size > 0 || this.queue.length > 0; }
  heldHumanInputCount(): number { return this.humanHolds.size + this.queue.length; }

  end(): void {
    if (this.requestedClose) return;
    this.beginClose();
    this.closeInput();
    this.term = setTimeout(() => this.terminate(), this.spec.timings?.eofTermGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofTermGraceMs);
  }

  private beginClose(): void {
    this.descendants.capture();
    this.requestedClose = true;
    this.accepting = false;
    this.clearAutoEnd();
    this.discardQueuedMessages();
  }

  private closeInput(): void {
    this.acp.close();
    this.child.stdin.end();
  }

  private terminate(): void {
    this.descendants.terminate(this.spec.timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs);
    signalSession(this.child, 'SIGTERM');
    this.kill = setTimeout(() => signalSession(this.child, 'SIGKILL'), this.spec.timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs);
  }

  interrupt(): void {
    if (this.requestedClose) return;
    this.interrupted = true;
    this.beginClose();
    if (this.ready && this.busy) {
      try { this.acp.cancel(); } catch { /* The shutdown deadline still owns cleanup. */ }
      this.term = setTimeout(() => { this.closeInput(); this.terminate(); }, this.spec.timings?.eofTermGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofTermGraceMs);
    } else {
      this.closeInput();
      this.terminate();
    }
  }

  private fail(error: unknown): void {
    if (this.requestedClose) return;
    this.failure ??= error instanceof Error ? error : new Error(String(error));
    this.end();
  }

  private clearAutoEnd(): void {
    clearTimeout(this.autoEnd);
    this.autoEnd = undefined;
  }

  private canAutoEnd(): boolean {
    return this.open && !this.busy && !this.humanAcks && !this.agentAcks && !this.acp.hasPendingPermission && !this.queue.length;
  }

  private scheduleAutoEnd(): void {
    if (!this.options.autoEndAfterFirstTurn || this.autoEnd || !this.canAutoEnd()) return;
    this.autoEnd = setTimeout(() => {
      this.autoEnd = undefined;
      if (this.canAutoEnd() && this.options.shouldAutoEnd?.() !== false) this.end();
    }, AUTO_END_DELAY_MS);
  }

  private reportFailure(message: string): void {
    if (this.reportedFailure) return;
    this.reportedFailure = true;
    this.emit({ type: 'error', message });
    this.options.onUiEvent?.({ type: 'session.error', message, fatal: true });
  }

  private async settle(boot: Promise<void>): Promise<AgentRunResult> {
    const code = await this.exited;
    this.accepting = false;
    this.discardQueuedMessages();
    this.acp.close();
    this.clearAutoEnd();
    clearTimeout(this.term);
    clearTimeout(this.kill);
    clearTimeout(this.deadline);
    this.descendants.terminate(this.spec.timings?.eofKillGraceMs ?? DEFAULT_RUNNER_TIMINGS.eofKillGraceMs);
    await boot;
    await this.bridge?.close();
    await rm(this.runtime.temp, { recursive: true, force: true });
    if (this.timedOut) throw new Error(`Devin timed out after ${this.limit}ms`);
    const stderr = this.stderr.trim();
    const unexpected = !this.requestedClose && (code !== 0 || this.busy);
    if (this.failure || unexpected) {
      const message = [this.failure?.message, `Devin exited code ${code}`, summarizeRunnerStderr(stderr)].filter(Boolean).join(': ');
      const error = new Error(message);
      this.reportFailure(message);
      if (stderr) this.emit({ type: 'note', message: `Devin stderr:\n${stderr}` });
      if (this.failedTurn) {
        const turn = this.failedTurn;
        this.failedTurn = undefined;
        this.options.onUiEvent?.(turn);
        this.emit({ type: 'turn-end' });
      }
      throw error;
    }
    this.emit({ type: 'done' });
    this.output.text = this.output.text.trim();
    return this.output;
  }
}
