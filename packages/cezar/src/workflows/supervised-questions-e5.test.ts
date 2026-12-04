import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { uuidFrom } from '../core/uuid-from.ts';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { questionAnswerInputId, questionNoticeId } from './run/worker-questions.ts';
import { askClosedEvent, recordQuestionAnswerBinding, type AskCloseEvent } from './run/pending-question-answer.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { delegatingParent, eventCheckpoint, manager, restart, semaphore, store, toolGenerationOf, until, work, worker } from './worker-wait-claude.testkit.ts';
import { answered, askedPair, conversationOf, eventsOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

const saidCount = (runId: string, text: string) =>
  eventsOf(runId, 'text').filter(event => String(event.text).includes(text)).length;

describe('E5 S5 supervised question matrix and pre-E5 compatibility (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  it('refuses a late supervisor answer to question N with stale_question after operator answers N and question N+1 opens', async () => {
    const f = await askedPair();
    try {
      const firstAskSeq = f.askSeq;
      // Operator answers question N directly, causing the mock worker to raise question N+1.
      expect(manager.sendMessage(f.w.id, [{ type: 'text', text: 'mock:cezar-ask' }])).toBe(true);
      await until(() => eventsOf(f.w.id, 'ask.requested').length >= 2 && eventsOf(f.w.id, 'supervisor-question-notified').length >= 2);
      const secondAskSeq = eventsOf(f.w.id, 'ask.requested')[1]!.seq;
      expect(secondAskSeq).toBeGreaterThan(firstAskSeq);
      await until(() => store.getRun(f.w.id)?.status === 'waiting');

      // Late supervisor answer naming question N is refused with stale_question and delivers nothing.
      await expect(
        f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, text: 'stale answer' }),
      ).rejects.toSatisfy(error => error instanceof DelegationPolicyError && error.code === 'stale_question');
      expect(answered(f.w.id)).toEqual([]);
      expect(store.transcriptFacts.transcriptFacts(f.w.id).pendingAsk?.seq).toBe(secondAskSeq);

      // Answering question N+1 with its own askSeq succeeds.
      const res = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: secondAskSeq, text: 'mock:agent-echo Answer N+1' });
      expect(res).toMatchObject({ workerId: f.w.id, askSeq: secondAskSeq });
      await until(() => answered(f.w.id).some(event => event.askSeq === secondAskSeq));
      await until(() => said(f.w.id, 'Answer N+1'));
    } finally { f.close(); }
  });

  it('routes a sub-worker cezar_ask to its supervising worker (not the family root) and lets that worker answer', async () => {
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

      // Worker W supervises a shared sub-worker C that calls cezar_ask (no supervisor_is_worker refusal).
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
      // Unlike steer, supervisor answer is accepted while Finish is pending and durably queues the answer.
      const res = await f.reply('mock:agent-echo Answer during finish');
      expect(res).toMatchObject({ workerId: f.w.id, askSeq: f.askSeq });
      expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === questionAnswerInputId(f.w.id, f.askSeq))).toBe(true);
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

      // Case A: Saved pre-E5 routed ask answered directly by operator -> closes RequestOutcome and unblocks cezar_done.
      const askA = store.eventLog.appendEvent(w.id, {
        type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'Choice', question: 'Pick A or B?' }],
      });
      const legacyIdA = uuidFrom(`worker-question:${w.id}:${askA.seq}`);
      store.eventLog.appendEvent(w.id, { type: 'worker-question-routed', askSeq: askA.seq, messageId: legacyIdA, parentRunId: p.id });
      const now = new Date().toISOString();
      store.commitConversation(p.id, {
        messages: [{
          id: legacyIdA, senderRunId: w.id, recipientRunId: p.id,
          // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
          kind: 'request', text: 'Legacy routed ask A', createdAt: now, requestHash: 'a'.repeat(64), state: 'accepted',
          question: { questions: [{ header: 'Choice', question: 'Pick A or B?' }] },
        }],
        outcomes: [],
      });
      expect(manager.sendMessage(w.id, [{ type: 'text', text: 'mock:agent-echo Operator chose A' }])).toBe(true);
      await until(() => eventsOf(w.id, 'human-input-delivered').some(e => e.askSeq === askA.seq));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: legacyIdA, status: 'completed-without-reply' }));
      // cezar_done no longer refuses with worker_questions or requests_unanswered for legacyIdA.
      const doneAnswer = await manager.squawkToolHandlers(p.id, toolGenerationOf(p.id)).finishTurn({}, new AbortController().signal);
      expect(doneAnswer.ok === false && doneAnswer.code).toBe('workers_outstanding');

      // Case B: Saved pre-E5 routed ask answered by legacy `message reply`.
      const askB = store.eventLog.appendEvent(w.id, {
        type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'Choice', question: 'Pick C or D?' }],
      });
      const legacyIdB = uuidFrom(`worker-question:${w.id}:${askB.seq}`);
      store.eventLog.appendEvent(w.id, { type: 'worker-question-routed', askSeq: askB.seq, messageId: legacyIdB, parentRunId: p.id });
      const stateAfterA = conversationOf(p.id)!;
      store.commitConversation(p.id, {
        messages: [...stateAfterA.messages, {
          id: legacyIdB, senderRunId: w.id, recipientRunId: p.id,
          // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
          kind: 'request', text: 'Legacy routed ask B', createdAt: now, requestHash: 'b'.repeat(64), state: 'accepted',
          question: { questions: [{ header: 'Choice', question: 'Pick C or D?' }] },
        }],
        outcomes: stateAfterA.outcomes,
      });
      await service.send(callerFor(p.id), { id: randomUUID(), recipientRunId: w.id, kind: 'reply', requestId: legacyIdB, text: 'mock:agent-echo Parent chose C', timeoutSeconds: 600 });
      await until(() => answered(w.id).some(e => e.askSeq === askB.seq));
      await until(() => said(w.id, 'Parent chose C'));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: legacyIdB, status: 'replied' }));
      expect(conversationOf(p.id)?.outcomes.filter(outcome => outcome.requestId === legacyIdB)).toHaveLength(1);

      // Case C: Saved pre-E5 routed ask answered by `worker answer` -> closes RequestOutcome.
      const askC = store.eventLog.appendEvent(w.id, {
        type: 'ask.requested', requestId: randomUUID(), questions: [{ header: 'Choice', question: 'Pick E or F?' }],
      });
      const legacyIdC = uuidFrom(`worker-question:${w.id}:${askC.seq}`);
      store.eventLog.appendEvent(w.id, { type: 'worker-question-routed', askSeq: askC.seq, messageId: legacyIdC, parentRunId: p.id });
      const stateAfterB = conversationOf(p.id)!;
      store.commitConversation(p.id, {
        messages: [...stateAfterB.messages, {
          id: legacyIdC, senderRunId: w.id, recipientRunId: p.id,
          // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
          kind: 'request', text: 'Legacy routed ask C', createdAt: now, requestHash: 'c'.repeat(64), state: 'accepted',
          question: { questions: [{ header: 'Choice', question: 'Pick E or F?' }] },
        }],
        outcomes: stateAfterB.outcomes,
      });
      await service.answer(callerFor(p.id), { workerId: w.id }, { askSeq: askC.seq, text: 'mock:agent-echo Parent chose E' });
      await until(() => answered(w.id).some(e => e.askSeq === askC.seq));
      await until(() => said(w.id, 'Parent chose E'));
      expect(conversationOf(p.id)?.outcomes).toContainEqual(expect.objectContaining({ requestId: legacyIdC, status: 'completed-without-reply' }));
    } finally { close(); }
  });

  it('recovers and delivers a pre-upgrade queued message reply matched on contract fields including via native-ask', async () => {
    const f = await askedPair();
    f.close();
    const askSeq = f.askSeq;
    const legacyId = uuidFrom(`worker-question:${f.w.id}:${askSeq}`);
    const replyId = randomUUID();
    const now = new Date().toISOString();
    // Simulate a pre-E5 routed ask with a via: 'native-ask' open human wait and a queued `message reply`
    // in worker.agentInputs (without touching the conversation ledger).
    store.eventLog.appendEvent(f.w.id, { type: 'worker-question-routed', askSeq, messageId: legacyId, parentRunId: f.p.id });
    store.commitWait(f.w.id, {
      kind: WAIT_KIND.human, id: randomUUID(), source: WAIT_SOURCE.agent, via: WAIT_VIA['native-ask'],
      registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq,
    });
    store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
      id: replyId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id,
      text: 'mock:agent-echo Pre-upgrade queued reply', createdAt: now,
      conversation: { senderRunId: f.p.id, recipientRunId: f.w.id, kind: 'reply', requestId: legacyId },
    }]);
    await restart(false, undefined, eventCheckpoint());
    await until(() => answered(f.w.id).length === 1);
    await until(() => said(f.w.id, 'Pre-upgrade queued reply'));
    expect(store.transcriptFacts.transcriptFacts(f.w.id).pendingAsk?.seq).not.toBe(askSeq);
  });

  describe('stale queued question-answer delivery guard matrix (every close path x every queued-answer kind)', { timeout: 60_000 }, () => {
    const STALE_TEXT = 'mock:agent-echo Stale Conflicting Answer';
    const closePaths = ['operator-answer', 'supervisor-answer', 'finish', 'supersession', 'stop', 'deletion', 'restart-recovery'] as const;
    const answerKinds = ['worker-answer', 'legacy-message-reply', 'legacy-native-ask', 'operator-queued'] as const;
    type ClosePath = (typeof closePaths)[number];
    type AnswerKind = (typeof answerKinds)[number];
    type Pair = Awaited<ReturnType<typeof askedPair>>;

    const retiredFor = (runId: string, inputId: string) =>
      eventsOf(runId, 'question-answer-retired').filter(event => event.inputId === inputId);

    // The close each path's site writes, with its closing-input record; the queued answer under
    // test never closed it. Written directly, it stands for a close whose cleanup has not run yet.
    const closeByPath: Record<Exclude<ClosePath, 'deletion'>, (askSeq: number) => AskCloseEvent> = {
      'operator-answer': askSeq => ({ type: 'human-input-delivered', askSeq }),
      'supervisor-answer': askSeq => ({ type: 'human-input-delivered', askSeq, source: 'parent', closingInputId: randomUUID() }),
      finish: askSeq => ({ type: 'human-ask-closed', askSeq, reason: 'finish' }),
      supersession: askSeq => ({ type: 'human-ask-closed', askSeq, reason: 'superseded' }),
      stop: askSeq => ({ type: 'human-ask-closed', askSeq, reason: 'worker-stopped' }),
      'restart-recovery': askSeq => ({ type: 'human-ask-closed', askSeq, reason: 'finish' }),
    };
    const closeEventByPath = (path: Exclude<ClosePath, 'deletion'>, askSeq: number) => askClosedEvent(closeByPath[path](askSeq));

    const queueAnswerInput = async (f: Pair, answerKind: Exclude<AnswerKind, 'operator-queued'>): Promise<string> => {
      const now = new Date().toISOString();
      if (answerKind === 'worker-answer') {
        const queued = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: f.askSeq, text: STALE_TEXT });
        expect(queued).toMatchObject({ workerId: f.w.id, askSeq: f.askSeq, state: 'queued' });
        return questionAnswerInputId(f.w.id, f.askSeq);
      }
      const legacyReqId = uuidFrom(`worker-question:${f.w.id}:${f.askSeq}`);
      const queuedId = randomUUID();
      store.eventLog.appendEvent(f.w.id, { type: 'worker-question-routed', askSeq: f.askSeq, messageId: legacyReqId, parentRunId: f.p.id });
      if (answerKind === 'legacy-native-ask') {
        store.commitWait(f.w.id, {
          kind: WAIT_KIND.human, id: randomUUID(), source: WAIT_SOURCE.agent, via: WAIT_VIA['native-ask'],
          registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq: f.askSeq,
        });
      }
      store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), {
        id: queuedId, source: agentInputSchema.shape.source.enum.agent, parentRunId: f.p.id,
        text: STALE_TEXT, createdAt: now,
        conversation: { senderRunId: f.p.id, recipientRunId: f.w.id, kind: 'reply', requestId: legacyReqId },
      }]);
      return queuedId;
    };

    const runOperatorQueuedCell = async (f: Pair, closePath: Exclude<ClosePath, 'deletion'>): Promise<void> => {
      const askSeq = f.askSeq;
      // Make the worker sessionless so Continue queues onto the scheduler line behind a blocker.
      f.close();
      await restart(false, undefined, eventCheckpoint());
      await until(() => !manager.isActive(f.w.id));
      const blocker = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:slow', runner: 'claude' });
      try {
        await until(() => store.getRun(blocker.id)?.status === 'running' && semaphore.busy() === 1);
        store.updateRun(f.w.id, { autoResumeReason: 'usage-limit', autoResumeAt: f.w.createdAt });
        expect(manager.continueRun(f.w.id, { text: STALE_TEXT })).toEqual({ ok: true });
        const queuedId = store.getRun(f.w.id)!.continuationMessage!.id;
        store.eventLog.appendEvent(f.w.id, closeEventByPath(closePath, askSeq));
        manager.cancel(blocker.id);
        await until(() => !manager.isActive(blocker.id));
        if (closePath === 'restart-recovery') await restart(false, undefined, eventCheckpoint());
        await until(() => store.getRun(f.w.id)?.continuationMessage === undefined && !manager.isActive(f.w.id) && retiredFor(f.w.id, queuedId).length === 1);
        expect(retiredFor(f.w.id, queuedId)).toEqual([expect.objectContaining({ inputId: queuedId, askSeq, reason: 'stale_question' })]);
        expect(said(f.w.id, 'Stale Conflicting Answer')).toBe(false);
      } finally {
        if (manager.isActive(blocker.id)) manager.cancel(blocker.id);
      }
    };

    const closeAndDeliverAgentInput = async (f: Pair, closePath: Exclude<ClosePath, 'deletion'>, restoreCap: () => void): Promise<void> => {
      if (closePath === 'operator-answer') {
        expect(manager.sendMessage(f.w.id, [{ type: 'text', text: 'mock:agent-echo Operator Answer B' }])).toBe(true);
        restoreCap();
        await until(() => said(f.w.id, 'Operator Answer B') && store.getRun(f.w.id)?.status === 'waiting');
        expect(saidCount(f.w.id, 'Operator Answer B')).toBe(1);
        return;
      }
      if (closePath === 'stop') {
        restoreCap();
        manager.cancel(f.w.id);
        await until(() => eventsOf(f.w.id, 'human-ask-closed').some(e => e.reason === 'worker-stopped') && !manager.isActive(f.w.id));
        expect(manager.continueRun(f.w.id, { text: 'mock:agent-echo After Stop' })).toEqual({ ok: true });
        await until(() => said(f.w.id, 'After Stop') && store.getRun(f.w.id)?.status === 'waiting');
        return;
      }
      store.eventLog.appendEvent(f.w.id, closeEventByPath(closePath, f.askSeq));
      restoreCap();
      if (closePath === 'restart-recovery') { f.close(); await restart(false, undefined, eventCheckpoint()); }
      else manager.deliverConversationInput(f.w.id);
    };

    const deleteSupervisedTaskWithQueuedAnswer = async (supervisorId: string, answerKind: AnswerKind): Promise<void> => {
      // Plain supervised task (supervisorRunId without worker-identity sidecar) so deleteRun removes the row directly.
      const child = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:cezar-ask', runner: 'claude' });
      store.updateRun(child.id, { supervisorRunId: supervisorId });
      await until(() => eventsOf(child.id, 'supervisor-question-notified').length === 1 && store.getRun(child.id)?.status === 'waiting');
      const askSeq = eventsOf(child.id, 'ask.requested')[0]!.seq;
      const now = new Date().toISOString();
      const agentSource = agentInputSchema.shape.source.enum.agent;
      manager.cancel(child.id);
      await until(() => !manager.isActive(child.id));
      if (answerKind === 'operator-queued') {
        store.updateRun(child.id, { continuationMessage: { id: 'continue-1', text: STALE_TEXT, origin: 'human', createdAt: now } });
      } else if (answerKind === 'worker-answer') {
        store.commitAgentInputs(child.id, [{ id: questionAnswerInputId(child.id, askSeq), source: agentSource, parentRunId: supervisorId, text: STALE_TEXT, createdAt: now }]);
      } else {
        const legacyReqId = uuidFrom(`worker-question:${child.id}:${askSeq}`);
        store.eventLog.appendEvent(child.id, { type: 'worker-question-routed', askSeq, messageId: legacyReqId, parentRunId: supervisorId });
        if (answerKind === 'legacy-native-ask') {
          store.commitWait(child.id, {
            kind: WAIT_KIND.human, id: randomUUID(), source: WAIT_SOURCE.agent, via: WAIT_VIA['native-ask'],
            registeredAt: now, phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq,
          });
        }
        store.commitAgentInputs(child.id, [{
          id: randomUUID(), source: agentSource, parentRunId: supervisorId, text: STALE_TEXT, createdAt: now,
          conversation: { senderRunId: supervisorId, recipientRunId: child.id, kind: 'reply', requestId: legacyReqId },
        }]);
      }
      manager.retirePendingQuestionNotice(child.id);
      expect(store.retention.deleteRun(child.id)).toBe(true);
      manager.deliverConversationInput(child.id);
      await until(() => store.getRun(child.id) === undefined && !(store.getRun(supervisorId)?.agentInputs?.some(input => input.id === questionNoticeId(child.id, askSeq) && !input.deliveredAt) ?? false));
      expect(said(child.id, 'Stale Conflicting Answer')).toBe(false);
    };

    const matrix = closePaths.flatMap(closePath => answerKinds.map(answerKind => ({ closePath, answerKind })));

    it.each(matrix)('retires $answerKind without delivering on $closePath', async ({ closePath, answerKind }: { closePath: ClosePath; answerKind: AnswerKind }) => {
      const f = await askedPair();
      try {
        await until(() => store.getRun(f.p.id)?.status === 'waiting');
        if (closePath === 'deletion') { await deleteSupervisedTaskWithQueuedAnswer(f.p.id, answerKind); return; }
        if (answerKind === 'operator-queued') { await runOperatorQueuedCell(f, closePath); return; }
        const cap = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
        let queuedId: string;
        try {
          queuedId = await queueAnswerInput(f, answerKind);
          expect(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === queuedId && !input.deliveredAt)).toBe(true);
          await closeAndDeliverAgentInput(f, closePath, () => cap.mockRestore());
        } finally {
          cap.mockRestore();
        }
        await until(() => !(store.getRun(f.w.id)?.agentInputs?.some(input => input.id === queuedId) ?? false));
        expect(retiredFor(f.w.id, queuedId)).toEqual([expect.objectContaining({ inputId: queuedId, askSeq: f.askSeq, reason: 'stale_question' })]);
        expect(said(f.w.id, 'Stale Conflicting Answer')).toBe(false);
      } finally {
        f.close();
      }
    });
  });

  describe('restart before the agent reads the answer that closed the ask (hearsay-tools/squawk#4779)', () => {
    const AGENT = agentInputSchema.shape.source.enum.agent;
    const retiredFor = (runId: string, inputId: string) => eventsOf(runId, 'question-answer-retired').filter(event => event.inputId === inputId);

    const legacyReply = (f: Awaited<ReturnType<typeof askedPair>>, id: string, text: string) => {
      const requestId = uuidFrom(`worker-question:${f.w.id}:${f.askSeq}`);
      if (!eventsOf(f.w.id, 'worker-question-routed').length) {
        store.eventLog.appendEvent(f.w.id, { type: 'worker-question-routed', askSeq: f.askSeq, messageId: requestId, parentRunId: f.p.id });
      }
      return { id, source: AGENT, parentRunId: f.p.id, text, createdAt: new Date().toISOString(),
        conversation: { senderRunId: f.p.id, recipientRunId: f.w.id, kind: 'reply' as const, requestId } };
    };

    it('replays the winning answer exactly once and retires the losing reply', async () => {
      const f = await askedPair();
      f.close();
      // The state a live `hsq worker answer` delivery leaves when the session dies before the read:
      // the winner delivered and awaiting its read, the ask closed with it as the closing input,
      // and a losing legacy reply still queued for the same ask.
      const winnerId = questionAnswerInputId(f.w.id, f.askSeq);
      const loserId = randomUUID();
      recordQuestionAnswerBinding(store, f.w.id, winnerId, f.askSeq);
      store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []),
        { id: winnerId, source: AGENT, parentRunId: f.p.id, text: 'mock:agent-echo Winning Answer', createdAt: new Date().toISOString() },
        legacyReply(f, loserId, 'mock:agent-echo Losing Reply'),
      ]);
      store.commitOutcome(f.w.id, { kind: 'delivered', inputIds: [winnerId], at: new Date().toISOString(), awaitingRead: true });
      store.eventLog.appendEvent(f.w.id, askClosedEvent({ type: 'human-input-delivered', askSeq: f.askSeq, source: 'parent', closingInputId: winnerId }));
      await restart(false, undefined, eventCheckpoint());
      await until(() => said(f.w.id, 'Winning Answer') && retiredFor(f.w.id, loserId).length === 1 && store.getRun(f.w.id)?.status === 'waiting');
      expect(saidCount(f.w.id, 'Winning Answer')).toBe(1);
      expect(retiredFor(f.w.id, winnerId)).toEqual([]);
      expect(retiredFor(f.w.id, loserId)).toEqual([expect.objectContaining({ askSeq: f.askSeq, reason: 'stale_question' })]);
      expect(said(f.w.id, 'Losing Reply')).toBe(false);
    });

    it('delivers a saved pre-E5 answer once when its closed ask has no closing-input record', async () => {
      const f = await askedPair();
      f.close();
      // A pre-E5 `message reply` delivered and unread, its ask closed by a receipt with no record.
      const winnerId = randomUUID();
      store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []), legacyReply(f, winnerId, 'mock:agent-echo Winning Answer')]);
      store.commitOutcome(f.w.id, { kind: 'delivered', inputIds: [winnerId], at: new Date().toISOString(), awaitingRead: true });
      store.eventLog.appendEvent(f.w.id, { type: 'human-input-delivered', askSeq: f.askSeq, source: 'parent' });
      await restart(false, undefined, eventCheckpoint());
      await until(() => said(f.w.id, 'Winning Answer') && store.getRun(f.w.id)?.status === 'waiting');
      expect(saidCount(f.w.id, 'Winning Answer')).toBe(1);
      expect(retiredFor(f.w.id, winnerId)).toEqual([]);
    });
  });

  it('binds a supplied answerInputId to its original askSeq and refuses replaying it on a later question', async () => {
    const f = await askedPair();
    try {
      const firstAskSeq = f.askSeq;
      const answerId = randomUUID();
      // Hold capacity briefly to verify an idempotent retry with the same answerId on ask N stays valid.
      const cap = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
      try {
        const first = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, id: answerId, text: 'mock:cezar-ask' });
        const retry = await f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: firstAskSeq, id: answerId, text: 'mock:cezar-ask' });
        expect(first).toMatchObject({ workerId: f.w.id, askSeq: firstAskSeq });
        expect(retry).toMatchObject({ workerId: f.w.id, askSeq: firstAskSeq });
        const answerEntries = (store.getRun(f.w.id)?.agentInputs ?? []).filter(input => input.id === questionAnswerInputId(f.w.id, firstAskSeq));
        expect(answerEntries).toHaveLength(1);
      } finally {
        cap.mockRestore();
      }
      // Deliver ask N's answer so ask N+1 opens.
      manager.deliverConversationInput(f.w.id);
      await until(() => eventsOf(f.w.id, 'ask.requested').length >= 2 && eventsOf(f.w.id, 'supervisor-question-notified').length >= 2);
      const secondAskSeq = eventsOf(f.w.id, 'ask.requested')[1]!.seq;
      expect(secondAskSeq).toBeGreaterThan(firstAskSeq);
      await until(() => store.getRun(f.w.id)?.status === 'waiting');

      // Replaying the same answerId against ask N+1 must be refused with stale_question and deliver nothing.
      await expect(
        f.service.answer(f.parentCaller, { workerId: f.w.id }, { askSeq: secondAskSeq, id: answerId, text: 'mock:agent-echo Replayed ID' }),
      ).rejects.toSatisfy(error => error instanceof DelegationPolicyError && error.code === 'stale_question');
      expect(store.transcriptFacts.transcriptFacts(f.w.id).pendingAsk?.seq).toBe(secondAskSeq);
      expect(said(f.w.id, 'Replayed ID')).toBe(false);
    } finally { f.close(); }
  });
});
