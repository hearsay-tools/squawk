import { rm } from 'node:fs/promises';
import { z } from 'zod';
import type { AgentEvent, AgentRunResult, AgentRunSpec, AgentSession, ContentBlock, SessionOptions } from '../agent-runner.ts';
import { prependSystemPrompt, SessionEndedBeforeAcknowledgement } from '../agent-runner-values.ts';
import { productEnv } from '../product-env.ts';
import { AUTO_END_DELAY_MS, DEFAULT_RUNNER_TIMINGS } from '../runner-runtime.ts';
import { summarizeRunnerStderr } from '../runner-stderr.ts';
import { openingContent, validSkillMessage } from '../skill-trigger.ts';
import type { UiEvent } from '../ui-events.ts';
import { squawkToolNames } from '../../ci-wait/tool-names.ts';
import { AcpInput, type AcpInputGate } from './agent-input.ts';
import { AcpProcess, type AcpLaunch } from './agent-process.ts';
import { acpMcpBridge, type AcpMcpBridge } from './mcp-bridge.ts';
import type { AcpHooks } from './protocol.ts';
import { AcpSession } from './session.ts';
import type { AcpToolPolicy } from './tool-policy.ts';
import { AcpRpcError } from './transport.ts';

/** `new`: no session to resume. `replaced`: the agent refused to resume, and a new session continues. */
export type AcpOpening = 'new' | 'resumed' | 'replaced';

/** What one runner adds to `AcpAgentSession`: its process, its dialect of ACP and its own policies. */
export interface AcpAgent {
  readonly backend: string;
  /** The agent's name in errors and notes. */
  readonly label: string;
  readonly launch: AcpLaunch;
  /** The session sets `permissionPolicy` from `toolPolicy`. */
  readonly hooks: Omit<AcpHooks, 'permissionPolicy'>;
  readonly toolPolicy: AcpToolPolicy;
  /** The name of Squawk's MCP server for this agent. */
  readonly mcpName: string;
  /** Resume with `session/load` when the agent has no `session/resume`. */
  readonly loadFallback?: boolean;
  /** The system prompt to put before the text of the opening turn, unless the wire carries it. */
  openingSystemPrompt(opening: AcpOpening): string | undefined;
  /** Wait for agent startup after open, before configuration or prompts. Reject to refuse the session.
   *  Bound the wait and release resources on abort (stop or process exit). */
  beforeConfigure?(signal: AbortSignal, sessionId: string): Promise<void>;
  /** Select a mode via session/set_mode before applying start options. */
  startMode?(offered: unknown): string | undefined;
  /** Session options to set before the model and effort, given the `configOptions` of the open session. */
  startOptions?(offered: unknown): Readonly<Record<string, string>>;
  /** Return one model ID covering both settings, or undefined to apply them separately.
   *  `offered` is the latest session configOptions after startup settings. */
  resolveModel?(model: string | undefined, effort: string | undefined, offered: unknown): string | undefined;
  /** A limit of this session that the user reads as a note at its start. */
  readonly startNote?: string | undefined;
  /** Runs once, before any input. */
  inputGate?(session: AcpAgentSession): AcpInputGate;
  /** The process ended: report the events its files still hold, then release what `launch` took. */
  exited?(): Promise<void>;
  /** The session failed: keep diagnostics before `launch.temp` goes. */
  failed?(cause: unknown, stderr: string): Promise<void>;
  /** Removes secrets from stderr before the user reads it. */
  redact?(stderr: string): string;
}

const configSchema = z.array(z.object({ id: z.string(), category: z.string().optional() }).passthrough());
const configValuesSchema = z.array(z.object({ value: z.string() }));

function asError(error: unknown): Error { return error instanceof Error ? error : new Error(String(error)); }

