/**
 * Pure leaf snapshot file IO and comparison primitives for task results.
 * No imports of `store.ts` or delegation state.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { StoredTaskResult, TaskResultFile, TaskResultReference } from '@open-mercato/cezar-contract';
import { workerResultFileSchema } from '@open-mercato/cezar-contract/delegation';
import { taskResultFileSchema, taskResultIdSchema, workerResultToStoredTaskResult } from '@open-mercato/cezar-contract/task-result';
import { upgradeRemovedRunnerResult } from './legacy-run-rows.ts';
import type { TaskResultSnapshot } from './ports.ts';

const MAX_RESULT_FILE_BYTES = 3_145_728;

/** Read a regular non-symlink file capped at 3 MiB without blocking on FIFOs. */
export function readBoundedRegularFile(path: string): string | undefined {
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

function assertRealDirectory(dir: string): void {
  if (realpathSync(dir) !== resolve(dir) || !lstatSync(dir).isDirectory()) {
    throw new Error('task result storage redirected');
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

/**
 * Read and verify a task-owned snapshot under `runs/<runId>-results/<snapshotId>.json`.
 * Accepts both canonical `StoredTaskResultFile` and read-only legacy `WorkerResultFile` documents,
 * projecting legacy snapshots via `workerResultToStoredTaskResult`.
 */
export function readTaskOwnedSnapshot(
  dir: string,
  runId: string,
  reference: TaskResultReference,
  expectedParentId?: string,
): TaskResultSnapshot | undefined {
  try {
    taskResultIdSchema.parse(runId);
    assertRealDirectory(dir);
    const path = join(dir, `${z.uuid().parse(reference.snapshotId)}.json`);
    const raw = readBoundedRegularFile(path);
    if (raw === undefined) return undefined;
    const file = taskResultFileSchema.parse(upgradeRemovedRunnerResult(JSON.parse(raw)));
    if (file.result.diff.state === 'available' && file.result.diff.path !== undefined && file.result.diff.path !== path) return undefined;
    if (!matchesTaskPointer(file, runId, reference)) return undefined;
    const result = 'taskId' in file.result
      ? file.result
      : workerResultToStoredTaskResult(file.result, file.diffSnapshot);
    if (expectedParentId !== undefined && result.parentRunId !== expectedParentId) return undefined;
    return { result, ...(file.diffSnapshot === undefined ? {} : { diffSnapshot: file.diffSnapshot }) };
  } catch {
    return undefined;
  }
}

/**
 * Read and verify a legacy pre-E2 worker snapshot under
 * `runs/<parentId>-worker-results/<workerId>.<snapshotId>.json`, projecting to `StoredTaskResult`.
 */
export function readLegacyWorkerSnapshot(
  dir: string,
  parentId: string,
  workerId: string,
  reference: TaskResultReference,
): TaskResultSnapshot | undefined {
  try {
    z.uuid().parse(parentId);
    assertRealDirectory(dir);
    const path = join(dir, `${z.uuid().parse(workerId)}.${z.uuid().parse(reference.snapshotId)}.json`);
    const raw = readBoundedRegularFile(path);
    if (raw === undefined) return undefined;
    const file = workerResultFileSchema.parse(upgradeRemovedRunnerResult(JSON.parse(raw)));
    if (file.result.diff.state === 'available' && file.result.diff.path !== path) return undefined;
    if (
      file.result.parentRunId !== parentId
      || file.result.workerId !== workerId
      || file.result.workspace.ownerRunId !== workerId
      || file.result.revision !== reference.revision
      || file.result.observedAt !== reference.observedAt
      || (file.result.diff.state === 'available' && (file.result.diff.snapshotId !== reference.snapshotId || file.diffSnapshot === undefined))
    ) {
      return undefined;
    }
    return {
      result: workerResultToStoredTaskResult(file.result, file.diffSnapshot),
      ...(file.diffSnapshot === undefined ? {} : { diffSnapshot: file.diffSnapshot }),
    };
  } catch {
    return undefined;
  }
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

/**
 * Two stored task results carry the same evidence: equal except for `observedAt`, snapshot file
 * identity/path/bytes (`diff.{snapshotId, path, bytes}`), and—when `ignoreCleanup` is set—the
 * `cleanup` phase. Ignoring `diff.bytes` ensures redacted diffs and legacy on-disk snapshots
 * deduplicate cleanly on idempotent retries while exact diff equality is checked on `diffSnapshot`.
 */
export function sameStoredTaskResult(
  a: StoredTaskResult,
  b: StoredTaskResult,
  opts: { ignoreCleanup?: boolean } = {},
): boolean {
  const comparable = (value: StoredTaskResult) => ({
    ...value,
    observedAt: undefined,
    ...(opts.ignoreCleanup ? { cleanup: undefined } : {}),
    diff: value.diff.state === 'available'
      ? { ...value.diff, snapshotId: undefined, path: undefined, bytes: undefined }
      : value.diff,
  });
  return isDeepStrictEqual(comparable(a), comparable(b));
}
