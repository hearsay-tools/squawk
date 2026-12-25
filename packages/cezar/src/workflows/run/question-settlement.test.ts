import '../../core-registries.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { supervisorCardSchema } from '@open-mercato/cezar-contract/cards';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { RunStore } from '../../runs/store.ts';
import { openCardBarrierWait } from './card-barrier.ts';
import { askClosedEvent } from './pending-question-answer.ts';
import { askQuestion, onCardOnly, QUESTION_KINDS, questionRecords, settlementOver, type AskedQuestion, type QuestionKind, type QuestionRecords, type SettlementFixture } from './question-settlement.testkit.ts';

/** One table for the settlement of a question (hearsay-tools/squawk#5876): each verb on each kind of
 *  question, and what every record it left says afterwards. */
let dir: string;
let store: RunStore;
let f: SettlementFixture;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cez-question-settlement-'));
  store = RunStore.open(join(dir, '.ai/squawk'), { keepLive: true });
  f = settlementOver(store, join(dir, '.ai/squawk'));
});
afterEach(() => { vi.restoreAllMocks(); store.close(); rmSync(dir, { recursive: true, force: true }); });

const hasCard = (kind: QuestionKind) => onCardOnly(kind) || kind === 'saved-with-card';
const pendingFlag = (q: AskedQuestion) => f.active.get(q.runId)!.boundary.pendingHumanAsk;

/** Before any verb: every record a question of `kind` can have is there. */
const asked = (kind: QuestionKind): QuestionRecords => ({
  ask: onCardOnly(kind) ? 'card' : 'open', card: hasCard(kind) ? 'open' : undefined, wait: onCardOnly(kind) ? undefined : WAIT_PHASE.open,
  notice: 'unread', answers: onCardOnly(kind) ? [] : ['answer', 'other'],
});

describe.each(QUESTION_KINDS.map(kind => ({ kind })))('a $kind question', ({ kind }) => {
  let q: AskedQuestion;
  beforeEach(() => { q = askQuestion(store, f, kind); expect(questionRecords(store, q)).toEqual(asked(kind)); });

  it('answered: every record is settled, and only the answer that closed it stays queued', () => {
    f.settlement.answered(q.runId, q.askSeq, { source: 'parent', closingInputId: q.answerId }, () => {
      store.commitOutcome(q.runId, { kind: 'answered', askSeq: q.askSeq });
    });
    expect(questionRecords(store, q)).toEqual({
      ask: onCardOnly(kind) ? 'card' : 'closed', card: hasCard(kind) ? 'submitted' : undefined, wait: onCardOnly(kind) ? undefined : WAIT_PHASE.delivered,
      notice: 'gone', answers: onCardOnly(kind) ? [] : ['answer'],
    });
    expect(pendingFlag(q)).toBe(onCardOnly(kind));
  });

  it('accepted: the card and the notice are settled, and the ask waits for its answer', () => {
    f.settlement.accepted(q.runId, q.askSeq, { source: 'human', answer: 'Use zod' });
    expect(questionRecords(store, q)).toEqual({ ...asked(kind), card: hasCard(kind) ? 'submitted' : undefined, notice: 'gone' });
    if (hasCard(kind)) expect(store.getRun(q.runId)!.cards![0]).toMatchObject({ outcomeSummary: 'Use zod', resolvedBy: 'operator' });
    expect(pendingFlag(q)).toBe(true);
  });

  it('accepted without the answer: only the notice goes', () => {
    f.settlement.accepted(q.runId, q.askSeq);
    expect(questionRecords(store, q)).toEqual({ ...asked(kind), notice: 'gone' });
  });

  it.each([
    { reason: 'finish', resolvedBy: 'operator' }, { reason: 'superseded', resolvedBy: 'auto-clear' }, { reason: 'parent-stopped', resolvedBy: 'stop' },
    { reason: 'worker-stopped', resolvedBy: 'stop' }, { reason: 'undeliverable', resolvedBy: 'auto-clear' }, { reason: 'step-timeout', resolvedBy: 'auto-clear' },
  ] as const)('closed as $reason: no record is left open', ({ reason, resolvedBy }) => {
    expect(f.settlement.closed(q.runId, q.askSeq, reason, 'the inbox is full')).toBe(true);
    expect(questionRecords(store, q)).toEqual({
      ask: onCardOnly(kind) ? 'card' : 'closed', card: hasCard(kind) ? 'cleared' : undefined, wait: onCardOnly(kind) ? undefined : WAIT_PHASE.cancelled, notice: 'gone', answers: [],
    });
    const events = store.eventLog.readEvents(q.runId);
    expect(events.filter(event => event.type === 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq: q.askSeq, reason })]);
    expect(events.filter(event => event.message === 'Question not delivered to the parent: the inbox is full.')).toHaveLength(1);
    if (hasCard(kind)) expect(store.getRun(q.runId)!.cards![0]).toMatchObject({ resolvedBy });
    expect(pendingFlag(q)).toBe(onCardOnly(kind));
    expect(f.settlement.closed(q.runId, q.askSeq, reason)).toBe(false);
  });
});

