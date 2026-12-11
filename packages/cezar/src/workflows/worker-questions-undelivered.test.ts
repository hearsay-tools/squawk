import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { uuidFrom } from '../core/uuid-from.ts';
import { describe, expect, it } from 'vitest';
import { WORKER_FALLBACK_HEADER, WORKER_FALLBACK_QUESTION } from './run.ts';
import { manager, spendWorkerBudget, store, until, worker } from './worker-wait-claude.testkit.ts';
import { hasPendingAsk } from '../runs/run-store.testkit.ts';
import { conversationOf, eventsOf, squawkAnswered, closedAs, noHumanCard, steeringParent, fillInbox, holdQuestionRouting, questionCardOf, seedFoldAsk, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe("worker questions route to the parent (hearsay-tools/cezarion#505)", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

it("answers the worker's question card for the parent when the parent cannot take another message, once", async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    fillInbox(p.id);
    const w = await worker(p.id, 'mock:cezar-ask'); manager.enqueueOwnedRun(w.id);
    await until(() => squawkAnswered(w.id).length === 1);
    const askSeq = eventsOf(w.id, 'ask.requested')[0]!.seq;
    // hearsay-tools/squawk#5226: Squawk's answer submits the question card with the reason; it is
    // the card's outcome on the barrier, not a queued input.
    const notice = `Not delivered to your parent task ${p.id}: the supervisor inbox is full.`;
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(questionCardOf(w.id, askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'auto-clear' });
    expect(squawkAnswered(w.id)).toEqual([expect.objectContaining({ askSeq, answer: expect.stringContaining(notice) })]);
    expect(store.getRun(w.id)?.agentInputs?.some(input => input.purpose === 'undelivered-question') ?? false).toBe(false);
    // The answer carries its automatic-wake charge, so asking again cannot loop past the budget.
    expect(store.getRun(w.id)?.automaticWakes).toBeGreaterThanOrEqual(1);
    // Routing again finds the card answered: no second answer and no second event.
    await manager.recover(p.id);
    expect(squawkAnswered(w.id)).toHaveLength(1);
    expect(eventsOf(w.id, 'worker-question-undelivered')).toEqual([expect.objectContaining({ askSeq })]);
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
    expect(conversationOf(p.id)?.messages.some(m => m.question) ?? false).toBe(false);
    noHumanCard(w.id);
  });

// A worker that stops with Squawk's answer still queued: recovery closes its question and retires
  // the answer, so neither stays behind to refuse a human Continue. A question card's answer is a
  // card submit and never queues (hearsay-tools/squawk#5226): the queued answer exists only for a
  // transcript-fold ask, a runner-native or saved one, seeded here on a worker parked on its timer.
  it("closes a stopped worker's fold question when Squawk's answer is still queued", async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    fillInbox(p.id);
    const w = await worker(p.id, 'mock:cezar-wait'); manager.enqueueOwnedRun(w.id);
    await until(() => store.getRun(w.id)?.status === 'waiting' && eventsOf(w.id, 'turn-end').length > 0);
    const askSeq = seedFoldAsk(w.id);
    expect(hasPendingAsk(store, w.id)).toBe(true);
    const answer = uuidFrom(`undelivered-question:${w.id}:${askSeq}`);
    // A crash checkpoint after Squawk queued its answer, before it reached the provider.
    store.commitOutcome(w.id, { kind: 'charged', automaticWakes: 1 }, { enqueue: [{
      id: answer, source: 'lifecycle', purpose: 'undelivered-question', parentRunId: w.id,
      text: 'Choice: parent conversation at capacity', createdAt: new Date().toISOString(),
    }] });
    expect(store.getRun(w.id)?.agentInputs?.some(input => input.id === answer)).toBe(true);
    manager.cancel(w.id);
    await until(() => store.getRun(w.id)?.status === 'cancelled' && !manager.isActive(w.id));
    await manager.recover(p.id);
    expect(closedAs(w.id)).toContain('worker-stopped');
    expect(hasPendingAsk(store, w.id)).toBe(false);
    expect(store.getRun(w.id)?.agentInputs?.some(input => input.id === answer && !input.deliveredAt) ?? false).toBe(false);
  });

