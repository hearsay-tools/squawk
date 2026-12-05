import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskWaitHttpFor, TaskWaitHttpMode } from '@open-mercato/cezar-contract';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  makeHumanWait,
  makePeerWait,
  makePrWait,
  makeProcessWait,
  makeTaskWait,
  makeTimerWait,
  WAIT_PHASE,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from '../../built-in-wait-kinds.ts';
import { RunLifecycle } from '../../runs/lifecycle.ts';
import type { RunOwnership } from '../../runs/run-claims-topic.ts';
import type { RunRecord } from '../../runs/store.ts';
import { holdTaskWait, type TaskWaitStore } from '../../server/task-wait.ts';
import { reconcileTaskWait, type TaskWaitReconcileStore } from './task-wait-reconcile.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();

/**
 * Parity across wait deliveries (spec `.ai/specs/2026-12-02-task-waits.md` Decision 2 & Plan § S3):
 * every Case table row runs through both a `squawk_wait` `kind: 'task'` wait (`reconcileTaskWait`)
 * and `POST /runs/wait` (`holdTaskWait`) and asserts the same match decision and reason.
 */

const WAITER_ID = '10000000-0000-4000-8000-000000000001';
const TARGET_A = '20000000-0000-4000-8000-000000000001';
const TARGET_B = '20000000-0000-4000-8000-000000000002';
const NOW = '2026-12-03T12:00:00.000Z';
const FUTURE_DEADLINE = '2026-12-03T12:10:00.000Z';

type ParityStore = TaskWaitReconcileStore & TaskWaitStore;

interface TargetCase {
  name: string;
  run: RunRecord | undefined;
  unreadable?: boolean;
  active?: boolean;
  ownership?: RunOwnership;
  workerComplete?: boolean;
}

function makeWaiter(): RunRecord {
  return makeRunRecord({
    id: WAITER_ID,
    status: RUN_STATUS.waiting,
    delegation: { role: 'root', permissions: ['wait'], receipts: [] },
  });
}

function makeParityStore(targets: Record<string, TargetCase>): {
  store: ParityStore;
  isActive: (id: string) => boolean;
} {
  const waiter = makeWaiter();
  const lifecycle = new RunLifecycle();
  const store: ParityStore = {
    getRun: (id) => (id === WAITER_ID ? waiter : targets[id]?.run),
    isUnreadable: (id) => Boolean(targets[id]?.unreadable) && targets[id]?.run === undefined,
    workerExecutions: {
      readWorkerExecution: (id) => targets[id]?.workerComplete ? { generation: 'g1', phase: 'complete' } : undefined,
    },
    claims: {
      runOwnership: (id) => targets[id]?.ownership ?? 'held',
    },
    workerResults: {
      readDeletedWorkerResult: () => undefined,
    },
    lifecycle,
  };
  return {
    store,
    isActive: (id) => Boolean(targets[id]?.active),
  };
}

