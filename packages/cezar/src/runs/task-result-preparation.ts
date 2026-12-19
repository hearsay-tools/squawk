/**
 * Core pre-removal task result capture and post-removal state update (E2 hearsay-tools/squawk#4629).
 * Replaces `delegation/removal-slot.ts` (`workerEvidencePreparation`) in `built-in-run-slots.ts`
 * so every task snapshots its result before its worktree is removed.
 */
import type { ReclaimContext, ReclaimPreparation, ReclaimStore } from './removal-slots.ts';
import type { RunRecord } from './store.ts';
import { buildTaskResult, taskExecutionRevision } from './task-result-builder.ts';
import { withWorktreeDeleted } from './task-result-transforms.ts';

/**
 * Capture and commit a task's result snapshot before its worktree is removed.
 * Commits through `store.taskResults.commit` without `acknowledge`, so reclaim never writes
 * `workerAcknowledgements` and never clears a supervisor's done gate.
 * Fails closed (throws) when the diff snapshot cannot be captured or committed.
 */
export async function captureTaskResultBeforeRemoval(
  repoRoot: string,
  store: ReclaimStore,
  run: RunRecord,
): Promise<void> {
  const isWorker = run.delegation?.role === 'worker';
  if (!isWorker && (run.worktree === false || !run.worktreePath)) return;
  const built = await buildTaskResult(repoRoot, store, run, { isActive: false, requireLiveDiff: true });
  if (built.diffSnapshot === undefined || built.result.diff.state !== 'available') {
    const detail = built.result.diff.state === 'unavailable' && built.result.diff.detail
      ? `: ${built.result.diff.detail}`
      : '';
    throw new Error(`${isWorker ? 'Worker evidence was not saved' : 'Task result diff was not saved'}${detail}`);
  }
  const parentId = run.delegation?.role === 'worker' ? run.delegation.parentRunId : undefined;
  store.taskResults.commit(run.id, built.result, built.diffSnapshot, parentId ? { parentId } : undefined);
}

/**
 * Update a task's stored result after its worktree directory has been removed:
 * sets `workspace.state` and `head.state` to `'deleted'` while preserving `diffSnapshot` and any
 * historical `head.sha`. Never writes `workerAcknowledgements`.
 */
export function markTaskResultWorktreeDeleted(
  store: Pick<ReclaimStore, 'taskResults'>,
  run: RunRecord,
  observedAt?: string,
): void {
  if (!run.result) return;
  const parentId = run.delegation?.role === 'worker' ? run.delegation.parentRunId : undefined;
  const stored = store.taskResults.read(run.id, parentId ? { parentId } : undefined);
  if (!stored || stored.result.revision !== taskExecutionRevision(run) || stored.result.status !== run.status) return;
  if (stored.result.workspace.state === 'deleted' && stored.result.head.state === 'deleted') return;
  if (stored.result.diff.state === 'available' && stored.diffSnapshot === undefined) return;
  store.taskResults.commit(
    run.id,
    withWorktreeDeleted(stored.result, observedAt),
    stored.diffSnapshot,
    parentId ? { parentId } : undefined,
  );
}

/**
 * Reclaim preparation for every task: snapshots the task's result before its worktree is removed.
 * Capture or commit failure keeps the worktree for retry unless `discardWork: true` (owner D5).
 */
export const taskResultPreparation: ReclaimPreparation = {
  name: 'task result',
  async prepare(run: RunRecord, { repoRoot, store, discardWork }: ReclaimContext): Promise<void> {
    try {
      await captureTaskResultBeforeRemoval(repoRoot, store, run);
    } catch (error) {
      if (discardWork) return;
      throw error;
    }
  },
};
