import type { RunRecord } from './store.ts';
import type { RunFamilyReads, RunLookup } from './ports.ts';
import { familyRecordIdOf, inspectableReceipts, supervisedReceipts, supervisorIdOf } from './task-rights.ts';

/**
 * The two sets a lifecycle walk can mean by "the workers of this run" (hearsay-tools/squawk#3819).
 * The family is every worker whose receipt one family record holds; the supervised set is the
 * workers one task started. For the task that holds the record the family is the larger set.
 */
type Reads = Pick<RunFamilyReads, 'listWorkersOf'>;
export type SupervisedRunsStore = RunLookup & {
  readonly queries: Pick<RunFamilyReads, 'listWorkersOf'>;
};
const LIVE = ['queued', 'running', 'waiting'];

/** Every worker record of the family `run` belongs to. */
export function familyWorkers(store: Reads, run: RunRecord | undefined): RunRecord[] {
  const family = familyRecordIdOf(run);
  return family === undefined ? [] : store.listWorkersOf(family);
}

/** The worker records `run` supervises: the ones it started. */
export function supervisedWorkers(store: Reads, run: RunRecord | undefined): RunRecord[] {
  return run ? familyWorkers(store, run).filter(worker => supervisorIdOf(worker) === run.id) : [];
}

/** Every worker in the subtree supervised by `run` (direct children and deeper descendants). */
export function descendantWorkers(store: Reads, run: RunRecord | undefined): RunRecord[] {
  if (!run) return [];
  const members = familyWorkers(store, run);
  const visited = new Set<string>([run.id]);
  const descendants: RunRecord[] = [];
  const queue = [run.id];
  while (queue.length > 0) {
    const supervisorId = queue.shift()!;
    for (const worker of members) {
      if (visited.has(worker.id) || supervisorIdOf(worker) !== supervisorId) continue;
      visited.add(worker.id);
      descendants.push(worker);
      queue.push(worker.id);
    }
  }
  return descendants;
}

/**
 * Every run `supervisorId` supervises under the flat family: flat-family workers of its family root
 * filtered by `supervisorIdOf(candidate) === supervisorId` (covering both root and worker supervisors).
 * Non-`delegation` supervised rows are added in E6.
 */
export function supervisedRunsOf(store: SupervisedRunsStore, supervisorId: string): RunRecord[] {
  const supervisor = store.getRun(supervisorId);
  if (!supervisor || supervisor.delegation?.role === 'invalid') return [];
  const family = familyRecordIdOf(supervisor);
  const candidates = store.queries.listWorkersOf(family ?? supervisorId);
  return candidates.filter((candidate) => candidate.id !== supervisorId && supervisorIdOf(candidate) === supervisorId);
}

/**
 * The workers a task's completion answers for: the ones it started, and for the task that holds
 * the family record every worker of the family. A receipt whose record is gone is still listed.
 */
export function completionWorkerIds(store: Reads, run: RunRecord, family: RunRecord | undefined): string[] {
  const records = family?.id === run.id ? familyWorkers(store, run) : supervisedWorkers(store, run);
  return [...new Set([...inspectableReceipts(run, family).map(receipt => receipt.workerId), ...records.map(worker => worker.id)])];
}

/** The completion gate holds a family root, a worker with supervised receipts, and any task that
 *  supervises at least one run (`supervisedRunsOf`): the same gate for every supervisor. */
export function holdsCompletionGate(
  run: RunRecord | undefined,
  family: RunRecord | undefined,
  store?: SupervisedRunsStore,
): run is RunRecord {
  if (!run || run.delegation?.role === 'invalid') return false;
  if (family && (family.id === run.id || supervisedReceipts(family, run.id).length > 0)) return true;
  return store !== undefined && supervisedRunsOf(store, run.id).length > 0;
}

export function isLiveWorker(worker: RunRecord): boolean {
  return LIVE.includes(worker.status);
}