async function runBothDeliveries(
  targets: Record<string, TargetCase>,
  ids: string[],
  waitFor: TaskWaitHttpFor[],
  mode: TaskWaitHttpMode,
) {
  const waiter = makeWaiter();
  const { store, isActive } = makeParityStore(targets);

  // 1. Agent `squawk_wait` (`kind: 'task'`) delivery via `reconcileTaskWait`.
  const entry = makeTaskWait({
    ids,
    mode,
    for: waitFor,
    relation: 'supervised',
    deadline: FUTURE_DEADLINE,
    revisions: ids.map((taskId) => ({ taskId, revision: targets[taskId]?.run?.executionRevision ?? 0 })),
  });
  const agentResult = reconcileTaskWait(waiter, entry, { store, isActive, now: NOW });
  const agentMatched = agentResult.reason === 'outcome';
  const agentPerTarget = ids.map((id) => {
    const outcome = agentResult.entry.outcomes.find((item) => item.taskId === id);
    return {
      id,
      matched: outcome !== undefined,
      reason: outcome?.reason,
    };
  });

  // 2. Operator `POST /runs/wait` delivery via `holdTaskWait`.
  const httpPromise = holdTaskWait(store, isActive, {
    ids,
    mode,
    for: waitFor,
    timeoutSeconds: 1,
    holdSeconds: 1,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  const httpResult = await httpPromise;
  expect(httpResult.ok).toBe(true);
  if (!httpResult.ok) throw new Error('unexpected store-closed');

  const httpPerTarget = httpResult.response.runs.map((run) => ({
    id: run.id,
    matched: run.matched,
    reason: run.reason,
  }));

  return {
    agentMatched,
    agentPerTarget,
    httpMatched: httpResult.response.done,
    httpPerTarget,
  };
}

const SINGLE_TARGET_CASES: readonly TargetCase[] = [
  { name: 'queued', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.queued }), active: true },
  { name: 'running', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.running }), active: true },
  { name: 'waiting:permission', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, hasPendingPermission: true }), active: true },
  { name: 'waiting:human (needs-you)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeHumanWait()] }), active: false },
  { name: 'waiting:workers', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeTaskWait({ relation: 'supervised' })] }), active: false },
  { name: 'waiting:peer', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makePeerWait()] }), active: false },
  { name: 'waiting:pr (CI)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makePrWait({ until: 'checks' })] }), active: false },
  { name: 'waiting:pr (merge)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makePrWait({ until: 'merge' })] }), active: false },
  { name: 'waiting:process', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeProcessWait()] }), active: false },
  { name: 'waiting:timer (monitoring)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeTimerWait()] }), active: false },
  { name: 'waiting:usage-limit', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, autoResumeAt: FUTURE_DEADLINE }), active: false },
  { name: 'waiting:capacity (resolved wait owed)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeTimerWait({ phase: WAIT_PHASE.resolved })] }), active: false },
  { name: 'Finish pending (waiting on workers)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.waiting, waits: [makeTaskWait({ relation: 'supervised' })], delegation: { role: 'root', permissions: [], receipts: [], finishRequestedAt: NOW } }), active: true },
  { name: 'history deletion pending', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW }, delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } }), active: false },
  { name: 'stopping (running)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.running, stopping: true }), active: true },
  { name: 'stopping (done before exit)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, stopping: true }), active: false },
  { name: 'review (execution active)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.review }), active: true },
  { name: 'review (execution ended)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.review, executionEnded: { revision: 0, at: NOW } }), active: false },
  { name: 'done (execution active)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done }), active: true },
  { name: 'done (execution ended)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } }), active: false },
  { name: 'failed (execution active)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.failed }), active: true },
  { name: 'failed (execution ended)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.failed, executionEnded: { revision: 0, at: NOW } }), active: false },
  { name: 'cancelled (execution active)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.cancelled }), active: true },
  { name: 'cancelled (execution ended)', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.cancelled, executionEnded: { revision: 0, at: NOW } }), active: false },
  { name: 'deleted (missing row)', run: undefined, unreadable: false },
  { name: 'unreadable record', run: undefined, unreadable: true },
  { name: 'foreign-owned done with lagging marker', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, executionRevision: 2, executionEnded: { revision: 1, at: NOW } }), ownership: 'foreign', active: false },
  { name: 'foreign-owned done with matching marker', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, executionRevision: 2, executionEnded: { revision: 2, at: NOW } }), ownership: 'foreign', active: false },
];

const FOR_COMBINATIONS: readonly TaskWaitHttpFor[][] = [
  ['settled'],
  ['attention'],
  ['attention', 'settled'],
];

describe('task-wait parity: squawk_wait (kind: task) vs POST /runs/wait', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  for (const target of SINGLE_TARGET_CASES) {
    for (const waitFor of FOR_COMBINATIONS) {
      it(`matches identically for "${target.name}" with for=${JSON.stringify(waitFor)}`, async () => {
        const result = await runBothDeliveries({ [TARGET_A]: target }, [TARGET_A], waitFor, 'one');
        expect(result.httpMatched).toBe(result.agentMatched);
        expect(result.httpPerTarget).toEqual(result.agentPerTarget);
      });
    }
  }

  it.each<{
    name: string;
    a: TargetCase;
    b: TargetCase;
    waitFor: TaskWaitHttpFor[];
    mode: 'any' | 'all';
  }>([
    {
      name: 'done-in-execution + settled-failed under any/settled',
      a: { name: 'done-live', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done }), active: true },
      b: { name: 'failed-settled', run: makeRunRecord({ id: TARGET_B, status: RUN_STATUS.failed, executionEnded: { revision: 0, at: NOW } }), active: false },
      waitFor: ['settled'],
      mode: 'any',
    },
    {
      name: 'done-in-execution + settled-failed under all/settled',
      a: { name: 'done-live', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done }), active: true },
      b: { name: 'failed-settled', run: makeRunRecord({ id: TARGET_B, status: RUN_STATUS.failed, executionEnded: { revision: 0, at: NOW } }), active: false },
      waitFor: ['settled'],
      mode: 'all',
    },
    {
      name: 'unreadable + deleted under any/attention',
      a: { name: 'unreadable', run: undefined, unreadable: true },
      b: { name: 'deleted', run: undefined, unreadable: false },
      waitFor: ['attention'],
      mode: 'any',
    },
    {
      name: 'unreadable + deleted under all/attention',
      a: { name: 'unreadable', run: undefined, unreadable: true },
      b: { name: 'deleted', run: undefined, unreadable: false },
      waitFor: ['attention'],
      mode: 'all',
    },
    {
      name: 'running + waiting:human under any/attention',
      a: { name: 'running', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.running }), active: true },
      b: { name: 'needs-you', run: makeRunRecord({ id: TARGET_B, status: RUN_STATUS.waiting, waits: [makeHumanWait()] }), active: false },
      waitFor: ['attention'],
      mode: 'any',
    },
    {
      name: 'done-settled + waiting:permission under all/[attention, settled]',
      a: { name: 'done-settled', run: makeRunRecord({ id: TARGET_A, status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } }), active: false },
      b: { name: 'permission', run: makeRunRecord({ id: TARGET_B, status: RUN_STATUS.waiting, hasPendingPermission: true }), active: true },
      waitFor: ['attention', 'settled'],
      mode: 'all',
    },
  ])('matches identically for multi-target case "$name"', async ({ a, b, waitFor, mode }) => {
    const result = await runBothDeliveries({ [TARGET_A]: a, [TARGET_B]: b }, [TARGET_A, TARGET_B], waitFor, mode);
    expect(result.httpMatched).toBe(result.agentMatched);
    expect(result.httpPerTarget).toEqual(result.agentPerTarget);
  });
});
