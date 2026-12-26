import type { AgentEvent, AgentRunResult, AgentRunSpec, AgentSession, SessionOptions } from '../agent-runner.ts';
import { nativeMockPath } from '../native-mock.ts';
import { productEnv } from '../product-env.ts';
import type { RunnerDefinition } from '../runner-definition.ts';

export interface AcpRunnerOptions { bin?: string; timeoutMs?: number }

export interface AcpRunnerParts extends Pick<RunnerDefinition, 'facts' | 'specSupport' | 'mock'> {
  readonly backend: string;
  /** Reads the variable that names the executable, such as `HSQ_ANTIGRAVITY_BIN`. */
  envBin(): string | undefined;
  /** The runner's session. `bin` is undefined when no option, variable or dry run names an executable. */
  readonly Session: new (bin: string | undefined, spec: AgentRunSpec, onEvent: ((event: AgentEvent) => void) | undefined, options: SessionOptions, timeoutMs?: number) => AgentSession;
}

/** The adapter of a runner whose session is one ACP process. A runner extends it with its parts and
 *  declares `implements AgentRunner` itself: that clause marks the classes that only the factory constructs. */
export abstract class AcpRunner {
  readonly backend;
  readonly facts;
  readonly inputDelivery;
  readonly systemPromptOnResume;
  readonly specSupport;
  private lastSession: AgentSession | undefined;
  protected constructor(private readonly parts: AcpRunnerParts, private readonly options: AcpRunnerOptions = {}) {
    this.backend = parts.backend;
    this.facts = parts.facts;
    this.inputDelivery = parts.facts.inputDelivery;
    this.systemPromptOnResume = parts.facts.systemPromptOnResume;
    this.specSupport = parts.specSupport;
  }
  run(spec: AgentRunSpec, event?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, event, { autoEndAfterFirstTurn: true }).result;
  }
  async interrupt(): Promise<void> { this.lastSession?.interrupt(); }
  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, options: SessionOptions = {}): AgentSession {
    const bin = this.options.bin || this.parts.envBin() || (productEnv('DRY_RUN') === '1' ? nativeMockPath(this.parts.mock) : undefined);
    return this.lastSession = new this.parts.Session(bin, spec, onEvent, options, this.options.timeoutMs);
  }
}
