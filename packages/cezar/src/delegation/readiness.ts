import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../runs/store.ts';
import { supervisorIdOf } from '../runs/task-rights.ts';
import { workerRevision } from './results.ts';

function isLegacyAcknowledged(
  family: RunRecord,
  workerId: string,
  revision: number,
  status: RunRecord['status'],
  legacy: WorkerCollectedResult | undefined,
  result: WorkerCollectedResult | undefined,
): boolean {
  const legacyRef = family.delegation?.role === 'root'
    ? family.delegation.results?.find((entry) => entry.workerId === workerId && entry.revision === revision)
    : undefined;
  if (!legacyRef) return false;
  const candidate = legacy ?? (result && result.observedAt === legacyRef.observedAt ? result : undefined);
  return Boolean(
    candidate?.settled && candidate.parentRunId === family.id && candidate.workerId === workerId &&
    candidate.revision === revision && candidate.status === status,
  );
}

/**
 * Status alone never attests process exit, and storing a task result never acknowledges the
 * supervisor's read. `family` is the family root record holding `workerAcknowledgements` (and
 * pre-E2 `delegation.results` fallback). A worker `parent` did not start blocks only until its
 * termination is proven: the task that started it collects it.
 */
export function parentReadiness(parent: RunRecord, family: RunRecord, observations: ReadonlyArray<{
  workerId: string;
  run?: RunRecord | undefined;
  terminated: boolean;
  result?: WorkerCollectedResult | undefined;
  legacyResult?: WorkerCollectedResult | undefined;
}>): Array<{ workerId: string; reason: 'outstanding' | 'uncollected' }> {
  return observations.flatMap<{ workerId: string; reason: 'outstanding' | 'uncollected' }>(({ workerId, run, terminated, result, legacyResult }) => {
    if (!run) return result?.settled && result.cleanup === 'complete' ? [] : [{ workerId, reason: 'outstanding' as const }];
    if (!['review', 'done', 'failed', 'cancelled'].includes(run.status) || !terminated) {
      return [{ workerId, reason: 'outstanding' as const }];
    }
    if (supervisorIdOf(run) !== parent.id) return [];
    const revision = workerRevision(run);
    const acknowledged = family.workerAcknowledgements?.some(
      (entry) => entry.workerId === workerId && entry.revision === revision && entry.status === run.status,
    );
    if (acknowledged || isLegacyAcknowledged(family, workerId, revision, run.status, legacyResult, result)) return [];
    return [{ workerId, reason: 'uncollected' as const }];
  });
}
