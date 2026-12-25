import type { AgentToolCallMeta } from '@hearsay-tools/squawk/plugin';

/**
 * True for a tool call from a thread that another thread spawned (hearsay-tools/squawk#5865). Codex
 * 0.179.0 describes the calling thread in the MCP request's `_meta`, and only a spawned thread has a
 * `parent_thread_id`. The session's own thread has none, also after a compaction and in a resumed session.
 */
export function isCodexSubagentCall(meta: AgentToolCallMeta): boolean {
  const thread = meta['x-codex-turn-metadata'];
  return thread !== null && typeof thread === 'object' && 'parent_thread_id' in thread && Boolean(thread.parent_thread_id);
}
