import { REPORT_FACT_UNKNOWN as UNKNOWN, type TaskReportFingerprint } from '@open-mercato/cezar-contract/task-report';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { familyRecordIdOf, familyRecordOf, supervisedReceipts } from '../../runs/task-rights.ts';

export const UNAVAILABLE = 'unavailable';
/** What a source gave, or `unavailable` when it could not be read. */
export type Fact<T> = T | typeof UNAVAILABLE;

/** `read`'s value, or undefined when it fails or is late: a reader never waits on a stuck source. */
export async function readFact<T>(read: () => Promise<T>, limitMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read(), new Promise<undefined>(resolve => {
      // bound: one local read inside a tool call.
      // oxlint-disable-next-line cez/liveness-timer-outside-owner -- A local awaited pause, not a run liveness bound.
      timer = setTimeout(() => resolve(undefined), limitMs);
    })]);
  } catch { return undefined; } finally { clearTimeout(timer); }
}

/** The workers this run started, those already deleted included; undefined when its record cannot say. */
function startedWorkerIds(store: RunStore, run: RunRecord): string[] | undefined {
  if (run.delegation?.role === 'invalid') return undefined;
  const family = familyRecordOf(run, id => store.getRun(id));
  // The receipts are on the family record. While that one cannot be read, no list of workers is complete.
  if (!family && familyRecordIdOf(run) !== undefined) return undefined;
  const receipts = supervisedReceipts(family, run.id).map(receipt => receipt.workerId);
  return [...new Set([...receipts, ...supervisedRunsOf(store, run.id).map(worker => worker.id)])];
}

export function workerFacts(store: RunStore, run: RunRecord): TaskReportFingerprint['workers'] {
  return startedWorkerIds(store, run)?.map(id => ({ id, status: store.getRun(id)?.status ?? UNKNOWN })) ?? UNKNOWN;
}
