import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { uuidFrom } from '../core/uuid-from.ts';
import { questionAnswerInputId } from './run/worker-questions.ts';
import { askClosedEvent, recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { eventCheckpoint, restart, store, until } from './worker-wait-claude.testkit.ts';
import { askedPair, eventsOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';
import { describeStaleAnswerMatrix, saidCount } from './supervised-questions-e5-stale-matrix.testkit.ts';

sealTestRunners();

/** Stale queued answers end to end through `RunManager` (hearsay-tools/squawk#4779), part 1: the
 *  answer and finish closes, and the winning answer's replay after a restart before its read. */
describe('E5 S5 stale queued question answers: answers and finish (hearsay-tools/squawk#4779)', { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  describeStaleAnswerMatrix(['operator-answer', 'supervisor-answer', 'finish', 'supersession']);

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
});
