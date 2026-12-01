/**
 * Atomic snapshot writes and task-owned result commits (`runs/<runId>-results/<snapshotId>.json`
 * + `run.result` pointer). Both `TaskResultsTopic` and `worker-result-commit.ts` share the
 * hardened temp-file + fsync + rename + stale-prune primitives here.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { RunRecord, StoredTaskResult, TaskResultFile, TaskResultReference } from '@open-mercato/cezar-contract';
import { storedTaskResultSchema, taskResultFileSchema } from '@open-mercato/cezar-contract/task-result';
import type { CommitSource } from './run-persistence.ts';

/** Store capabilities required by `commitStoreTaskResult`; no import of `store.ts`. */
export interface TaskResultCommitState {
  redactTaskResult(value: StoredTaskResult): StoredTaskResult;
  peek(id: string): RunRecord | undefined;
  readTaskOwnedFile(runId: string, reference: TaskResultReference): TaskResultFile | undefined;
  redactText(text: string): string;
  taskResultSnapshotPath(runId: string, snapshotId: string): string;
  taskResultsDir(runId: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource): void;
}

/** Write JSON to a mode-0o600 exclusive temp file, fsync, rename into place, then run `commit`. */
export function writeAtomicResultSnapshot(
  path: string,
  file: unknown,
  keepOnError: boolean,
  commit: () => void,
): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(file)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    commit();
  } catch (error) {
    rmSync(temp, { force: true });
    if (!keepOnError) rmSync(path, { force: true });
    throw error;
  }
}

/** Keep only the active snapshot under `runs/<runId>-results/`. */
export function removeStaleTaskResultSnapshots(dir: string, snapshotId: string): void {
  const keep = `${snapshotId}.json`;
  for (const name of readdirSync(dir)) {
    if (name !== keep) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* retry on next commit */ }
    }
  }
}

function sameStoredTaskResult(a: StoredTaskResult, b: StoredTaskResult, opts: { ignoreCleanup?: boolean }): boolean {
  const comparable = (value: StoredTaskResult) => ({
    ...value,
    observedAt: undefined,
    ...(opts.ignoreCleanup ? { cleanup: undefined } : {}),
    diff: value.diff.state === 'available' ? { ...value.diff, snapshotId: undefined, path: undefined } : value.diff,
  });
  return isDeepStrictEqual(comparable(a), comparable(b));
}

function currentTaskRevision(run: RunRecord): number {
  return run.delegation?.role === 'worker' ? run.delegation.executionRevision ?? 0 : run.executionRevision ?? 0;
}

export function buildTaskResultReference(
  result: Pick<StoredTaskResult, 'revision' | 'observedAt' | 'lastExecutionOutcome'>,
  snapshotId: string,
  old: Pick<TaskResultReference, 'revision' | 'observedAt' | 'lastExecutionOutcome' | 'previous'> | undefined,
): TaskResultReference {
  return {
    revision: result.revision,
    observedAt: result.observedAt,
    snapshotId,
    lastExecutionOutcome: result.lastExecutionOutcome,
    ...(old ? {
      previous: old.revision === result.revision
        ? old.previous
        : { revision: old.revision, observedAt: old.observedAt, lastExecutionOutcome: old.lastExecutionOutcome },
    } : {}),
  };
}

function assignTaskSnapshotPath(
  result: StoredTaskResult,
  runId: string,
  snapshotPath: (runId: string, snapshotId: string) => string,
  redactedDiff: string | undefined,
): string {
  const snapshotId = result.diff.state === 'available' ? result.diff.snapshotId : randomUUID();
  if (result.diff.state === 'available') {
    if (redactedDiff === undefined) throw new Error('missing diff snapshot');
    result.diff.path = snapshotPath(runId, snapshotId);
    result.diff.bytes = Buffer.byteLength(redactedDiff, 'utf8');
  }
  return snapshotId;
}

/**
 * Publish a task-owned result snapshot to `runs/<runId>-results/<snapshotId>.json` and commit
 * `run.result` in a fenced `runs.db` transaction. Unchanged evidence writes nothing.
 */
export function commitStoreTaskResult(
  state: TaskResultCommitState,
  runId: string,
  value: StoredTaskResult,
  diffSnapshot?: string,
  opts: { ignoreCleanup?: boolean } = {},
): StoredTaskResult {
  const result = storedTaskResultSchema.parse(state.redactTaskResult(value));
  const run = state.peek(runId);
  if (!run || result.taskId !== runId) throw new Error('missing result ownership');
  if (currentTaskRevision(run) !== result.revision || run.status !== result.status) {
    throw new Error('task result revision changed');
  }
  const old = run.result;
  const redactedDiff = diffSnapshot === undefined ? undefined : state.redactText(diffSnapshot);
  const stored = old ? state.readTaskOwnedFile(runId, old) : undefined;
  if (stored && 'taskId' in stored.result && sameStoredTaskResult(stored.result, result, opts) && stored.diffSnapshot === redactedDiff) {
    return stored.result;
  }
  if (old && (old.revision > result.revision || (old.revision === result.revision && old.observedAt > result.observedAt))) {
    throw new Error('task result is obsolete');
  }
  const snapshotId = assignTaskSnapshotPath(result, runId, (id, snap) => state.taskResultSnapshotPath(id, snap), redactedDiff);
  const file = taskResultFileSchema.parse({ result, ...(redactedDiff === undefined ? {} : { diffSnapshot: redactedDiff }) });
  const dir = state.taskResultsDir(runId);
  const path = join(dir, `${snapshotId}.json`);
  if (existsSync(path)) throw new Error('task result snapshot identity already exists');
  const reference = buildTaskResultReference(result, snapshotId, old);
  writeAtomicResultSnapshot(path, file, old?.snapshotId === snapshotId, () => {
    state.commitIndex(new Map([[runId, { ...run, result: reference }]]), 'delegation-checkpoint');
  });
  removeStaleTaskResultSnapshots(dir, snapshotId);
  return result;
}
