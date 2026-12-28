import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import type { UiEvent } from '../ui-events.ts';
import { acpTextFailure, type AcpHooks } from './protocol.ts';
import { type AcpReplayHooks, createAcpReplay, mapAcpFrame, statelessReplay } from './replay.ts';
import { AcpSession } from './session.ts';
import { acpPromptUsage } from './usage.ts';

const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

function replayFrames(frames: ReadonlyArray<{ from: 'client' | 'agent'; frame: Record<string, unknown> }>, hooks: AcpHooks = {}): UiEvent[] {
  let state = createAcpReplay(statelessReplay(hooks));
  const events: UiEvent[] = [];
  for (const frame of frames) {
    const mapped = mapAcpFrame(frame, state);
    state = mapped.state;
    events.push(...mapped.events);
  }
  return events;
}

const turns = (events: readonly UiEvent[]) => events.filter(event => event.type === 'turn.started' || event.type === 'turn.completed');

it('drops a recorded update that the runner filters, as the live session does', () => {
  const events = replayFrames([
    { from: 'client', frame: { id: 1, method: 'session/prompt', params: {} } },
    ...['dropped', 'kept'].map(text => ({ from: 'agent' as const, frame: { method: 'session/update', params: { update: chunk(text) } } })),
    { from: 'agent', frame: { id: 1, result: { stopReason: 'end_turn' } } },
  ], { filterUpdate: update => JSON.stringify(update).includes('kept') });
  const texts = events.flatMap(event => event.type === 'item.completed' && event.item.kind === 'message' ? [event.item.text] : []);
  expect(texts).toEqual(['kept']);
});

it('matches AcpSession when a prompt response has an invalid stopReason, cancellation, and later prompts follow', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const wire: Array<{ from: 'client' | 'agent'; frame: Record<string, unknown> }> = [];
  const live: UiEvent[] = [];
  let promptCalls = 0;
  let cancelledPromptId: unknown;
  const send = (frame: Record<string, unknown>) => {
    const full = { jsonrpc: '2.0', ...frame };
    wire.push({ from: 'agent', frame: full });
    output.write(`${JSON.stringify(full)}\n`);
  };
  const session = new AcpSession({ input, output }, {
    backend: 'fixture', clientInfo: { name: 'test', version: '1' },
    uiEvent: event => live.push(event),
  });
  let pendingLine = '';
  input.on('data', data => {
    pendingLine += String(data);
    for (let nl = pendingLine.indexOf('\n'); nl >= 0; nl = pendingLine.indexOf('\n')) {
      const line = pendingLine.slice(0, nl).trim();
      pendingLine = pendingLine.slice(nl + 1);
      if (!line) continue;
      const frame = JSON.parse(line) as Record<string, unknown>;
      wire.push({ from: 'client', frame });
      if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId: 's1' } });
      else if (frame.method === 'session/prompt') {
        promptCalls++;
        if (promptCalls === 1) {
          send({ method: 'session/update', params: { sessionId: 's1', update: chunk('before bad stopReason') } });
          send({ id: frame.id, result: { stopReason: 'unexpected_stop_reason' } });
        } else if (promptCalls === 2) {
          cancelledPromptId = frame.id;
          session.cancel();
        } else if (promptCalls === 3) {
          send({ id: frame.id, error: { code: -32603, message: 'after cancel' } });
        } else {
          send({ method: 'session/update', params: { sessionId: 's1', update: chunk('next turn reply') } });
          send({ id: frame.id, result: { stopReason: 'end_turn' } });
        }
      } else if (frame.method === 'session/cancel') {
        send({ id: cancelledPromptId, result: { stopReason: 'unexpected_stop_reason' } });
      }
    }
  });

  await session.initialize();
  await session.open({ cwd: '/repo' });
  await expect(session.prompt([{ type: 'text', text: 'first' }])).rejects.toThrow();
  await expect(session.prompt([{ type: 'text', text: 'cancelled' }])).rejects.toThrow();
  await expect(session.prompt([{ type: 'text', text: 'after-cancel-error' }])).rejects.toThrow();
  await expect(session.prompt([{ type: 'text', text: 'fourth' }])).resolves.toMatchObject({ stopReason: 'end_turn' });
  output.end();
  await session.transport.completion;

  const liveEvents = live.filter(event => event.type !== 'session.started');
  const mappedEvents = replayFrames(wire);
  expect(mappedEvents).toEqual(liveEvents);
  expect(turns(mappedEvents)).toEqual([
    { type: 'turn.started', turnId: 'acp-turn-1' },
    { type: 'turn.completed', turnId: 'acp-turn-1', stopReason: 'error' },
    { type: 'turn.started', turnId: 'acp-turn-3' },
    { type: 'turn.completed', turnId: 'acp-turn-3', stopReason: 'cancelled' },
    { type: 'turn.started', turnId: 'acp-turn-4' },
    { type: 'turn.completed', turnId: 'acp-turn-4', stopReason: 'error' },
    { type: 'turn.started', turnId: 'acp-turn-5' },
    { type: 'turn.completed', turnId: 'acp-turn-5', stopReason: 'end_turn' },
  ]);
});