function contentBlocks(content: readonly ContentBlock[]): Record<string, unknown>[] {
  return content.filter(block => !(content[0]?.type === 'skill' && block.type === 'text' && !block.text)).map(block => {
    if (block.type === 'skill') return { type: 'text', text: `/${block.id}${block.args ? ` ${block.args}` : ''}` };
    if (block.type === 'image') return { type: 'image', data: block.source.data, mimeType: block.source.media_type };
    return block;
  });
}

/**
 * One agent process with one ACP session, from spawn to exit: boot, the opening turn, human and agent
 * input with their acknowledgements, auto-end, interrupt, timeout and the final result. `AcpSession`
 * owns the wire and `AcpAgent` holds what differs between agents.
 */
export class AcpAgentSession implements AgentSession {
  readonly result: Promise<AgentRunResult>;
  readonly acp: AcpSession;
  private resolveOpening!: () => void;
  readonly openingReady = new Promise<void>(resolve => { this.resolveOpening = resolve; });
  private readonly process: AcpProcess;
  private readonly output: AgentRunResult = { text: '', toolCalls: [], tokensUsed: 0 };
  private readonly gate: AcpInputGate | undefined;
  private bridge: AcpMcpBridge | undefined;
  private opening: AcpOpening = 'new';
  private configOptions: unknown;
  private readonly startup = new AbortController();
  private ready = false;
  /** Human input that arrived before the opening turn. */
  private readonly queue: ContentBlock[][] = [];
  /** Input that has not settled. */
  private readonly inputs = new Set<AcpInput>();
  private inflight = 0;
  private accepting = true;
  private finishing = false;
  private requestedClose = false;
  private interrupted = false;
  private timedOut = false;
  private failure: Error | undefined;
  private providerError: string | undefined;
  private reportedFailure = false;
  private failedTurn: Extract<UiEvent, { type: 'turn.completed' }> | undefined;
  private autoEnd: NodeJS.Timeout | undefined;
  private deadline: NodeJS.Timeout | undefined;
  private readonly limit: number;

  constructor(private readonly agent: AcpAgent, private readonly spec: AgentRunSpec, private readonly onEvent: ((event: AgentEvent) => void) | undefined,
    private readonly options: SessionOptions, timeoutMs?: number) {
    this.process = new AcpProcess(agent.launch, spec, error => { this.failure = error; this.acp.transport.close(error); });
    this.failure = this.process.startError;
    this.acp = this.createAcp();
    try { this.gate = agent.inputGate?.(this); } catch (error) { this.failure ??= asError(error); }
    this.limit = spec.timeoutMs ?? timeoutMs ?? spec.timings?.runTimeoutMs ?? DEFAULT_RUNNER_TIMINGS.runTimeoutMs;
    if (this.limit > 0) this.deadline = setTimeout(() => { this.timedOut = true; this.emit({ type: 'error', message: this.timeoutText() }); this.interrupt(); }, this.limit);
    const boot = this.failure ? Promise.resolve().then(() => this.fail(this.failure)) : this.boot().catch(error => this.fail(error));
    this.result = this.settle(boot);
  }

  get pid(): number | undefined { return this.process.pid; }
  get open(): boolean { return this.accepting; }
  /** Closed to input by `stopInput`, and not ended yet. */
  get windingDown(): boolean { return this.finishing && !this.requestedClose; }
  /** Nothing runs: no prompt, no turn the agent started on its own, no permission request. */
  get idle(): boolean { return !this.busy && !this.acp.agentWorking && !this.acp.hasPendingPermission; }
  /** A human message is on the wire and the agent has not acknowledged it. */
  get awaitsHuman(): boolean { return [...this.inputs].some(input => input.sender === 'user' && input.sent); }
  private get busy(): boolean { return this.inflight > 0; }

  private timeoutText(): string { return `${this.agent.label} timed out after ${this.limit}ms`; }
  private emit(event: AgentEvent): void {
    if (event.type === 'turn-end' && this.failedTurn) return;
    if (event.type === 'text') this.output.text += event.text;
    if (event.type === 'tool-call') this.output.toolCalls.push({ id: event.id, name: event.tool, input: event.input });
    if (event.type === 'session') this.output.sessionId = event.sessionId;
    this.onEvent?.(event);
  }

