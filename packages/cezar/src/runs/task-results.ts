/**
 * Task-owned result storage topic (`store.taskResults`, E2 hearsay-tools/squawk#4628):
 * - Writes new snapshots to `runs/<runId>-results/<snapshotId>.json` (0o700 dir, 0o600 file)
 *   with a `run.result` pointer on the task's own `RunRecord`.
 * - Reads check `runs/<runId>-results/` first and fall back to legacy
 *   `parent.delegation.results[]` + `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json`.
 * - Enforces hardened reads (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `isFile()`, 3 MiB cap,
 *   `upgradeRemovedRunnerResult`, fallback path rebind, pointer equality).
 */
import type { RunRecord, StoredTaskResult, TaskResultFile, TaskResultReference, WorkerCollectedResult } from '@open-mercato/cezar-contract';
import { workerResultFileSchema } from '@open-mercato/cezar-contract/delegation';
import { taskResultFileSchema, taskResultIdSchema, workerResultToStoredTaskResult } from '@open-mercato/cezar-contract/task-result';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { runDataDir } from '../project-paths.ts';
import { upgradeRemovedRunnerResult } from './legacy-run-rows.ts';
import type { TaskResults } from './ports.ts';
import { bindTaskResultPath, bindWorkerResultPath, taskResultsDirectory, workerResultsDirectory } from './project-run-sources.ts';
import type { CommitSource } from './run-persistence.ts';
import { commitStoreTaskResult } from './task-result-commit.ts';
import { commitStoreWorkerResult } from './worker-result-commit.ts';

const MAX_RESULT_FILE_BYTES = 3_145_728;
type WorkerResultFile = z.infer<typeof workerResultFileSchema>;

/** Store capabilities required by `TaskResultsTopic`; no import of `store.ts`. */
export interface TaskResultsState {
  peek(id: string): RunRecord | undefined;
  hasRun(id: string): boolean;
  isFallbackRun(id: string): boolean;
  hasFallbackRun(id: string): boolean;
  writeDir(id: string): string;
  sourceDataDir(id: string): string;
  redactTaskResult(value: StoredTaskResult): StoredTaskResult;
  redactWorkerResult(value: WorkerCollectedResult): WorkerCollectedResult;
  redactText(text: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource): void;
}

/** Read a regular non-symlink file capped at 3 MiB without blocking on FIFOs. */
function readBoundedRegularFile(path: string): string | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_RESULT_FILE_BYTES) return undefined;
    const buffer = Buffer.allocUnsafe(Math.min(info.size + 1, MAX_RESULT_FILE_BYTES + 1));
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (read === 0) break;
      offset += read;
    }
    if (offset > MAX_RESULT_FILE_BYTES) return undefined;
    return buffer.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function matchesTaskPointer(file: TaskResultFile, runId: string, reference: TaskResultReference): boolean {
  const { result, diffSnapshot } = file;
  const idMatches = 'taskId' in result
    ? result.taskId === runId
    : result.workerId === runId && result.workspace.ownerRunId === runId;
  if (!idMatches || result.revision !== reference.revision || result.observedAt !== reference.observedAt) return false;
  if (result.diff.state === 'available' && (result.diff.snapshotId !== reference.snapshotId || diffSnapshot === undefined)) return false;
  return true;
}

function isWorkerResultFile(file: TaskResultFile, parentId: string, workerId: string): file is WorkerResultFile {
  return 'workerId' in file.result && file.result.workerId === workerId && file.result.parentRunId === parentId;
}

export class TaskResultsTopic implements TaskResults {
  constructor(private readonly dataDir: string, private readonly state: TaskResultsState) {}

  private taskResultsDir(runId: string, write = false, familyId?: string): string {
    let baseDir: string;
    if (write) {
      // Assert the owning family is writable before touching disk, then use the task's own dir.
      this.state.writeDir(familyId && !this.state.hasRun(runId) ? familyId : runId);
      baseDir = runDataDir(this.dataDir, runId);
    } else if (!this.state.hasRun(runId) && familyId) {
      baseDir = this.state.isFallbackRun(familyId) ? this.state.sourceDataDir(familyId) : runDataDir(this.dataDir, runId);
    } else {
      baseDir = this.state.sourceDataDir(runId);
    }
    return taskResultsDirectory(baseDir, runId, write);
  }

