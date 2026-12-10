import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import '../../core/created-runners.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { idleClose, observeIdleClose } from '../worker-wait-readiness.testkit.ts';
import { setupMonitoringFixture } from '../run-fixture.testkit.ts';
import { createFixtureManager } from '../fixture-manager.testkit.ts';
import { describe, expect, it } from 'vitest';
import type { CardWaitEntry, HumanWaitEntry } from '@open-mercato/cezar-contract';
import { makeTimerWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { askOf, pinnedAskOf } from '@open-mercato/cezar-contract/pending-ask';
import { asksQuestion, questionWaits } from '@open-mercato/cezar-contract/waiting-on';
import { seedWaits } from '../../runs/run-store.testkit.ts';
import { PROSE_HUMAN_GATE } from '../../runs/transcript-facts.ts';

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
});
