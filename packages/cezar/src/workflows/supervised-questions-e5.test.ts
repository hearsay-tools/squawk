import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { uuidFrom } from '../core/uuid-from.ts';
import { questionNoticeId } from './run/worker-questions.ts';
import { questionCardOfAsk } from './run/question-cards.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { delegatingParent, eventCheckpoint, manager, restart, store, toolGenerationOf, until, work, worker } from './worker-wait-claude.testkit.ts';
import { answered, askedPair, conversationOf, eventsOf, queueLegacyReply, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('E5 S5 supervised question matrix and pre-E5 compatibility (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('refuses a late supervisor answer to question N with stale_question after operator answers N and question N+1 opens', async () => {
    const f = await askedPair();
    try {
      const firstAskSeq = f.askSeq;
      // Operator answers question N's card directly, causing the mock worker to raise question N+1
      // as a new card (hearsay-tools/squawk#5226).
      expect(manager.answerPendingQuestion(f.w.id, { askSeq: firstAskSeq, source: 'user', text: 'mock:cezar-ask' })).toMatchObject({ ok: true, askSeq: firstAskSeq });
      await until(() => eventsOf(f.w.id, 'ask.requested').length >= 2 && eventsOf(f.w.id, 'supervisor-question-notified').length >= 2);
      const secondAskSeq = eventsOf(f.w.id, 'ask.requested')[1]!.seq;
      expect(secondAskSeq).toBeGreaterThan(firstAskSeq);
      await until(() => store.getRun(f.w.id)?.status === 'waiting');

      // Late supervisor answer naming question N is refused with stale_question and delivers nothing.
      await expect(
        f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, text: 'stale answer' }),
      ).rejects.toSatisfy(error => error instanceof DelegationPolicyError && error.code === 'stale_question');
      expect(answered(f.w.id)).toEqual([]);
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOfAsk(store.getRun(f.w.id), secondAskSeq)?.phase).toBe('open');

      // Answering question N+1 with its own askSeq succeeds.
      const res = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: secondAskSeq, text: 'mock:agent-echo Answer N+1' });
      expect(res).toMatchObject({ workerId: f.w.id, askSeq: secondAskSeq });
      await until(() => answered(f.w.id).some(event => event.askSeq === secondAskSeq));
      await until(() => said(f.w.id, 'Answer N+1'));
      // The transcript keeps what the supervisor decided: no `user-message` carries it.
      expect(answered(f.w.id).find(event => event.askSeq === secondAskSeq)).toMatchObject({ answer: 'mock:agent-echo Answer N+1' });
    } finally { f.close(); }
  });

  it('routes a sub-worker squawk_ask to its supervising worker (not the family root) and lets that worker answer', async () => {
    const { p, service, callerFor, close } = await delegatingParent({ task: 'mock:hold', permissions: ['spawn', 'wait', 'steer'] });
    try {
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, 'mock:hold');
      manager.enqueueOwnedRun(w.id);
      await until(() => store.getRun(w.id)?.status === 'waiting');

      // Grant worker W a shared spawnGrant so it can supervise sub-worker C.
      const wDelegation = store.getRun(w.id)!.delegation!;
      if (wDelegation.role !== 'worker') throw new Error('expected worker');
      store.commitDelegation([{
        id: w.id,
        delegation: { ...wDelegation, permissions: workerOperationSchema.options, spawnGrant: { kinds: ['shared'], live: 1 } },
      }]);

      // Worker W supervises a shared sub-worker C that calls squawk_ask (no supervisor_is_worker refusal).
      const wCaller = callerFor(w.id);
      const c = await worker(w.id, 'mock:cezar-ask');
      manager.enqueueOwnedRun(c.id);
      const cId = c.id;
      await until(() => eventsOf(cId, 'supervisor-question-notified').length === 1 && store.getRun(cId)?.status === 'waiting');

      const notified = eventsOf(cId, 'supervisor-question-notified')[0]!;
      const askSeq = Number(notified.askSeq);
      const noticeId = questionNoticeId(cId, askSeq);
      expect(notified).toMatchObject({ askSeq, supervisorRunId: w.id, noticeId });
      // Notice goes to supervising worker W, NOT family root P.
      expect(store.getRun(w.id)?.agentInputs?.some(input => input.id === noticeId && input.source === 'lifecycle')).toBe(true);
      expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId) ?? false).toBe(false);
      // Family root P is not the direct supervisor of C and is denied.
      await expect(service.answer(callerFor(p.id), { workerId: cId }, { askSeq, text: 'root answer' }))
        .rejects.toSatisfy(error => error instanceof DelegationPolicyError && error.code === 'denied_scope');

      // Supervising worker W answers C directly.
      await service.answer(wCaller, { workerId: cId }, { askSeq, text: 'mock:agent-echo Sub-worker answer' });
      await until(() => answered(cId).length === 1);
      await until(() => said(cId, 'Sub-worker answer'));
    } finally { close(); }
  });

  it('allows POST /:workerId/answer while supervisor Finish is pending', async () => {
    const f = await askedPair();
    try {
      await until(() => store.getRun(f.p.id)?.status === 'waiting');
      store.commitRootFinishIntent(f.p.id);
      // Unlike steer, supervisor answer is accepted while Finish is pending and durably records the
      // answer on the question card and its barrier (hearsay-tools/squawk#5226).
      const res = await f.reply('mock:agent-echo Answer during finish');
      expect(res).toMatchObject({ workerId: f.w.id, askSeq: f.askSeq });
      expect(questionCardOfAsk(store.getRun(f.w.id), f.askSeq)).toMatchObject({ resolvedBy: 'parent', outcomeSummary: 'mock:agent-echo Answer during finish' });
      expect(answered(f.w.id)).toEqual([expect.objectContaining({ askSeq: f.askSeq, answer: 'mock:agent-echo Answer during finish' })]);
    } finally { f.close(); }
  });

  it('retires an unread supervisor notice when the asking task row is deleted (run.deleted carries only runId)', async () => {
    const { p, close } = await delegatingParent({ task: 'mock:hold', permissions: ['spawn', 'wait', 'steer'] });
    try {
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const [parentSession] = work.liveSessions;
      const holdParent = vi.spyOn(parentSession!, 'sendAgentMessage').mockReturnValue(false);
      // Plain supervised task (top-level supervisorRunId, no delegation worker row) so retention.deleteRun deletes it directly.
      const child = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:cezar-ask', runner: 'claude' });
      store.updateRun(child.id, { supervisorRunId: p.id });
      await until(() => eventsOf(child.id, 'supervisor-question-notified').length === 1 && store.getRun(child.id)?.status === 'waiting');
      const noticeId = String(eventsOf(child.id, 'supervisor-question-notified')[0]!.noticeId);
      expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId && !input.deliveredAt)).toBe(true);

      // Delete the asking task directly through store.retention.deleteRun (fires run.deleted { runId }).
      manager.cancel(child.id);
      await until(() => !manager.isActive(child.id));
      // Re-seed an unread notice as if deletion raced before notice retirement, then delete row.
      if (!store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId)) {
        store.commitAgentInputs(p.id, [...(store.getRun(p.id)?.agentInputs ?? []), {
          id: noticeId, source: 'lifecycle', parentRunId: p.id,
          text: `Your supervised task ${child.id} is waiting for your answer (ask 1):`, createdAt: new Date().toISOString(),
        }]);
      }
      expect(store.retention.deleteRun(child.id)).toBe(true);
      expect(store.getRun(p.id)?.agentInputs?.some(input => input.id === noticeId) ?? false).toBe(false);
      holdParent.mockRestore();
    } finally { close(); }
  });

  it('keeps pre-E5 saved routed asks working via message reply, and closes their RequestOutcome on a direct operator or worker answer', async () => {
    const { p, service, callerFor, close } = await delegatingParent({ task: 'mock:hold', permissions: ['spawn', 'wait', 'steer'] });
    try {
      await until(() => store.getRun(p.id)?.status === 'waiting');
      const w = await worker(p.id, 'mock:hold');
      manager.enqueueOwnedRun(w.id);
      await until(() => store.getRun(w.id)?.status === 'waiting');

      // A saved pre-E5 routed ask: its routing event and its accepted request in the parent's ledger.
      const legacyAsk = (choice: string) => {
        const question = { header: 'Choice', question: `Pick ${choice}?` };
        const askSeq = store.eventLog.appendEvent(w.id, { type: 'ask.requested', requestId: randomUUID(), questions: [question] }).seq;
        const legacyId = uuidFrom(`worker-question:${w.id}:${askSeq}`);
        store.eventLog.appendEvent(w.id, { type: 'worker-question-routed', askSeq, messageId: legacyId, parentRunId: p.id });
        const state = conversationOf(p.id);
        store.commitConversation(p.id, {
          messages: [...(state?.messages ?? []), {
            id: legacyId, senderRunId: w.id, recipientRunId: p.id,
            // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
            kind: 'request', text: `Legacy routed ask ${choice}`, createdAt: new Date().toISOString(), requestHash: choice[0]!.toLowerCase().repeat(64), state: 'accepted',
            question: { questions: [question] },
          }],
          outcomes: state?.outcomes ?? [],
        });
        return { askSeq, legacyId };
      };

      // Case A: answered directly by the operator -> closes RequestOutcome and unblocks squawk_done.
      const a = legacyAsk('A or B');
      expect(manager.sendMessage(w.id, [{ type: 'text', text: 'mock:agent-echo Operator chose A' }])).toBe(true);
      await until(() => eventsOf(w.id, 'human-input-delivered').some(e => e.askSeq === a.askSeq));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: a.legacyId, status: 'completed-without-reply' }));
      // squawk_done no longer refuses with worker_questions or requests_unanswered for a.legacyId.
      const doneAnswer = await manager.squawkToolHandlers(p.id, toolGenerationOf(p.id)).finishTurn({}, new AbortController().signal);
      expect(doneAnswer.ok === false && doneAnswer.code).toBe('workers_outstanding');

      // Case B: answered by legacy `message reply`.
      const b = legacyAsk('C or D');
      await service.send(callerFor(p.id), { id: randomUUID(), recipientRunId: w.id, kind: 'reply', requestId: b.legacyId, text: 'mock:agent-echo Parent chose C', timeoutSeconds: 600 });
      await until(() => answered(w.id).some(e => e.askSeq === b.askSeq));
      await until(() => said(w.id, 'Parent chose C'));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: b.legacyId, status: 'replied' }));
      expect(conversationOf(p.id)?.outcomes.filter(outcome => outcome.requestId === b.legacyId)).toHaveLength(1);

      // Case C: answered by `worker answer` -> closes RequestOutcome.
      const c = legacyAsk('E or F');
      await service.answer(callerFor(p.id), { workerId: w.id }, { askSeq: c.askSeq, text: 'mock:agent-echo Parent chose E' });
      await until(() => answered(w.id).some(e => e.askSeq === c.askSeq));
      await until(() => said(w.id, 'Parent chose E'));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: c.legacyId, status: 'completed-without-reply' }));
    } finally { close(); }
  });

  it('recovers and delivers a pre-upgrade queued message reply matched on contract fields including via native-ask', async () => {
    const { p, close } = await delegatingParent({ task: 'mock:hold', permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:hold');
    manager.enqueueOwnedRun(w.id);
    await until(() => store.getRun(w.id)?.status === 'waiting');
    close();
    // A pre-E5 routed ask, saved before asks became cards: its transcript ask, a `via: 'native-ask'`
    // open human wait and a queued `message reply` in worker.agentInputs (without touching the
    // conversation ledger). Recovery keeps it on its routed path; it converts into no card.
    const askSeq = store.eventLog.appendEvent(w.id, { type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'Choice', question: 'Pick one?' }] }).seq;
    queueLegacyReply(w.id, p.id, askSeq, 'mock:agent-echo Pre-upgrade queued reply', true);
    await restart(false, undefined, eventCheckpoint());
    await until(() => answered(w.id).length === 1);
    await until(() => said(w.id, 'Pre-upgrade queued reply'));
    expect(store.transcriptFacts.transcriptFacts(w.id).pendingAsk?.seq).not.toBe(askSeq);
    expect(store.getRun(w.id)?.cards ?? []).toEqual([]);
  });

  it('binds a supplied answerInputId to its original askSeq and refuses replaying it on a later question', async () => {
    const f = await askedPair();
    try {
      const firstAskSeq = f.askSeq;
      const answerId = randomUUID();
      // An idempotent retry with the same answerId on ask N stays valid after its card closed, and
      // answers the card once (hearsay-tools/squawk#5226).
      const first = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, id: answerId, text: 'mock:cezar-ask' });
      const retry = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, id: answerId, text: 'mock:cezar-ask' });
      expect(first).toMatchObject({ workerId: f.w.id, askSeq: firstAskSeq });
      expect(retry).toMatchObject({ workerId: f.w.id, askSeq: firstAskSeq });
      expect(answered(f.w.id).filter(event => event.askSeq === firstAskSeq)).toHaveLength(1);
      // Ask N's answer wakes the worker, which opens ask N+1.
      await until(() => eventsOf(f.w.id, 'ask.requested').length >= 2 && eventsOf(f.w.id, 'supervisor-question-notified').length >= 2);
      const secondAskSeq = eventsOf(f.w.id, 'ask.requested')[1]!.seq;
      expect(secondAskSeq).toBeGreaterThan(firstAskSeq);
      await until(() => store.getRun(f.w.id)?.status === 'waiting');

      // Replaying the same answerId against ask N+1 must be refused with stale_question and deliver nothing.
      await expect(
        f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: secondAskSeq, id: answerId, text: 'mock:agent-echo Replayed ID' }),
      ).rejects.toSatisfy(error => error instanceof DelegationPolicyError && error.code === 'stale_question');
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOfAsk(store.getRun(f.w.id), secondAskSeq)?.phase).toBe('open');
      expect(said(f.w.id, 'Replayed ID')).toBe(false);
    } finally { f.close(); }
  });
});