  private legacyWorkerResultsDir(parentId: string): string {
    return workerResultsDirectory(this.state.sourceDataDir(parentId), parentId, false);
  }

  taskResultSnapshotPath(runId: string, snapshotId: string): string {
    return join(runDataDir(this.dataDir, runId), 'runs', `${taskResultIdSchema.parse(runId)}-results`, `${z.uuid().parse(snapshotId)}.json`);
  }

  workerResultSnapshotPath(parentId: string, workerId: string, snapshotId: string): string {
    z.uuid().parse(parentId);
    return this.taskResultSnapshotPath(z.uuid().parse(workerId), snapshotId);
  }

  private readTaskOwnedFile(runId: string, reference: TaskResultReference, familyId?: string): TaskResultFile | undefined {
    try {
      const path = join(this.taskResultsDir(runId, false, familyId), `${z.uuid().parse(reference.snapshotId)}.json`);
      const raw = readBoundedRegularFile(path);
      if (raw === undefined) return undefined;
      const file = taskResultFileSchema.parse(upgradeRemovedRunnerResult(JSON.parse(raw)));
      const fallbackCheckId = familyId && !this.state.hasRun(runId) ? familyId : runId;
      if (!bindTaskResultPath(file.result.diff, this.dataDir, this.state.hasFallbackRun(fallbackCheckId), runId, path)) return undefined;
      if (!matchesTaskPointer(file, runId, reference)) return undefined;
      return file;
    } catch {
      return undefined;
    }
  }

  /** Read a legacy pre-E2 worker snapshot from `runs/<parentId>-worker-results/`. */
  readLegacyWorkerResultFile(parentId: string, workerId: string): WorkerResultFile | undefined {
    const parent = this.state.peek(parentId);
    if (parent?.delegation?.role !== 'root' || !parent.delegation.receipts.some(receipt => receipt.workerId === workerId)) return undefined;
    const reference = parent.delegation.results?.find(result => result.workerId === workerId);
    if (!reference) return undefined;
    try {
      const path = join(this.legacyWorkerResultsDir(parentId), `${z.uuid().parse(workerId)}.${z.uuid().parse(reference.snapshotId)}.json`);
      const raw = readBoundedRegularFile(path);
      if (raw === undefined) return undefined;
      const file = workerResultFileSchema.parse(upgradeRemovedRunnerResult(JSON.parse(raw)));
      if (!bindWorkerResultPath(file.result.diff, this.dataDir, this.state.hasFallbackRun(parentId), parentId, path)) return undefined;
      if (file.result.parentRunId !== parentId || file.result.workerId !== workerId || file.result.workspace.ownerRunId !== workerId ||
        file.result.revision !== reference.revision || file.result.observedAt !== reference.observedAt ||
        (file.result.diff.state === 'available' && (file.result.diff.snapshotId !== reference.snapshotId || file.diffSnapshot === undefined))) {
        return undefined;
      }
      return file;
    } catch {
      return undefined;
    }
  }

  readLegacyWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    return this.readLegacyWorkerResultFile(parentId, workerId)?.result;
  }

  readTaskResult(runId: string): { result: StoredTaskResult; diffSnapshot?: string } | undefined {
    const run = this.state.peek(runId);
    if (!run) return undefined;
    if (run.result) {
      const file = this.readTaskOwnedFile(runId, run.result);
      if (!file) return undefined;
      const result = 'taskId' in file.result ? file.result : workerResultToStoredTaskResult(file.result, file.diffSnapshot);
      return { result, ...(file.diffSnapshot === undefined ? {} : { diffSnapshot: file.diffSnapshot }) };
    }
    if (run.delegation?.role === 'worker') {
      const legacy = this.readLegacyWorkerResultFile(run.delegation.parentRunId, runId);
      if (!legacy) return undefined;
      return {
        result: workerResultToStoredTaskResult(legacy.result, legacy.diffSnapshot),
        ...(legacy.diffSnapshot === undefined ? {} : { diffSnapshot: legacy.diffSnapshot }),
      };
    }
    return undefined;
  }

  readTaskResultDiff(runId: string): string | undefined {
    return this.readTaskResult(runId)?.diffSnapshot;
  }

  commitTaskResult(runId: string, value: StoredTaskResult, diffSnapshot?: string, opts: { ignoreCleanup?: boolean } = {}): StoredTaskResult {
    return commitStoreTaskResult({
      redactTaskResult: (result) => this.state.redactTaskResult(result),
      peek: (id) => this.state.peek(id),
      readTaskOwnedFile: (id, reference) => this.readTaskOwnedFile(id, reference),
      redactText: (text) => this.state.redactText(text),
      taskResultSnapshotPath: (id, snapshotId) => this.taskResultSnapshotPath(id, snapshotId),
      taskResultsDir: (id) => this.taskResultsDir(id, true),
      commitIndex: (input, source) => this.state.commitIndex(input, source),
    }, runId, value, diffSnapshot, opts);
  }

  /** Read a worker's stored snapshot: task-owned `<workerId>-results/` first, then legacy `<parentId>-worker-results/`. */
  readWorkerResultFile(parentId: string, workerId: string): WorkerResultFile | undefined {
    const parent = this.state.peek(parentId);
    if (parent?.delegation?.role !== 'root' || !parent.delegation.receipts.some(receipt => receipt.workerId === workerId)) return undefined;
    const worker = this.state.peek(workerId);
    if (worker) {
      if (worker.result) {
        const file = this.readTaskOwnedFile(workerId, worker.result, parentId);
        return file && isWorkerResultFile(file, parentId, workerId) ? file : undefined;
      }
      return this.readLegacyWorkerResultFile(parentId, workerId);
    }
    const reference = parent.delegation.results?.find(entry => entry.workerId === workerId);
    if (!reference) return undefined;
    const owned = this.readTaskOwnedFile(workerId, reference, parentId);
    if (owned && isWorkerResultFile(owned, parentId, workerId)) return owned;
    return this.readLegacyWorkerResultFile(parentId, workerId);
  }

  readWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    return this.readWorkerResultFile(parentId, workerId)?.result;
  }

  readWorkerResultDiff(parentId: string, workerId: string): string | undefined {
    return this.readWorkerResultFile(parentId, workerId)?.diffSnapshot;
  }

  commitWorkerResult(
    parentId: string,
    value: WorkerCollectedResult,
    diffSnapshot?: string,
    opts: { ignoreCleanup?: boolean; acknowledge?: boolean; retainOnParent?: boolean } = {},
  ): WorkerCollectedResult {
    return commitStoreWorkerResult({
      redactResult: (result) => this.state.redactWorkerResult(result),
      peek: (id) => this.state.peek(id),
      readWorkerResultFile: (id, workerId) => this.readWorkerResultFile(id, workerId),
      readWorkerResult: (id, workerId) => this.readWorkerResult(id, workerId),
      redactText: (text) => this.state.redactText(text),
      workerResultSnapshotPath: (id, workerId, snapshotId) => this.workerResultSnapshotPath(id, workerId, snapshotId),
      workerResultsDir: (workerId) => this.taskResultsDir(workerId, true, parentId),
      commitIndex: (input, source) => this.state.commitIndex(input, source),
    }, parentId, value, diffSnapshot, opts);
  }

  /** Complete replacement evidence can stand in for absent child history, never for a present execution. */
  readDeletedWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined {
    if (this.state.hasRun(workerId)) return undefined;
    const parent = this.state.peek(parentId);
    if (parent?.delegation?.role !== 'root' || parent.delegation.historyDeletion) return undefined;
    const deletion = parent.delegation.receipts.find(receipt => receipt.workerId === workerId)?.deletion;
    if (deletion?.phase !== 'complete') return undefined;
    const result = this.readWorkerResult(parentId, workerId);
    return result?.settled && ['review', 'done', 'failed', 'cancelled'].includes(result.status) &&
      result.cleanup === 'complete' && result.revision === deletion.revision &&
      result.workspace.resourceId === deletion.resourceId ? result : undefined;
  }
}
