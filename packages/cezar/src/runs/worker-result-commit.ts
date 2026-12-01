/**
 * Publish a worker-result snapshot to `runs/<workerId>-results/<snapshotId>.json` and commit
 * `worker.result` (plus `parent.workerAcknowledgements` on supervisor acknowledgement, or
 * `parent.delegation.results` when retaining a deleted worker's pointer) in one fenced write.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DelegationState, RunRecord, TaskResultReference, WorkerCollectedResult } from '@open-mercato/cezar-contract';
import { delegationStateSchema, workerCollectedResultSchema, workerResultFileSchema } from '@open-mercato/cezar-contract/delegation';
import { workerAcknowledgementSchema } from '@open-mercato/cezar-contract/task-result';
import type { CommitSource } from './run-persistence.ts';
import { removeStaleTaskResultSnapshots, writeAtomicResultSnapshot } from './task-result-commit.ts';

type WorkerResultFile = ReturnType<typeof workerResultFileSchema.parse>;
type WorkerResultReference = NonNullable<Extract<DelegationState, { role: 'root' }>['results']>[number];
type RootRun = RunRecord & { delegation: Extract<DelegationState, { role: 'root' }> };

export interface WorkerResultCommitOptions {
  ignoreCleanup?: boolean;
  acknowledge?: boolean;
  retainOnParent?: boolean;
}

/** The store methods a worker-result commit needs; no import of `store.ts`. */
export interface WorkerResultCommitState {
  redactResult(value: WorkerCollectedResult): WorkerCollectedResult;
  peek(id: string): RunRecord | undefined;
  readWorkerResultFile(parentId: string, workerId: string): WorkerResultFile | undefined;
  readWorkerResult(parentId: string, workerId: string): WorkerCollectedResult | undefined;
  redactText(text: string): string;
  workerResultSnapshotPath(parentId: string, workerId: string, snapshotId: string): string;
  workerResultsDir(workerId: string): string;
  commitIndex(input: ReadonlyMap<string, RunRecord | null>, source?: CommitSource): void;
}

/**
 * Two collected worker results carry the same evidence: equal but for when they were observed and
 * which snapshot file holds them, and, with `ignoreCleanup`, the cleanup phase. A retried destroy
 * that observed nothing new then rewrites and fsyncs nothing (hearsay-tools/cezarion#879).
 */
function sameWorkerResult(a: WorkerCollectedResult, b: WorkerCollectedResult, opts: { ignoreCleanup?: boolean }): boolean {
  const comparable = (value: WorkerCollectedResult) => ({ ...value, observedAt: undefined, ...(opts.ignoreCleanup ? { cleanup: undefined } : {}),
    diff: value.diff.state === 'available' ? { ...value.diff, snapshotId: undefined, path: undefined } : value.diff });
  return isDeepStrictEqual(comparable(a), comparable(b));
}

function hasMatchingAcknowledgement(parent: RunRecord, result: Pick<WorkerCollectedResult, 'workerId' | 'revision' | 'status'>): boolean {
  return Boolean(parent.workerAcknowledgements?.some(
    (entry) => entry.workerId === result.workerId && entry.revision === result.revision && entry.status === result.status,
  ));
}

function withWorkerAcknowledgement(parent: RootRun, result: WorkerCollectedResult): RootRun {
  if (!result.settled || hasMatchingAcknowledgement(parent, result)) return parent;
  const entry = workerAcknowledgementSchema.parse({
    workerId: result.workerId,
    revision: result.revision,
    status: result.status,
    observedAt: result.observedAt,
  });
  return {
    ...parent,
    workerAcknowledgements: [
      ...(parent.workerAcknowledgements ?? []).filter((existing) => existing.workerId !== result.workerId),
      entry,
    ],
  };
}

function withParentResultReference(parent: RootRun, reference: WorkerResultReference): RootRun {
  const delegation = delegationStateSchema.parse({
    ...parent.delegation,
    results: [...(parent.delegation.results ?? []).filter((entry) => entry.workerId !== reference.workerId), reference],
  });
  if (delegation.role !== 'root') throw new Error('missing result ownership');
  return { ...parent, delegation };
}

