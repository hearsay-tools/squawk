import type { RunStatus } from '@open-mercato/cezar-contract';
import type { RunAccess, RunPersistence, WorkerExecutions } from '../../runs/ports.ts';
import type { RunOwnership } from '../../runs/run-claims-topic.ts';
import type { RunRecord } from '../../runs/store.ts';

const TERMINAL_STATUSES: ReadonlySet<RunStatus> = new Set(['review', 'done', 'failed', 'cancelled']);
/** Allow-list of ownership values that prove no other live process may still run final autosave. */
const ENDED_OWNERSHIPS: ReadonlySet<RunOwnership> = new Set(['held', 'free', 'orphaned']);

export type TaskExecutionEndedStore = {
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'runOwnership'>;
  readonly persistence?: Pick<RunPersistence, 'reportSource'> | undefined;
};

/** Whether `status` is a terminal run status (`review`, `done`, `failed`, `cancelled`). */
export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * Whether a task's execution has ended (E3 S1, Decision 1):
 * - Worker: private execution proof has committed `phase === 'complete'`.
 * - Non-worker: not active in this process, not `queued`/`running`/`stopping`, and either
 *   `executionEnded.revision` matches `executionRevision ?? 0`, or the run is terminal with a
 *   missing/lagging marker and `runOwnership` proves no other live process holds the run
 *   (`'held'`, `'free'`, `'orphaned'`, or `undefined` when there is no run database).
 *   `'foreign'`, `'fallback'`, `'quarantined'`, and any unknown ownership value stay pending.
 */
export function isTaskExecutionEnded(
  run: Pick<RunRecord, 'id' | 'status' | 'delegation' | 'executionRevision' | 'executionEnded' | 'stopping'>,
  store: TaskExecutionEndedStore,
  isActive: (runId: string) => boolean,
): boolean {
  if (run.delegation?.role === 'worker') {
    return store.workerExecutions.readWorkerExecution(run.id)?.phase === 'complete';
  }
  if (isActive(run.id) || run.stopping) return false;
  if (run.status === 'queued' || run.status === 'running') return false;
  const revision = run.executionRevision ?? 0;
  if (run.executionEnded?.revision === revision) return true;
  if (!TERMINAL_STATUSES.has(run.status)) return false;
  const ownership = store.claims.runOwnership(run.id);
  if (ownership !== undefined) return ENDED_OWNERSHIPS.has(ownership);
  return store.persistence?.reportSource().db == null;
}