it('closes the question without an answer when the worker spent its automatic-wake budget', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    fillInbox(p.id);
    const w = await worker(p.id, 'mock:cezar-ask'); spendWorkerBudget(w.id); manager.enqueueOwnedRun(w.id);
    await until(() => closedAs(w.id).length === 1);
    expect(closedAs(w.id)).toEqual(['undeliverable']);
    expect(squawkAnswered(w.id)).toEqual([]);
    expect(store.getRun(w.id)?.agentInputs?.some(input => input.purpose === 'undelivered-question') ?? false).toBe(false);
    noHumanCard(w.id);
  });

// The guard for a question no request can carry: every writer validates the ask today, so the
  // card is seeded here, before its first route, to pin that the guard answers the worker and never
  // asks a human. The question is a card (hearsay-tools/squawk#5226): Squawk's answer submits it.
  it('answers the worker when its question card is not a valid request', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id, 'mock:cezar-ask');
    const release = holdQuestionRouting(w.id);
    manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'ask.requested').length === 1 && store.getRun(w.id)?.status === 'waiting');
    const askSeq = eventsOf(w.id, 'ask.requested')[0]!.seq;
    const card = questionCardOf(w.id, askSeq)!;
    store.updateRun(w.id, { cards: store.getRun(w.id)!.cards!.map(entry => entry.id === card.id ? { ...entry, payload: { ...entry.payload, questions: [{ header: 'Choice' }] } } : entry) });
    release();
    await manager.recover(p.id);
    expect(eventsOf(w.id, 'worker-question-undelivered')).toEqual([expect.objectContaining({ askSeq, reason: 'the question is not a valid request' })]);
    await until(() => squawkAnswered(w.id).length === 1);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(questionCardOf(w.id, askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'auto-clear' });
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
    noHumanCard(w.id);
  });

// hearsay-tools/cezarion#1301: a worker's second turn end with no wait or done asks its parent. A
  // parent that cannot take Squawk's own question closes it, with no answer that would wake the worker
  // again, and the worker parks (hearsay-tools/cezarion#2410).
  it("closes Squawk's idle question when the parent cannot take it, and the worker parks", async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    fillInbox(p.id);
    const w = await worker(p.id); manager.enqueueOwnedRun(w.id);
    await until(() => closedAs(w.id).length === 1 && store.getRun(w.id)?.status === 'waiting');
    const ask = eventsOf(w.id, 'ask.requested');
    expect(ask).toEqual([expect.objectContaining({ questions: [{ header: WORKER_FALLBACK_HEADER, question: WORKER_FALLBACK_QUESTION(w.id) }] })]);
    expect(eventsOf(w.id, 'human-ask-closed')).toEqual([expect.objectContaining({ askSeq: ask[0]!.seq, reason: 'undeliverable' })]);
    expect(squawkAnswered(w.id)).toEqual([]);
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
    expect(conversationOf(p.id)?.messages.some(m => m.question) ?? false).toBe(false);
    noHumanCard(w.id);
  });

it('a budget-spent worker plain-parks without routing', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === 'waiting');
    const w = await worker(p.id); spendWorkerBudget(w.id); manager.enqueueOwnedRun(w.id);
    await until(() => eventsOf(w.id, 'turn-end').length > 0 && store.getRun(w.id)?.status === 'waiting');
    expect(eventsOf(w.id, 'ask.requested')).toEqual([]);
    expect(eventsOf(w.id, 'supervisor-question-notified')).toEqual([]);
    expect(conversationOf(p.id)?.messages ?? []).toEqual([]);
    expect(store.getRun(w.id)?.waits ?? []).toEqual([]);
  });
});