function toTaskReference(
  result: WorkerCollectedResult,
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

function commitMatchedMetadata(
  state: WorkerResultCommitState,
  parentId: string,
  parent: RootRun,
  worker: RunRecord | undefined,
  matched: WorkerCollectedResult,
  oldParentRef: WorkerResultReference | undefined,
  opts: WorkerResultCommitOptions,
): void {
  let nextParent = parent;
  if (opts.retainOnParent && worker?.result &&
    (oldParentRef?.snapshotId !== worker.result.snapshotId || oldParentRef.observedAt !== worker.result.observedAt)) {
    nextParent = withParentResultReference(nextParent, { workerId: matched.workerId, ...worker.result });
  }
  if (opts.acknowledge) {
    nextParent = withWorkerAcknowledgement(nextParent, matched);
  }
  if (nextParent !== parent) {
    state.commitIndex(new Map([[parentId, nextParent]]), 'delegation-checkpoint');
  }
}

/**
 * Publish a worker snapshot to `runs/<workerId>-results/<snapshotId>.json` and commit `worker.result`
 * (plus supervisor acknowledgement or deleted-worker parent pointer) in one fenced transaction.
 */
export function commitStoreWorkerResult(
  state: WorkerResultCommitState,
  parentId: string,
  value: WorkerCollectedResult,
  diffSnapshot?: string,
  opts: WorkerResultCommitOptions = {},
): WorkerCollectedResult {
  const result = workerCollectedResultSchema.parse(state.redactResult(value));
  const parent = state.peek(parentId);
  const worker = state.peek(result.workerId);
  assertWorkerResultOwnership(parentId, parent, worker, result);
  const oldParentRef = parent.delegation.results?.find((entry) => entry.workerId === result.workerId);
  const oldPointer: TaskResultReference | undefined = worker ? (worker.result ?? oldParentRef) : oldParentRef;
  const stored = oldPointer && state.readWorkerResultFile(parentId, result.workerId);
  const matched = matchingStoredWorkerResult(stored, result, diffSnapshot, opts, (text) => state.redactText(text));
  if (matched) {
    commitMatchedMetadata(state, parentId, parent, worker, matched, oldParentRef, opts);
    return matched;
  }
  if (workerResultIsObsolete(worker, oldPointer, result, () => state.readWorkerResult(parentId, result.workerId))) {
    throw new Error('worker result is obsolete');
  }
  const snapshotId = assignWorkerResultSnapshotPath(result, parentId, (id, workerId, snap) => state.workerResultSnapshotPath(id, workerId, snap), diffSnapshot);
  const file = workerResultFileSchema.parse({ result, ...(diffSnapshot === undefined ? {} : { diffSnapshot: state.redactText(diffSnapshot) }) });
  const dir = state.workerResultsDir(result.workerId);
  const path = join(dir, `${snapshotId}.json`);
  if (existsSync(path)) throw new Error('worker result snapshot identity already exists');
  const taskReference = toTaskReference(result, snapshotId, oldPointer);
  writeAtomicResultSnapshot(path, file, oldPointer?.snapshotId === snapshotId, () => {
    const staged = new Map<string, RunRecord>();
    if (worker) staged.set(worker.id, { ...worker, result: taskReference });
    let nextParent = parent;
    if (!worker || opts.retainOnParent) {
      nextParent = withParentResultReference(nextParent, { workerId: result.workerId, ...taskReference });
    }
    if (opts.acknowledge) {
      nextParent = withWorkerAcknowledgement(nextParent, result);
    }
    if (nextParent !== parent) staged.set(parentId, nextParent);
    state.commitIndex(staged, 'delegation-checkpoint');
  });
  // Keep the latest payload only; bounded previous outcome metadata lives in the pointer.
  removeStaleTaskResultSnapshots(dir, snapshotId);
  return result;
}

function assertWorkerResultOwnership(
  parentId: string,
  parent: RunRecord | undefined,
  worker: RunRecord | undefined,
  result: WorkerCollectedResult,
): asserts parent is RootRun {
  if (parent?.delegation?.role !== 'root' || result.parentRunId !== parentId ||
    !parent.delegation.receipts.some((receipt) => receipt.workerId === result.workerId)) throw new Error('missing result ownership');
  if (worker && workerResultRevisionChanged(parentId, worker, result)) throw new Error('worker result revision changed');
}

function workerResultRevisionChanged(parentId: string, worker: RunRecord, result: WorkerCollectedResult): boolean {
  return worker.delegation?.role !== 'worker' || worker.delegation.parentRunId !== parentId ||
    worker.delegation.workspace.ownerRunId !== worker.id || (worker.delegation.executionRevision ?? 0) !== result.revision || worker.status !== result.status;
}

function matchingStoredWorkerResult(
  stored: WorkerResultFile | undefined | false,
  result: WorkerCollectedResult,
  diffSnapshot: string | undefined,
  opts: { ignoreCleanup?: boolean },
  redactText: (text: string) => string,
): WorkerCollectedResult | undefined {
  if (stored && sameWorkerResult(stored.result, result, opts) &&
    stored.diffSnapshot === (diffSnapshot === undefined ? undefined : redactText(diffSnapshot))) return stored.result;
  return undefined;
}

function workerResultIsObsolete(
  worker: RunRecord | undefined,
  old: Pick<TaskResultReference, 'revision' | 'observedAt'> | undefined,
  result: WorkerCollectedResult,
  readStored: () => WorkerCollectedResult | undefined,
): boolean {
  if (!worker && !readStored()) return true;
  if (!old) return false;
  return old.revision > result.revision || (old.revision === result.revision && old.observedAt > result.observedAt);
}

function assignWorkerResultSnapshotPath(
  result: WorkerCollectedResult,
  parentId: string,
  snapshotPath: (parentId: string, workerId: string, snapshotId: string) => string,
  diffSnapshot: string | undefined,
): string {
  const snapshotId = result.diff.state === 'available' ? result.diff.snapshotId : randomUUID();
  if (result.diff.state === 'available') result.diff.path = snapshotPath(parentId, result.workerId, snapshotId);
  if (result.diff.state === 'available' && diffSnapshot === undefined) throw new Error('missing diff snapshot');
  return snapshotId;
}
