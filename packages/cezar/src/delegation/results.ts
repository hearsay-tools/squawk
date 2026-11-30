import { runDataDir } from '../legacy-runs.ts';
import { projectPaths } from '../project-paths.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkerCollectedResult } from '@open-mercato/cezar-contract';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import type { RunAccess, RunEventLog, WorkerExecutions, WorkerResults } from '../runs/ports.ts';
import type { RunEvent, RunRecord } from '../runs/store.ts';
import { isAttachmentFileName, resolveAttachmentPath } from '../workflows/attachment-path.ts';
import { workspaceDirectoryRemoved, workspaceKindOf } from './workspace-kinds.ts';
import { artifactContentPath, artifactDirectory, listArtifacts, readArtifact } from '../task-files/artifact-kind.ts';
import { workerObservation } from '../runs/delegation-state.ts';
import { commandText } from '../home/command.ts';
import { messageLineCount } from './worker-summary.ts';

const SUMMARY_CHARS = 4000;

export const workerRevision = (run: RunRecord): number => run.delegation?.role === 'worker' ? run.delegation.executionRevision ?? 0 : 0;

/** The text of a top-level assistant message event, v1 `text` or v2 `item.completed`; the newest
 *  one is what `collect` reports and what a park notice quotes (hearsay-tools/cezarion#1327). */
export function topLevelAssistantText(event: RunEvent): string | undefined {
  const item = event.item as { kind?: string; role?: string; text?: string; parentItemId?: string } | undefined;
  const text = event.type === 'text' && !event.parentItemId ? event.text
    : event.type === 'item.completed' && item?.kind === 'message' && item.role === 'assistant' && item.parentItemId === undefined ? item.text : undefined;
  return typeof text === 'string' ? text : undefined;
}

/** The store topics worker evidence collection reads. */
export interface WorkerEvidenceStore {
  readonly workerResults: Pick<WorkerResults, 'readWorkerResult' | 'readWorkerResultDiff' | 'workerResultSnapshotPath'>;
  readonly eventLog: Pick<RunEventLog, 'readEventsAsync'>;
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
}

/** Snapshot collection is deliberately read-only until the service rechecks lifecycle identity. */
export async function collectWorkerEvidence(repoRoot: string, store: WorkerEvidenceStore, run: RunRecord): Promise<{ result: WorkerCollectedResult; diffSnapshot?: string }> {
  if (run.delegation?.role !== 'worker') throw Error('missing worker ownership');
  const delegation = run.delegation;
  const previous = store.workerResults.readWorkerResult(delegation.parentRunId, run.id);
  // One async read (#880): an archived transcript decodes with the async brotli API.
  const allEvents = await store.eventLog.readEventsAsync(run.id);
  const summary = boundedSummary(run, finalWorkerMessage(run, allEvents));
  const destroyed = delegation.destroy?.phase === 'complete';
  const workspaceRemoved = !!delegation.destroy && workspaceDirectoryRemoved(delegation.workspace, delegation.destroy.remaining);
  const { lastExecutionOutcome } = executionOutcome(run);
  const observation = workerObservation(run, store.workerExecutions.readWorkerExecution(run.id));
  const head = await readWorkerHead(repoRoot, run, previous, workspaceRemoved);
  const { diff, diffSnapshot } = await readWorkerDiff(repoRoot, store, run, delegation, { destroyed, workspaceRemoved });
  const changes = await readWorkspaceChanges(store, run);
  const artifacts = await listWorkerArtifacts(store.claims.sourceDataDir(run.id), run, delegation, allEvents);
  return { result: {
    workerId: run.id, parentRunId: delegation.parentRunId, revision: workerRevision(run), observedAt: new Date().toISOString(),
    status: run.status, outcome: destroyed ? 'destroyed' : lastExecutionOutcome, lastExecutionOutcome,
    ...observation,
    ...(run.error ? { error: run.error.slice(0, 2000) } : {}),
    ...(run.runner ? { backend: run.runner } : {}), ...(run.model ? { model: run.model } : {}),
    baselineSha: delegation.workspace.baselineSha, workspace: { ...delegation.workspace, state: workspaceRemoved ? 'deleted' : head.state === 'available' ? 'available' : 'unavailable' }, cleanup: delegation.destroy?.phase ?? 'retained',
    summary, head, diff, ...changes, artifacts,
  }, ...(diffSnapshot === undefined ? {} : { diffSnapshot }) };
}

