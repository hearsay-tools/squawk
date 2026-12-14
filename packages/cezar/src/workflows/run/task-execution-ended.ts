import { z } from 'zod';
import type { RunStatus } from '@open-mercato/cezar-contract';
import type { RunAccess, RunPersistence, TaskExecutions, WorkerExecutions } from '../../runs/ports.ts';
import type { RunOwnership } from '../../runs/run-claims-topic.ts';
import type { RunRecord } from '../../runs/store.ts';

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(['review', 'done', 'failed', 'cancelled']);
/** Allow-list of ownership values that prove no other live process may still run final autosave. */
const ENDED_OWNERSHIPS: ReadonlySet<RunOwnership> = new Set(['held', 'free', 'orphaned']);
const uuidSchema = z.uuid();

export type TaskExecutionEndedStore = {
  readonly taskExecutions?: Pick<TaskExecutions, 'readTaskExecutionState'> | undefined;
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'runOwnership'>;
  readonly persistence?: Pick<RunPersistence, 'artifactSource'> | undefined;
};

/** Whether `status` is a terminal run status (`review`, `done`, `failed`, `cancelled`). */
export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function readNonWorkerExecutionProof(
  runId: string,
  store: TaskExecutionEndedStore,
): { kind: 'complete'; executionRevision?: number | undefined } | 'absent' | 'pending' {
  if (!uuidSchema.safeParse(runId).success || !store.taskExecutions) return 'absent';
  const state = store.taskExecutions.readTaskExecutionState(runId);
  if (state === 'absent') return 'absent';
  if (state === 'unknown' || state.phase !== 'complete') return 'pending';
  return { kind: 'complete', executionRevision: state.executionRevision };
}

function isWorkerExecutionEnded(runId: string, store: TaskExecutionEndedStore): boolean {
  if (store.taskExecutions) {
    const state = store.taskExecutions.readTaskExecutionState(runId);
    return typeof state === 'object' && state.phase === 'complete';
  }
  return store.workerExecutions.readWorkerExecution(runId)?.phase === 'complete';
}

function isAbsentProofExecutionEnded(
  run: Pick<RunRecord, 'id' | 'status' | 'executionEnded'>,
  revision: number,
  store: TaskExecutionEndedStore,
): boolean {
  if (run.executionEnded?.revision === revision) return true;
  if (!TERMINAL_STATUSES.has(run.status)) return false;
  const ownership = store.claims.runOwnership(run.id);
  if (ownership !== undefined) return ENDED_OWNERSHIPS.has(ownership);
  return store.persistence?.artifactSource().db == null;
}

/**
 * Whether a task's execution has ended (E3 S1 Decision 1 + E4 S5 Decision 4):
 * - Worker: private execution proof has committed `phase === 'complete'`.
 * - Non-worker: not active in this process, not `queued`/`running`/`stopping`, and `.execution.json`
 *   tri-state (`present | absent | unknown`):
 *   - `'unknown'` fails closed (`false`);
 *   - `'present'` requires `phase === 'complete'` AND revision agreement with `executionEnded` (and
 *     the proof's `executionRevision` when present), never falling through to E3's ownership branch;
 *   - `'absent'` falls back to E3's `executionEnded` + `runOwnership`.
 */
export function isTaskExecutionEnded(
  run: Pick<RunRecord, 'id' | 'status' | 'delegation' | 'executionRevision' | 'executionEnded' | 'stopping'>,
  store: TaskExecutionEndedStore,
  isActive: (runId: string) => boolean,
): boolean {
  if (run.delegation?.role === 'worker') return isWorkerExecutionEnded(run.id, store);
  if (isActive(run.id) || run.stopping || run.status === 'queued' || run.status === 'running') return false;
  const proof = readNonWorkerExecutionProof(run.id, store);
  if (proof === 'pending') return false;
  const revision = run.executionRevision ?? 0;
  if (proof === 'absent') return isAbsentProofExecutionEnded(run, revision, store);
  return (proof.executionRevision === undefined || proof.executionRevision === revision) &&
    run.executionEnded?.revision === revision;
}