it('ignores unknown response ids and agent requests that share an open prompt id, and lets error win over result', () => {
  const events = replayFrames([
    { from: 'client', frame: { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: {} } },
    { from: 'agent', frame: { jsonrpc: '2.0', id: 999, result: { stopReason: 'unexpected_stop_reason' } } },
    { from: 'agent', frame: { jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: {} } },
    { from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { update: chunk('still open') } } },
    { from: 'agent', frame: { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } } },
    { from: 'client', frame: { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: {} } },
    { from: 'agent', frame: { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' }, error: { code: -32603, message: 'boom' } } },
  ]);
  expect(turns(events)).toEqual([
    { type: 'turn.started', turnId: 'acp-turn-1' },
    { type: 'turn.completed', turnId: 'acp-turn-1', stopReason: 'end_turn' },
    { type: 'turn.started', turnId: 'acp-turn-3' },
    { type: 'turn.completed', turnId: 'acp-turn-3', stopReason: 'error' },
  ]);
});

it.each(['u', 'gu', 'yu'])('recognizes the same failure text again with the flags %s', flags => {
  const failure = acpTextFailure(new RegExp('^failure$', flags));
  expect([failure(chunk('failure')), failure(chunk('failure')), failure(chunk('no failure'))]).toEqual(['failure', 'failure', undefined]);
});

function recording(name: string) {
  const file = new URL(`../../../../../docs/runners/devin-fixtures/${name}.ndjson`, import.meta.url);
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { from: 'agent' | 'client'; frame: Record<string, unknown> });
}

const metadata = (value: Record<string, unknown>) => value._meta as Record<string, unknown> | undefined;
const messages = (events: UiEvent[]) => events.flatMap(event => event.type === 'item.completed' && event.item.kind === 'message' ? [event.item.text] : []);

it('filters recorded child work and duplicate root usage before mapping', () => {
  const events = replayFrames(recording('subagent-foreground'), {
    filterUpdate(update) {
      const meta = metadata(update);
      return !meta?.['cognition.ai/subagent_context'] && !meta?.['cognition.ai/subagent_started'] && !meta?.['cognition.ai/subagent_completed'];
    },
  });
  expect(messages(events)).toEqual(['DONE']);
  expect(events.flatMap(event => event.type === 'usage.updated' ? [event.usage.total] : [])).toEqual([11834, 11896]);
  expect(events.some(event => event.type === 'item.started' && event.item.id === '4ddcde87')).toBe(false);
});

it('maps both recorded hook blocks without duplicate tool cards', () => {
  const events = replayFrames(recording('hooks'), {
    hookItem(update) {
      if (metadata(update)?.['cognition.ai/eventType'] !== 'hook_execution') return;
      return { kind: 'hook', id: String(update.toolCallId), event: 'PreToolUse', status: 'blocked', entries: [] };
    },
  });
  const ids = events.flatMap(event => event.type === 'item.completed' && event.item.kind === 'hook' ? [event.item.id] : []);
  expect(ids).toHaveLength(2);
  expect(events.some(event => event.type === 'item.started' && ids.includes(event.item.id))).toBe(false);
});

