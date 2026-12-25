import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunStore } from '../runs/store.ts';
import { ANSWERED, answeredRecords, afterEveryWrite, CARD_CLOSED, expectAfterEveryWrite, recovered, type Scenario } from './question-settlement-crash.testkit.ts';
import { recordQuestionAnswerBinding } from './run/pending-question-answer.ts';
import { onCardOnly, QUESTION_KINDS, questionRecords, type AskedQuestion } from './run/question-settlement.testkit.ts';

sealTestRunners();

/** A crash while a question is answered. `question-settlement-close-crash.test.ts` has the ways it closes unanswered. */
beforeEach(() => { process.env.HSQ_DRY_RUN = '1'; });
afterEach(() => { vi.restoreAllMocks(); });

const deliver = (store: RunStore, q: AskedQuestion, inputIds: string[]) =>
  store.commitOutcome(q.runId, [{ kind: 'delivered', inputIds, at: new Date().toISOString() }, { kind: 'answered', askSeq: q.askSeq }]);

/** How often `text` reached the agent as a message. A card that a crash left on the card barrier also
 *  reports its outcome when the barrier resolves (`reconcileCardBarrier`), which is not counted. */
const deliveries = (heard: readonly string[], text: string) =>
  heard.filter(message => message.replace(/ submitted by \w+: .*/g, '').includes(text)).length;

/** The kinds that a delivered message or an accepted Continue answers. A question on its card is answered there. */
const IN_TRANSCRIPT = QUESTION_KINDS.filter(kind => !onCardOnly(kind));

/** A card exit is the card, then its event. */
const CARD_EXIT_WRITES = 2;

describe('a crash inside `answered`', { timeout: 60_000 }, () => {
  it.each(IN_TRANSCRIPT.flatMap((kind): Scenario[] => [
    { name: `a message answers a ${kind} question`, kind, settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { answer: 'Use zod' }, () => { deliver(store, q, []); }) },
    { name: `the supervisor's queued answer reaches a ${kind} question`, kind, settle: (store, f, q) =>
      f.settlement.answered(q.runId, q.askSeq, { source: 'parent', closingInputId: q.answerId }, () => { deliver(store, q, [q.answerId]); }) },
  ]))('$name', scenario => expectAfterEveryWrite(scenario, answeredRecords(scenario.kind)));

  /** No queued answer names the question to recovery. Until the close record is saved, a settled card
   *  is all that says it was answered: recovery then converts the ask, which cancels its wait. */
  it.each(IN_TRANSCRIPT.map(kind => ({ kind })))('a message answers a $kind question that has no queued answer', async ({ kind }) => {
    const scenario: Scenario = {
      name: '', kind,
      before: (store, q) => { store.commitAgentInputs(q.runId, []); },
      settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { answer: 'Use zod' }, () => { deliver(store, q, []); }),
    };
    await afterEveryWrite(scenario, ({ store, q }, write) => {
      const converted = store.eventLog.readEvents(q.runId).some(event => event.type === 'human-ask-closed' && event.askSeq === q.askSeq && event.reason === 'converted');
      expect(converted).toBe(kind === 'saved-with-card' && write <= CARD_EXIT_WRITES);
      expect({ afterWrite: write, ...questionRecords(store, q) })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait: converted ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered });
    });
  });

  /** A session that opens delivers the messages saved for it, and the first one answers the question
   *  still open. Its run is running: every session opens after the `start` move. A message that is
   *  not replayed joins the opening prompt instead. */
  it.each((['saved', 'saved-with-card', 'gate'] as const).flatMap(kind => [true, false].map(replayAfterOpen => ({ kind, replayAfterOpen }))))(
    'a saved message (replayed after open: $replayAfterOpen) answers a $kind question and reaches the agent once', async ({ kind, replayAfterOpen }) => {
      const messageId = randomUUID();
      const saved = 'the saved message';
      const scenario: Scenario = {
        name: '', kind,
        before: (store, q) => {
          setRunStatus(store, q.runId, RUN_STATUS.running, { queuedMessages: [{ id: messageId, text: saved, createdAt: new Date().toISOString(), ...(replayAfterOpen ? { replayAfterOpen } : {}) }] });
          store.updateStep(q.runId, 'task', { status: STEP_STATUS.running });
        },
        settle: (store, f, q) => f.settlement.answered(q.runId, q.askSeq, { closingInputId: messageId, answer: saved }, () => {
          store.commitOutcome(q.runId, [{ kind: 'answered', askSeq: q.askSeq }, { kind: 'message-delivered', messageId }]);
        }),
      };
      await afterEveryWrite(scenario, ({ store, q, heard }, write, writes) => {
        expect(writes).toBeGreaterThan(1);
        // The last write is the delivery commit: the message is the agent's, and no recovery sends it again.
        expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(heard, saved) })
          .toEqual({ afterWrite: write, ...answeredRecords(kind), reached: write < writes ? 1 : 0 });
      });
    });
});

