/**
 * The worker-results view over `TaskResultsTopic` (hearsay-tools/squawk#4038, E2
 * hearsay-tools/squawk#4628). Preserves the `WorkerResults` port and `store.workerResults`
 * surface while delegating storage, legacy fallback, and atomic commits to `runs/task-results.ts`.
 */
import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import type { WorkerResults } from './ports.ts';
import type { TaskResultsTopic } from './task-results.ts';

export class WorkerResultsTopic implements WorkerResults {
  constructor(private readonly taskResults: TaskResultsTopic) {}

  workerResultSnapshotPath(parentId: string, workerId: string, snapshotId: string): string {
    return this.taskResults.workerResultSnapshotPath(parentId, workerId, snapshotId);
  }

  readWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    return this.taskResults.readWorkerResult(parentId, workerId);
  }

  readLegacyWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    return this.taskResults.readLegacyWorkerResult(parentId, workerId);
  }

  readWorkerResultDiff(parentId: string, workerId: string): string | undefined {
    return this.taskResults.readWorkerResultDiff(parentId, workerId);
  }

  commitWorkerResult(
    parentId: string,
    value: WorkerCollectedResult,
    diffSnapshot?: string,
    opts: { ignoreCleanup?: boolean; acknowledge?: boolean; retainOnParent?: boolean } = {},
  ): WorkerCollectedResult {
    return this.taskResults.commitWorkerResult(parentId, value, diffSnapshot, opts);
  }

  readDeletedWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    return this.taskResults.readDeletedWorkerResult(parentId, workerId);
  }
}
