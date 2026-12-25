import type { AgentToolCallMeta } from '@hearsay-tools/squawk/plugin';
import { FORKED_COMMAND_PREFIX } from './claude-forked-command.ts';
import type { ClaudeStreamMessage } from './claude-stream.ts';

/**
 * The Squawk tool calls that this session's subagents made (hearsay-tools/squawk#5865). Claude 2.1.355
 * sends only the call's `claudecode/toolUseId` with an MCP request, so its stream names the caller: a
 * subagent's assistant frame has a `parent_tool_use_id`, and arrives before the request. An ID that no
 * such frame has named yet counts as the session's own agent.
 */
export class ClaudeSubagentCalls {
  readonly #ids = new Set<unknown>();
  readonly #prefix: string | undefined;

  constructor(serverName: string | undefined) { this.#prefix = serverName && `mcp__${serverName}__`; }

  observe(msg: ClaudeStreamMessage): void {
    const parent = msg.parent_tool_use_id;
    // A typed forked command is the only agent of its turn, so its calls are the session's own.
    if (!this.#prefix || msg.type !== 'assistant' || typeof parent !== 'string' || !parent || parent.startsWith(FORKED_COMMAND_PREFIX)) return;
    if (!Array.isArray(msg.message?.content)) return;
    for (const block of msg.message.content as ({ type?: unknown; id?: unknown; name?: unknown } | null)[]) {
      if (block?.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string' && block.name.startsWith(this.#prefix)) this.#ids.add(block.id);
    }
  }

  has(meta: AgentToolCallMeta): boolean { return this.#ids.has(meta['claudecode/toolUseId']); }
}
