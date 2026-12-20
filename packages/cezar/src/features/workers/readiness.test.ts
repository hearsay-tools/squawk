// real-clock: tests use static ISO fixture timestamps and real store commits without calendar-day comparisons.
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { StoredTaskResult } from '@open-mercato/cezar-contract';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import type { RunRecord } from '../../runs/store.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import type { Caller } from '../../core/session-credentials.ts';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { parentReadiness } from '../../workflows/run/supervisor-readiness.ts';
import { buildTaskResult as collectWorkerEvidence } from '../../runs/task-result-builder.ts';
import { fixture } from './service.testkit.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';

sealTestRunners();

const SHA = 'a'.repeat(40);
const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T10:05:00.000Z';

function makeWorkerPair(opts: {
  workerStatus?: RunRecord['status'];
  revision?: number;
  supervisorRunId?: string;
} = {}) {
  const familyId = randomUUID();
  const workerId = randomUUID();
  const resourceId = randomUUID();
  const family: RunRecord = makeRunRecord({
    id: familyId,
    status: RUN_STATUS.waiting,
    delegation: {
      role: 'root',
      permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
      receipts: [{
        workerId,
        requestId: randomUUID(),
        requestHash: 'b'.repeat(64),
        ...(opts.supervisorRunId ? { supervisorRunId: opts.supervisorRunId } : {}),
      }],
    },
  });
  const worker: RunRecord = makeRunRecord({
    id: workerId,
    status: opts.workerStatus ?? RUN_STATUS.review,
    delegation: {
      role: 'worker',
      parentRunId: familyId,
      ...(opts.supervisorRunId ? { supervisorRunId: opts.supervisorRunId } : {}),
      permissions: [],
      workspace: {
        ownerRunId: workerId,
        resourceId,
        kind: 'owned-isolated',
        path: `/tmp/worktrees/${workerId}`,
        branch: `cez/${workerId.slice(0, 8)}`,
        baselineSha: SHA,
      },
      ...(opts.revision === undefined ? {} : { executionRevision: opts.revision }),
    },
  });
  return { family, worker, resourceId };
}

function makeWorkerSnapshot(familyId: string, workerId: string, resourceId: string, overrides: Partial<StoredTaskResult> = {}): StoredTaskResult {
  return {
    taskId: workerId,
    parentRunId: familyId,
    revision: 0,
    observedAt: T1,
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    partial: false,
    settled: true,
    baselineSha: SHA,
    workspace: {
      resourceId,
      kind: 'owned',
      path: `/tmp/worktrees/${workerId}`,
      branch: `cez/${workerId.slice(0, 8)}`,
      baselineSha: SHA,
      state: 'available',
    },
    cleanup: 'retained',
    summary: { state: 'available', text: 'Done.', source: 'assistant', seq: 1, truncated: false, totalLines: 1 },
    head: { state: 'available', sha: SHA },
    diff: { state: 'unavailable', reason: 'missing' },
    artifacts: { state: 'available', items: [], truncated: false },
    ...overrides,
  };
}