describe('a question that lives on its card', () => {
  it.each(['card', 'native'] as const)('withdrawn: a %s question closes with no close event', kind => {
    const q = askQuestion(store, f, kind);
    expect(f.settlement.closed(q.runId, q.askSeq, 'withdrawn')).toBe(true);
    expect(questionRecords(store, q)).toMatchObject({ card: 'cleared', notice: 'gone' });
    expect(store.eventLog.readEvents(q.runId).filter(event => event.type === 'human-ask-closed')).toEqual([]);
  });

  it.each([{ reason: 'replaced', closes: true }, { reason: 'worker-stopped', closes: false }] as const)('$reason while its answer is being submitted: closed $closes', ({ reason, closes }) => {
    const q = askQuestion(store, f, 'native');
    store.updateRun(q.runId, { cards: store.getRun(q.runId)!.cards!.map(card => ({ ...card, phase: 'submitting' as const })) });
    expect(f.settlement.closed(q.runId, q.askSeq, reason)).toBe(closes);
    expect(questionRecords(store, q)).toMatchObject({ card: closes ? 'cleared' : 'submitting', notice: closes ? 'gone' : 'unread' });
  });
});

describe('a saved ask whose card is the last one on the card barrier', () => {
  /** The wake can start work in the same call, and that work reads the ask and the answers queued to it. */
  it.each([
    { verb: 'answered', settle: (q: AskedQuestion) => { f.settlement.answered(q.runId, q.askSeq, { source: 'parent', closingInputId: q.answerId }); }, answers: ['answer'] },
    { verb: 'closed', settle: (q: AskedQuestion) => { f.settlement.closed(q.runId, q.askSeq, 'worker-stopped'); }, answers: [] },
  ])('$verb: the wake finds the ask closed', ({ settle, answers }) => {
    const q = askQuestion(store, f, 'saved-with-card');
    const outcome = { cardId: randomUUID(), kind: 'question' as const, title: 'Earlier card', resolvedAt: new Date().toISOString(), resolvedBy: 'operator' as const, outcomeSummary: 'Done' };
    store.commitWait(q.runId, { ...openCardBarrierWait(store.getRun(q.runId))!, outcomes: [outcome] });
    const found: Array<Pick<QuestionRecords, 'ask' | 'answers'>> = [];
    f.wake.queued = runId => { expect(runId).toBe(q.runId); const { ask, answers: queued } = questionRecords(store, q); found.push({ ask, answers: queued }); };
    settle(q);
    expect(found).toEqual([{ ask: 'closed', answers }]);
  });
});

