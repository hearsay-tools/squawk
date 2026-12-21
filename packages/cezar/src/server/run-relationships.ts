import type { RunRelationships } from '@open-mercato/cezar-contract/delegation';
import { workerCapacity } from '../runs/task-capacity.ts';
import { workerDestroyView, workerObservation } from '../runs/delegation-state.ts';
import type { RunRecord } from '../runs/store.ts';
import type { RunFamilyReads, RunLookup, TaskExecutions } from '../runs/ports.ts';
import { familyRecordOf, isFamilyRecord, supervisedReceipts, supervisorIdOf } from '../runs/task-rights.ts';

type Reads = RunLookup & { readonly queries: Pick<RunFamilyReads, 'listOwnedWorkers'> } & { readonly taskExecutions: Pick<TaskExecutions, 'readTaskExecution'> };

/**
 * What the cockpit shows around one run: a root's whole family, each worker naming the worker that
 * started it; a worker's own supervised workers, with its parent and its supervisor.
 * Off the family record's receipts, not a scan of the project index (#659): archived and off-page
 * workers still belong to the family, and the read costs O(workers) whatever the store holds, and
 * one record read for a run that has none. Human reads use the bound project, never agent
 * credentials or private evidence. Every worker is listed, bounded by the 1,024 creation ceiling
 * (#816); the titles name the runs the answer names (#864).
 */
function distinctSupervisorId(run: RunRecord, parentRunId: string | undefined): string | undefined {
  const supervisorId = supervisorIdOf(run);
  return supervisorId !== undefined && supervisorId !== parentRunId ? supervisorId : undefined;
}

function uniqueRelatedTitles(relatedRuns: readonly RunRecord[]): NonNullable<RunRelationships['titles']> {
  const seen = new Set<string>();
  const titles: NonNullable<RunRelationships['titles']> = [];
  for (const related of relatedRuns) {
    if (seen.has(related.id)) continue;
    seen.add(related.id);
    titles.push({
      id: related.id, title: related.title,
      ...(related.squawkCode === undefined ? {} : { squawkCode: related.squawkCode }),
      ...(related.titleSummary === undefined ? {} : { titleSummary: related.titleSummary }),
      ...(related.titleOrigin === undefined ? {} : { titleOrigin: related.titleOrigin }),
    });
  }
  return titles;
}

export function runRelationships(store: Reads, run: RunRecord): RunRelationships {
  const getRun = (id: string) => store.getRun(id);
  const parentRunId = run.delegation?.role === 'worker' ? run.delegation.parentRunId : undefined;
  const parent = parentRunId === undefined ? undefined : getRun(parentRunId);
  const supervisorId = distinctSupervisorId(run, parentRunId);
  const listed = isFamilyRecord(run) ? store.queries.listOwnedWorkers(run.id)
    : supervisedReceipts(familyRecordOf(run, getRun), run.id).flatMap(receipt => {
      const worker = getRun(receipt.workerId);
      return worker && supervisorIdOf(worker) === run.id ? [worker] : [];
    });
  const workers = listed.flatMap(worker => {
    const owned = worker.delegation;
    if (owned?.role !== 'worker') return [];
    const workerSupervisorId = distinctSupervisorId(worker, owned.parentRunId);
    const backend = worker.runner ?? [...worker.steps].reverse().find(step => step.backend !== undefined)?.backend;
    return [{ workerId: worker.id, parentRunId: owned.parentRunId,
      ...(workerSupervisorId === undefined ? {} : { supervisorRunId: workerSupervisorId }),
      status: worker.status, workspace: owned.workspace,
      ...(backend === undefined ? {} : { backend }),
      ...(worker.model === undefined ? {} : { model: worker.model }),
      ...(worker.effort === undefined ? {} : { effort: worker.effort }),
      settled: workerObservation(worker, store.taskExecutions.readTaskExecution(worker.id)).settled,
      ...(worker.currentStepId === undefined ? {} : { currentStepId: worker.currentStepId }),
      ...(owned.destroy ? { destroy: workerDestroyView(worker) } : {}),
    }];
  });
  const supervisor = supervisorId === undefined ? undefined : getRun(supervisorId);
  const titles = uniqueRelatedTitles([...(parent ? [parent] : []), ...(supervisor ? [supervisor] : []), ...listed]);
  return {
    ...(parentRunId === undefined ? {} : { parentRunId }),
    ...(supervisorId === undefined ? {} : { supervisorRunId: supervisorId }), workers,
    ...(titles.length > 0 ? { titles } : {}),
    ...(isFamilyRecord(run) ? { capacity: workerCapacity(run, getRun) } : {}),
  };
}
