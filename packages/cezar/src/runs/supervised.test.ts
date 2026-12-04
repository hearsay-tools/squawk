// real-clock: static fixture timestamps are used only to sort candidates and never compared to wall clock.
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

  it('finds flat-family workers, sub-workers, and non-delegation rows across held memory and cold SQLite', () => {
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

    // Non-delegation run supervised by root (held in memory).
    const plainUnderRoot = store.createRun(INPUT);
    store.updateRun(plainUnderRoot.id, { supervisorRunId: root.id });

    // Non-delegation run supervised by a plain task (no delegation family at all).
    const plainSupervisor = store.createRun(INPUT);
    const plainUnderPlain = store.createRun(INPUT);
    store.updateRun(plainUnderPlain.id, { supervisorRunId: plainSupervisor.id });

    // Non-delegation run supervised by worker (alongside its delegation sub-worker).
    const plainUnderWorker = store.createRun(INPUT);
    store.updateRun(plainUnderWorker.id, { supervisorRunId: workerId });

    // Quarantined delegation with top-level supervisorRunId is excluded.
    const quarantined = store.createRun(INPUT);
    store.updateRun(quarantined.id, { supervisorRunId: root.id });
    store.commitDelegation([{ id: quarantined.id, delegation: { role: 'invalid' } }]);

    expect(supervisedRunsOf(store, root.id).map((r) => r.id).sort()).toEqual([plainUnderRoot.id, workerId].sort());
    expect(supervisedRunsOf(store, workerId).map((r) => r.id).sort()).toEqual([plainUnderWorker.id, subWorkerId].sort());
    expect(supervisedRunsOf(store, plainSupervisor.id).map((r) => r.id)).toEqual([plainUnderPlain.id]);
    expect(supervisedRunsOf(store, subWorkerId)).toEqual([]);
    // listWorkersOf remains flat-family delegation workers only, and listRunsByParent excludes quarantined records.
    expect(store.queries.listWorkersOf(root.id).map((r) => r.id).sort()).toEqual([subWorkerId, workerId].sort());
    expect(store.queries.listWorkersOf(plainSupervisor.id)).toEqual([]);
    expect(store.queries.listRunsByParent(root.id).map((r) => r.id)).not.toContain(quarantined.id);

    // Settle all runs and reopen without keepLive so lookups read cold SQLite rows through parent_run_id.
    for (const id of [root.id, workerId, subWorkerId, plainUnderRoot.id, plainSupervisor.id, plainUnderPlain.id, plainUnderWorker.id, quarantined.id]) {
      setRunStatus(store, id, RUN_STATUS.done);
    }
    store.persistence.flush();
    store.close();

    store = openTestRunStore(dataDir);
    expect(store.queries.heldIds()).toEqual([]);
    expect(supervisedRunsOf(store, root.id).map((r) => r.id).sort()).toEqual([plainUnderRoot.id, workerId].sort());
    expect(supervisedRunsOf(store, workerId).map((r) => r.id).sort()).toEqual([plainUnderWorker.id, subWorkerId].sort());
    expect(supervisedRunsOf(store, plainSupervisor.id).map((r) => r.id)).toEqual([plainUnderPlain.id]);
    expect(store.queries.listWorkersOf(root.id).map((r) => r.id).sort()).toEqual([subWorkerId, workerId].sort());
    expect(store.queries.listWorkersOf(plainSupervisor.id)).toEqual([]);
    expect(store.queries.listRunsByParent(root.id).map((r) => r.id)).not.toContain(quarantined.id);
  });

  it('deduplicates candidates across family and parent queries behind the narrow port and ignores self-supervision', () => {
    const rootId = randomUUID();
    const workerId = randomUUID();
    const nonDelegationId = randomUUID();
    const root = makeRunRecord({ id: rootId, delegation: { role: 'root', permissions: OPS, receipts: [] }, createdAt: '2026-12-03T10:00:00.000Z' });
    const worker = makeRunRecord({
      id: workerId,
      supervisorRunId: rootId,
      delegation: ownedWorker(rootId, workerId),
      createdAt: '2026-12-03T10:01:00.000Z',
    });
    const nonDelegation = makeRunRecord({
      id: nonDelegationId,
      supervisorRunId: rootId,
      createdAt: '2026-12-03T10:02:00.000Z',
    });
    const selfRef = makeRunRecord({ id: rootId, supervisorRunId: rootId, createdAt: '2026-12-03T10:03:00.000Z' });
    const fake: SupervisedRunsStore = {
      getRun: (id) => (id === rootId ? root : undefined),
      queries: {
        listWorkersOf: (id) => (id === rootId ? [worker] : []),
        listRunsByParent: (id) => (id === rootId ? [selfRef, nonDelegation, worker] : []),
      },
    };
    const found: RunRecord[] = supervisedRunsOf(fake, rootId);
    expect(found.map((r) => r.id)).toEqual([nonDelegationId, workerId]);
  });
});