describe('a refused write', () => {
  it('of the wait leaves the question open for the next sweep', () => {
    const q = askQuestion(store, f, 'saved');
    vi.spyOn(store, 'commitOutcome').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(f.settlement.closed(q.runId, q.askSeq, 'worker-stopped')).toBe(false);
    expect(questionRecords(store, q)).toEqual({ ...asked('saved'), notice: 'gone' });
    expect(f.settlement.closed(q.runId, q.askSeq, 'worker-stopped')).toBe(true);
    expect(questionRecords(store, q)).toMatchObject({ ask: 'closed', wait: WAIT_PHASE.cancelled });
  });

  it.each([{ reason: 'superseded', closes: false }, { reason: 'worker-stopped', closes: true }] as const)('of the notice: $reason closes $closes', ({ reason, closes }) => {
    const q = askQuestion(store, f, 'fallback');
    vi.spyOn(store, 'commitAgentInputs').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(f.settlement.closed(q.runId, q.askSeq, reason)).toBe(closes);
    expect(questionRecords(store, q)).toMatchObject({ ask: closes ? 'closed' : 'open', wait: closes ? WAIT_PHASE.cancelled : WAIT_PHASE.open, notice: 'unread' });
  });
});

describe('recovery of a wait whose question was answered', () => {
  const closeOnly = (q: AskedQuestion, closingInputId?: string) =>
    store.eventLog.appendEvent(q.runId, askClosedEvent({ type: 'human-input-delivered', askSeq: q.askSeq, closingInputId }));

  it('settles the wait, and a refused write leaves it for the next recovery', () => {
    const q = askQuestion(store, f, 'gate');
    expect(f.humanWaits.settleAnsweredQuestionWaits(q.runId)).toBe(false);
    store.commitAgentInputs(q.runId, []);
    closeOnly(q);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(store, 'commitOutcome').mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(f.humanWaits.settleAnsweredQuestionWaits(q.runId)).toBe(false);
    expect(questionRecords(store, q).wait).toBe(WAIT_PHASE.open);
    expect(f.humanWaits.settleAnsweredQuestionWaits(q.runId)).toBe(true);
    expect(questionRecords(store, q).wait).toBe(WAIT_PHASE.delivered);
  });

  it('keeps the wait while the answer is still queued to the waiting run', () => {
    const q = askQuestion(store, f, 'saved');
    closeOnly(q, q.answerId);
    expect(f.humanWaits.settleAnsweredQuestionWaits(q.runId)).toBe(false);
    store.commitOutcome(q.runId, { kind: 'delivered', inputIds: [q.answerId, q.otherAnswerId], at: new Date().toISOString() });
    expect(f.humanWaits.settleAnsweredQuestionWaits(q.runId)).toBe(true);
  });
});

describe('the callers that close a question', () => {
  const closedRecords = { ask: 'closed', wait: WAIT_PHASE.cancelled, notice: 'gone', answers: [] };

  it('Finish settles a saved ask with its card, and a card that has no ask', () => {
    const q = askQuestion(store, f, 'saved-with-card');
    const plain = supervisorCardSchema.parse({ ...store.getRun(q.runId)!.cards![0]!, id: randomUUID(), key: 'plain', payload: { questions: [{ header: 'Go', question: 'Go on?' }] } });
    store.updateRun(q.runId, { cards: [...store.getRun(q.runId)!.cards!, plain] });
    f.questionCards.closeCardsOnFinish(q.runId);
    expect(questionRecords(store, q)).toEqual({ ...closedRecords, card: 'cleared' });
    expect(store.getRun(q.runId)!.cards!.map(card => card.phase)).toEqual(['cleared', 'cleared']);
  });

  it('a stopped supervisor settles a saved ask whose card was answered already', () => {
    const q = askQuestion(store, f, 'saved-with-card');
    store.updateRun(q.runId, { cards: store.getRun(q.runId)!.cards!.map(card => ({ ...card, phase: 'submitted' as const })) });
    f.workerQuestions.closeRoutedQuestions(q.parentId);
    expect(questionRecords(store, q)).toEqual({ ...closedRecords, card: 'submitted' });
  });

  it('only the fallback question is superseded', () => {
    const fallback = askQuestion(store, f, 'fallback');
    const saved = askQuestion(store, f, 'saved');
    expect(f.workerQuestions.supersedeWorkerFallback(fallback.runId)).toBe(true);
    expect(f.workerQuestions.supersedeWorkerFallback(saved.runId)).toBe(false);
    expect(questionRecords(store, fallback)).toEqual({ ...closedRecords, card: undefined });
    expect(questionRecords(store, saved)).toEqual(asked('saved'));
  });
});
