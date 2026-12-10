import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openQuestionCards, questionCardAskSeq } from './run/question-cards.ts';
import { controlledWire, manager, parent, register, restart, root, store, until, useWorkerWaitFixture, waitOf, worker } from './worker-wait-claude.testkit.ts';

sealTestRunners();

describe('worker wait after an approved continuation (#475)', { timeout: 30_000 }, () => {
  useWorkerWaitFixture();

  // hearsay-tools/squawk#5226: the answer submits the question card (recording it once, at once), and
  // the card barrier's wake is the answer turn.
  it('registers during the answer turn of a question card, then parks with the answer recorded once', async () => {
    const release = join(root, 'release-answer');
    const wire = controlledWire({ humanAnswerGate: release });
    const p = await parent('mock:cezar-ask'); const w = await worker(p.id);
    await until(() => openQuestionCards(store.getRun(p.id)).length === 1);
    await restart();
    const askSeq = questionCardAskSeq(openQuestionCards(store.getRun(p.id))[0]!);
    expect(manager.answerPendingQuestion(p.id, { askSeq, text: 'human answer mock:hold', source: 'user' })).toMatchObject({ ok: true, askSeq });
    await until(() => wire.received() === 1);
    try {
      const wait = register(p.id, [w.id]);
      expect(wait.phase).toBe('registered');
      expect(store.getRun(p.id)?.status).toBe('running');
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq })]);
      writeFileSync(release, 'go');
      await until(() => waitOf(store.getRun(p.id))?.phase === 'parked');
      expect(store.getRun(p.id)?.status).toBe('waiting');
      expect(store.eventLog.readEvents(p.id).filter(event => event.type === 'human-input-delivered')).toHaveLength(1);
      // hearsay-tools/cezarion#1235: the same workers and mode return the open wait.
      expect(register(p.id, [w.id]).id).toBe(wait.id);
    } finally { writeFileSync(release, 'go'); }
  });

  // hearsay-tools/cezarion#1235: a worker wait opens beside a pending question, which stays pending.
  // hearsay-tools/squawk#5226: the question is an open question card on the card barrier.
  it('registers beside a genuinely unanswered question card, which stays open', async () => {
    const p = await parent('mock:cezar-ask'); const w = await worker(p.id);
    await until(() => store.eventLog.readEvents(p.id).some(event => event.type === 'ask.requested'));
    const wait = register(p.id, [w.id]);
    expect(waitOf(store.getRun(p.id))).toMatchObject({ id: wait.id, workerIds: [w.id] });
    await until(() => store.getRun(p.id)?.status === RUN_STATUS.waiting);
    expect(store.getRun(p.id)?.waits).toEqual(expect.arrayContaining([expect.objectContaining({ kind: WAIT_KIND.card, phase: WAIT_PHASE.open })]));
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(openQuestionCards(store.getRun(p.id))).toEqual([expect.objectContaining({ phase: 'open', blocking: true })]);
  });

  it('a new question during the answer turn does not refuse a worker wait', async () => {
    const release = join(root, 'release-new-ask');
    const wire = controlledWire({ humanAnswerGate: release });
    const p = await parent('mock:cezar-ask'); const w = await worker(p.id);
    await until(() => store.eventLog.readEvents(p.id).some(event => event.type === 'ask.requested'));
    await restart();
    expect(manager.continueRun(p.id, { text: 'human answer mock:hold' }).ok).toBe(true);
    await until(() => wire.received() === 1);
    try {
      store.eventLog.appendEvent(p.id, { type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'New', question: 'Approve another action?', options: [{ label: 'Yes' }, { label: 'No' }] }] });
      expect(register(p.id, [w.id]).phase).toBe('registered');
    } finally { writeFileSync(release, 'go'); }
  });
});
