import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { uuidFrom } from '../core/uuid-from.ts';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { questionAnswerInputId, questionNoticeId } from './run/worker-questions.ts';
import { askClosedEvent, type AskCloseEvent } from './run/pending-question-answer.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { eventCheckpoint, manager, restart, semaphore, store, until } from './worker-wait-claude.testkit.ts';
import { askedPair, eventsOf, said } from './worker-questions.testkit.ts';

/** Every way a pending ask closes while an answer to it waits in a queue (hearsay-tools/squawk#4779). */
export const STALE_ANSWER_CLOSE_PATHS = ['operator-answer', 'supervisor-answer', 'finish', 'supersession', 'stop', 'deletion', 'restart-recovery'] as const;
export type ClosePath = (typeof STALE_ANSWER_CLOSE_PATHS)[number];
const answerKinds = ['worker-answer', 'legacy-message-reply', 'legacy-native-ask', 'operator-queued'] as const;
type AnswerKind = (typeof answerKinds)[number];

export const saidCount = (runId: string, text: string) =>
  eventsOf(runId, 'text').filter(event => String(event.text).includes(text)).length;

/** The stale queued-answer matrix end to end through `RunManager`: each of `closePaths` against
 *  every queued-answer kind. Each queued answer must be retired with one `stale_question` outcome
 *  and never delivered. Two test files each run part of the close paths. Call inside a `useWorkerQuestionsFixture` suite. */
export function describeStaleAnswerMatrix(closePaths: readonly ClosePath[]): void {
  describe(`stale queued question-answer delivery guard matrix (${closePaths.join(', ')} x every queued-answer kind)`, { timeout: 60_000 }, () => {
    const STALE_TEXT = 'mock:agent-echo Stale Conflicting Answer';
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
      if (!eventsOf(f.w.id, 'worker-question-routed').some(event => event.askSeq === f.askSeq)) {
        store.eventLog.appendEvent(f.w.id, { type: 'worker-question-routed', askSeq: f.askSeq, messageId: legacyReqId, parentRunId: f.p.id });
      }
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

    // One supervisor and asking task per cell: their sessions are most of a cell's cost. The three
    // queued-input kinds wait on the same ask together and must all lose to its close; Continue
    // needs a sessionless task, so it keeps a cell of its own; deletion deletes one child per kind.
    const inputKinds = answerKinds.filter((kind): kind is Exclude<AnswerKind, 'operator-queued'> => kind !== 'operator-queued');
    const cells = closePaths.flatMap(closePath => closePath === 'deletion'
      ? [{ closePath, answerKinds: [...answerKinds] as AnswerKind[] }]
      : [{ closePath, answerKinds: [...inputKinds] as AnswerKind[] }, { closePath, answerKinds: ['operator-queued'] as AnswerKind[] }]);

    it.each(cells)('retires $answerKinds without delivering on $closePath', async ({ closePath, answerKinds: kinds }: { closePath: ClosePath; answerKinds: AnswerKind[] }) => {
      const f = await askedPair();
      try {
        await until(() => store.getRun(f.p.id)?.status === 'waiting');
        if (closePath === 'deletion') {
          for (const answerKind of kinds) await deleteSupervisedTaskWithQueuedAnswer(f.p.id, answerKind);
          return;
        }
        if (kinds[0] === 'operator-queued') { await runOperatorQueuedCell(f, closePath); return; }
        const cap = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
        const queuedIds: string[] = [];
        try {
          for (const answerKind of inputKinds) queuedIds.push(await queueAnswerInput(f, answerKind));
          expect(queuedIds.every(id => store.getRun(f.w.id)?.agentInputs?.some(input => input.id === id && !input.deliveredAt))).toBe(true);
          await closeAndDeliverAgentInput(f, closePath, () => cap.mockRestore());
        } finally {
          cap.mockRestore();
        }
        await until(() => !(store.getRun(f.w.id)?.agentInputs?.some(input => queuedIds.includes(input.id)) ?? false));
        for (const queuedId of queuedIds) {
          expect(retiredFor(f.w.id, queuedId)).toEqual([expect.objectContaining({ inputId: queuedId, askSeq: f.askSeq, reason: 'stale_question' })]);
        }
        expect(said(f.w.id, 'Stale Conflicting Answer')).toBe(false);
      } finally {
        f.close();
      }
    });
  });
}