/** The kind's report of what changed in the workspace's directory, for the worker's current execution.
 *  Only a worker that is queued, running or waiting counts as still running: one that stopped in any
 *  other way, with or without a complete execution record, is never compared with the directory as it is. */
async function readWorkspaceChanges(store: WorkerEvidenceStore, run: RunRecord): Promise<Pick<WorkerCollectedResult, 'changes'>> {
  const changes = await workspaceKindOf(run).changeReport(store.claims.sourceDataDir(run.id), run,
    { generation: store.workerExecutions.readWorkerExecution(run.id)?.generation, settled: !isLiveStatus(run.status) });
  return changes ? { changes } : {};
}

export interface FinalWorkerMessage { text: string; source: 'assistant' | 'failure'; seq: number }

/** The message `collect` and `worker summary` report for this execution. A failed worker's message
 *  names the runner's failure reason, so its parent can act on it without reading the transcript
 *  (hearsay-tools/squawk#3337); it takes precedence over the last assistant text. Otherwise it is the
 *  newest non-blank top-level assistant text of this execution. */
export function finalWorkerMessage(run: RunRecord, allEvents: RunEvent[]): FinalWorkerMessage | undefined {
  const startSeq = run.delegation?.role === 'worker' ? run.delegation.executionStartSeq ?? -1 : -1;
  const events = allEvents.filter(event => event.seq > startSeq);
  if (run.status === 'failed' && run.error?.trim()) return { text: `Runner failure: ${run.error.trim()}`, source: 'failure', seq: events.at(-1)?.seq ?? 0 };
  let message: FinalWorkerMessage | undefined;
  for (const event of events) {
    const text = topLevelAssistantText(event);
    if (text?.trim()) message = { text, source: 'assistant', seq: event.seq };
  }
  return message;
}

/** The final message bounded to 4000 characters. A cut message names the command that reads all of it by line ranges (hearsay-tools/squawk#4556). */
function boundedSummary(run: RunRecord, message: FinalWorkerMessage | undefined): WorkerCollectedResult['summary'] {
  if (!message) return { state: 'unavailable', reason: 'no-assistant-output' };
  const truncated = message.text.length > SUMMARY_CHARS;
  return { state: 'available', text: message.text.slice(0, SUMMARY_CHARS), source: message.source, seq: message.seq, truncated,
    totalLines: messageLineCount(message.text), ...(truncated ? { fullCommand: commandText(`cez worker summary ${run.id}`) } : {}) };
}

/** The public status as an execution outcome. Settlement also needs private termination proof. */
function executionOutcome(run: RunRecord): { lastExecutionOutcome: WorkerCollectedResult['lastExecutionOutcome'] } {
  const lastExecutionOutcome = run.status === 'review' ? 'review-ready' : run.status === 'done' ? 'completed'
    : run.status === 'failed' ? 'failed' : run.status === 'cancelled' ? 'cancelled' : 'running';
  return { lastExecutionOutcome };
}

/** The owned workspace's verified HEAD. A failed read keeps the last collected SHA: `unverified`, or `deleted` once the worktree is removed. */
async function readWorkerHead(repoRoot: string, run: RunRecord, previous: WorkerCollectedResult | undefined, workspaceRemoved: boolean): Promise<WorkerCollectedResult['head']> {
  const historicalSha = previous?.head && 'sha' in previous.head ? previous.head.sha : undefined;
  let head: WorkerCollectedResult['head'] = { state: workspaceRemoved ? 'deleted' : 'unavailable', reason: 'missing', ...(historicalSha ? { sha: historicalSha } : {}) };
  try {
    const sha = await workspaceKindOf(run).readHead(repoRoot, run);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw Error('invalid HEAD');
    head = { state: 'available', sha };
  } catch { if (!workspaceRemoved) head = { state: 'unavailable', reason: 'unverified', ...(historicalSha ? { sha: historicalSha } : {}) }; }
  return head;
}

type WorkerDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>;

