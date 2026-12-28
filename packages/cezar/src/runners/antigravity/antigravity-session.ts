import type { AgentEvent, AgentRunSpec, AgentToolCallMeta, SessionOptions } from '@hearsay-tools/squawk/plugin';
import { AcpAgentSession } from '@hearsay-tools/squawk/plugin/acp';
import { AntigravityAgent } from './antigravity-agent.ts';

/** The kit's ACP session, plus what only the Antigravity CLI can do: ask its own question, wake
 *  itself after a done, and call tools for a subagent. */
export class AntigravitySession extends AcpAgentSession {
  private readonly antigravity: AntigravityAgent;
  constructor(bin: string | undefined, spec: AgentRunSpec, onEvent: ((event: AgentEvent) => void) | undefined, options: SessionOptions, timeoutMs?: number) {
    const antigravity = new AntigravityAgent(bin, spec, onEvent, options);
    super(antigravity, spec, antigravity.onEvent, antigravity.sessionOptions, timeoutMs);
    this.antigravity = antigravity;
  }
  override respondQuestion(requestId: string, text: string): boolean { return this.antigravity.input.answer(requestId, text); }
  /** CLI 1.6.1 names a child conversation's parent in the MCP request; the session's own agent has none. */
  isSubagentToolCall(meta: AgentToolCallMeta): boolean { return Boolean(meta['antigravity.google/parent_conversation_id']); }
  get closingQuietly(): boolean { return this.windingDown; }
  endWhenQuiet(): void {
    if (!this.open) return;
    this.stopInput();
    this.antigravity.quiet.arm();
  }
}
