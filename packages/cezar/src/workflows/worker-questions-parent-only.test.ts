import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { describe, expect, it } from 'vitest';
import { eventCheckpoint, manager, restart, store, toolGenerationOf, until } from './worker-wait-claude.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { eventsOf, askedPair, questionCardOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe('operator direct answer and supervisor done gate (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  // hearsay-tools/squawk#5226: the worker's question is a card. The operator answers it directly
  // (`task_send --ask N`), which submits the card; a plain `sendMessage` never answers a card.
  it('allows an operator to answer a live supervised question card directly and retires the unread supervisor notice', async () => {
    const f = await askedPair();
    try {
      expect(manager.answerPendingQuestion(f.w.id, { askSeq: f.askSeq, text: 'mock:agent-echo human answer', source: 'user' })).toMatchObject({ ok: true, askSeq: f.askSeq });
      await until(() => eventsOf(f.w.id, 'human-input-delivered').length === 1);
      expect(eventsOf(f.w.id, 'human-input-delivered')[0]).toMatchObject({ askSeq: f.askSeq, source: 'human', answer: 'mock:agent-echo human answer' });
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'operator' });
      await until(() => said(f.w.id, 'human answer'));
      const notice = store.getRun(f.p.id)?.agentInputs?.find(input => input.id === f.questionId);
      expect(!notice || !!notice.consumedAt || !notice.awaitingRead).toBe(true);
    } finally { f.close(); }
  });

  it("allows a human answer to a sessionless supervised question card after restart", async () => {
    const f = await askedPair();
    f.close();
    await restart(false, undefined, eventCheckpoint());
    await until(() => ['running', 'waiting'].includes(store.getRun(f.p.id)?.status ?? '') && store.getRun(f.w.id)?.status === 'waiting');
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(questionCardOf(f.w.id, f.askSeq)?.phase).toBe('open');
    expect(manager.answerPendingQuestion(f.w.id, { askSeq: f.askSeq, text: 'mock:agent-echo human answer', source: 'user' })).toMatchObject({ ok: true, askSeq: f.askSeq });
    await until(() => eventsOf(f.w.id, 'human-input-delivered').length === 1);
    await until(() => said(f.w.id, 'human answer'));
  });

  it('refuses squawk_done on an unanswered supervised question with the worker answer command, never a wait on that worker', async () => {
    const f = await askedPair();
    try {
      await until(() => !!store.getRun(f.p.id)?.agentInputs?.find(input => input.id === f.questionId)?.deliveredAt && store.getRun(f.p.id)?.status === 'waiting');
      const answer = await manager.squawkToolHandlers(f.p.id, toolGenerationOf(f.p.id)).finishTurn({}, new AbortController().signal);
      expect(answer).toMatchObject({ ok: false, code: 'worker_questions', workers: [{ worker_id: f.w.id, reason: 'question' }] });
      expect(answer.ok === false && answer.message).toContain(`hsq worker answer ${f.w.id} --ask ${f.askSeq} '<answer>'`);
      expect(store.getRun(f.p.id)?.status).toBe(RUN_STATUS.waiting);
      expect(store.getRun(f.p.id)?.waits?.filter(wait => wait.kind === 'task' || wait.kind === 'request') ?? []).toEqual([]);
      expect(manager.finishBlockedReason(f.p.id)).toContain(f.w.id);
    } finally { f.close(); }
  });
});
