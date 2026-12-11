import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { questionAnswerInputId } from './run/worker-questions.ts';
import { askClosedEvent, recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { eventCheckpoint, restart, store, until } from './worker-wait-claude.testkit.ts';
import { eventsOf, queueLegacyReply, routedAskPair, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';
import { describeStaleAnswerMatrix, saidCount } from './supervised-questions-e5-stale-matrix.testkit.ts';

sealTestRunners();

/** Stale queued answers end to end through `RunManager` (hearsay-tools/squawk#4779), part 1: the
 *  answer and finish closes, and the winning answer's replay after a restart before its read. */
describe('E5 S5 stale queued question answers: answer and finish closes (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  describeStaleAnswerMatrix(['operator-answer', 'supervisor-answer', 'finish']);

  // An answer to a `squawk_ask` question card submits the card and is never an agent input
  // (hearsay-tools/squawk#5226); a transcript-fold ask, here a pre-E5 routed one, still takes one.
  describe('restart before the agent reads the answer that closed the ask (hearsay-tools/squawk#4779)', () => {
    const AGENT = agentInputSchema.shape.source.enum.agent;
    const retiredFor = (runId: string, inputId: string) => eventsOf(runId, 'question-answer-retired').filter(event => event.inputId === inputId);

    it('replays the winning answer exactly once and retires the losing reply', async () => {
      const f = await routedAskPair();
      f.close();
      // The state a live `hsq worker answer` delivery leaves when the session dies before the read:
      // the winner delivered and awaiting its read, the ask closed with it as the closing input,
      // and a losing legacy reply still queued for the same ask.
      const winnerId = questionAnswerInputId(f.w.id, f.askSeq);
      const loserId = randomUUID();
      recordQuestionAnswerBinding(store, f.w.id, winnerId, f.askSeq);
      store.commitAgentInputs(f.w.id, [...(store.getRun(f.w.id)?.agentInputs ?? []),
        { id: winnerId, source: AGENT, parentRunId: f.p.id, text: 'mock:agent-echo Winning Answer', createdAt: new Date().toISOString() }]);
      queueLegacyReply(f.w.id, f.p.id, f.askSeq, 'mock:agent-echo Losing Reply', false, loserId);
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
      const f = await routedAskPair();
      f.close();
      // A pre-E5 `message reply` delivered and unread, its ask closed by a receipt with no record.
      const winnerId = randomUUID();
      queueLegacyReply(f.w.id, f.p.id, f.askSeq, 'mock:agent-echo Winning Answer', false, winnerId);
      store.commitOutcome(f.w.id, { kind: 'delivered', inputIds: [winnerId], at: new Date().toISOString(), awaitingRead: true });
      store.eventLog.appendEvent(f.w.id, { type: 'human-input-delivered', askSeq: f.askSeq, source: 'parent' });
      await restart(false, undefined, eventCheckpoint());
      await until(() => said(f.w.id, 'Winning Answer') && store.getRun(f.w.id)?.status === 'waiting');
      expect(saidCount(f.w.id, 'Winning Answer')).toBe(1);
      expect(retiredFor(f.w.id, winnerId)).toEqual([]);
    });
  });
});
