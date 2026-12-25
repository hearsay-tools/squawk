import type { AgentEvent, AgentRunSpec, SessionOptions, UiEvent } from '@hearsay-tools/squawk/plugin';
import type { AcpAgent, AcpAgentSession, AcpHooks, AcpLaunch, AcpOpening } from '@hearsay-tools/squawk/plugin/acp';
import { antigravityReadFile } from './client-files.ts';
import { ANTIGRAVITY_MISSING, launchAntigravity, missingAntigravity, type AntigravityLaunch } from './executable.ts';
import { AntigravityInputGate } from './input-gate.ts';
import { antigravityLaunchArgs } from './launch-args.ts';
import { ANTIGRAVITY_MCP_NAME } from './mcp-name.ts';
import { logAntigravityFailure, redactAntigravityDiagnostics } from './native-diagnostics.ts';
import { AntigravityNativeWork } from './native-work.ts';
import { permissionPolicy } from './permissions.ts';
import { QuietClose } from './quiet-close.ts';
import { antigravityEnv } from './runtime-env.ts';
import { antigravityWireHooks } from './wire-updates.ts';

/** What the Antigravity CLI adds to the kit's ACP session. It sees every event before the caller
 *  does, so the session gets `onEvent` and `sessionOptions` from here. */
export class AntigravityAgent implements AcpAgent {
  readonly backend = 'antigravity';
  readonly label = 'Antigravity';
  readonly launch: AcpLaunch;
  readonly hooks: AcpHooks;
  readonly toolPolicy = permissionPolicy;
  readonly mcpName = ANTIGRAVITY_MCP_NAME;
  readonly sessionOptions: SessionOptions;
  readonly startNote: string | undefined;
  /** Set by `inputGate`, before the session starts. */
  input!: AntigravityInputGate;
  quiet!: QuietClose;
  private session!: AcpAgentSession;
  private readonly runtime;
  private readonly lease: AntigravityLaunch;
  private readonly work: AntigravityNativeWork;

  constructor(bin: string | undefined, private readonly spec: AgentRunSpec, private readonly caller: ((event: AgentEvent) => void) | undefined, private readonly options: SessionOptions) {
    this.runtime = antigravityEnv(spec);
    const { env, temp, geminiDir } = this.runtime;
    this.lease = launchAntigravity(bin) ?? missingAntigravity(temp);
    this.launch = { executable: this.lease.executable, args: antigravityLaunchArgs(geminiDir), env, temp, missing: ANTIGRAVITY_MISSING, started: pid => this.lease.bindProcess(pid) };
    this.work = new AntigravityNativeWork(geminiDir, () => this.session.acp, event => options.onUiEvent?.(event));
    this.sessionOptions = { ...options, onUiEvent: event => this.uiEvent(event) };
    this.hooks = this.createHooks();
    // The CLI runs read_file with no permission request, so the policy cannot withhold reads.
    const grant = spec.toolGrant;
    if (grant.kind !== 'unset' && !grant.tools.includes('Read')) this.startNote = 'Antigravity reads files without asking for permission; this step\'s tool grant does not include Read, but it cannot stop native file reads.';
  }

  private createHooks(): AcpHooks {
    const { spec, runtime } = this;
    // A resume that opens a new session is a replacement, so it carries the fallback prompt.
    const replaced = spec.resume && spec.sessionId ? spec.resumeFallbackSystemPrompt : undefined;
    return {
      ...antigravityWireHooks(this.work.subagents),
      selectAuthMethod: hello => runtime.env.GEMINI_API_KEY && hello.authMethods.some(method => method.id === 'gemini-api-key') ? 'gemini-api-key' : undefined,
      readTextFile: params => antigravityReadFile(params, spec.cwd, spec.toolGrant),
      // The CLI saves the session/new system prompt with the session and appends a resent one,
      // so a resume prepends it to the opening turn instead (systemPromptOnResume 'in-thread').
      sessionParams: method => method === 'new' ? { _meta: { antigravity: { systemPrompt: { append: replaced ?? spec.systemPrompt ?? '' } } } } : {},
      filterUpdate: update => this.work.observeWireUpdate(update),
    };
  }

  readonly onEvent = (event: AgentEvent): void => { this.work.observeEvent(event); this.caller?.(event); };

  private uiEvent(event: UiEvent): void {
    if (event.type === 'turn.started' || event.type === 'turn.completed') this.work.poll();
    this.options.onUiEvent?.(event);
    this.quiet.observe(event);
    if (event.type === 'item.completed' && event.item.kind === 'tool') this.work.toolCompleted(event.item);
    this.input.observe(event);
  }

  inputGate(session: AcpAgentSession): AntigravityInputGate {
    this.session = session;
    this.quiet = new QuietClose(session);
    return this.input = new AntigravityInputGate(session, event => this.options.onUiEvent?.(event));
  }

  /** `session/new` carries it for the other openings. */
  openingSystemPrompt(opening: AcpOpening): string | undefined { return opening === 'resumed' ? this.spec.systemPrompt : undefined; }
  /** A saved accept-edits or plan mode must never bypass the permission policy on Continue. */
  startOptions(): Record<string, string> { return { mode: 'default' }; }
  redact(stderr: string): string { return redactAntigravityDiagnostics(stderr, this.runtime.env); }

  async exited(): Promise<void> {
    this.quiet.cancel();
    await this.work.close();
    try { this.lease.release(); } catch { /* Pruning drops a lease whose owner process has exited. */ }
  }
  failed(cause: unknown, stderr: string): Promise<void> {
    return logAntigravityFailure(this.runtime.geminiDir, this.session.pid, 'session', cause, this.runtime.env, stderr);
  }
}
