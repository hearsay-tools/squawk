import { delegationStateSchema, type WorkerDestroyView } from '@open-mercato/cezar-contract/delegation';
import type { WorkerOutcome } from '@open-mercato/cezar-contract/worker-outcome';
import type { RunRecord } from './store.ts';
import type { WorkerExecution } from './worker-execution.ts';

/** Public terminal intent and private termination proof must agree at the observation boundary. */
export function workerObservation(run: RunRecord, execution: WorkerExecution | undefined): { settled: boolean; partial: boolean } {
  const settled = run.delegation?.role === 'worker' &&
    ['review', 'done', 'failed', 'cancelled'].includes(run.status) && execution?.phase === 'complete';
  return { settled, partial: !settled || run.status === 'failed' || run.status === 'cancelled' };
}

/** Malformed authority quarantines only this record, never the whole index or into an eligible root. */
export const storedDelegationStateSchema = delegationStateSchema.optional().catch({ role: 'invalid' });

export function workerOutcome(run: RunRecord, observedAt: string): WorkerOutcome | undefined {
  if (run.delegation?.role !== 'worker') return undefined;
  const status = run.status;
  if (status !== 'review' && status !== 'done' && status !== 'failed' && status !== 'cancelled') return undefined;
  return { workerId: run.id, status, revision: run.delegation.executionRevision ?? 0, observedAt: run.finishedAt ?? observedAt,
    ...(run.error ? { summary: run.error.slice(0, 4_000) } : {}) };
}

/** A worker's destroy as inspection and relationships show it: the stored phase, plus the automatic
 * retry state the run keeps beside its delegation while the destroy is pending
 * (hearsay-tools/cezarion#879). The one place both surfaces build it. */
export function workerDestroyView(run: RunRecord): WorkerDestroyView | undefined {
  if (run.delegation?.role !== 'worker' || !run.delegation.destroy) return undefined;
  const { destroy } = run.delegation;
  return destroy.phase !== 'complete' && run.destroyRetry ? { ...destroy, retry: run.destroyRetry } : destroy;
}

/** No agent session was recorded, so a resume starts a fresh one (hearsay-tools/squawk#3337). */
export const freshWorkerSession = (run: RunRecord): boolean => !run.steps.some(step => step.sessionId);
export const FRESH_SESSION_NOTICE = 'Your earlier agent session is lost. Your work so far is in this worktree: read its files and its branch commits (git log) before you continue.';
