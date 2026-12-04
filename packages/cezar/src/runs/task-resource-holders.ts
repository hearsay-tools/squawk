/**
 * Holder proof for task persistent paths (worktree and scratch). `TaskExecutionsTopic.taskResourceHolders`
 * reads the row and checkpoints, then these helpers decide whether the generation is gone. Only the
 * generation's recorded processes count: ownership is set when Squawk starts a process, never read
 * from which files a process uses (ADR 0032).
 */
import type { RunRecord } from '@open-mercato/cezar-contract';
import { isCurrentProcess, recordedProcessLive, type WorkerProcessRecord } from '../core/process-stat.ts';
import type { WorkerExecution } from './worker-execution.ts';

/** The row owns this generation's workspace and the checkpoint is complete, or queued when admitting.
 *  `resourceId` is optional so `project` and legacy `owned` tasks without one can use the same check. */
export function taskResourceAuthorized(
  run: RunRecord | undefined,
  proof: WorkerExecution | undefined,
  id: string,
  generation: string,
  resourceId?: string,
  admittingQueued?: boolean,
): boolean {
  if (!run || run.id !== id || run.delegation?.role === 'invalid') return false;
  if (proof?.generation !== generation || (proof.phase !== 'complete' && !(admittingQueued && proof.phase === 'queued'))) return false;
  if (run.delegation?.role === 'worker') {
    return run.delegation.workspace.ownerRunId === id && resourceId !== undefined && run.delegation.workspace.resourceId === resourceId;
  }
  if (run.workspace && 'resourceId' in run.workspace) {
    return resourceId !== undefined && run.workspace.resourceId === resourceId;
  }
  return resourceId === undefined;
}

/** The live recorded processes of a generation: another live controller, else live session
 * processes. `safe` when none is live, or the generation predates process records. */
export function recordedHolders(record: WorkerProcessRecord | 'absent'): 'safe' | number[] {
  if (record === 'absent') return 'safe';
  if (!isCurrentProcess(record.controller) && recordedProcessLive(record.controller)) return [record.controller.pid];
  const pids = record.processes.filter(recordedProcessLive).map(entry => entry.pid);
  if (pids.length) return pids;
  return record.overflow ? [] : 'safe';
}
