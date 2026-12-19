// real-clock: all instants are passed explicitly into reconcileTaskWait; Date.now() is never read.
import { describe, expect, it } from 'vitest';
import type { StoredTaskResult, TaskWaitEntry } from '@open-mercato/cezar-contract';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePeerWait, makeRequestWait, makeTaskWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { RunRecord } from '../../runs/store.ts';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from '../../built-in-wait-kinds.ts';
import { chargesBudget } from '../waits.ts';
import { allSupervisedTargetsDestroyed, reconcileTaskWait, type TaskWaitReconcileStore } from './task-wait-reconcile.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();

const ROOT_ID = '10000000-0000-4000-8000-000000000001';
const W1 = '20000000-0000-4000-8000-000000000001';
const W2 = '20000000-0000-4000-8000-000000000002';
const P1 = '30000000-0000-4000-8000-000000000001';
const P2 = '30000000-0000-4000-8000-000000000002';
const MSG_ID = '40000000-0000-4000-8000-000000000001';
const NOW = '2026-12-03T10:02:00.000Z';
const DEADLINE = '2026-12-03T10:10:00.000Z';
const PAST_DEADLINE = '2026-12-03T10:01:00.000Z';

function makeStore(opts: {
  runs: Record<string, RunRecord>;
  unreadable?: string[];
  completedWorkers?: string[];
  deletedResults?: Record<string, StoredTaskResult>;
}): TaskWaitReconcileStore {
  const unreadableSet = new Set(opts.unreadable ?? []);
  const completedSet = new Set(opts.completedWorkers ?? []);
  return {
    getRun: (id) => opts.runs[id],
    isUnreadable: (id) => unreadableSet.has(id),
    workerExecutions: {
      readWorkerExecution: (id) => completedSet.has(id) ? { generation: 'g1', phase: 'complete' } : undefined,
    },
    claims: { runOwnership: () => 'held' },
    taskResults: {
      read: (runId, readOpts) => {
        if (readOpts?.scope !== 'deleted') return undefined;
        const result = opts.deletedResults?.[runId];
        return result ? { result } : undefined;
      },
    },
  };
}

function workerRun(id: string, status: RunRecord['status'], revision = 0, extra: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({
    id,
    status,
    executionRevision: revision,
    delegation: {
      role: 'worker',
      permissions: [],
      parentRunId: ROOT_ID,
      executionRevision: revision,
      workspace: { kind: 'owned-isolated', ownerRunId: id, resourceId: id, path: '/w', branch: 'cez/w', baselineSha: 'a'.repeat(40) },
    },
    ...extra,
  });
}

function rootRun(id = ROOT_ID, extra: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({
    id,
    status: RUN_STATUS.waiting,
    delegation: { role: 'root', permissions: ['wait'], receipts: [] },
    ...extra,
  });
}