describe('parentReadiness supervisor acknowledgement separation (E2 S1)', () => {
  it('leaves a worker with a stored result but no workerAcknowledgements entry as uncollected', () => {
    const { family, worker, resourceId } = makeWorkerPair();
    const snapshot = makeWorkerSnapshot(family.id, worker.id, resourceId);
    worker.result = { revision: 0, snapshotId: randomUUID(), observedAt: T1, lastExecutionOutcome: 'review-ready' };

    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, result: snapshot },
    ])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);
  });

  it('passes once family.workerAcknowledgements matches workerId, revision, and status, and invalidates on Continue', () => {
    const { family, worker, resourceId } = makeWorkerPair();
    const snapshot = makeWorkerSnapshot(family.id, worker.id, resourceId);
    family.workerAcknowledgements = [{ workerId: worker.id, revision: 0, status: RUN_STATUS.review, observedAt: T1 }];

    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, result: snapshot },
    ])).toEqual([]);

    // Status mismatch stays uncollected.
    worker.status = RUN_STATUS.done;
    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, result: snapshot },
    ])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);

    // Revision bump on Continue invalidates the earlier acknowledgement.
    worker.status = RUN_STATUS.review;
    if (worker.delegation?.role === 'worker') worker.delegation.executionRevision = 1;
    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, result: snapshot },
    ])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);
  });

  it('keeps a pre-E2 collected worker (parent.delegation.results[] without workerAcknowledgements) collected', () => {
    const { family, worker, resourceId } = makeWorkerPair();
    const snapshotId = randomUUID();
    const legacySnapshot = makeWorkerSnapshot(family.id, worker.id, resourceId, { observedAt: T1 });
    if (family.delegation?.role !== 'root') throw new Error('fixture');
    family.delegation.results = [{
      workerId: worker.id,
      revision: 0,
      snapshotId,
      observedAt: T1,
      lastExecutionOutcome: 'review-ready',
    }];

    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, legacyResult: legacySnapshot },
    ])).toEqual([]);
  });

  it('does not treat a pre-E2 unsettled legacy result as collected even if a newer E2 task-owned snapshot settled', () => {
    const { family, worker, resourceId } = makeWorkerPair();
    const snapshotId = randomUUID();
    const unsettledLegacy = makeWorkerSnapshot(family.id, worker.id, resourceId, {
      observedAt: T1, status: RUN_STATUS.running, outcome: 'running', lastExecutionOutcome: 'running', settled: false, partial: true,
    });
    const newerTaskOwned = makeWorkerSnapshot(family.id, worker.id, resourceId, { observedAt: T2, settled: true });
    if (family.delegation?.role !== 'root') throw new Error('fixture');
    family.delegation.results = [{
      workerId: worker.id,
      revision: 0,
      snapshotId,
      observedAt: T1,
      lastExecutionOutcome: 'running',
    }];
    worker.result = { revision: 0, snapshotId: randomUUID(), observedAt: T2, lastExecutionOutcome: 'review-ready' };

    expect(parentReadiness(family, family, [
      { workerId: worker.id, run: worker, terminated: true, result: newerTaskOwned, legacyResult: unsettledLegacy },
    ])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);
  });
});

