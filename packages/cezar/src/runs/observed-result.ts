import type { RunRecord } from '@open-mercato/cezar-contract';
import { NO_RESULT, observedResult } from '@open-mercato/cezar-contract/run-predicates';

export const STALE_RESULT = 'stale_result';

/** The task is past what the person acted on. The write that throws it changed nothing. */
export class StaleResultError extends Error {
  readonly code = STALE_RESULT;
}

/** Why an action on `expected` does not apply to `run`; undefined when it applies. An action that
 *  names no result (the CLI, a worker, an automatic path) always applies. */
export function staleResultReason(run: RunRecord, expected: string | undefined): string | undefined {
  if (expected === undefined) return undefined;
  const current = observedResult(run);
  if (current === expected) return undefined;
  if (current === NO_RESULT) return 'The task continued after this result.';
  return expected === NO_RESULT ? 'The task finished after you looked at it.' : 'The task has a newer result.';
}

export function assertObservedResult(run: RunRecord, expected: string | undefined): void {
  const reason = staleResultReason(run, expected);
  if (reason) throw new StaleResultError(reason);
}

/** An Undo applies only while the archive it names is the current one. */
export function assertArchiveReceipt(run: RunRecord, receipt: string): void {
  if (!run.archived) throw new StaleResultError('The task is not archived any more.');
  if (run.archiveReceipt?.id !== receipt) throw new StaleResultError('The task was archived again later.');
}
