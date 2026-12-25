import { type AgentEvent, type AgentRunResult, type AgentRunSpec, type AgentRunner, type AgentSession, type SessionOptions, productEnv } from '@hearsay-tools/squawk/plugin';
import { nativeMockPath } from '@hearsay-tools/squawk/plugin/runtime';
import { DEVIN_FACTS } from './facts.ts';
import { DEVIN_MOCK } from './mock.ts';
import { DEVIN_SPEC_SUPPORT } from './spec-support.ts';
import { DevinSession } from './devin-session.ts';

export class DevinRunner implements AgentRunner {
  readonly backend = 'devin';
  readonly facts = DEVIN_FACTS;
  readonly inputDelivery = DEVIN_FACTS.inputDelivery;
  readonly systemPromptOnResume = DEVIN_FACTS.systemPromptOnResume;
  readonly specSupport = DEVIN_SPEC_SUPPORT;
  private lastSession: AgentSession | undefined;

  constructor(private readonly options: { bin?: string; timeoutMs?: number } = {}) {}

  run(spec: AgentRunSpec, event?: (event: AgentEvent) => void): Promise<AgentRunResult> {
    return this.startSession(spec, event, { autoEndAfterFirstTurn: true }).result;
  }

  async interrupt(): Promise<void> {
    this.lastSession?.interrupt();
  }

  startSession(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void, options: SessionOptions = {}): AgentSession {
    const bin = this.options.bin || productEnv('DEVIN_BIN') || (productEnv('DRY_RUN') === '1'
      ? nativeMockPath(DEVIN_MOCK)
      : undefined);
    return this.lastSession = new DevinSession(bin, spec, onEvent, options, this.options.timeoutMs);
  }
}
