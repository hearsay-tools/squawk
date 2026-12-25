import { expect, it } from 'vitest';
import { isCodexSubagentCall } from './codex-subagent-call.ts';

// Shapes recorded from Codex 0.179.0 on 2026-12-25, with the IDs replaced (hearsay-tools/squawk#5865).
const call = (turn: Record<string, unknown>) => ({ sessionId: 'root', threadId: turn.thread_id, 'x-codex-turn-metadata': { session_id: 'root', turn_id: 't', ...turn } });

it.each([
  ['a spawned thread', { thread_id: 'child', parent_thread_id: 'root', thread_source: 'subagent', subagent_kind: 'thread_spawn' }],
  ['a spawned thread that starts from the parent\'s history', { thread_id: 'child', parent_thread_id: 'root', forked_from_thread_id: 'root', thread_source: 'subagent', subagent_kind: 'thread_spawn' }],
  ['a subagent of a subagent', { thread_id: 'grandchild', parent_thread_id: 'child', thread_source: 'subagent', subagent_kind: 'thread_spawn' }],
])('%s is a subagent', (_name, turn) => {
  expect(isCodexSubagentCall(call(turn))).toBe(true);
});

it.each([
  ['the app-server\'s own thread, also after a compaction and in a resumed session', call({ thread_id: 'root' })],
  ['the own thread that names its source', call({ thread_id: 'root', thread_source: 'user' })],
  ['an own thread without a parent', call({ thread_id: 'root', parent_thread_id: null })],
  ['a call without turn metadata', { threadId: 'root' }],
  ['turn metadata that is not an object', { 'x-codex-turn-metadata': 'parent_thread_id' }],
  ['null turn metadata', { 'x-codex-turn-metadata': null }],
])('%s counts as the session\'s own agent', (_name, meta) => {
  expect(isCodexSubagentCall(meta)).toBe(false);
});
