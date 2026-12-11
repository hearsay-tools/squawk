import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { manager, parent, queuedWake, restart, store, timeline, until, worker } from './worker-wait-claude.testkit.ts';
import { questionCardOfAsk } from './run/question-cards.ts';
import { useWorkerCapacityFixture } from './worker-wait-capacity.testkit.ts';

sealTestRunners();

describe("worker waits through RunManager", { timeout: 30_000 }, () => {
  useWorkerCapacityFixture();

// hearsay-tools/cezarion#1235: the message withdraws no wait; it makes the wake's lifecycle
  // opening the human's, keeping its text. hearsay-tools/squawk#5226 (spec §7): the saved ask
  // converts once into an open question card, which a queued message does not answer (only an
  // answer to the card or the message routes do). The message and the owed wake are delivered
  // beside the open card, which stays answerable.
  it('restart converts a saved ask beside an owed wait into a question card and still delivers the queued human message', async () => {
    const { p } = await queuedWake();
    const asked = store.eventLog.appendEvent(p.id, { type: 'ask.requested', requestId: randomUUID(), questions: [{
      header: 'Choice', question: 'Which option?', options: [{ label: 'One' }, { label: 'Two' }],
    }] });
    manager.enqueueMessage(p.id, [{ type: 'text', text: 'queued human answer mock:hold' }]);
    expect(store.getRun(p.id)?.continuationMessage).toMatchObject({ origin: 'human', text: '', waitWake: true });
    await restart();
    const queuedAnswer = () => store.eventLog.readEvents(p.id).filter(event => event.type === 'user-message' && String(event.text).includes('queued human answer'));
    const allDelivered = () => (store.getRun(p.id)?.agentInputs ?? []).every(input => !!input.deliveredAt);
    await until(() => queuedAnswer().length > 0 && allDelivered() && store.getRun(p.id)?.status === RUN_STATUS.waiting, () => timeline(p.id));
    expect(queuedAnswer()).toHaveLength(1);
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq: asked.seq, reason: 'converted' })]);
    const card = questionCardOfAsk(store.getRun(p.id), asked.seq);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(card).toMatchObject({ phase: 'open', blocking: true });
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([]);
    expect(manager.answerPendingQuestion(p.id, { askSeq: asked.seq, text: 'One', source: 'user' })).toMatchObject({ ok: true, askSeq: asked.seq });
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq: asked.seq, answer: 'One' })]);
    await until(allDelivered, () => timeline(p.id));
  });

it('restart with an empty human-origin checkpoint preserves the ask without a synthetic answer', async () => {
    const p = await parent('mock:cezar-ask');
    await until(() => store.getRun(p.id)?.status === 'waiting');
    setRunStatus(store, p.id, RUN_STATUS.running, { continuationMessage: {
      id: randomUUID(), text: '', origin: 'human', createdAt: new Date().toISOString(),
    } });
    await restart();
    expect(store.getRun(p.id)?.status).toBe('waiting');
    expect(manager.isActive(p.id)).toBe(false);
    expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([]);
  });

it('restart preserves an ordinary parked root without a wait or ask, including after children finish', async () => {
    const p = await parent();
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id);
    await restart();
    expect(store.getRun(p.id)?.status).toBe('waiting');
    expect(store.getRun(w.id)?.status).not.toBe('cancelled');
    await until(() => store.getRun(w.id)?.status === 'waiting');
    manager.finish(w.id); await until(() => !manager.isActive(w.id));
    await restart();
    expect(store.getRun(p.id)?.status).toBe('waiting');
    expect(manager.continueRun(p.id, { text: 'human follow-up mock:hold' }).ok).toBe(true);
    await until(() => store.getRun(p.id)?.status === 'waiting');
  });
});
