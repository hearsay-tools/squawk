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
  readonly persistence?: Pick<RunPersistence, 'reportSource'> | undefined;
};

/** Whether `status` is a terminal run status (`review`, `done`, `failed`, `cancelled`). */
export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function readNonWorkerExecutionProof(
  runId: string,
  store: TaskExecutionEndedStore,
): 'complete' | 'absent' | 'pending' {
  if (!uuidSchema.safeParse(runId).success || !store.taskExecutions) return 'absent';
  const state = store.taskExecutions.readTaskExecutionState(runId);
  if (state === 'absent') return 'absent';
  if (state === 'unknown' || state.phase !== 'complete') return 'pending';
  return 'complete';
}

/**
 * Whether a task's execution has ended (E3 S1 Decision 1 + E4 S5 Decision 4):
 * - Worker: private execution proof has committed `phase === 'complete'`.
 * - Non-worker: not active in this process, not `queued`/`running`/`stopping`, and `.execution.json`
 *   tri-state (`present | absent | unknown`):
 *   - `'unknown'` fails closed (`false`);
 *   - `'present'` requires `phase === 'complete'` AND revision agreement with `executionEnded` and
 *     `runOwnership` so a stale `complete` after a pre-E4 Continue never fails open;
 *   - `'absent'` falls back to E3's `executionEnded` + `runOwnership`.
 */
export function isTaskExecutionEnded(
  run: Pick<RunRecord, 'id' | 'status' | 'delegation' | 'executionRevision' | 'executionEnded' | 'stopping'>,
  store: TaskExecutionEndedStore,
  isActive: (runId: string) => boolean,
): boolean {
  if (run.delegation?.role === 'worker') {
    if (store.taskExecutions) {
      const state = store.taskExecutions.readTaskExecutionState(run.id);
      return typeof state === 'object' && state.phase === 'complete';
    }
    return store.workerExecutions.readWorkerExecution(run.id)?.phase === 'complete';
  }
  if (isActive(run.id) || run.stopping) return false;
  if (run.status === 'queued' || run.status === 'running') return false;
  if (readNonWorkerExecutionProof(run.id, store) === 'pending') return false;
  const revision = run.executionRevision ?? 0;
  if (run.executionEnded?.revision === revision) return true;
  if (!TERMINAL_STATUSES.has(run.status)) return false;
  const ownership = store.claims.runOwnership(run.id);
  if (ownership !== undefined) return ENDED_OWNERSHIPS.has(ownership);
  return store.persistence?.reportSource().db == null;
}