  private createAcp(): AcpSession {
    const { agent, spec } = this;
    const { hooks } = agent;
    const approvalGate = productEnv('APPROVAL_GATE', agent.launch.env) === '1';
    const trusted = () => spec.squawkTools ? squawkToolNames(spec.env ?? {}).map(name => `${agent.mcpName}_${name}`) : [];
    return new AcpSession(this.process.streams, {
      backend: agent.backend, clientInfo: { name: 'squawk', version: '1' },
      event: event => this.acpEvent(event),
      onActivity: () => this.options.onActivity?.(),
      onPermissionResolved: () => this.onPermissionResolved(),
      uiEvent: event => this.uiEvent(event),
      hooks: {
        ...hooks,
        normalizeOptions: options => { this.configOptions = options; hooks.normalizeOptions?.(options); },
        permissionPolicy: request => agent.toolPolicy(spec.toolGrant, request, approvalGate, trusted()),
      },
    });
  }

  private acpEvent(event: AgentEvent): void {
    // ACP usage_update reports context occupancy, not spent tokens.
    if (event.type === 'token-usage') return;
    if (event.type === 'error') this.providerFailure(event.message);
    else this.emit(event);
  }

  /** A turn ended on the agent's failure text. After an accepted done the run keeps its result and
   *  the error stays visible as a diagnostic (hearsay-tools/squawk#4016). */
  private providerFailure(message: string): void {
    if (!this.finishing) { this.providerError = message; this.reportFailure(message); return; }
    this.emit({ type: 'note', message: `${this.agent.label} reported an error after the task was done: ${message}` });
    this.options.onUiEvent?.({ type: 'session.error', message, fatal: false });
  }

  private uiEvent(event: UiEvent): void {
    if (event.type === 'turn.started') this.clearAutoEnd();
    if (event.type === 'turn.completed') {
      // The response that ends a turn carries every prompt sent into it: none is held after it.
      for (const input of this.inputs) if (input.sent) input.held = false;
      if (event.stopReason === 'error' && !this.finishing && this.failedTurnEnded(event)) return;
      if (event.usage) {
        this.output.tokensUsed += event.usage.total;
        this.emit({ type: 'token-usage', tokensUsed: this.output.tokensUsed });
      }
    }
    this.options.onUiEvent?.(event);
    // Work the agent started on its own ended: input and auto-end resume as after a prompt.
    if (event.type === 'turn.completed') this.resumeInput();
  }

  private onPermissionResolved(): void {
    if (!this.open || this.acp.hasPendingPermission) return;
    this.gate?.release();
    if (this.gate?.blocked || this.inputs.size) return;
    this.options.onAgentInputReady?.();
    this.scheduleAutoEnd();
  }

  /** A failed turn is held until the session reports the failure. One the agent started on its
   *  own has no prompt that rejects, so it fails the session here, as a failed prompt does. */
  private failedTurnEnded(event: Extract<UiEvent, { type: 'turn.completed' }>): boolean {
    if (!this.reportedFailure) { this.failedTurn = event; return true; }
    if (!this.busy) queueMicrotask(() => this.fail(new Error(this.providerError ?? `${this.agent.label} reported an agent execution error`)));
    return false;
  }

