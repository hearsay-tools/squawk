import type { ContentBlock } from '../agent-runner.ts';

/** One human or agent message on its way to the agent. The session changes it; a gate only reads it. */
export class AcpInput {
  /** On the wire. An input its gate keeps, or takes back after a refusal, is not. */
  sent = false;
  /** The agent took it, refused it for good, or the session closed. */
  settled = false;
  /** The caller dropped it. It can still settle, and the agent can still refuse it. */
  discarded = false;
  /** A human message the model may not have read yet (`AgentSession.holdsHumanInput`). */
  held: boolean;
  constructor(
    readonly sender: 'user' | 'agent',
    readonly content: ContentBlock[],
    /** Answers the question that blocks other input. */
    readonly answersQuestion = false,
    /** Resolves or rejects the promise of an agent message. */
    readonly settle: (error?: unknown) => void = () => {},
  ) { this.held = sender === 'user'; }
}

/**
 * Keeps back input the agent cannot take at the moment. A session without a gate writes each input
 * at once. The gate sends what it kept with `AcpAgentSession.dispatch`.
 */
export interface AcpInputGate {
  /** A native question is open: only its answer is input. */
  readonly blocked: boolean;
  /** Runs before a new input is written. True: the gate keeps it. */
  defer(input: AcpInput): boolean;
  /** The agent refused an input it had not acknowledged. True: the gate keeps it, or settled it. */
  refused(input: AcpInput, error: unknown): boolean;
  /** A turn, a permission or another input settled: send the next kept input if the agent can take it. */
  release(): void;
}
