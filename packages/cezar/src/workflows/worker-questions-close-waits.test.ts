import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deriveAttention, needsYou } from '@open-mercato/cezar-contract/attention';
import { asksQuestion, questionWaits, resolveWaitingOn } from '@open-mercato/cezar-contract/waiting-on';
import { questionCardOfAsk } from './run/question-cards.ts';
import { eventCheckpoint, manager, restart, root, spendWorkerBudget, store, until, worker } from './worker-wait-claude.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import type { RunStatus } from '@open-mercato/cezar-contract';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { askedPair, closedAs, eventsOf, fillInbox, idleWorker, steer, steeringParent, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

/** The open human waits shown for this question. */
const openQuestionWaits = (runId: string, askSeq: number) =>
  (store.getRun(runId)?.waits ?? []).filter(wait => wait.kind === WAIT_KIND.human && wait.phase === WAIT_PHASE.open && wait.askSeq === askSeq);

const askSeqOf = (runId: string) => eventsOf(runId, 'ask.requested')[0]!.seq;

/** A live worker whose question closed parks on nothing: no question, no human wait, and the
 *  Needs you it still shows is the plain park's ("nothing open and nothing owed"). */
function expectPlainParkAfterClose(runId: string, askSeq: number) {
  const run = store.getRun(runId)!;
  expect(run.status).toBe(RUN_STATUS.waiting);
  expect(openQuestionWaits(runId, askSeq)).toEqual([]);
  expect(asksQuestion(run)).toBe(false);
  expect(questionWaits(run)).toBe(false);
  expect(resolveWaitingOn(run)).toBeUndefined();
  expect(deriveAttention(run).rung).toBe('needs-you');
}

/** A settled worker whose question closed waits on nothing and needs nobody. */
function expectEndedAfterClose(runId: string, askSeq: number, status: RunStatus = RUN_STATUS.cancelled) {
  const run = store.getRun(runId)!;
  expect(run.status).toBe(status);
  expect(openQuestionWaits(runId, askSeq)).toEqual([]);
  expect(asksQuestion(run)).toBe(false);
  expect(questionWaits(run)).toBe(false);
  expect(needsYou(run)).toBe(false);
}

// hearsay-tools/squawk#4797: a worker's question that closes unanswered leaves no human wait shown
// for it, so the cockpit shows no Question tab for a question nobody can answer.
describe("a worker question's close settles the wait shown for it", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

  // hearsay-tools/squawk#5226: a squawk_ask question is a card on the card barrier, not a human wait.
  it('keeps the question card of a question still pending', async () => {
    const f = await askedPair(); f.close();
    const askSeq = askSeqOf(f.w.id);
    // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
    expect(questionCardOfAsk(store.getRun(f.w.id), askSeq)).toMatchObject({ blocking: true, phase: 'open' });
    expect(openQuestionWaits(f.w.id, askSeq)).toEqual([]);
    expect(asksQuestion(store.getRun(f.w.id)!)).toBe(true);
    expect(resolveWaitingOn(store.getRun(f.w.id)!)).toMatchObject({ kind: WAIT_KIND.card });
  });

  // hearsay-tools/squawk#3337: a failed parent keeps its workers. After the restart the closed worker
  // session waits on nothing, so recovery settles the worker (recoverClosedWaitingRun) instead of
  // leaving it on a question nobody can answer.
  it('settles the wait when recovery finds the parent failed (parent-stopped)', async () => {
    const f = await askedPair(); f.close();
    const askSeq = askSeqOf(f.w.id);
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk')) as Array<{ id: string; status: string }>;
    for (const run of disk) if (run.id === f.p.id) run.status = RUN_STATUS.failed;
    await restart(false, disk, events);
    await until(() => closedAs(f.w.id).length === 1 && store.getRun(f.w.id)?.status === RUN_STATUS.done);
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    expectEndedAfterClose(f.w.id, askSeq, RUN_STATUS.done);
  });

  it('settles the wait when a cancelled parent closes the question (parent-stopped)', async () => {
    const f = await askedPair(); f.close();
    const askSeq = askSeqOf(f.w.id);
    manager.cancel(f.p.id);
    await until(() => closedAs(f.w.id).length === 1 && store.getRun(f.w.id)?.status === RUN_STATUS.cancelled && !manager.isActive(f.w.id));
    expect(closedAs(f.w.id)).toEqual(['parent-stopped']);
    expectEndedAfterClose(f.w.id, askSeq);
  });

  it('settles the wait when the asking worker stops (worker-stopped)', async () => {
    const f = await askedPair(); f.close();
    const askSeq = askSeqOf(f.w.id);
    manager.cancel(f.w.id);
    await until(() => closedAs(f.w.id).length === 1 && store.getRun(f.w.id)?.status === RUN_STATUS.cancelled && !manager.isActive(f.w.id));
    expect(closedAs(f.w.id)).toEqual(['worker-stopped']);
    expectEndedAfterClose(f.w.id, askSeq);
  });

  it('settles the wait when the question cannot be delivered (undeliverable)', async () => {
    const p = await steeringParent(); await until(() => store.getRun(p.id)?.status === RUN_STATUS.waiting);
    fillInbox(p.id);
    const w = await worker(p.id, 'mock:cezar-ask'); spendWorkerBudget(w.id); manager.enqueueOwnedRun(w.id);
    await until(() => closedAs(w.id).length === 1 && store.getRun(w.id)?.status === RUN_STATUS.waiting);
    expect(closedAs(w.id)).toEqual(['undeliverable']);
    expectPlainParkAfterClose(w.id, askSeqOf(w.id));
  });

  // Only Squawk's fallback question is superseded, and its wait is Squawk's own:
  // `withdrawSquawkHumanWaits` already settles it.
  it('leaves no wait shown for a superseded fallback question', async () => {
    const f = await idleWorker();
    expect(openQuestionWaits(f.w.id, f.askSeq)).toEqual([expect.objectContaining({ source: WAIT_SOURCE.cezar })]);
    steer(f.w.id, f.p.id, 'mock:agent-echo Also lint');
    await until(() => closedAs(f.w.id).length === 1);
    expect(closedAs(f.w.id)).toEqual(['superseded']);
    expect(openQuestionWaits(f.w.id, f.askSeq)).toEqual([]);
  });
});