it('ends recorded background work on stop, preserving the prompt response and running command', () => {
  const events = replayFrames(recording('background-command'), {
    notification: method => method === '_cognition.ai/agent_stopped', normalizeUsage: acpPromptUsage,
  });
  expect(messages(events)).toEqual(['Started.', 'WOKE']);
  expect(turns(events)).toMatchObject([
    { type: 'turn.started' }, { type: 'turn.completed', usage: { input: 11429, output: 88, total: 11517 } },
    { type: 'turn.started' }, { type: 'turn.completed', stopReason: 'end_turn' },
  ]);
  const command = events.filter(event => event.type === 'item.completed' && event.item.id === 'call-2551df02-eb22-46dc-803e-a321e69dd977');
  expect(command).toMatchObject([{ item: { status: 'completed' } }]);
});

function usageAdapter(seen = new Set<unknown>()): AcpReplayHooks {
  return {
    fork: () => usageAdapter(new Set(seen)),
    hooks: { normalizeUsage(usage, result) {
      const id = metadata(result)?.['cognition.ai/userMessageId'];
      if (id && seen.has(id)) return;
      seen.add(id);
      return acpPromptUsage(usage);
    } },
  };
}

it('passes recorded steer metadata to the forked adapter, counting the shared result once per replay branch', () => {
  const frames = recording('midturn');
  const before = frames.slice(0, -2).reduce((state, frame) => mapAcpFrame(frame, state).state, createAcpReplay(usageAdapter()));
  expect(before.prompts).toEqual([4, 5]);
  for (const branch of [frames.slice(-2), frames.slice(-2).reverse()]) {
    const first = mapAcpFrame(branch[0], before);
    expect(first.events).toEqual([]);
    const last = mapAcpFrame(branch[1], first.state);
    expect(turns(last.events)).toMatchObject([{ type: 'turn.completed', usage: { input: 11466, output: 42, total: 11508, cacheRead: 11264 } }]);
  }
  expect(before.prompts).toEqual([4, 5]);
  expect(before.promptUsage).toBeUndefined();
});

it('forwards only live session notifications, not requests, history or another session', () => {
  const calls: string[] = [];
  const params = { sessionId: 'live' };
  replayFrames([
    { from: 'client', frame: { id: 1, method: 'session/load', params } },
    { from: 'agent', frame: { method: '_history', params } },
    { from: 'agent', frame: { id: 1, result: {} } },
    { from: 'agent', frame: { id: 2, method: '_request', params } },
    { from: 'agent', frame: { method: '_foreign', params: { sessionId: 'other' } } },
    { from: 'agent', frame: { method: '_live', params } },
  ], { notification(method) { calls.push(method); return false; } });
  expect(calls).toEqual(['_live']);
});

it('still adds usage for distinct prompt responses', () => {
  const events = replayFrames([
    { from: 'client', frame: { id: 1, method: 'session/prompt' } },
    { from: 'client', frame: { id: 2, method: 'session/prompt' } },
    { from: 'agent', frame: { id: 1, result: { stopReason: 'end_turn' } } },
    { from: 'agent', frame: { id: 2, result: { stopReason: 'end_turn' } } },
  ], { normalizeUsage: () => ({ input: 2, output: 1, total: 3 }) });
  expect(events.at(-1)).toMatchObject({ usage: { input: 4, output: 2, total: 6 } });
});

it('settles cancelled background tools without cancelling the next replay turn', () => {
  const stop = { from: 'agent' as const, frame: { method: '_end' } };
  const update = { sessionUpdate: 'tool_call', toolCallId: 'bg', title: 'run', status: 'in_progress' };
  const events = replayFrames([
    { from: 'client', frame: { id: 1, method: 'session/resume', params: { sessionId: 'live' } } },
    { from: 'agent', frame: { method: 'session/update', params: { update } } },
    { from: 'client', frame: { method: 'session/cancel', params: { sessionId: 'live' } } }, stop,
    { from: 'agent', frame: { method: 'session/update', params: { update: chunk('next') } } },
    { from: 'client', frame: { method: 'session/cancel', params: { sessionId: 'other' } } }, stop,
  ], { notification: method => method === '_end' });
  expect(events.filter(event => event.type === 'turn.completed')).toMatchObject([{ stopReason: 'cancelled' }, { stopReason: 'end_turn' }]);
  // oxlint-disable-next-line cez/test-enum-literal -- UI tool status is independent of run status.
  expect(events).toContainEqual(expect.objectContaining({ type: 'item.completed', item: expect.objectContaining({ id: 'bg', status: 'failed' }) }));
});