  private async boot(): Promise<void> {
    this.bridge = await acpMcpBridge(this.spec, this.agent.launch.env, this.agent.mcpName);
    if (!this.open) return;
    await this.acp.initialize();
    const id = await this.openSession(this.bridge ? [this.bridge.descriptor] : []);
    if (!this.open) return;
    if (this.agent.beforeConfigure) {
      await Promise.race([this.agent.beforeConfigure(this.startup.signal, id), this.process.exited]);
      if (this.startup.signal.aborted) throw new Error('ACP session closed during startup');
      if (!this.open) return;
    }
    await this.configureSession();
    if (!this.open) return;
    if (this.agent.startNote) this.emit({ type: 'note', message: this.agent.startNote });
    this.ready = true;
    void this.submit(this.openingTurn(), () => this.resolveOpening()).then(() => this.resolveOpening(), error => this.fail(error));
    this.options.onAgentInputReady?.();
  }

  private async configureSession(): Promise<void> {
    const mode = this.agent.startMode?.(this.configOptions);
    if (mode) await this.acp.setMode(mode);
    for (const [id, value] of Object.entries(this.agent.startOptions?.(this.configOptions) ?? {})) await this.acp.setConfigOption(id, value);
    const { model, effort } = this.spec;
    if (!model && !effort) return;
    const resolved = this.agent.resolveModel?.(model, effort, this.configOptions);
    if (resolved) {
      await this.acp.setConfigOption('model', resolved);
      return;
    }
    if (model) await this.acp.setConfigOption('model', model);
    if (effort) await this.setEffort(effort);
  }

  private async setEffort(effort: string): Promise<void> {
    const option = configSchema.parse(this.configOptions ?? []).find(option => option.category === 'thought_level');
    const levels = configValuesSchema.safeParse(option?.options);
    if (option && (!levels.success || levels.data.some(level => level.value === effort))) { await this.acp.setConfigOption(option.id, effort); return; }
    this.emit({ type: 'note', message: `${this.agent.label} model ${this.spec.model ?? '(default)'} ${option ? `does not offer effort ${effort}` : 'has no effort setting'}; ignoring requested effort ${effort}.` });
  }

  /** A session the agent cannot reopen continues in a fresh one. */
  private async openSession(mcpServers: Record<string, unknown>[]): Promise<string> {
    const { cwd, resume } = this.spec;
    const sessionId = resume ? this.spec.sessionId : undefined;
    if (sessionId) {
      try {
        await this.acp.open({ cwd, sessionId, mcpServers, loadFallback: this.agent.loadFallback ?? false });
        this.opening = 'resumed';
        return sessionId;
      } catch (error) {
        if (!(error instanceof AcpRpcError)) throw error;
        this.opening = 'replaced';
        this.emit({ type: 'note', message: `${this.agent.label} could not resume session ${sessionId} (${error.message}); continuing in a new session.` });
      }
    }
    return this.acp.open({ cwd, mcpServers });
  }

  private openingTurn(): ContentBlock[] {
    const content = openingContent(this.spec, !!this.spec.resume && this.opening !== 'replaced');
    const systemPrompt = this.agent.openingSystemPrompt(this.opening);
    const last = content.at(-1);
    if (!systemPrompt || last?.type !== 'text') return content;
    return [...content.slice(0, -1), { ...last, text: prependSystemPrompt(systemPrompt, last.text) }];
  }

  /** `onAcknowledged` runs when the agent takes the input: a steer when the running prompt answers
   *  for it, a prompt that opens a turn at that turn's first agent work, and either at its own
   *  response at the latest. */
  private submit(content: ContentBlock[], onAcknowledged?: () => void): Promise<void> {
    this.clearAutoEnd();
    // The ACP prompt state decides, not `busy`: a turn's response closes the prompt before the
    // submission that carried it settles here, and input sent at that turn end opens a new one.
    const steered = this.acp.promptOpen;
    this.inflight++;
    const operation = steered ? this.acp.steer(contentBlocks(content), onAcknowledged) : this.acp.prompt(contentBlocks(content), onAcknowledged);
    return operation.then(() => undefined).finally(() => {
      this.inflight--;
      if (!this.busy && this.interrupted) this.closeInput();
      this.resumeInput();
    });
  }

