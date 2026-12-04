// real-clock: static ISO timestamps are used only to build test records.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { parentReadiness, workerRevision } from './supervisor-readiness.ts';

const SHA = 'a'.repeat(40);
const T1 = '2026-12-03T10:00:00.000Z';

function workerDelegation(parentRunId: string, workerId: string, executionRevision?: number) {
  return {
    role: 'worker' as const,
    parentRunId,
    permissions: [] as [],
    workspace: {
      ownerRunId: workerId,
      resourceId: randomUUID(),
      kind: 'owned-isolated' as const,
      path: `/tmp/worktrees/${workerId}`,
      branch: `cez/${workerId.slice(0, 8)}`,
      baselineSha: SHA,
    },
    ...(executionRevision === undefined ? {} : { executionRevision }),
  };
}

describe('workerRevision', () => {
  it('prefers top-level executionRevision over legacy delegation.executionRevision', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    const run = makeRunRecord({
      id: workerId,
      executionRevision: 4,
      delegation: workerDelegation(parentId, workerId, 2),
    });
    expect(workerRevision(run)).toBe(4);
  });

  it('prefers top-level executionRevision 0 over legacy delegation.executionRevision', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    const run = makeRunRecord({
      id: workerId,
      executionRevision: 0,
      delegation: workerDelegation(parentId, workerId, 2),
    });
    expect(workerRevision(run)).toBe(0);
  });

  it('falls back to legacy delegation.executionRevision when top-level executionRevision is absent', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    const run = makeRunRecord({
      id: workerId,
      delegation: workerDelegation(parentId, workerId, 3),
    });
    expect(workerRevision(run)).toBe(3);
  });

  it('falls back to 0 when neither revision is set', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    expect(workerRevision(makeRunRecord({ id: workerId, delegation: workerDelegation(parentId, workerId) }))).toBe(0);
    expect(workerRevision(makeRunRecord({ id: randomUUID() }))).toBe(0);
  });
});

describe('parentReadiness for non-family supervisors', () => {
  it('blocks live or unterminated supervised tasks as outstanding and settled unacknowledged tasks as uncollected', () => {
    const supervisorId = randomUUID();
    const childId = randomUUID();
    const supervisor = makeRunRecord({ id: supervisorId, status: RUN_STATUS.running });
    const liveChild = makeRunRecord({ id: childId, status: RUN_STATUS.running, supervisorRunId: supervisorId });
    const settledChild = makeRunRecord({ id: childId, status: RUN_STATUS.done, supervisorRunId: supervisorId, executionRevision: 2 });

    expect(parentReadiness(supervisor, undefined, [{ workerId: childId, run: liveChild, terminated: false }]))
      .toEqual([{ workerId: childId, reason: 'outstanding' }]);
    expect(parentReadiness(supervisor, undefined, [{ workerId: childId, run: settledChild, terminated: false }]))
      .toEqual([{ workerId: childId, reason: 'outstanding' }]);
    expect(parentReadiness(supervisor, undefined, [{ workerId: childId, run: settledChild, terminated: true }]))
      .toEqual([{ workerId: childId, reason: 'uncollected' }]);
  });

  it('passes once supervisor workerAcknowledgements matches workerId, revision, and status', () => {
    const supervisorId = randomUUID();
    const childId = randomUUID();
    const supervisor = makeRunRecord({
      id: supervisorId,
      status: RUN_STATUS.running,
      workerAcknowledgements: [{ workerId: childId, revision: 2, status: RUN_STATUS.done, observedAt: T1 }],
    });
    const child = makeRunRecord({ id: childId, status: RUN_STATUS.done, supervisorRunId: supervisorId, executionRevision: 2 });

    expect(parentReadiness(supervisor, undefined, [{ workerId: childId, run: child, terminated: true }])).toEqual([]);

    // Revision bump invalidates the acknowledgement.
    const bumped = { ...child, executionRevision: 3 };
    expect(parentReadiness(supervisor, undefined, [{ workerId: childId, run: bumped, terminated: true }]))
      .toEqual([{ workerId: childId, reason: 'uncollected' }]);
  });
});