/** The owned workspace's diff, or this revision's retained snapshot when the live read fails. */
async function readWorkerDiff(repoRoot: string, store: WorkerEvidenceStore, run: RunRecord, delegation: WorkerDelegation, cleanup: { destroyed: boolean; workspaceRemoved: boolean }): Promise<{ diff: WorkerCollectedResult['diff']; diffSnapshot: string | undefined }> {
  const noDiff = workspaceKindOf(run).noDiff;
  if (noDiff) return { diff: { state: 'unavailable', reason: 'unsupported', detail: noDiff }, diffSnapshot: undefined };
  let diff: WorkerCollectedResult['diff'] = { state: cleanup.workspaceRemoved ? 'deleted' : 'unavailable', reason: 'missing' };
  let diffSnapshot: string | undefined;
  try {
    const observation = await workspaceKindOf(run).readDiff(repoRoot, run);
    diffSnapshot = observation.diff;
    const snapshotId = randomUUID();
    diff = { state: 'available', snapshotId, path: store.workerResults.workerResultSnapshotPath(delegation.parentRunId, run.id, snapshotId), truncated: observation.truncated };
  } catch { if (!cleanup.destroyed) diff = { state: 'unavailable', reason: 'unverified' }; }
  // Re-read after the live workspace checks. A concurrent reclaim can commit a
  // snapshot while this collect still holds a `previous` captured as undefined.
  if (diffSnapshot === undefined) {
    const stored = store.workerResults.readWorkerResult(delegation.parentRunId, run.id);
    if (stored?.revision === workerRevision(run) && stored.diff.state === 'available') {
      const retained = store.workerResults.readWorkerResultDiff(delegation.parentRunId, run.id);
      if (retained !== undefined) { diffSnapshot = retained; diff = { ...stored.diff, snapshotId: randomUUID() }; }
    }
  }
  return { diff, diffSnapshot };
}

/** Published artifacts, newest first, then image and parent-attachment descriptors; at most 32. */
async function listWorkerArtifacts(dataDir: string, run: RunRecord, delegation: WorkerDelegation, allEvents: RunEvent[]): Promise<WorkerCollectedResult['artifacts']> {
  const ids = new Set<string>();
  for (const event of allEvents) {
    if (event.type !== 'image' || typeof event.url !== 'string') continue;
    const match = event.url.match(new RegExp(`^/api/(?:v1/)?runs/${run.id}/images/([^/]+)$`));
    if (match && isAttachmentFileName(match[1]!) && match[1]!.length <= 255) ids.add(match[1]!);
  }
  for (const input of delegation.context?.inputs ?? []) if (input.source.kind === 'parent-attachment') {
    const name = input.path.split('/').at(-1)!; if (isAttachmentFileName(name)) ids.add(name);
  }
  const dir = artifactDirectory(dataDir, run.id);
  const published = await listArtifacts(dir, run.id);
  const publishedItems = published.slice().reverse().map(item => ({ state: 'available' as const, id: `published:${item.id}`, path: artifactContentPath(dir, item.id) }));
  const items: Extract<WorkerCollectedResult['artifacts'], { state: 'available' }>['items'] = [...publishedItems, ...[...ids].map((id): Extract<WorkerCollectedResult['artifacts'], { state: 'available' }>['items'][number] => {
    const path = join(runDataDir(dataDir, run.id), 'runs', `${run.id}-images`, id);
    if (resolveAttachmentPath(dataDir, run.id, id)) return { state: 'available', id, path };
    return existsSync(path) ? { state: 'unavailable', reason: 'unreadable', id, path } : { state: 'deleted', reason: 'missing', id, path };
  })].slice(0, 32);
  return { state: 'available', items, truncated: ids.size + published.length > 32 };
}

/** History deletion retains observation bytes, not attachment files or live Git refs. */
export async function revalidateRetainedWorkerResult(repoRoot: string, previous: WorkerCollectedResult, dataDir = projectPaths(repoRoot).write): Promise<WorkerCollectedResult> {
  return { ...previous, observedAt: new Date().toISOString(),
    head: previous.head.state === 'available' ? { state: 'unavailable', reason: 'unverified', sha: previous.head.sha } : previous.head,
    diff: previous.diff.state === 'available' ? { ...previous.diff, snapshotId: randomUUID() } : previous.diff,
    artifacts: previous.artifacts.state !== 'available' ? previous.artifacts : { ...previous.artifacts,
      items: await Promise.all(previous.artifacts.items.map(async item => {
        if (item.id.startsWith('published:')) {
          const available = await readArtifact(artifactDirectory(dataDir, previous.workerId), previous.workerId, item.id.slice('published:'.length));
          return available ? { state: 'available' as const, id: item.id, path: item.path }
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