describe('the opening turn of an accepted Continue ends', { timeout: 60_000 }, () => {
  /** The known exception to one settlement: the handled opening input and its answer are one commit,
   *  and no saved fact tells a later recovery that this commit closed the question. */
  it('a crash right after its commit leaves the question open, and it is asked again', async () => {
    const opening: Scenario = {
      name: '', kind: 'gate',
      before: (store, q) => { store.commitAgentInputs(q.runId, []); },
      settle: (store, f, q) => {
        store.commitOutcome(q.runId, { kind: 'answered', askSeq: q.askSeq }, { patch: { continuationMessage: undefined } });
        f.settlement.answered(q.runId, q.askSeq, { closingInputId: 'continue-1' });
      },
    };
    const { store, q } = await recovered(opening, 1);
    expect(questionRecords(store, q)).toMatchObject({ ask: 'open', notice: 'unread' });
    expect(store.getRun(q.runId)!.status).toBe(RUN_STATUS.waiting);
    const next = await recovered(opening, 2);
    expect(questionRecords(next.store, next.q)).toEqual(ANSWERED);
  });
});

describe('a crash inside `accepted`', { timeout: 60_000 }, () => {
  it.each(IN_TRANSCRIPT.map(kind => ({ kind })))('a Continue answers a $kind question', async ({ kind }) => {
    const answer = 'the Continue answer';
    const scenario: Scenario = {
      name: '', kind,
      before: (dying, asked) => {
        const id = `continue-${randomUUID()}`;
        setRunStatus(dying, asked.runId, RUN_STATUS.queued, { continuationMessage: { id, text: answer, origin: 'human', createdAt: new Date().toISOString() } });
        recordQuestionAnswerBinding(dying, asked.runId, id, asked.askSeq);
      },
      settle: (_store, f, asked) => f.settlement.accepted(asked.runId, asked.askSeq, { answer }),
    };
    // Recovery withdraws Squawk's own wait; it does not answer it.
    const wait = kind === 'fallback' ? WAIT_PHASE.cancelled : WAIT_PHASE.delivered;
    await afterEveryWrite(scenario, ({ store, q, heard }, write) => {
      expect({ afterWrite: write, ...questionRecords(store, q), reached: deliveries(heard, answer) })
        .toEqual({ afterWrite: write, ...answeredRecords(kind), wait, reached: 1 });
    });
  });
});

describe('a crash while an answer is given on the card', { timeout: 60_000 }, () => {
  it.each((['card', 'native'] as const).map((kind): Scenario => ({
    name: `a ${kind} question`, kind,
    settle: (store, f, q) => { f.questionCards.answerQuestionCard(q.runId, store.getRun(q.runId)!.cards![0]!.id, 'mock:agent-echo use zod', 'parent'); },
  })))('$name', scenario => expectAfterEveryWrite(scenario, { ...CARD_CLOSED, card: 'submitted' }));
});
