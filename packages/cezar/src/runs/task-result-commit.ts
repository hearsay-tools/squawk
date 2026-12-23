/**
 * Unified fenced commit for task results (`runs/<runId>-results/<snapshotId>.json` + `run.result`,
 * plus optional `parent.workerAcknowledgements` and `parent.delegation.results[]`) and
 * deleted-child snapshot verification.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DelegationState, RunRecord, StoredTaskResult, TaskResultReference } from '@open-mercato/cezar-contract';
import { delegationStateSchema } from '@open-mercato/cezar-contract/delegation';
import {
  storedTaskResultFileSchema,
  storedTaskResultSchema,
  workerAcknowledgementSchema,
} from '@open-mercato/cezar-contract/task-result';
import type { TaskResultCommitOptions, TaskResultSnapshot } from './ports.ts';
import type { CommitSource } from './run-persistence.ts';
import {
  removeStaleTaskResultSnapshots,
  sameStoredTaskResult,
  writeAtomicResultSnapshot,
} from './task-result-snapshot-io.ts';
import { historyDeleting, isFamilyRecord } from './task-rights.ts';

type RootRun = RunRecord & { delegation: Extract<DelegationState, { role: 'root' }> };
type WorkerResultReference = NonNullable<RootRun['delegation']['results']>[number];

const TERMINAL_STATUSES = new Set<RunRecord['status']>(['review', 'done', 'failed', 'cancelled']);

/** Store capabilities required by `commitStoreTaskResult` and `verifyDeletedTaskResult`; no import of `store.ts`. */
export interface TaskResultCommitState {
  redactTaskResult(value: StoredTaskResult): StoredTaskResult;
  peek(id: string): RunRecord | undefined;
  hasRun(id: string): boolean;
  readCurrent(runId: string, parentId?: string): TaskResultSnapshot | undefined;
  redactText(text: string): string;
  taskResultsDir(runId: string, parentId?: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource): void;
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

function hasMatchingAcknowledgement(parent: RunRecord, result: Pick<StoredTaskResult, 'taskId' | 'revision' | 'status'>): boolean {
  return Boolean(parent.workerAcknowledgements?.some(
    (entry) => entry.workerId === result.taskId && entry.revision === result.revision && entry.status === result.status,
  ));
}

function withWorkerAcknowledgement(parent: RootRun, result: StoredTaskResult): RootRun {
  if (!result.settled || hasMatchingAcknowledgement(parent, result)) return parent;
  const entry = workerAcknowledgementSchema.parse({
    workerId: result.taskId,
    revision: result.revision,
    status: result.status,
    observedAt: result.observedAt,
  });
  return {
    ...parent,
    workerAcknowledgements: [
      ...(parent.workerAcknowledgements ?? []).filter((existing) => existing.workerId !== result.taskId),
      entry,
    ],
  };
}

function withParentResultReference(parent: RootRun, reference: WorkerResultReference): RootRun {
  const delegation = delegationStateSchema.parse({
    ...parent.delegation,
    results: [...(parent.delegation.results ?? []).filter((entry) => entry.workerId !== reference.workerId), reference],
  });
  const next = { ...parent, delegation };
  if (!isFamilyRecord(next)) throw new Error('missing result ownership');
  return next;
}

function assertRootParent(
  state: Pick<TaskResultCommitState, 'peek'>,
  parentId: string,
  runId: string,
  result: StoredTaskResult,
): RootRun {
  const parent = state.peek(parentId);
  if (
    !isFamilyRecord(parent)
    || result.parentRunId !== parentId
    || !parent.delegation.receipts.some((receipt) => receipt.workerId === runId)
  ) {
    throw new Error('missing result ownership');
  }
  return parent;
}

function assertRunRevisionMatches(run: RunRecord, result: StoredTaskResult, parentId?: string): void {
  if (parentId !== undefined) {
    if (
      run.delegation?.role !== 'worker'
      || run.delegation.parentRunId !== parentId
      || run.delegation.workspace.ownerRunId !== run.id
      || (run.delegation.executionRevision ?? 0) !== result.revision
      || run.status !== result.status
    ) {
      throw new Error('task result revision changed');
    }
    return;
  }
  if (currentTaskRevision(run) !== result.revision || run.status !== result.status) {
    throw new Error('task result revision changed');
  }
}

function assertCommitOwnership(
  state: Pick<TaskResultCommitState, 'peek'>,
  runId: string,
  result: StoredTaskResult,
  opts: TaskResultCommitOptions,
): { run: RunRecord | undefined; parent: RootRun | undefined } {
  if (result.taskId !== runId) throw new Error('missing result ownership');
  const parentId = opts.parentId;
  if ((opts.acknowledge || opts.retainOnParent) && !parentId) {
    throw new Error('missing result ownership');
  }
  const run = state.peek(runId);
  if (!run && !parentId) throw new Error('missing result ownership');
  const parent = parentId ? assertRootParent(state, parentId, runId, result) : undefined;
  if (run) assertRunRevisionMatches(run, result, parentId);
  return { run, parent };
}

function commitMatchedMetadata(
  state: Pick<TaskResultCommitState, 'commitIndex'>,
  parentId: string,
  parent: RootRun,
  run: RunRecord | undefined,
  matched: StoredTaskResult,
  oldParentRef: WorkerResultReference | undefined,
  opts: TaskResultCommitOptions,
): void {
  let nextParent = parent;
  if (
    opts.retainOnParent
    && run?.result
    && (oldParentRef?.snapshotId !== run.result.snapshotId || oldParentRef.observedAt !== run.result.observedAt)
  ) {
    nextParent = withParentResultReference(nextParent, { workerId: matched.taskId, ...run.result });
  }
  if (opts.acknowledge) {
    nextParent = withWorkerAcknowledgement(nextParent, matched);
  }
  if (nextParent !== parent) {
    state.commitIndex(new Map([[parentId, nextParent]]), 'delegation-checkpoint');
  }
}

function isObsoletePointer(
  old: Pick<TaskResultReference, 'revision' | 'observedAt'>,
  result: Pick<StoredTaskResult, 'revision' | 'observedAt'>,
): boolean {
  return old.revision > result.revision || (old.revision === result.revision && old.observedAt > result.observedAt);
}

function buildCommittedRecords(
  runId: string,
  run: RunRecord | undefined,
  parentId: string | undefined,
  parent: RootRun | undefined,
  writtenResult: StoredTaskResult,
  reference: TaskResultReference,
  opts: TaskResultCommitOptions,
): Map<string, RunRecord> {
  const staged = new Map<string, RunRecord>();
  if (run) staged.set(runId, { ...run, result: reference });
  if (parent && parentId) {
    let nextParent = parent;
    if (!run || opts.retainOnParent) {
      nextParent = withParentResultReference(nextParent, { workerId: runId, ...reference });
    }
    if (opts.acknowledge) {
      nextParent = withWorkerAcknowledgement(nextParent, writtenResult);
    }
    if (nextParent !== parent) staged.set(parentId, nextParent);
  }
  return staged;
}

/** Complete replacement evidence can stand in for absent child history, never for a present execution. */
export function verifyDeletedTaskResult(
  state: Pick<TaskResultCommitState, 'hasRun' | 'peek'>,
  parentId: string,
  runId: string,
  snapshot: TaskResultSnapshot | undefined,
): TaskResultSnapshot | undefined {
  if (!snapshot || state.hasRun(runId)) return undefined;
  const parent = state.peek(parentId);
  if (!isFamilyRecord(parent) || historyDeleting(parent)) return undefined;
  const deletion = parent.delegation.receipts.find((receipt) => receipt.workerId === runId)?.deletion;
  if (deletion?.phase !== 'complete') return undefined;
  const { result } = snapshot;
  if (
    result.taskId !== runId
    || result.parentRunId !== parentId
    || !result.settled
    || !TERMINAL_STATUSES.has(result.status)
    || result.cleanup !== 'complete'
    || result.revision !== deletion.revision
    || result.workspace.resourceId !== deletion.resourceId
  ) {
    return undefined;
  }
  return snapshot;
}

function stampWrittenResult(
  result: StoredTaskResult,
  snapshotId: string,
  path: string,
  redactedDiff: string | undefined,
): StoredTaskResult {
  if (result.diff.state !== 'available') return result;
  if (redactedDiff === undefined) throw new Error('missing diff snapshot');
  return {
    ...result,
    diff: {
      ...result.diff,
      snapshotId,
      path,
      bytes: Buffer.byteLength(redactedDiff, 'utf8'),
    },
  };
}

function tryReuseStoredSnapshot(
  state: Pick<TaskResultCommitState, 'commitIndex'>,
  parent: RootRun | undefined,
  run: RunRecord | undefined,
  stored: TaskResultSnapshot | undefined,
  result: StoredTaskResult,
  redactedDiff: string | undefined,
  oldParentRef: WorkerResultReference | undefined,
  opts: TaskResultCommitOptions,
): TaskResultSnapshot | undefined {
  if (!stored || !sameStoredTaskResult(stored.result, result, opts) || stored.diffSnapshot !== redactedDiff) {
    return undefined;
  }
  if (parent && opts.parentId) {
    commitMatchedMetadata(state, opts.parentId, parent, run, stored.result, oldParentRef, opts);
  }
  return stored;
}

/**
 * Publish a canonical `StoredTaskResult` snapshot to `runs/<runId>-results/<snapshotId>.json`
 * and commit `run.result` (plus optional `parent.workerAcknowledgements` or
 * `parent.delegation.results[]`) in one fenced transaction. Unchanged evidence writes nothing.
 */
export function commitStoreTaskResult(
  state: TaskResultCommitState,
  runId: string,
  value: StoredTaskResult,
  diffSnapshot?: string,
  opts: TaskResultCommitOptions = {},
): TaskResultSnapshot {
  const result = storedTaskResultSchema.parse(state.redactTaskResult(value));
  const { run, parent } = assertCommitOwnership(state, runId, result, opts);
  const oldParentRef = parent?.delegation.results?.find((entry) => entry.workerId === runId);
  const oldPointer: TaskResultReference | undefined = run ? (run.result ?? oldParentRef) : oldParentRef;
  const stored = oldPointer ? state.readCurrent(runId, opts.parentId) : undefined;
  const redactedDiff = diffSnapshot === undefined ? undefined : state.redactText(diffSnapshot);
  const matched = tryReuseStoredSnapshot(state, parent, run, stored, result, redactedDiff, oldParentRef, opts);
  if (matched) return matched;
  if ((!run && !stored) || (oldPointer && isObsoletePointer(oldPointer, result))) {
    throw new Error('task result is obsolete');
  }
  if (result.diff.state === 'available' && redactedDiff === undefined) {
    throw new Error('missing diff snapshot');
  }
  const snapshotId = randomUUID();
  const dir = state.taskResultsDir(runId, opts.parentId);
  const path = join(dir, `${snapshotId}.json`);
  if (existsSync(path)) throw new Error('task result snapshot identity already exists');
  const writtenResult = stampWrittenResult(result, snapshotId, path, redactedDiff);
  const file = storedTaskResultFileSchema.parse({
    result: writtenResult,
    ...(redactedDiff === undefined ? {} : { diffSnapshot: redactedDiff }),
  });
  const reference = buildTaskResultReference(writtenResult, snapshotId, oldPointer);
  writeAtomicResultSnapshot(path, file, oldPointer?.snapshotId === snapshotId, () => {
    const staged = buildCommittedRecords(runId, run, opts.parentId, parent, writtenResult, reference, opts);
    state.commitIndex(staged, 'delegation-checkpoint');
  });
  removeStaleTaskResultSnapshots(dir, snapshotId);
  return { result: writtenResult, ...(redactedDiff === undefined ? {} : { diffSnapshot: redactedDiff }) };
}
