/**
 * Task-owned result storage topic (`store.taskResults`, E2 hearsay-tools/squawk#4628):
 * - Unified 2-method `TaskResults` port (`read`, `commit`) over `StoredTaskResult`.
 * - Writes canonical `storedTaskResultFileSchema` snapshots to `runs/<runId>-results/<snapshotId>.json`
 *   (0o700 dir, 0o600 file) with `run.result` (plus optional parent retention/acknowledgement).
 * - Reads check `runs/<runId>-results/` first and fall back read-only to legacy pre-E2
 *   `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json` snapshots.
 */
import type { RunRecord, StoredTaskResult } from '@open-mercato/cezar-contract';
import { join } from 'node:path';
import { runDataDir } from '../project-paths.ts';
import type {
  TaskResultCommitOptions,
  TaskResultReadOptions,
  TaskResults,
  TaskResultSnapshot,
} from './ports.ts';
import { taskResultsDirectory } from './project-run-sources.ts';
import type { CommitSource } from './run-persistence.ts';
import { commitStoreTaskResult, verifyDeletedTaskResult } from './task-result-commit.ts';
import { readLegacyWorkerSnapshot, readTaskOwnedSnapshot } from './task-result-snapshot-io.ts';
import { isFamilyRecord } from './task-rights.ts';

/** Store capabilities required by `TaskResultsTopic`; no import of `store.ts`. */
export interface TaskResultsState {
  peek(id: string): RunRecord | undefined;
  hasRun(id: string): boolean;
  writeDir(id: string): string;
  sourceDataDir(id: string): string;
  redactTaskResult(value: StoredTaskResult): StoredTaskResult;
  redactText(text: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource): void;
}

export class TaskResultsTopic implements TaskResults {
  constructor(private readonly dataDir: string, private readonly state: TaskResultsState) {}

  private taskResultsReadDir(runId: string): string {
    return join(runDataDir(this.dataDir, runId), 'runs', `${runId}-results`);
  }

  private taskResultsWriteDir(runId: string, parentId?: string): string {
    this.state.writeDir(parentId && !this.state.hasRun(runId) ? parentId : runId);
    return taskResultsDirectory(runDataDir(this.dataDir, runId), runId, true);
  }

  private legacyWorkerResultsReadDir(parentId: string): string {
    return join(this.state.sourceDataDir(parentId), 'runs', `${parentId}-worker-results`);
  }

  private readLegacy(parentId: string, runId: string): TaskResultSnapshot | undefined {
    const parent = this.state.peek(parentId);
    if (!isFamilyRecord(parent) || !parent.delegation.receipts.some((receipt) => receipt.workerId === runId)) {
      return undefined;
    }
    const reference = parent.delegation.results?.find((entry) => entry.workerId === runId);
    if (!reference) return undefined;
    return readLegacyWorkerSnapshot(this.legacyWorkerResultsReadDir(parentId), parentId, runId, reference);
  }

  private readCurrent(runId: string, parentId?: string): TaskResultSnapshot | undefined {
    if (parentId !== undefined) {
      const parent = this.state.peek(parentId);
      if (!isFamilyRecord(parent) || !parent.delegation.receipts.some((receipt) => receipt.workerId === runId)) {
        return undefined;
      }
      const run = this.state.peek(runId);
      if (run) {
        if (run.result) {
          return readTaskOwnedSnapshot(this.taskResultsReadDir(runId), runId, run.result, parentId);
        }
        return this.readLegacy(parentId, runId);
      }
      const reference = parent.delegation.results?.find((entry) => entry.workerId === runId);
      if (!reference) return undefined;
      return readTaskOwnedSnapshot(this.taskResultsReadDir(runId), runId, reference, parentId)
        ?? readLegacyWorkerSnapshot(this.legacyWorkerResultsReadDir(parentId), parentId, runId, reference);
    }
    const run = this.state.peek(runId);
    if (!run) return undefined;
    if (run.result) {
      return readTaskOwnedSnapshot(this.taskResultsReadDir(runId), runId, run.result);
    }
    if (run.delegation?.role === 'worker') {
      return this.readLegacy(run.delegation.parentRunId, runId);
    }
    return undefined;
  }

  read(runId: string, opts?: TaskResultReadOptions): TaskResultSnapshot | undefined {
    if (opts?.scope === 'legacy') return this.readLegacy(opts.parentId, runId);
    if (opts?.scope === 'deleted') {
      if (this.state.hasRun(runId)) return undefined;
      return verifyDeletedTaskResult(this.state, opts.parentId, runId, this.readCurrent(runId, opts.parentId));
    }
    return this.readCurrent(runId, opts?.parentId);
  }

  commit(
    runId: string,
    value: StoredTaskResult,
    diffSnapshot?: string,
    opts: TaskResultCommitOptions = {},
  ): TaskResultSnapshot {
    return commitStoreTaskResult({
      redactTaskResult: (result) => this.state.redactTaskResult(result),
      peek: (id) => this.state.peek(id),
      hasRun: (id) => this.state.hasRun(id),
      readCurrent: (id, parentId) => this.readCurrent(id, parentId),
      redactText: (text) => this.state.redactText(text),
      taskResultsDir: (id, parentId) => this.taskResultsWriteDir(id, parentId),
      commitIndex: (input, source) => this.state.commitIndex(input, source),
    }, runId, value, diffSnapshot, opts);
  }
}
