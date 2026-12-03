import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import '../../core/created-runners.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { idleClose, observeIdleClose } from '../worker-wait-readiness.testkit.ts';
import { setupMonitoringFixture } from '../run-fixture.testkit.ts';
import { createFixtureManager } from '../fixture-manager.testkit.ts';
import { describe, expect, it } from 'vitest';
import type { HumanWaitEntry } from '@open-mercato/cezar-contract';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { questionWaits } from '@open-mercato/cezar-contract/waiting-on';
import { seedWaits } from '../../runs/run-store.testkit.ts';
import { PROSE_HUMAN_GATE } from '../../runs/transcript-facts.ts';

sealTestRunners(claudeRunner);
// real-clock: the legacy wait's `registeredAt` is a stored stamp; no assertion compares it with today.

// hearsay-tools/squawk#4798: a human wait recovery opens or surfaces for an ask the transcript
// already shows carries that ask's card, as a live ask's wait does, so the Question tab shows it.
describe('restart recovery gives an ask its card on the human wait', () => {
  const fixture = setupMonitoringFixture();
  const { SINGLE_STEP, waitFor } = fixture;
  const questions = [{ header: 'Choice', question: 'Which implementation?', options: [{ label: 'First' }, { label: 'Second' }] }];
  const context = '## Findings\n\nTwo ways work.';
  const humanOpen = (id: string) => fixture.store.getRun(id)?.waits?.filter((wait): wait is HumanWaitEntry => wait.kind === 'human' && wait.phase === 'open') ?? [];
  const asks = (id: string) => fixture.store.eventLog.readEvents(id).filter(event => event.type === 'ask.requested');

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

  it('the wait opened for an unanswered ask carries its askSeq, questions and context', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'adopted-question', context, questions });
    await restart();
    expect(humanOpen(record.id)).toEqual([expect.objectContaining({ source: WAIT_SOURCE.agent, askSeq: ask.seq, questions, context })]);
    expect(questionWaits(fixture.store.getRun(record.id)!)).toBe(true);
    // A second pass opens no second wait and changes nothing.
    const first = fixture.store.getRun(record.id)!.waits;
    await restart();
    expect(fixture.store.getRun(record.id)!.waits).toEqual(first);
    expect(asks(record.id)).toHaveLength(1);
  }, 30_000);

  it('a legacy pending-ask wait gets the unanswered ask\'s askSeq and card', async () => {
    const record = await closedWaitingRun();
    const ask = fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'legacy-question', context, questions });
    const legacy = { id: '00000000-0000-4000-8000-0000000000ad', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'],
      registeredAt: '2026-10-21T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'legacy' };
    seedWaits(fixture.store, record.id, { waits: [legacy] });
    await restart();
    expect(humanOpen(record.id)).toEqual([{ ...legacy, askSeq: ask.seq, questions, context }]);
    expect(questionWaits(fixture.store.getRun(record.id)!)).toBe(true);
    const first = fixture.store.getRun(record.id)!.waits;
    await restart();
    expect(fixture.store.getRun(record.id)!.waits).toEqual(first);
    expect(asks(record.id)).toHaveLength(1);
  }, 30_000);

  it('a wait for a human gate without a card stays without one', async () => {
    const record = await closedWaitingRun();
    const gate = fixture.store.eventLog.appendEvent(record.id, { type: 'note', code: PROSE_HUMAN_GATE, message: 'waiting for a human response' });
    await restart();
    expect(humanOpen(record.id)).toEqual([expect.objectContaining({ askSeq: gate.seq })]);
    expect(humanOpen(record.id)[0]).not.toHaveProperty('questions');
    expect(questionWaits(fixture.store.getRun(record.id)!)).toBe(false);
  }, 30_000);

  it('answering an adopted ask settles its wait as a live answer does', async () => {
    const record = await closedWaitingRun('mock:cezar-ask choose');
    fixture.store.eventLog.appendEvent(record.id, { type: 'ask.requested', requestId: 'answered-question', context, questions });
    await restart();
    const [adopted] = humanOpen(record.id);
    expect(adopted).toMatchObject({ questions, context });
    expect(fixture.manager.continueRun(record.id, { text: 'mock:cezar-done First' })).toEqual({ ok: true });
    await waitFor(record.id, candidate => candidate?.status === 'done' || candidate?.status === 'review');
    expect(humanOpen(record.id)).toEqual([]);
    expect(fixture.store.getRun(record.id)?.lastWaits).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: adopted!.id, phase: WAIT_PHASE.delivered }),
    ]));
  }, 30_000);
});
