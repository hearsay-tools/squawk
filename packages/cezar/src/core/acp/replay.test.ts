import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import type { UiEvent } from '../ui-events.ts';
import { acpTextFailure, type AcpHooks } from './protocol.ts';
import { createAcpReplay, mapAcpFrame, statelessReplay } from './replay.ts';
import { AcpSession } from './session.ts';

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
