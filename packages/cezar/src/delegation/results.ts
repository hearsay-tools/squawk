import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import { runDataDir } from '../legacy-runs.ts';
import { projectPaths } from '../project-paths.ts';
import type { RunAccess, RunEventLog, WorkerExecutions, WorkerResults } from '../runs/ports.ts';
import type { RunEvent, RunRecord } from '../runs/store.ts';
import {
  buildWorkerTaskResult,
  finalTaskMessage,
  topLevelAssistantText,
  type FinalTaskMessage,
} from '../runs/task-result-builder.ts';
import { artifactDirectory, readArtifact } from '../task-files/artifact-kind.ts';
import { resolveAttachmentPath } from '../workflows/attachment-path.ts';
import { workerWorkspaceEvidence } from './removal-slot.ts';

export { topLevelAssistantText };

export const workerRevision = (run: RunRecord): number =>
  run.delegation?.role === 'worker' ? run.delegation.executionRevision ?? 0 : 0;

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
  const built = await buildWorkerTaskResult(repoRoot, store, run, { workerWorkspace: workerWorkspaceEvidence });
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

/** History deletion retains observation bytes, not attachment files or live Git refs. */
export async function revalidateRetainedWorkerResult(
  repoRoot: string,
  previous: WorkerCollectedResult,
  dataDir = projectPaths(repoRoot).write,
): Promise<WorkerCollectedResult> {
  return {
    ...previous,
    observedAt: new Date().toISOString(),
    head: previous.head.state === 'available' ? { state: 'unavailable', reason: 'unverified', sha: previous.head.sha } : previous.head,
    diff: previous.diff.state === 'available' ? { ...previous.diff, snapshotId: randomUUID() } : previous.diff,
    artifacts: previous.artifacts.state !== 'available'
      ? previous.artifacts
      : {
          ...previous.artifacts,
          items: await Promise.all(previous.artifacts.items.map(async (item) => {
            if (item.id.startsWith('published:')) {
              const available = await readArtifact(artifactDirectory(dataDir, previous.workerId), previous.workerId, item.id.slice('published:'.length));
              return available
                ? { state: 'available' as const, id: item.id, path: item.path }
                : { state: 'deleted' as const, reason: 'missing' as const, id: item.id, path: item.path };
            }
            return resolveAttachmentPath(dataDir, previous.workerId, item.id)
              ? { state: 'available' as const, id: item.id, path: item.path }
              : existsSync(join(runDataDir(dataDir, previous.workerId), 'runs', `${previous.workerId}-images`, item.id))
                ? { state: 'unavailable' as const, reason: 'unreadable' as const, id: item.id, path: item.path }
                : { state: 'deleted' as const, reason: 'missing' as const, id: item.id, path: item.path };
          })),
        },
  };
}
