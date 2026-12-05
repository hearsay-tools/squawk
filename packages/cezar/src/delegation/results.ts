import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import type { RunAccess, RunEventLog, WorkerExecutions, WorkerResults } from '../runs/ports.ts';
import type { RunEvent, RunRecord } from '../runs/store.ts';
import {
  buildWorkerTaskResult,
  finalTaskMessage,
  revalidateRetainedWorkerResult,
  topLevelAssistantText,
  type FinalTaskMessage,
} from '../runs/task-result-builder.ts';

export { revalidateRetainedWorkerResult, topLevelAssistantText };

/** The store topics worker evidence collection reads. */
export interface WorkerEvidenceStore {
  readonly workerResults: Pick<WorkerResults, 'readWorkerResult' | 'readWorkerResultDiff' | 'workerResultSnapshotPath'>;
  readonly eventLog: Pick<RunEventLog, 'readEventsAsync'>;
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
}

/** Snapshot collection is deliberately read-only until the service rechecks lifecycle identity. */
export async function collectWorkerEvidence(
  repoRoot: string,
  store: WorkerEvidenceStore,
  run: RunRecord,
): Promise<{ result: WorkerCollectedResult; diffSnapshot?: string }> {
  const built = await buildWorkerTaskResult(repoRoot, store, run);
  return {
    result: built.result,
    ...(built.diffSnapshot === undefined ? {} : { diffSnapshot: built.diffSnapshot }),
  };
}

export type FinalWorkerMessage = FinalTaskMessage;

/**
 * The message `collect` and `worker summary` report for this execution. A failed worker's message
 * names the runner's failure reason, so its parent can act on it without reading the transcript
 * (hearsay-tools/squawk#3337); it takes precedence over the last assistant text. Otherwise it is the
 * newest non-blank top-level assistant text of this execution.
 */
export function finalWorkerMessage(run: RunRecord, allEvents: RunEvent[]): FinalWorkerMessage | undefined {
  return finalTaskMessage(run, allEvents, { strictScope: true });
}
