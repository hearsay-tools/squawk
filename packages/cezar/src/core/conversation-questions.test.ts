import '../features/conversations/boot.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { expect, it } from 'vitest';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { questionAnswerInputId, questionNoticeId } from '../workflows/run/worker-questions.ts';
import { waitFor } from './harness-parity.testkit.ts';
import { withOwnedInputRun } from './worker-parity.testkit.ts';

// E5 S5 on every real runner wire: the supervised task's ask (native or squawk_ask) sends a
// `source: 'lifecycle'` inbox notice to its supervisor with no conversation ledger write,
// and the supervisor's answer through `answerPendingQuestion` answers it: a native ask through the
// answer seam, a squawk_ask by submitting its question card.
for (const backend of BUILT_IN_RUNNER_IDS) {
  it(`${backend} worker question notifies the supervisor and answerPendingQuestion answers it`, async () => {
    await withOwnedInputRun(backend, 'ask', async ({ runId, parentRunId, store, manager }) => {
      manager.enqueueOwnedRun(runId);
      await waitFor(() => store.eventLog.readEvents(runId).some(event => event.type === 'supervisor-question-notified'));
      const ask = store.eventLog.readEvents(runId).find(event => event.type === 'ask.requested')!;
      const notified = store.eventLog.readEvents(runId).find(event => event.type === 'supervisor-question-notified')!;
      const noticeId = questionNoticeId(runId, ask.seq);
      expect(notified).toMatchObject({ askSeq: ask.seq, supervisorRunId: parentRunId, noticeId });
      const parentDelegation = store.getRun(parentRunId)!.delegation!;
      const ledgerMessages = parentDelegation.role === 'root' ? parentDelegation.conversation?.messages ?? [] : [];
      expect(ledgerMessages).toEqual([]);
      expect(store.getRun(parentRunId)?.agentInputs?.some(input => input.id === noticeId && input.source === 'lifecycle' && !input.conversation)).toBe(true);
      await waitFor(() => store.getRun(runId)?.status === 'waiting');

      const result = manager.answerPendingQuestion(runId, { text: 'Vitest', source: 'parent', askSeq: ask.seq });
      expect(result).toMatchObject({ ok: true, askSeq: ask.seq });
      const answerId = questionAnswerInputId(runId, ask.seq);

      await waitFor(() => store.eventLog.readEvents(runId).some(event => event.type === 'human-input-delivered'));
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'human-input-delivered')).toEqual([expect.objectContaining({ askSeq: ask.seq, source: 'parent' })]);
      // A squawk_ask question is a card (hearsay-tools/squawk#5226): the answer submits it and its
      // barrier wakes the worker. A native ask keeps its queued answer input.
      if (typeof ask.cardId === 'string') {
        expect(store.getRun(runId)?.cards?.find(card => card.id === ask.cardId)).toMatchObject({ resolvedBy: 'parent', outcomeSummary: 'Vitest' });
        await waitFor(() => !!store.getRun(runId)?.lastWaits?.some(wait => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.delivered));
      } else {
        await waitFor(() => !!store.getRun(runId)?.agentInputs?.find(entry => entry.id === answerId)?.deliveredAt);
      }
      // The supervisor's answer is never recorded as a human message.
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'user-message')).toEqual([]);
      // Unread supervisor notice was retired on answer.
      expect(store.getRun(parentRunId)?.agentInputs?.some(input => input.id === noticeId) ?? false).toBe(false);
      await waitFor(() => store.getRun(runId)?.status === 'waiting');
    });
  }, 60_000);
}
