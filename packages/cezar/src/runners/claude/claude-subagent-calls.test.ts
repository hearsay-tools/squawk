import { expect, it } from 'vitest';
import type { ClaudeStreamMessage } from './claude-stream.ts';
import { ClaudeSubagentCalls } from './claude-subagent-calls.ts';

// Frames as Claude 2.1.355 streams them (hearsay-tools/squawk#5865).
const DONE = 'mcp__squawk_1__squawk_done';
const frame = (parent: string | null, id: string, name = DONE): ClaudeStreamMessage =>
  ({ type: 'assistant', parent_tool_use_id: parent, message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }, { type: 'tool_use', id, name, input: {} }] } });
const meta = (id: string) => ({ 'claudecode/toolUseId': id });
const observed = (...frames: ClaudeStreamMessage[]) => {
  const calls = new ClaudeSubagentCalls('squawk_1');
  for (const message of frames) calls.observe(message);
  return calls;
};

it('names a call from a subagent, also from one that a forked command started and from a fork that the agent started with its Skill tool', () => {
  const calls = observed(frame('toolu_task', 'child'), frame('toolu_in_fork', 'grandchild'), frame('toolu_skill', 'skill-fork'));
  expect(calls.has(meta('child'))).toBe(true);
  expect(calls.has(meta('child'))).toBe(true);
  expect(calls.has(meta('grandchild'))).toBe(true);
  expect(calls.has(meta('skill-fork'))).toBe(true);
});

it.each([
  ['the parent\'s own frame', frame(null, 'call')],
  ['a typed forked command, which is the only agent of its turn', frame('forked-command-review', 'call')],
  ['another tool of a subagent', frame('toolu_task', 'call', 'Bash')],
  ['another call of a subagent', frame('toolu_task', 'other')],
  ['a frame without content', { type: 'assistant', parent_tool_use_id: 'toolu_task', message: {} }],
  ['a tool result in a subagent', { ...frame('toolu_task', 'call'), type: 'user' }],
])('%s leaves a call with the session\'s own agent', (_name, message) => {
  expect(observed(message).has(meta('call'))).toBe(false);
});

it('counts a call without an ID, or in a session without Squawk\'s tools, as the session\'s own', () => {
  expect(observed(frame('toolu_task', 'child')).has({})).toBe(false);
  const withoutId = { ...frame('toolu_task', 'x'), message: { role: 'assistant', content: [{ type: 'tool_use', name: DONE, input: {} }] } };
  expect(observed(withoutId).has({})).toBe(false);
  const withoutTools = new ClaudeSubagentCalls(undefined);
  withoutTools.observe(frame('toolu_task', 'child'));
  expect(withoutTools.has(meta('child'))).toBe(false);
});