describe('reconcileTaskWait', () => {
  it('resolves supervised waits for settled, attention, and all/any/one modes', () => {
    const parent = rootRun();
    const w1 = workerRun(W1, RUN_STATUS.done, 0);
    const w2 = workerRun(W2, RUN_STATUS.running, 0, { hasPendingPermission: true });
    const store = makeStore({ runs: { [ROOT_ID]: parent, [W1]: w1, [W2]: w2 }, completedWorkers: [W1] });
    const ctx = { store, isActive: () => false, now: NOW };

    // mode: 'all', for: ['settled'] -> records W1 settled, stays open waiting for W2.
    const allWait = makeTaskWait({ ids: [W1, W2], mode: 'all', for: ['settled'], relation: 'supervised', deadline: DEADLINE, revisions: [{ taskId: W1, revision: 0 }, { taskId: W2, revision: 0 }] });
    const partial = reconcileTaskWait(parent, allWait, ctx);
    expect(partial.reason).toBeUndefined();
    expect(partial.entry.outcomes).toHaveLength(1);
    expect(partial.entry.outcomes[0]).toMatchObject({ taskId: W1, reason: 'settled', status: RUN_STATUS.done });

    // mode: 'all', for: ['attention', 'settled'] -> W1 settled AND W2 needs permission -> resolves!
    const attAll = makeTaskWait({ ids: [W1, W2], mode: 'all', for: ['attention', 'settled'], relation: 'supervised', deadline: DEADLINE, revisions: [{ taskId: W1, revision: 0 }, { taskId: W2, revision: 0 }] });
    const doneAtt = reconcileTaskWait(parent, attAll, ctx);
    expect(doneAtt.reason).toBe('outcome');
    expect(doneAtt.entry.outcomes).toHaveLength(2);
    expect(doneAtt.entry.outcomes[1]).toMatchObject({ taskId: W2, reason: 'attention', attention: 'permission' });

    // mode: 'one', for: ['attention'] -> W2 needs permission -> resolves.
    const oneAtt = makeTaskWait({ ids: [W2], mode: 'one', for: ['attention'], relation: 'supervised', deadline: DEADLINE, revisions: [{ taskId: W2, revision: 0 }] });
    expect(reconcileTaskWait(parent, oneAtt, ctx).reason).toBe('outcome');
  });

  it('tracks revision bumps and drops stale outcomes when a supervised worker resumes', () => {
    const parent = rootRun();
    // W1 was previously recorded settled at revision 0, then resumed to revision 1 (running).
    const w1 = workerRun(W1, RUN_STATUS.running, 1);
    const w2 = workerRun(W2, RUN_STATUS.running, 0);
    const store = makeStore({ runs: { [ROOT_ID]: parent, [W1]: w1, [W2]: w2 } });
    const wait = makeTaskWait({
      ids: [W1, W2],
      mode: 'all',
      for: ['settled'],
      relation: 'supervised',
      deadline: DEADLINE,
      revisions: [{ taskId: W1, revision: 0 }, { taskId: W2, revision: 0 }],
      outcomes: [{ taskId: W1, revision: 0, reason: 'settled', relation: 'supervised', status: RUN_STATUS.done, observedAt: '2026-12-03T10:00:30.000Z' }],
    });
    const res = reconcileTaskWait(parent, wait, { store, isActive: () => true, now: NOW });
    expect(res.reason).toBeUndefined();
    expect(res.entry.revisions).toEqual([{ taskId: W1, revision: 1 }, { taskId: W2, revision: 0 }]);
    expect(res.entry.outcomes).toEqual([]);
  });

  it('reads retained deleted-worker results, marks missing targets deleted, and keeps unreadable targets pending', () => {
    const parent = rootRun();
    const retained: StoredTaskResult = {
      taskId: W1,
      parentRunId: ROOT_ID,
      revision: 2,
      status: RUN_STATUS.done,
      outcome: 'completed',
      lastExecutionOutcome: 'completed',
      baselineSha: 'a'.repeat(40),
      workspace: { kind: 'owned', state: 'deleted', resourceId: W1, path: '/w', branch: 'cez/w', baselineSha: 'a'.repeat(40) },
      settled: true,
      partial: false,
      observedAt: '2026-12-03T10:01:00.000Z',
      cleanup: 'complete',
      artifacts: { state: 'unavailable', reason: 'missing' },
      diff: { state: 'unavailable', reason: 'missing' },
      summary: { state: 'unavailable', reason: 'missing' },
      head: { state: 'unavailable', reason: 'missing' },
    };
    const store = makeStore({
      runs: { [ROOT_ID]: parent },
      unreadable: [W2],
      deletedResults: { [W1]: retained },
    });
    const wait = makeTaskWait({
      ids: [W1, W2],
      mode: 'all',
      for: ['settled'],
      relation: 'supervised',
      deadline: DEADLINE,
      revisions: [{ taskId: W1, revision: 0 }, { taskId: W2, revision: 0 }],
    });
    const res = reconcileTaskWait(parent, wait, { store, isActive: () => false, now: NOW });
    // W1 settled from retained result, W2 unreadable -> stays pending!
    expect(res.reason).toBeUndefined();
    expect(res.entry.revisions).toEqual([{ taskId: W1, revision: 2 }, { taskId: W2, revision: 0 }]);
    expect(res.entry.outcomes).toEqual([
      expect.objectContaining({ taskId: W1, revision: 2, reason: 'settled', status: RUN_STATUS.done }),
    ]);

    // A missing (readable) target with no retained result resolves as 'deleted'.
    const storeDeleted = makeStore({ runs: { [ROOT_ID]: parent } });
    const singleWait = makeTaskWait({ ids: [W2], mode: 'one', for: ['settled'], relation: 'supervised', deadline: DEADLINE, revisions: [{ taskId: W2, revision: 0 }] });
    const delRes = reconcileTaskWait(parent, singleWait, { store: storeDeleted, isActive: () => false, now: NOW });
    expect(delRes.reason).toBe('outcome');
    expect(delRes.entry.outcomes).toEqual([expect.objectContaining({ taskId: W2, reason: 'deleted' })]);
  });

  it('gives peer message precedence over settled across named peer targets and supports peer mode all', () => {
    const p1Settled = rootRun(P1, { status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } });
    const p2Running = rootRun(P2, { status: RUN_STATUS.running });
    const waiter = rootRun(ROOT_ID, {
      agentInputs: [{
        id: MSG_ID,
        parentRunId: ROOT_ID,
        // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
        source: 'agent',
        text: 'hello peer',
        createdAt: NOW,
        conversation: { senderRunId: P2, recipientRunId: ROOT_ID, kind: 'progress', relationship: 'peer' },
      }],
    });
    const store = makeStore({ runs: { [ROOT_ID]: waiter, [P1]: p1Settled, [P2]: p2Running } });

    const anyPeer = makePeerWait({ ids: [P1, P2], mode: 'any', deadline: DEADLINE, revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }] });
    const anyRes = reconcileTaskWait(waiter, anyPeer, { store, isActive: (id) => id === P2, now: NOW });
    expect(anyRes.reason).toBe('outcome');
    // Message from P2 wins over P1 settled even though P1 is listed first.
    expect(anyRes.entry.outcomes).toEqual([
      expect.objectContaining({ taskId: P2, reason: 'message', messageId: MSG_ID, relation: 'peer' }),
    ]);

    // mode: 'all' collects both P2's message and P1's settlement and resolves.
    const allPeer = makePeerWait({ ids: [P1, P2], mode: 'all', deadline: DEADLINE, revisions: [{ taskId: P1, revision: 0 }, { taskId: P2, revision: 0 }] });
    const allRes = reconcileTaskWait(waiter, allPeer, { store, isActive: (id) => id === P2, now: NOW });
    expect(allRes.reason).toBe('outcome');
    expect(allRes.entry.outcomes).toHaveLength(2);
  });

  it('skips provider-owned, consumed, or live-claimed peer messages while matching newer undelivered messages', () => {
    const p2Running = rootRun(P2, { status: RUN_STATUS.running });
    const ownedId = '40000000-0000-4000-8000-000000000010';
    const claimedId = '40000000-0000-4000-8000-000000000011';
    const freshId = '40000000-0000-4000-8000-000000000012';
    const waiter = rootRun(ROOT_ID, {
      agentInputs: [
        {
          id: ownedId,
          parentRunId: ROOT_ID,
          // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
          source: 'agent',
          text: 'opening wake message',
          createdAt: NOW,
          conversation: { senderRunId: P2, recipientRunId: ROOT_ID, kind: 'progress', relationship: 'peer' },
        },
        {
          id: claimedId,
          parentRunId: ROOT_ID,
          // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
          source: 'agent',
          text: 'claimed via inbox',
          createdAt: NOW,
          inboxClaim: { receiptId: 'r-1', generation: 'g-1', expiresAt: DEADLINE },
          conversation: { senderRunId: P2, recipientRunId: ROOT_ID, kind: 'progress', relationship: 'peer' },
        },
      ],
    });
    const store = makeStore({ runs: { [ROOT_ID]: waiter, [P2]: p2Running } });
    const wait = makePeerWait({ ids: [P2], mode: 'one', deadline: DEADLINE, revisions: [{ taskId: P2, revision: 0 }] });

    // Both inputs are ineligible (provider-owned or live-claimed) -> wait stays open.
    const open = reconcileTaskWait(waiter, wait, { store, isActive: () => true, now: NOW, isInputOwned: (id) => id === ownedId });
    expect(open.reason).toBeUndefined();
    expect(open.entry.outcomes).toEqual([]);

    // Once the inbox claim expires (past DEADLINE when wait deadline is later), the claimed message becomes eligible.
    const laterWait = makePeerWait({ ids: [P2], mode: 'one', deadline: '2026-12-03T10:30:00.000Z', revisions: [{ taskId: P2, revision: 0 }] });
    const afterExpiry = reconcileTaskWait(waiter, laterWait, { store, isActive: () => true, now: '2026-12-03T10:15:00.000Z', isInputOwned: (id) => id === ownedId });
    expect(afterExpiry.reason).toBe('outcome');
    expect(afterExpiry.entry.outcomes).toEqual([expect.objectContaining({ taskId: P2, reason: 'message', messageId: claimedId })]);

    // A new undelivered, unowned peer message resolves immediately even while the earlier message is provider-owned.
    const waiterWithFresh = rootRun(ROOT_ID, {
      agentInputs: [
        ...waiter.agentInputs!,
        {
          id: freshId,
          parentRunId: ROOT_ID,
          // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
          source: 'agent',
          text: 'new message',
          createdAt: NOW,
          conversation: { senderRunId: P2, recipientRunId: ROOT_ID, kind: 'progress', relationship: 'peer' },
        },
      ],
    });
    const withFresh = reconcileTaskWait(waiterWithFresh, wait, {
      store: makeStore({ runs: { [ROOT_ID]: waiterWithFresh, [P2]: p2Running } }),
      isActive: () => true,
      now: NOW,
      isInputOwned: (id) => id === ownedId,
    });
    expect(withFresh.reason).toBe('outcome');
    expect(withFresh.entry.outcomes).toEqual([expect.objectContaining({ taskId: P2, reason: 'message', messageId: freshId })]);
  });

  it('resolves timeout at deadline while keeping already-observed partial outcomes', () => {
    const parent = rootRun();
    const w1 = workerRun(W1, RUN_STATUS.done, 0);
    const w2 = workerRun(W2, RUN_STATUS.running, 0);
    const store = makeStore({ runs: { [ROOT_ID]: parent, [W1]: w1, [W2]: w2 }, completedWorkers: [W1] });
    const wait = makeTaskWait({ ids: [W1, W2], mode: 'all', for: ['settled'], relation: 'supervised', deadline: PAST_DEADLINE, revisions: [{ taskId: W1, revision: 0 }, { taskId: W2, revision: 0 }] });
    const res = reconcileTaskWait(parent, wait, { store, isActive: (id) => id === W2, now: NOW });
    expect(res.reason).toBe('timeout');
    expect(res.entry.outcomes).toHaveLength(1);
    expect(res.entry.outcomes[0]?.taskId).toBe(W1);
  });

  it('cancels supervised waits only when executing turn and every supervised target is destroyed', () => {
    const parent = rootRun();
    const destroyedW1 = workerRun(W1, RUN_STATUS.done, 0);
    if (destroyedW1.delegation?.role === 'worker') {
      destroyedW1.delegation = { ...destroyedW1.delegation, destroy: { requestedAt: NOW, phase: 'complete', remaining: [] } };
    }
    const store = makeStore({ runs: { [ROOT_ID]: parent, [W1]: destroyedW1 } });
    const supWait: TaskWaitEntry = makeTaskWait({ ids: [W1], relation: 'supervised' });
    const peerWait: TaskWaitEntry = makePeerWait({ ids: [W1] });
    expect(allSupervisedTargetsDestroyed(parent, supWait, store, () => true)).toBe(true);
    expect(allSupervisedTargetsDestroyed(parent, supWait, store, () => false)).toBe(false);
    expect(allSupervisedTargetsDestroyed(parent, peerWait, store, () => true)).toBe(false);
  });

  it('charges wake budget only for peer task outcomes (supervised waits, peer timeouts, and request waits are free)', () => {
    expect(chargesBudget(makeTaskWait({ relation: 'supervised', phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } }))).toBe(false);
    expect(chargesBudget(makeTaskWait({ relation: 'supervised', phase: WAIT_PHASE.resolved, result: { reason: 'timeout' } }))).toBe(false);
    expect(chargesBudget(makePeerWait({ phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } }))).toBe(true);
    expect(chargesBudget(makePeerWait({ phase: WAIT_PHASE.resolved, result: { reason: 'timeout' } }))).toBe(false);
    expect(chargesBudget(makeRequestWait({ phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } }))).toBe(false);
  });
});