  /** No prompt runs: send what waits, else tell the caller that the session can take input. */
  private resumeInput(): void {
    if (!this.ready || this.busy || !this.open) return;
    this.gate?.release();
    if (this.busy) return;
    if (this.queue.length) { void this.submit(this.queue.shift()!).catch(error => this.fail(error)); return; }
    this.options.onAgentInputReady?.();
    this.scheduleAutoEnd();
  }

  sendMessage(content: ContentBlock[]): boolean {
    if (!this.open || this.gate?.blocked || !validSkillMessage(content)) return false;
    return this.sendHuman(content, false);
  }
  /** Send the answer to the question that blocks the input gate. */
  sendAnswer(content: ContentBlock[]): boolean { return this.open && this.sendHuman(content, true); }
  private sendHuman(content: ContentBlock[], answersQuestion: boolean): boolean {
    if (this.ready) this.accept(new AcpInput('user', content, answersQuestion));
    else this.queue.push(content);
    return true;
  }
  sendAgentMessage(content: ContentBlock[]): false | Promise<void> {
    if (!this.open || !this.ready || this.gate?.blocked || this.inputs.size || this.acp.hasPendingPermission || !validSkillMessage(content)) return false;
    return new Promise<void>((resolve, reject) => {
      this.accept(new AcpInput('agent', content, false, error => { if (error === undefined) resolve(); else reject(error); }));
    });
  }
  private accept(input: AcpInput): void {
    this.inputs.add(input);
    if (!this.gate?.defer(input)) this.dispatch(input);
  }

  /** Write one input. A gate calls it for an input it kept: one the caller dropped meanwhile only settles. */
  dispatch(input: AcpInput): void {
    if (input.discarded) { this.settleInput(input); return; }
    let acknowledged = false;
    const acknowledge = () => { acknowledged = true; this.settleInput(input); };
    input.sent = true;
    this.submit(input.content, acknowledge).then(acknowledge, (error: unknown) => {
      if (!acknowledged && this.gate?.refused(input, error)) {
        input.sent = false;
        input.held = input.sender === 'user' && !input.discarded && !input.settled;
        return;
      }
      this.settleInput(input, error ?? new Error(`${this.agent.label} input failed`));
    });
  }

  /** The agent took the input, or `error` says why it never will. An error after the
   *  acknowledgement fails the session, and so does any error of a human message. */
  settleInput(input: AcpInput, error?: unknown): void {
    if (input.settled) { if (error !== undefined) this.fail(error); return; }
    input.settled = true;
    input.held = false;
    this.inputs.delete(input);
    const closing = error !== undefined && input.sender === 'agent' && this.releaseAgentFailure(input);
    this.gate?.release();
    if (this.open) this.options.onAgentInputReady?.();
    this.scheduleAutoEnd();
    if (error === undefined) input.settle();
    else if (input.sender === 'user') this.fail(error);
    else input.settle(closing ? new SessionEndedBeforeAcknowledgement() : error);
  }

  private releaseAgentFailure(input: AcpInput): boolean {
    const closing = !this.open && (this.requestedClose || this.finishing);
    if (input.sent && !this.failure) this.releaseFailedTurn();
    return closing;
  }

  /** Emit a failed turn held for failure ordering once the session reports its failure or rejects an agent prompt. */
  private releaseFailedTurn(): void {
    if (!this.failedTurn) return;
    const turn = this.failedTurn;
    this.failedTurn = undefined;
    this.options.onUiEvent?.(turn);
    this.emit({ type: 'turn-end' });
  }

