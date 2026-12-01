/**
 * Core pre-removal task result capture and post-removal state update (E2 hearsay-tools/squawk#4629).
 * Replaces `delegation/removal-slot.ts` (`workerEvidencePreparation`) in `built-in-run-slots.ts`
 * so every task snapshots its result before its worktree is removed.
 */
import { randomUUID } from 'node:crypto';
import type { StoredTaskResult, WorkerCollectedResult } from '@open-mercato/cezar-contract';
import type { ReclaimContext, ReclaimPreparation, ReclaimStore } from './removal-slots.ts';
import type { RunRecord } from './store.ts';
import { buildTaskResult, taskExecutionRevision } from './task-result-builder.ts';

function monotonicObservedAt(previous: string, candidate?: string): string {
  const next = candidate ?? new Date().toISOString();
  return next >= previous ? next : previous;
}

/**
 * Capture and commit a task's result snapshot before its worktree is removed.
 * - Workers commit through `workerResults.commitWorkerResult` without `acknowledge`, so reclaim
 *   never writes `workerAcknowledgements` and never clears the supervisor's done gate.
 * - Non-workers commit through `taskResults.commitTaskResult`.
 * - Fails closed (throws) when the diff snapshot cannot be captured or committed.
 */
export async function captureTaskResultBeforeRemoval(
  repoRoot: string,
  store: ReclaimStore,
  run: RunRecord,
): Promise<void> {
  if (run.delegation?.role === 'worker') {
    const built = await buildTaskResult(repoRoot, store, run, { isActive: false, requireLiveDiff: true });
    if (!built.workerResult) throw new Error('Worker result was not built');
    if (built.diffSnapshot === undefined || built.workerResult.diff.state !== 'available') {
      const detail = built.workerResult.diff.state === 'unavailable' && built.workerResult.diff.detail
        ? `: ${built.workerResult.diff.detail}`
        : '';
      throw new Error(`Worker evidence was not saved${detail}`);
    }
    store.workerResults.commitWorkerResult(run.delegation.parentRunId, built.workerResult, built.diffSnapshot);
    return;
  }
  if (run.worktree === false || !run.worktreePath) return;
  const built = await buildTaskResult(repoRoot, store, run, { isActive: false, requireLiveDiff: true });
  if (built.diffSnapshot === undefined || built.result.diff.state !== 'available') {
    const detail = built.result.diff.state === 'unavailable' && built.result.diff.detail
      ? `: ${built.result.diff.detail}`
      : '';
    throw new Error(`Task result diff was not saved${detail}`);
  }
  store.taskResults.commitTaskResult(run.id, built.result, built.diffSnapshot);
}

function deletedHead<H extends StoredTaskResult['head'] | WorkerCollectedResult['head']>(
  head: H,
): { state: 'deleted'; reason: 'missing'; sha?: string } {
  const sha = 'sha' in head ? head.sha : undefined;
  return { state: 'deleted', reason: 'missing', ...(sha ? { sha } : {}) };
}

function markWorkerResultDeleted(
  workerResults: ReclaimStore['workerResults'],
  parentId: string,
  run: RunRecord,
  revision: number,
  observedAt?: string,
): void {
  const stored = workerResults.readWorkerResult(parentId, run.id);
  if (!stored || stored.revision !== revision || stored.status !== run.status) return;
  if (stored.workspace.state === 'deleted' && stored.head.state === 'deleted') return;
  const diffSnapshot = workerResults.readWorkerResultDiff(parentId, run.id);
  if (stored.diff.state === 'available' && diffSnapshot === undefined) return;
  const updated: WorkerCollectedResult = {
    ...stored,
    observedAt: monotonicObservedAt(stored.observedAt, observedAt),
    workspace: { ...stored.workspace, state: 'deleted' },
    head: deletedHead(stored.head),
    diff: stored.diff.state === 'available' ? { ...stored.diff, snapshotId: randomUUID() } : stored.diff,
  };
  workerResults.commitWorkerResult(parentId, updated, diffSnapshot);
}

function markPlainTaskResultDeleted(
  taskResults: ReclaimStore['taskResults'],
  run: RunRecord,
  revision: number,
  observedAt?: string,
): void {
  const stored = taskResults.readTaskResult(run.id);
  if (!stored || stored.result.revision !== revision || stored.result.status !== run.status) return;
  if (stored.result.workspace.state === 'deleted' && stored.result.head.state === 'deleted') return;
  if (stored.result.diff.state === 'available' && stored.diffSnapshot === undefined) return;
  const updated: StoredTaskResult = {
    ...stored.result,
    observedAt: monotonicObservedAt(stored.result.observedAt, observedAt),
    workspace: { ...stored.result.workspace, state: 'deleted' },
    head: deletedHead(stored.result.head),
    diff: stored.result.diff.state === 'available' ? { ...stored.result.diff, snapshotId: randomUUID() } : stored.result.diff,
  };
  taskResults.commitTaskResult(run.id, updated, stored.diffSnapshot);
}

/**
 * Update a task's stored result after its worktree directory has been removed:
 * sets `workspace.state` and `head.state` to `'deleted'` while preserving `diffSnapshot` and any
 * historical `head.sha`. Never writes `workerAcknowledgements`.
 */
export function markTaskResultWorktreeDeleted(
  store: Pick<ReclaimStore, 'taskResults' | 'workerResults'>,
  run: RunRecord,
  observedAt?: string,
): void {
  if (!run.result) return;
  const revision = taskExecutionRevision(run);
  if (run.delegation?.role === 'worker') {
    markWorkerResultDeleted(store.workerResults, run.delegation.parentRunId, run, revision, observedAt);
    return;
  }
  markPlainTaskResultDeleted(store.taskResults, run, revision, observedAt);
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
