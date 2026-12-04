import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import { isTerminalStatus } from './task-execution-ended.ts';

/**
 * Latest execution revision of a task: prefers top-level `run.executionRevision`,
 * falling back to legacy `delegation.executionRevision` for pre-E5 workers, then `0`.
 */
export const workerRevision = (run: RunRecord): number =>
  run.executionRevision ?? (run.delegation?.role === 'worker' ? run.delegation.executionRevision : undefined) ?? 0;

function isLegacyAcknowledged(
  family: RunRecord | undefined,
  workerId: string,
  revision: number,
  status: RunRecord['status'],
  legacy: WorkerCollectedResult | undefined,
  result: WorkerCollectedResult | undefined,
): boolean {
  const legacyRef = family?.delegation?.role === 'root'
    ? family.delegation.results?.find((entry) => entry.workerId === workerId && entry.revision === revision)
    : undefined;
  if (!legacyRef || !family) return false;
  const candidate = legacy ?? (result && result.observedAt === legacyRef.observedAt ? result : undefined);
  return Boolean(
    candidate?.settled && candidate.parentRunId === family.id && candidate.workerId === workerId &&
    candidate.revision === revision && candidate.status === status,
  );
}

function hasAcknowledgement(
  record: RunRecord | undefined,
  workerId: string,
  revision: number,
  status: RunRecord['status'],
): boolean {
  return record?.workerAcknowledgements?.some(
    (entry) => entry.workerId === workerId && entry.revision === revision && entry.status === status,
  ) === true;
}

/**
 * Status alone never attests process exit, and storing a task result never acknowledges the
 * supervisor's read. `family` is the family root record holding `workerAcknowledgements` (and
 * pre-E2 `delegation.results` fallback), or `undefined` for a non-family supervisor whose
 * acknowledgements live on `parent`. A supervised task `parent` did not start blocks only until
 * its termination is proven: the task that supervises it collects it.
 */
export function parentReadiness(parent: RunRecord, family: RunRecord | undefined, observations: ReadonlyArray<{
  workerId: string;
  run?: RunRecord | undefined;
  terminated: boolean;
  result?: WorkerCollectedResult | undefined;
  legacyResult?: WorkerCollectedResult | undefined;
}>): Array<{ workerId: string; reason: 'outstanding' | 'uncollected' }> {
  return observations.flatMap<{ workerId: string; reason: 'outstanding' | 'uncollected' }>(({ workerId, run, terminated, result, legacyResult }) => {
    if (!run) return result?.settled && result.cleanup === 'complete' ? [] : [{ workerId, reason: 'outstanding' as const }];
    if (!isTerminalStatus(run.status) || !terminated) {
      return [{ workerId, reason: 'outstanding' as const }];
    }
    if (supervisorIdOf(run) !== parent.id) return [];
    const revision = workerRevision(run);
    const acknowledged = hasAcknowledgement(family, workerId, revision, run.status)
      || (family !== parent && hasAcknowledgement(parent, workerId, revision, run.status));
    if (acknowledged || isLegacyAcknowledged(family, workerId, revision, run.status, legacyResult, result)) return [];
    return [{ workerId, reason: 'uncollected' as const }];
  });
}
