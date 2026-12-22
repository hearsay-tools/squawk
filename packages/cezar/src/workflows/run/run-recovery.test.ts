import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import '../../core/created-runners.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { idleClose, observeIdleClose } from '../worker-wait-readiness.testkit.ts';
import { setupMonitoringFixture } from '../run-fixture.testkit.ts';
import { createFixtureManager } from '../fixture-manager.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { CardWaitEntry, HumanWaitEntry } from '@open-mercato/cezar-contract';
import { makeCardWait, makeTimerWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { askOf, pinnedAskOf } from '@open-mercato/cezar-contract/pending-ask';
import { asksQuestion, questionWaits } from '@open-mercato/cezar-contract/waiting-on';
import { seedWaits } from '../../runs/run-store.testkit.ts';
import { PROSE_HUMAN_GATE } from '../../runs/transcript-facts.ts';
import type { RunOutcome } from '../../runs/outcome-commit.ts';
import { buildQuestionCard } from './question-cards.ts';
import { convertedQuestionCardId } from './saved-ask-conversion.ts';

sealTestRunners(claudeRunner);
// real-clock: the legacy wait's `registeredAt` is a stored stamp; no assertion compares it with today.

// hearsay-tools/squawk#5226 (spec §7): a run saved with an open ask, a transcript ask with no
// close or an agent human wait, converts once on restart into an open question card on the card
// barrier. A prose gate without questions keeps its cardless human wait (hearsay-tools/squawk#4798).
describe('restart recovery converts a saved ask into a question card', () => {
  const fixture = setupMonitoringFixture();
  const { SINGLE_STEP, waitFor } = fixture;
  const questions = [{ header: 'Choice', question: 'Which implementation?', options: [{ label: 'First' }, { label: 'Second' }] }];
  const context = '## Findings\n\nTwo ways work.';
  const humanOpen = (id: string) => fixture.store.getRun(id)?.waits?.filter((wait): wait is HumanWaitEntry => wait.kind === WAIT_KIND.human && wait.phase === WAIT_PHASE.open) ?? [];
  const asks = (id: string) => fixture.store.eventLog.readEvents(id).filter(event => event.type === 'ask.requested');
  const questionCards = (id: string) => (fixture.store.getRun(id)?.cards ?? []).filter(card => card.kind === 'question');
  const barrier = (id: string) => fixture.store.getRun(id)?.waits?.find((wait): wait is CardWaitEntry => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.open);

  /** A waiting run whose session closed, with no wait left: the record an older Squawk saved. */
  async function closedWaitingRun(task = 'plain markerless turn') {
    const clock = observeIdleClose(fixture.store);
    const record = fixture.manager.startRun(SINGLE_STEP, { task, worktree: false });
    fixture.currentId = record.id;
    await waitFor(record.id, candidate => candidate?.status === 'waiting');
    await idleClose(clock, record.id, fixture.manager, fixture.store, predicate => waitFor(record.id, predicate));
    fixture.manager.dispose();
    seedWaits(fixture.store, record.id, { waits: undefined });
    return record;
  }

  async function restart(): Promise<void> {
    fixture.manager.dispose();
    fixture.manager = createFixtureManager(fixture.store, fixture.repoRoot);
    await fixture.manager.recover();
  }

  function expectConverted(runId: string, askSeq: number) {
    const [card] = questionCards(runId);
    expect(questionCards(runId)).toHaveLength(1);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(card).toMatchObject({ phase: 'open', blocking: true, context, payload: { questions, askSeq } });
    expect(card!.payload).not.toHaveProperty('native');
    expect(barrier(runId)?.cardIds).toEqual([card!.id]);
    expect(humanOpen(runId)).toEqual([]);
    expect(asksQuestion(fixture.store.getRun(runId)!)).toBe(true);
    expect(fixture.store.eventLog.readEvents(runId).filter(event => event.type === 'human-ask-closed'))
      .toEqual([expect.objectContaining({ askSeq, reason: 'converted' })]);
    return card!;
  }

  /** The one card an unshown saved wait converted into, on the barrier, pinning the one ask the
   *  conversion appended; the wait closed. */
  function expectUnshownConverted(runId: string, waitId: string) {
    expect(asks(runId)).toHaveLength(1);
    const appended = askOf(asks(runId)[0]!)!;
    const [card] = questionCards(runId);
    expect(questionCards(runId)).toHaveLength(1);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(card).toMatchObject({ phase: 'open', blocking: true, context, payload: { questions, askSeq: appended.seq, askRequestId: appended.requestId } });
    expect(barrier(runId)?.cardIds).toEqual([card!.id]);
    expect(humanOpen(runId)).toEqual([]);
    expect(fixture.store.getRun(runId)?.lastWaits).toEqual(expect.arrayContaining([expect.objectContaining({ id: waitId, phase: WAIT_PHASE.cancelled })]));
    return card!;
  }

  it('an unanswered transcript ask becomes one open question card, once', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'adopted-question', context, questions });
    await restart();
    expectConverted(record.id, ask.seq);
    // A second pass converts nothing again and changes nothing.
    const first = fixture.store.getRun(record.id)!;
    await restart();
    expect(fixture.store.getRun(record.id)!.cards).toEqual(first.cards);
    expect(fixture.store.getRun(record.id)!.waits).toEqual(first.waits);
    expect(asks(record.id)).toHaveLength(1);
  }, 30_000);

  it('a saved squawk_ask wait becomes the card of its ask and the wait closes', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'saved-question', context, questions });
    const saved = { id: '00000000-0000-4000-8000-0000000000ae', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', askSeq: ask.seq, questions, context };
    seedWaits(fixture.store, record.id, { waits: [saved] });
    await restart();
    expectConverted(record.id, ask.seq);
    expect(fixture.store.getRun(record.id)?.lastWaits).toEqual(expect.arrayContaining([expect.objectContaining({ id: saved.id, phase: WAIT_PHASE.cancelled })]));
    expect(asks(record.id)).toHaveLength(1);
  }, 30_000);

  it('a legacy pending-ask wait closes into the unanswered ask\'s card', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'legacy-question', context, questions });
    const legacy = { id: '00000000-0000-4000-8000-0000000000ad', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'],
      registeredAt: '2026-10-21T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'legacy' };
    seedWaits(fixture.store, record.id, { waits: [legacy] });
    await restart();
    expectConverted(record.id, ask.seq);
    expect(fixture.store.getRun(record.id)?.lastWaits).toEqual(expect.arrayContaining([expect.objectContaining({ id: legacy.id, phase: WAIT_PHASE.cancelled })]));
  }, 30_000);

  // A saved squawk_ask wait in a full wait list gives its slot to the card barrier: the converted
  // card joins a barrier, and its answer wakes the run.
  it('a saved squawk_ask wait in a full wait list converts onto a barrier, and its answer wakes the run', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'full-list-question', context, questions });
    const saved = { id: '00000000-0000-4000-8000-0000000000af', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', askSeq: ask.seq, questions, context };
    const timers = Array.from({ length: WAIT_LIMIT - 1 }, (_, n) => makeTimerWait({ note: `timer ${n}`, deadline: '2099-01-01T00:00:00.000Z', seconds: 7200 }));
    seedWaits(fixture.store, record.id, { waits: [saved, ...timers] });
    await restart();
    const card = expectConverted(record.id, ask.seq);
    expect(card.waitId).toBe(barrier(record.id)!.id);
    expect(fixture.manager.answerPendingQuestion(record.id, { text: 'First', source: 'user', askSeq: ask.seq }))
      .toMatchObject({ ok: true, askSeq: ask.seq });
    await waitFor(record.id, candidate => !!candidate?.lastWaits?.some(wait => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.delivered));
    expect(fixture.store.getRun(record.id)?.agentInputs?.some(input => input.text.includes('First'))).toBe(true);
  }, 30_000);

  // A crash between showing a saved wait's question and recording its askSeq leaves the wait unbound
  // beside the transcript's open ask: both are one question, so one card.
  it('an unbound saved wait whose question the transcript shows converts into that ask\'s one card', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'interrupted-question', context, questions });
    const unbound = { id: '00000000-0000-4000-8000-0000000000b0', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', questions, context };
    seedWaits(fixture.store, record.id, { waits: [unbound] });
    await restart();
    expectConverted(record.id, ask.seq);
    expect(asks(record.id)).toHaveLength(1);
    expect(fixture.store.getRun(record.id)?.lastWaits).toEqual(expect.arrayContaining([expect.objectContaining({ id: unbound.id, phase: WAIT_PHASE.cancelled })]));
  }, 30_000);

  // The cockpit pins a question card's ask by its `askRequestId` (`pinnedAskOf`, review B8 on
  // hearsay-tools/squawk#5246): a converted card records the requestId of the ask it shows.
  it('a saved squawk_ask wait the transcript never showed converts into a card that pins its new ask', async () => {
    const record = await closedWaitingRun();
    const unshown = { id: '00000000-0000-4000-8000-0000000000b1', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', questions, context };
    seedWaits(fixture.store, record.id, { waits: [unshown] });
    await restart();
    expect(asks(record.id)).toHaveLength(1);
    const appended = askOf(asks(record.id)[0]!)!;
    expect(questionCards(record.id)[0]?.payload).toMatchObject({ questions, askSeq: appended.seq, askRequestId: appended.requestId });
    expect(pinnedAskOf(fixture.store.getRun(record.id), fixture.store.eventLog.readEvents(record.id)))
      .toMatchObject({ seq: appended.seq, requestId: appended.requestId, questions, context });
  }, 30_000);

  // The card is saved before the saved wait closes: a failed card checkpoint leaves the wait open,
  // and the next restart converts it into one card that reuses the ask the first pass appended.
  it('a saved squawk_ask wait the transcript never showed survives a failed card checkpoint', async () => {
    const record = await closedWaitingRun();
    const unshown = { id: '00000000-0000-4000-8000-0000000000b3', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', questions, context };
    seedWaits(fixture.store, record.id, { waits: [unshown] });
    const write = fixture.store.updateRun.bind(fixture.store);
    const failing = vi.spyOn(fixture.store, 'updateRun').mockImplementation((id, patch) => {
      if (patch.cards?.some(card => card.kind === 'question')) throw new Error('card checkpoint failed');
      return write(id, patch);
    });
    await expect(restart()).rejects.toThrow('card checkpoint failed');
    failing.mockRestore();
    expect(humanOpen(record.id)).toEqual([expect.objectContaining({ id: unshown.id })]);
    await restart();
    expectUnshownConverted(record.id, unshown.id);
  }, 30_000);

  // In a full wait list the barrier takes the saved wait's slot in the commit that cancels it: a
  // failed commit leaves the wait open, which that restart shows as before, and the next restart
  // converts it into the same one card and closes the ask it showed.
  it('a saved squawk_ask wait in a full wait list survives a failed cancel and converts on the next restart', async () => {
    const record = await closedWaitingRun();
    const unshown = { id: '00000000-0000-4000-8000-0000000000b4', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', questions, context };
    const timers = Array.from({ length: WAIT_LIMIT - 1 }, (_, n) => makeTimerWait({ note: `timer ${n}`, deadline: '2099-01-01T00:00:00.000Z', seconds: 7200 }));
    seedWaits(fixture.store, record.id, { waits: [unshown, ...timers] });
    const commit = fixture.store.commitOutcome.bind(fixture.store);
    const failing = vi.spyOn(fixture.store, 'commitOutcome').mockImplementation((id, outcomes, ...rest) => {
      const list: readonly RunOutcome[] = Array.isArray(outcomes) ? outcomes : [outcomes as RunOutcome];
      if (list.some(outcome => outcome.kind === 'cancelled' && outcome.waitIds.includes(unshown.id))) throw new Error('cancel checkpoint failed');
      return commit(id, outcomes, ...rest);
    });
    await restart();
    failing.mockRestore();
    expect(humanOpen(record.id)).toEqual([expect.objectContaining({ id: unshown.id })]);
    const [appended, shown] = asks(record.id).map(event => askOf(event)!);
    await restart();
    const [card] = questionCards(record.id);
    expect(questionCards(record.id)).toHaveLength(1);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(card).toMatchObject({ phase: 'open', payload: { questions, askSeq: appended!.seq, askRequestId: appended!.requestId }, waitId: barrier(record.id)!.id });
    expect(barrier(record.id)?.cardIds).toEqual([card!.id]);
    expect(humanOpen(record.id)).toEqual([]);
    expect(asks(record.id)).toHaveLength(shown ? 2 : 1);
    if (shown) expect(fixture.store.eventLog.readEvents(record.id).filter(event => event.type === 'human-ask-closed'))
      .toEqual([expect.objectContaining({ askSeq: shown.seq, reason: 'converted' })]);
  }, 30_000);

  // An older version saved a question card as `submitting` before its answer reached the agent:
  // the submission never happened, so the card opens again on the barrier and its answer wakes the run.
  it('a question card saved mid-submit with no answer delivered opens on the barrier, and its answer wakes the run', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'submitting-question', context, questions });
    const saved = { id: '00000000-0000-4000-8000-0000000000b5', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', askSeq: ask.seq, questions, context };
    seedWaits(fixture.store, record.id, { waits: [saved] });
    const now = '2026-12-01T00:00:00.000Z';
    const legacy = buildQuestionCard({ id: convertedQuestionCardId(record.id, ask.seq), key: `question:ask:${ask.seq}`, runId: record.id, questions, context, askSeq: ask.seq, askRequestId: 'submitting-question', now });
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    fixture.store.updateRun(record.id, { cards: [{ ...legacy, phase: 'submitting', submitToken: randomUUID(), submitStartedAt: now, submittedValues: { q_0: 'First' } }] });
    await restart();
    const card = expectConverted(record.id, ask.seq);
    expect(card.id).toBe(legacy.id);
    expect(card).not.toHaveProperty('submitToken');
    expect(fixture.manager.answerPendingQuestion(record.id, { text: 'Second', source: 'user', askSeq: ask.seq }))
      .toMatchObject({ ok: true, askSeq: ask.seq });
    await waitFor(record.id, candidate => !!candidate?.lastWaits?.some(wait => wait.kind === WAIT_KIND.card && wait.phase === WAIT_PHASE.delivered));
    expect(fixture.store.getRun(record.id)?.agentInputs?.some(input => input.text.includes('Second'))).toBe(true);
  }, 30_000);

  it('a saved squawk_ask wait bound to an ask a newer one replaced converts into a card that pins its own ask', async () => {
    const record = await closedWaitingRun();
    const older = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'replaced-question', context, questions });
    fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'newer-question', questions: [{ header: 'Docs', question: 'Update the docs?' }] });
    const saved = { id: '00000000-0000-4000-8000-0000000000b2', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-12-01T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'saved', askSeq: older.seq, questions, context };
    seedWaits(fixture.store, record.id, { waits: [saved] });
    await restart();
    expect(questionCards(record.id).find(card => card.payload.askSeq === older.seq)?.payload).toMatchObject({ askRequestId: 'replaced-question' });
    expect(pinnedAskOf(fixture.store.getRun(record.id), fixture.store.eventLog.readEvents(record.id)))
      .toMatchObject({ seq: older.seq, requestId: 'replaced-question' });
  }, 30_000);

  it('a wait for a human gate without a card stays without one', async () => {
    const record = await closedWaitingRun();
    const gate = fixture.store.eventLog.appendEvent(record.id, { type: 'note', code: PROSE_HUMAN_GATE, message: 'waiting for a human response' });
    await restart();
    expect(humanOpen(record.id)).toEqual([expect.objectContaining({ askSeq: gate.seq })]);
    expect(humanOpen(record.id)[0]).not.toHaveProperty('questions');
    expect(questionWaits(fixture.store.getRun(record.id)!)).toBe(false);
    expect(questionCards(record.id)).toEqual([]);
  }, 30_000);

  it('the converted card is answerable by its askSeq and wakes the run with the answer', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'answered-question', context, questions });
    await restart();
    const card = expectConverted(record.id, ask.seq);
    expect(fixture.manager.answerPendingQuestion(record.id, { text: 'mock:cezar-done First', source: 'user', askSeq: ask.seq }))
      .toEqual({ ok: true, askSeq: ask.seq, state: 'delivered' });
    await waitFor(record.id, candidate => candidate?.status === 'done' || candidate?.status === 'review');
    expect(questionCards(record.id).find(entry => entry.id === card.id)?.phase ?? 'pruned').not.toBe('open');
    expect(barrier(record.id)).toBeUndefined();
  }, 30_000);

  // A question card is saved in two writes: the `ask.requested` that names it, then `run.cards`.
  // A stop between them leaves the barrier naming a card the run does not hold: restart restores it
  // from its ask, once, and its answer wakes the run.
  it('a question card whose ask was saved and whose card write was not is restored on its barrier, and its answer wakes the run', async () => {
    const record = await closedWaitingRun();
    const cardId = randomUUID();
    const attachments = [{ type: 'markdown', text: 'Note' }];
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'unsaved-card-question', cardId, context, questions, attachments });
    const saved = makeCardWait({ cardIds: [cardId] });
    seedWaits(fixture.store, record.id, { waits: [saved] });
    await restart();
    const [card] = questionCards(record.id);
    expect(questionCards(record.id)).toHaveLength(1);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(card).toMatchObject({ id: cardId, phase: 'open', blocking: true, context, attachments, waitId: saved.id, payload: { questions, askSeq: ask.seq, askRequestId: 'unsaved-card-question' } });
    expect(barrier(record.id)).toMatchObject({ id: saved.id, cardIds: [cardId] });
    expect(asksQuestion(fixture.store.getRun(record.id)!)).toBe(true);
    const restored = fixture.store.getRun(record.id)!;
    await restart();
    expect(fixture.store.getRun(record.id)!.cards).toEqual(restored.cards);
    expect(fixture.store.eventLog.readEvents(record.id).filter(event => event.type === 'card.created')).toHaveLength(1);
    expect(asks(record.id)).toHaveLength(1);
    expect(fixture.manager.answerPendingQuestion(record.id, { text: 'mock:cezar-done First', source: 'user', askSeq: ask.seq }))
      .toEqual({ ok: true, askSeq: ask.seq, state: 'delivered' });
    await waitFor(record.id, candidate => candidate?.status === 'done' || candidate?.status === 'review');
    expect(barrier(record.id)).toBeUndefined();
  }, 30_000);

  it('a missing question card whose ask closed, or that left its barrier, is not restored', async () => {
    const record = await closedWaitingRun();
    const [cleared, answered, withdrawn] = [randomUUID(), randomUUID(), randomUUID()];
    const append = (cardId: string, requestId: string) => fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId, cardId, context, questions });
    append(cleared, 'cleared-question');
    const answeredAsk = append(answered, 'answered-question');
    append(withdrawn, 'withdrawn-question');
    fixture.store.eventLog.appendEvent(record.id, { type: 'card.cleared', cardId: cleared, kind: 'question', resolvedBy: 'agent' });
    fixture.store.eventLog.appendEvent(record.id, { type: 'human-input-delivered', askSeq: answeredAsk.seq, source: 'human', answer: 'First' });
    seedWaits(fixture.store, record.id, { waits: [makeCardWait({ cardIds: [cleared, answered] })] });
    await restart();
    expect(questionCards(record.id)).toEqual([]);
    expect(barrier(record.id)).toBeUndefined();
    expect(fixture.store.eventLog.readEvents(record.id).filter(event => event.type === 'card.created')).toEqual([]);
  }, 30_000);
});
