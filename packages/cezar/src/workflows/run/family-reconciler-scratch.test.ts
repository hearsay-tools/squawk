import { expect, it, vi } from 'vitest';
import { unused } from '../unused.testkit.ts';
import { boundaryOrderFixture } from './boundary-order.testkit.ts';
import { FamilyReconciler } from './family-reconciler.ts';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';

// hearsay-tools/squawk#3909: restart recovery fails an interrupted turn, then continues the task.
// The `failed` record it writes in between must not reap the scratch the continued task still uses;
// a live restart lost the task temp directory this way. The reap waits for recovery to end and
// then reads the run again.
type Host = ConstructorParameters<typeof FamilyReconciler>[1];

function reconcilerFixture() {
  const f = boundaryOrderFixture();
  const reap = vi.fn();
  let recovering = true;
  const waitEngine = { cancelAll: () => undefined, resolvePeerWaits: () => undefined } as unknown as Host['waitEngine'];
  const reconciler = new FamilyReconciler(f.context, unused<Host>('family host', {
    reapTerminalScratch: reap, waitEngine, active: () => undefined, recoveringRun: () => recovering,
  }));
  const failed = { ...f.store.getRun(f.run.id)!, status: RUN_STATUS.failed };
  return { reconciler, reap, failed, endRecovery: () => { recovering = false; } };
}

it('defers the scratch reap of a run that recovery holds, then reaps it once after recovery', () => {
  const { reconciler, reap, failed, endRecovery } = reconcilerFixture();
  reconciler.onDelegationRun(failed);
  reconciler.onDelegationRun(failed);
  expect(reap).not.toHaveBeenCalled();
  endRecovery();
  reconciler.reapDeferredScratch();
  reconciler.reapDeferredScratch();
  expect(reap.mock.calls).toEqual([[failed.id]]);
  reconciler.dispose();
});

it('reaps at once outside recovery', () => {
  const { reconciler, reap, failed, endRecovery } = reconcilerFixture();
  endRecovery();
  reconciler.onDelegationRun(failed);
  expect(reap.mock.calls).toEqual([[failed.id]]);
  reconciler.dispose();
});

it('reconciles the settled family first and then every other live family in memory once on run.execution-ended', () => {
  const f = boundaryOrderFixture();
  const otherRoot = f.store.createRun({
    title: 'other family',
    workflow: 'quick-task',
    task: 'other family',
    steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
  });
  f.store.commitDelegation([
    { id: f.run.id, delegation: { role: 'root', permissions: [], receipts: [] } },
    { id: otherRoot.id, delegation: { role: 'root', permissions: [], receipts: [] } },
  ]);
  const reconcileWorkerWaits = vi.fn();
  const waitEngine = { cancelAll: () => undefined, resolvePeerWaits: () => undefined } as unknown as Host['waitEngine'];
  const reconciler = new FamilyReconciler(f.context, unused<Host>('family host', {
    reapTerminalScratch: () => undefined,
    waitEngine,
    active: () => undefined,
    recoveringRun: () => false,
    reconcileWorkerWaits,
  }));
  const ended = { ...f.store.getRun(f.run.id)!, status: RUN_STATUS.done };
  reconciler.onExecutionEnded({ runId: ended.id, run: ended, revision: 0, status: RUN_STATUS.done, settled: true });
  expect(reconcileWorkerWaits.mock.calls).toEqual([[f.run.id], [otherRoot.id]]);
  reconciler.dispose();
});

it('still reconciles families and resolves peer waits when terminal scratch reap throws on run.execution-ended', () => {
  const f = boundaryOrderFixture();
  f.store.commitDelegation([{ id: f.run.id, delegation: { role: 'root', permissions: [], receipts: [] } }]);
  const reconcileWorkerWaits = vi.fn();
  const resolvePeerWaits = vi.fn();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const waitEngine = { cancelAll: () => undefined, resolvePeerWaits } as unknown as Host['waitEngine'];
  const reconciler = new FamilyReconciler(f.context, unused<Host>('family host', {
    reapTerminalScratch: () => { throw new Error('injected: scratch gate failed'); },
    waitEngine,
    active: () => undefined,
    recoveringRun: () => false,
    reconcileWorkerWaits,
  }));
  try {
    const ended = { ...f.store.getRun(f.run.id)!, status: RUN_STATUS.done };
    expect(() => reconciler.onExecutionEnded({ runId: ended.id, run: ended, revision: 0, status: RUN_STATUS.done, settled: true })).not.toThrow();
    expect(reconcileWorkerWaits.mock.calls).toEqual([[f.run.id]]);
    expect(resolvePeerWaits).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    reconciler.dispose();
  }
});