  respondPermission(id: string, option: string): boolean { return this.acp.respondPermission(id, option); }
  respondQuestion(id: string, text: string): boolean { return this.open && this.acp.respondAsk(id, text); }
  discardQueuedMessages(): void {
    this.queue.length = 0;
    const human = [...this.inputs].filter(input => input.sender === 'user');
    for (const input of human) { input.discarded = true; input.held = false; }
    for (const input of human) if (!input.sent) this.settleInput(input);
  }
  private refuseKeptInput(reason: Error): void {
    for (const input of [...this.inputs]) if (input.sender === 'agent' && !input.sent) this.settleInput(input, reason);
  }
  // A prompt is held from sendMessage until the first agent work of the turn it opens, or until its
  // response: a steered prompt's response ends the turn that read it. ACP has no consumption signal.
  // Rejection, close and discard also release.
  holdsHumanInput(): boolean { return this.heldHumanInputCount() > 0; }
  heldHumanInputCount(): number { return this.queue.length + [...this.inputs].filter(input => input.held).length; }

  /** Take no more input and drop what waits, but keep the process for work it still has. */
  protected stopInput(): void {
    this.finishing = true; this.accepting = false;
    this.dropInput();
  }
  private dropInput(): void { this.clearAutoEnd(); this.discardQueuedMessages(); this.refuseKeptInput(new SessionEndedBeforeAcknowledgement()); }
  end(): void {
    if (this.requestedClose) return;
    this.beginClose(); this.closeInput();
    this.process.terminateLater();
  }
  private beginClose(): void {
    this.process.captureTree();
    this.requestedClose = true; this.accepting = false;
    this.startup.abort();
    this.dropInput();
  }
  private closeInput(): void { this.acp.close(); this.process.endInput(); }
  interrupt(): void {
    if (this.requestedClose) return;
    this.interrupted = true; this.beginClose();
    if (this.ready && (this.busy || this.acp.agentWorking)) {
      try { this.acp.cancel(); } catch { /* The shutdown deadline still owns cleanup. */ }
      // The agent answers cancelled before the open command closes; keep the transport for that.
      this.process.terminateLater(() => this.closeInput());
    } else { this.closeInput(); this.process.terminate(); }
  }
  private fail(error: unknown): void {
    if (this.requestedClose) return;
    this.failure ??= asError(error);
    this.end();
  }

  private clearAutoEnd(): void { clearTimeout(this.autoEnd); this.autoEnd = undefined; }
  private canAutoEnd(): boolean { return this.open && this.idle && !this.inputs.size && !this.queue.length; }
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
    const code = await this.process.exited;
    this.startup.abort();
    try { await this.agent.exited?.(); } catch (error) { this.failure ??= asError(error); }
    this.accepting = false;
    this.discardQueuedMessages();
    this.refuseKeptInput(this.failure ?? new Error('ACP input/output transport closed'));
    this.acp.close();
    this.clearAutoEnd(); clearTimeout(this.deadline);
    this.process.reap();
    await boot;
    await this.bridge?.close();
    const unexpected = !this.requestedClose && (code !== 0 || this.busy);
    if (this.timedOut || this.failure || unexpected || this.reportedFailure) {
      try { await this.agent.failed?.(this.failure ?? this.providerError ?? `Agent exited code ${code}`, this.process.stderr); }
      catch (error) { this.emit({ type: 'note', message: `${this.agent.label} diagnostics were not kept: ${asError(error).message}` }); }
    }
    await rm(this.agent.launch.temp, { recursive: true, force: true });
    if (this.timedOut) throw new Error(this.timeoutText());
    if (this.failure || unexpected) throw this.reportExit(code);
    this.emit({ type: 'done' }); this.output.text = this.output.text.trim(); return this.output;
  }

  /** Report the failed process with its stderr, then the turn it failed in. */
  private reportExit(code: number | null): Error {
    const stderr = (this.agent.redact?.(this.process.stderr) ?? this.process.stderr).trim();
    const message = [this.failure?.message, `${this.agent.label} exited code ${code}`, summarizeRunnerStderr(stderr)].filter(Boolean).join(': ');
    this.reportFailure(message);
    if (stderr) this.emit({ type: 'note', message: `${this.agent.label} stderr:\n${stderr}` });
    this.releaseFailedTurn();
    return new Error(message);
  }
}