describe('DelegationService collect and destroy acknowledgement rules', () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    onTestFinished(scopeFixtureProcesses());
    f = fixture(workerCleanups());
  });

  afterEach(async () => {
    for (const run of f.store.queries.listRuns()) f.manager.cancel(run.id);
    await f.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const callerOf = (runId: string): Caller =>
    f.credentials.authenticate(f.credentials.issue('project', runId, randomUUID()))!;

  async function settledWorker(supervisor: Caller, workspace?: 'shared') {
    const { workerId } = await f.service.spawn(supervisor, {
      task: 'work',
      ...(workspace ? { workspace } : { baseline: 'HEAD' }),
      requestId: randomUUID(),
    });
    f.manager.requestWorkerStop(workerId);
    f.store.eventLog.appendEvent(workerId, { type: 'text', text: 'Completed task.' });
    setRunStatus(f.store, workerId, RUN_STATUS.review);
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation);
    return workerId;
  }

  it('writes no workerAcknowledgements on unacknowledged snapshot commit, then acknowledges on supervisor collect even when evidence is unchanged', async () => {
    const workerId = await settledWorker(f.caller);
    const worker = f.store.getRun(workerId)!;
    const evidence = await collectWorkerEvidence(f.root, f.store, worker);

    // Simulates worktree reclaim storing the task result without supervisor acknowledgement.
    f.store.taskResults.commit(workerId, evidence.result, evidence.diffSnapshot, { parentId: f.parent.id });
    expect(f.store.getRun(workerId)?.result).toBeDefined();
    expect(f.store.getRun(f.parent.id)?.workerAcknowledgements).toBeUndefined();
    expect(parentReadiness(f.store.getRun(f.parent.id)!, f.store.getRun(f.parent.id)!, [{
      workerId,
      run: f.store.getRun(workerId),
      terminated: true,
      legacyResult: f.store.taskResults.read(workerId, { scope: 'legacy', parentId: f.parent.id })?.result,
    }])).toEqual([{ workerId, reason: 'uncollected' }]);

    // Supervisor collect with identical evidence records the acknowledgement without losing the snapshot.
    const collected = await f.service.collect(f.caller, { workerId });
    expect(collected.settled).toBe(true);
    expect(f.store.getRun(f.parent.id)?.workerAcknowledgements).toEqual([{
      workerId,
      revision: 0,
      status: RUN_STATUS.review,
      observedAt: collected.observedAt,
    }]);
    expect(parentReadiness(f.store.getRun(f.parent.id)!, f.store.getRun(f.parent.id)!, [{
      workerId,
      run: f.store.getRun(workerId),
      terminated: true,
      legacyResult: f.store.taskResults.read(workerId, { scope: 'legacy', parentId: f.parent.id })?.result,
    }])).toEqual([]);
  });

  it('writes no workerAcknowledgements when a root collects a sub-supervisor worker', async () => {
    const subSupervisorId = await settledWorker(f.caller);
    setRunStatus(f.store, subSupervisorId, RUN_STATUS.running);
    const subCaller = callerOf(subSupervisorId);
    const childId = await settledWorker(subCaller, 'shared');

    // Root collects the sub-supervisor's worker under operateFamily: ['inspect'].
    const rootCollected = await f.service.collect(f.caller, { workerId: childId });
    expect(rootCollected.settled).toBe(true);
    expect(f.store.getRun(childId)?.result).toBeDefined();
    expect(f.store.getRun(f.parent.id)?.workerAcknowledgements).toBeUndefined();

    // Sub-supervisor's readiness stays uncollected until the sub-supervisor collects it itself.
    expect(parentReadiness(f.store.getRun(subSupervisorId)!, f.store.getRun(f.parent.id)!, [{
      workerId: childId,
      run: f.store.getRun(childId),
      terminated: true,
      legacyResult: f.store.taskResults.read(childId, { scope: 'legacy', parentId: f.parent.id })?.result,
    }])).toEqual([{ workerId: childId, reason: 'uncollected' }]);

    // Now the sub-supervisor collects its own worker -> acknowledged!
    const subCollected = await f.service.collect(subCaller, { workerId: childId });
    expect(f.store.getRun(f.parent.id)?.workerAcknowledgements).toEqual([{
      workerId: childId,
      revision: 0,
      status: RUN_STATUS.review,
      observedAt: subCollected.observedAt,
    }]);
    expect(parentReadiness(f.store.getRun(subSupervisorId)!, f.store.getRun(f.parent.id)!, [{
      workerId: childId,
      run: f.store.getRun(childId),
      terminated: true,
      legacyResult: f.store.taskResults.read(childId, { scope: 'legacy', parentId: f.parent.id })?.result,
    }])).toEqual([]);
  });

  it('writes workerAcknowledgements when worker destroy completes', async () => {
    const workerId = await settledWorker(f.caller);
    expect(await f.service.destroy(f.caller, { workerId }, { discardWork: true })).toMatchObject({ state: 'complete' });
    expect(f.store.getRun(f.parent.id)?.workerAcknowledgements).toEqual([
      expect.objectContaining({ workerId, revision: 0, status: RUN_STATUS.review }),
    ]);
    expect(parentReadiness(f.store.getRun(f.parent.id)!, f.store.getRun(f.parent.id)!, [{
      workerId,
      run: f.store.getRun(workerId),
      terminated: true,
      legacyResult: f.store.taskResults.read(workerId, { scope: 'legacy', parentId: f.parent.id })?.result,
    }])).toEqual([]);
  });
});
