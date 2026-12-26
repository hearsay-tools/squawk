import { expect, it } from 'vitest';
import { acpTextFailure } from './protocol.ts';
import { createAcpReplay, mapAcpFrame, statelessReplay } from './replay.ts';

const chunk = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

it('drops a recorded update that the runner filters, as the live session does', () => {
  const agent = statelessReplay({ filterUpdate: update => JSON.stringify(update).includes('kept') });
  let state = createAcpReplay(agent);
  const texts: string[] = [];
  for (const frame of [
    { from: 'client', frame: { id: 1, method: 'session/prompt', params: {} } },
    ...['dropped', 'kept'].map(text => ({ from: 'agent', frame: { method: 'session/update', params: { update: chunk(text) } } })),
    { from: 'agent', frame: { id: 1, result: { stopReason: 'end_turn' } } },
  ]) {
    const mapped = mapAcpFrame(frame, state);
    state = mapped.state;
    texts.push(...mapped.events.flatMap(event => event.type === 'item.completed' && event.item.kind === 'message' ? [event.item.text] : []));
  }
  expect(texts).toEqual(['kept']);
});

it.each(['u', 'gu', 'yu'])('recognizes the same failure text again with the flags %s', flags => {
  const failure = acpTextFailure(new RegExp('^failure$', flags));
  expect([failure(chunk('failure')), failure(chunk('failure')), failure(chunk('no failure'))]).toEqual(['failure', 'failure', undefined]);
});
