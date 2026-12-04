// real-clock: static fixture timestamps are used only to build test records and never compared to wall clock.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DelegationState, RunRecord } from '@open-mercato/cezar-contract';
import { workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { spawnCapacityRefusal } from '../delegation/capacity.ts';
import { openTestRunStore } from './run-store-open.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { supervisedRunsOf, type SupervisedRunsStore } from './supervised.ts';

const SHA = 'a'.repeat(40);
const HASH = 'b'.repeat(64);
const OPS = workerOperationSchema.options;
const INPUT = { title: 'task', task: 'work', workflow: 'quick-task', steps: [] };

function ownedWorker(parentRunId: string, id: string, supervisorRunId?: string): DelegationState {
  return {
    role: 'worker',
    parentRunId,
    ...(supervisorRunId === undefined ? {} : { supervisorRunId }),
    permissions: OPS,
    ...(supervisorRunId === undefined ? { spawnGrant: { kinds: ['shared'], live: 1 } } : {}),
    workspace: supervisorRunId === undefined
      ? { ownerRunId: id, resourceId: randomUUID(), kind: 'owned-isolated', path: `/wt/${id}`, branch: `cez/${id.slice(0, 8)}`, baselineSha: SHA }
      : { ownerRunId: id, resourceId: randomUUID(), kind: 'shared', path: `/wt/${supervisorRunId}`, hostRunId: supervisorRunId, baselineSha: SHA },
  };
}

describe('supervisedRunsOf', () => {
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-supervised-'));
    store = openTestRunStore(dataDir, { keepLive: true });
  });

  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('finds flat-family workers for root and worker supervisors across held memory and cold SQLite', () => {
    const root = store.createRun(INPUT);
    store.commitDelegation([{ id: root.id, delegation: { role: 'root', permissions: OPS, receipts: [] } }]);

    // Direct worker created via owned-run-create carries top-level supervisorRunId = root.id.
    const workerId = randomUUID();
    const worker = store.createOwnedRun(INPUT, root.id, randomUUID(), ownedWorker(root.id, workerId), HASH, spawnCapacityRefusal);
    expect(worker.supervisorRunId).toBe(root.id);
    setRunStatus(store, workerId, RUN_STATUS.running);

    // Sub-worker supervised by worker carries top-level supervisorRunId = workerId, while parent_run_id stays root.id.
    const subWorkerId = randomUUID();
    const subWorker = store.createOwnedRun(INPUT, root.id, randomUUID(), ownedWorker(root.id, subWorkerId, workerId), HASH, spawnCapacityRefusal);
    expect(subWorker.supervisorRunId).toBe(workerId);

    // Plain task with no family returns no supervised runs in E5.
    const plain = store.createRun(INPUT);

    // Quarantined delegation with top-level supervisorRunId is excluded.
    const quarantined = store.createRun(INPUT);
    store.updateRun(quarantined.id, { supervisorRunId: root.id });
    store.commitDelegation([{ id: quarantined.id, delegation: { role: 'invalid' } }]);

    expect(supervisedRunsOf(store, root.id).map((r) => r.id)).toEqual([workerId]);
    expect(supervisedRunsOf(store, workerId).map((r) => r.id)).toEqual([subWorkerId]);
    expect(supervisedRunsOf(store, subWorkerId)).toEqual([]);
    expect(supervisedRunsOf(store, plain.id)).toEqual([]);
    expect(store.queries.listWorkersOf(root.id).map((r) => r.id).sort()).toEqual([subWorkerId, workerId].sort());

    // Settle all runs and reopen without keepLive so lookups read cold SQLite rows through parent_run_id.
    for (const id of [root.id, workerId, subWorkerId, plain.id, quarantined.id]) {
      setRunStatus(store, id, RUN_STATUS.done);
    }
    store.persistence.flush();
    store.close();

    store = openTestRunStore(dataDir);
    expect(store.queries.heldIds()).toEqual([]);
    expect(supervisedRunsOf(store, root.id).map((r) => r.id)).toEqual([workerId]);
    expect(supervisedRunsOf(store, workerId).map((r) => r.id)).toEqual([subWorkerId]);
    expect(supervisedRunsOf(store, subWorkerId)).toEqual([]);
    expect(supervisedRunsOf(store, plain.id)).toEqual([]);
    expect(store.queries.listWorkersOf(root.id).map((r) => r.id).sort()).toEqual([subWorkerId, workerId].sort());
  });

  it('filters family workers behind the narrow port and ignores self-supervision', () => {
    const rootId = randomUUID();
    const workerId = randomUUID();
    const subWorkerId = randomUUID();
    const root = makeRunRecord({ id: rootId, delegation: { role: 'root', permissions: OPS, receipts: [] }, createdAt: '2026-12-03T10:00:00.000Z' });
    const worker = makeRunRecord({
      id: workerId,
      supervisorRunId: rootId,
      delegation: ownedWorker(rootId, workerId),
      createdAt: '2026-12-03T10:01:00.000Z',
    });
    const subWorker = makeRunRecord({
      id: subWorkerId,
      supervisorRunId: workerId,
      delegation: ownedWorker(rootId, subWorkerId, workerId),
      createdAt: '2026-12-03T10:02:00.000Z',
    });
    const selfRef = makeRunRecord({ id: rootId, supervisorRunId: rootId, createdAt: '2026-12-03T10:03:00.000Z' });
    const fake: SupervisedRunsStore = {
      getRun: (id) => (id === rootId ? root : id === workerId ? worker : undefined),
      queries: {
        listWorkersOf: (id) => (id === rootId ? [selfRef, subWorker, worker] : []),
      },
    };
    const rootSupervised: RunRecord[] = supervisedRunsOf(fake, rootId);
    expect(rootSupervised.map((r) => r.id)).toEqual([workerId]);
    expect(supervisedRunsOf(fake, workerId).map((r) => r.id)).toEqual([subWorkerId]);
  });
});
