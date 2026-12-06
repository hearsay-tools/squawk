/**
 * Core task result builder (E2 hearsay-tools/squawk#4629): builds a `StoredTaskResult` (and
 * optional `diffSnapshot`) for any task — standalone worktree, `--no-worktree` project task, or
 * worker (reading core `workspaces/` directly).
 *
 * Strictly read-only: never writes to disk or `runs.db`, takes no claims, and never touches the
 * task worktree's real Git index.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type {
  StoredTaskResult,
  StoredTaskResultArtifactItem,
  TaskExecutionOutcome,
  TaskResult,
  WorkerCollectedResult,
} from '@open-mercato/cezar-contract';
import { ownsDirectory, WORKER_SUMMARY_PAGE_CHARS } from '@open-mercato/cezar-contract/delegation';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import { toPublicTaskResult, workerResultToStoredTaskResult } from '@open-mercato/cezar-contract/task-result';
import { git } from '../git-command.ts';
import { diffFromMergeBase, resolveTaskDiffAnchor } from '../git-diff-base.ts';
import { withPrivateIndex } from '../git-private-index.ts';
import { isSafeGitRef } from '../git-refs.ts';
import { DIFF_CAP } from '../git-worktree.ts';
import { commandText } from '../home/command.ts';
import { runDataDir } from '../legacy-runs.ts';
import { projectPaths } from '../project-paths.ts';
import { artifactContentPath, artifactDirectory, listArtifacts, readArtifactStatus } from '../task-files/artifact-kind.ts';
import { isAttachmentFileName, resolveAttachmentPath } from '../workflows/attachment-path.ts';
import { SHARED_NO_DIFF, readSharedHead } from '../workspaces/shared-workspace-core.ts';
import { readOwnedDiff, readOwnedHead } from '../workspaces/workspace.ts';
import { workspaceChangeReport } from '../workspaces/workspace-state.ts';
import { workerObservation } from './delegation-state.ts';
import type { RunAccess, RunEventLog, TaskResults, WorkerExecutions, WorkerResults } from './ports.ts';
import type { RunEvent, RunRecord } from './store.ts';

export const TASK_SUMMARY_CHARS = 4000;
const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SETTLED_STATUSES = new Set<RunRecord['status']>(['review', 'done', 'failed', 'cancelled']);
const NO_PRIVATE_INDEX = { ok: false, reason: 'unreadable', detail: 'no private index' } as const;

type WorkerDelegation = Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>;

export interface FinalTaskMessage {
  text: string;
  source: 'assistant' | 'failure';
  seq: number;
}

export type TaskWorktreeDiffRead =
  | { ok: true; diff: string; truncated: boolean }
  | { ok: false; reason: 'unreadable' | 'unverified'; detail?: string };

/** Narrow store ports required to build a task result (read-only). */
export interface TaskResultStore {
  readonly taskResults: Pick<TaskResults, 'readTaskResult' | 'readTaskResultDiff' | 'taskResultSnapshotPath'>;
  readonly workerResults?: Pick<WorkerResults, 'readWorkerResult' | 'readWorkerResultDiff' | 'workerResultSnapshotPath'>;
  readonly eventLog: Pick<RunEventLog, 'readEventsAsync'>;
  readonly workerExecutions?: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
}

/** Narrow store ports required when building worker evidence directly (preserves `WorkerEvidenceStore`). */
export interface WorkerTaskResultStore {
  readonly taskResults?: Pick<TaskResults, 'readTaskResult' | 'readTaskResultDiff' | 'taskResultSnapshotPath'>;
  readonly workerResults: Pick<WorkerResults, 'readWorkerResult' | 'readWorkerResultDiff' | 'workerResultSnapshotPath'>;
  readonly eventLog: Pick<RunEventLog, 'readEventsAsync'>;
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
}

export interface BuildTaskResultOptions {
  /** Whether the run currently has an active execution in RunManager. Default false (offline/reclaim). */
  isActive?: boolean | undefined;
  /** Timestamp source (ISO-8601 UTC). */
  now?: (() => string) | undefined;
  /** Require a fresh live workspace diff without reusing an earlier stored snapshot (pre-removal capture). */
  requireLiveDiff?: boolean | undefined;
}

export interface BuiltTaskResult {
  result: StoredTaskResult;
  diffSnapshot?: string;
  source: 'live' | 'stored';
  /** Present for worker runs so worker storage and `worker collect` stay lossless until E6. */
  workerResult?: WorkerCollectedResult;
}

export interface ReadPublicTaskResultOptions extends BuildTaskResultOptions {
  includeDiff?: boolean | undefined;
  maxChars?: number | undefined;
}

/** Current execution revision of any task (0 before the first Continue). */
export function taskExecutionRevision(run: RunRecord): number {
  return run.delegation?.role === 'worker' ? run.delegation.executionRevision ?? 0 : run.executionRevision ?? 0;
}

/** Current execution start sequence of any task (-1 when never continued). */
function taskExecutionStartSeq(run: RunRecord): number {
  return run.delegation?.role === 'worker' ? run.delegation.executionStartSeq ?? -1 : run.executionStartSeq ?? -1;
}

/** The public status mapped to an execution outcome. */
export function taskExecutionOutcome(status: RunRecord['status']): TaskExecutionOutcome {
  if (status === 'review') return 'review-ready';
  if (status === 'done') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'cancelled') return 'cancelled';
  return 'running';
}

/** Pre-E3 settlement rule for non-worker tasks (spec Decision 2). */
export function nonWorkerObservation(run: RunRecord, isActive: boolean): { settled: boolean; partial: boolean } {
  const settled = SETTLED_STATUSES.has(run.status) && !isActive;
  return { settled, partial: !settled || run.status === 'failed' || run.status === 'cancelled' };
}

/**
 * The text of a top-level assistant message event, v1 `text` or v2 `item.completed`; the newest
 * one is what result collection reports and what a park notice quotes (hearsay-tools/cezarion#1327).
 */
export function topLevelAssistantText(event: RunEvent): string | undefined {
  const item = event.item as { kind?: string; role?: string; text?: string; parentItemId?: string } | undefined;
  const text = event.type === 'text' && !event.parentItemId
    ? event.text
    : event.type === 'item.completed' && item?.kind === 'message' && item.role === 'assistant' && item.parentItemId === undefined
      ? item.text
      : undefined;
  return typeof text === 'string' ? text : undefined;
}

/** Count logical wrapped lines identically to `runs/task-summary.ts`. */
export function summaryLineCount(text: string): number {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  let total = 0;
  for (const line of lines) {
    total += line.length <= WORKER_SUMMARY_PAGE_CHARS ? 1 : Math.ceil(line.length / WORKER_SUMMARY_PAGE_CHARS);
  }
  return Math.max(1, total);
}

function newestAssistantMessage(events: readonly RunEvent[]): FinalTaskMessage | undefined {
  let message: FinalTaskMessage | undefined;
  for (const event of events) {
    const text = topLevelAssistantText(event);
    if (text?.trim()) message = { text, source: 'assistant', seq: event.seq };
  }
  return message;
}

/**
 * Resolve the task's final message (owner D6):
 * - A failed run with an error reports `Runner failure: <error>`.
 * - Otherwise scope to `seq > executionStartSeq`.
 * - Non-workers fall back to the newest non-blank assistant message of the whole run when the
 *   current continuation produced none; workers keep strict current-execution scoping.
 */
export function finalTaskMessage(
  run: RunRecord,
  allEvents: readonly RunEvent[],
  opts: { strictScope?: boolean } = {},
): FinalTaskMessage | undefined {
  const strict = opts.strictScope ?? (run.delegation?.role === 'worker');
  const startSeq = taskExecutionStartSeq(run);
  const scoped = allEvents.filter((event) => event.seq > startSeq);
  if (run.status === 'failed' && run.error?.trim()) {
    const seq = strict ? (scoped.at(-1)?.seq ?? 0) : (scoped.at(-1)?.seq ?? allEvents.at(-1)?.seq ?? 0);
    return { text: `Runner failure: ${run.error.trim()}`, source: 'failure', seq };
  }
  const current = newestAssistantMessage(scoped);
  if (current || strict || startSeq < 0) return current;
  return newestAssistantMessage(allEvents);
}

function boundedTaskSummary(message: FinalTaskMessage | undefined): StoredTaskResult['summary'] {
  if (!message) return { state: 'unavailable', reason: 'no-assistant-output' };
  return {
    state: 'available',
    text: message.text.slice(0, TASK_SUMMARY_CHARS),
    source: message.source,
    seq: message.seq,
    truncated: message.text.length > TASK_SUMMARY_CHARS,
    totalLines: summaryLineCount(message.text),
  };
}

/** Read a verified commit SHA for `HEAD` in `dir`, or undefined if unreadable. */
export async function readTaskHead(dir: string): Promise<string | undefined> {
  const res = await git(dir, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 30_000, maxBuffer: 1024 });
  if (!res.ok) return undefined;
  const sha = res.stdout.trim();
  return COMMIT_SHA_RE.test(sha) ? sha : undefined;
}

/**
 * Structured task worktree diff over `withPrivateIndex`:
 * - Anchors with `resolveTaskDiffAnchor` (passing run `branch` and `startedAt`) then
 *   `diffFromMergeBase`, never `diffFromMergeBase` alone against the base branch.
 * - Refuses the real-index fallback through `beforeLiveIndex` so the worktree's real `.git/index`
 *   stays byte-identical when no scratch directory can be created.
 * - Bounds output to `cap` (`DIFF_CAP = 400_000`) and reports `{ diff, truncated }`.
 */
export async function readTaskWorktreeDiff(
  worktreePath: string,
  baseBranch: string,
  opts: { taskBranch?: string | undefined; runStartedAt?: string | undefined; cap?: number } = {},
): Promise<TaskWorktreeDiffRead> {
  if (!isSafeGitRef(baseBranch)) {
    return { ok: false, reason: 'unverified', detail: 'refusing option-like base ref' };
  }
  const cap = opts.cap ?? DIFF_CAP;
  return withPrivateIndex(
    worktreePath,
    async (indexedGit) => {
      const added = await indexedGit(['add', '-N', '.']);
      if (!added.ok) {
        return { ok: false as const, reason: 'unverified' as const, detail: added.stderr.trim() || 'git add -N failed' };
      }
      const { base, viaMergeBase } = await resolveTaskDiffAnchor(indexedGit, baseBranch, {
        taskBranch: opts.taskBranch,
        runStartedAt: opts.runStartedAt,
      });
      const diffArgs = ['--no-ext-diff', '--no-textconv'];
      const res = viaMergeBase
        ? await diffFromMergeBase(indexedGit, base, diffArgs)
        : await indexedGit(['diff', ...diffArgs, base, '--']);
      if (!res.ok && !(res.overflow && res.stdout.length > cap)) {
        return { ok: false as const, reason: 'unverified' as const, detail: res.stderr.trim() || 'git diff failed' };
      }
      const truncated = res.overflow || res.stdout.length > cap;
      return { ok: true as const, diff: truncated ? res.stdout.slice(0, cap) : res.stdout, truncated };
    },
    () => NO_PRIVATE_INDEX,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectAttachmentIds(run: RunRecord, allEvents: readonly RunEvent[]): string[] {
  const ids = new Set<string>();
  const imageRe = new RegExp(`^/api/(?:v1/)?runs/${escapeRegExp(run.id)}/images/([^/]+)$`);
  for (const event of allEvents) {
    if (event.type !== 'image' || typeof event.url !== 'string') continue;
    const match = event.url.match(imageRe);
    if (match && isAttachmentFileName(match[1]!) && match[1]!.length <= 255) ids.add(match[1]!);
  }
  if (run.delegation?.role === 'worker') {
    for (const input of run.delegation.context?.inputs ?? []) {
      if (input.source.kind !== 'parent-attachment') continue;
      const name = input.path.split('/').at(-1)!;
      if (isAttachmentFileName(name)) ids.add(name);
    }
  }
  return [...ids];
}

function attachmentItem(dataDir: string, runId: string, id: string): StoredTaskResultArtifactItem {
  const path = join(runDataDir(dataDir, runId), 'runs', `${runId}-images`, id);
  if (resolveAttachmentPath(dataDir, runId, id)) return { state: 'available', id, kind: 'attachment', path };
  if (existsSync(path)) return { state: 'unavailable', reason: 'unreadable', id, kind: 'attachment', path };
  return { state: 'deleted', reason: 'missing', id, kind: 'attachment', path };
}

async function listPublishedItems(dataDir: string, runId: string): Promise<StoredTaskResultArtifactItem[]> {
  if (!z.uuid().safeParse(runId).success) return [];
  const dir = artifactDirectory(dataDir, runId);
  const published = await listArtifacts(dir, runId);
  return published.slice().reverse().map((item) => ({
    state: 'available' as const,
    id: `published:${item.id}`,
    kind: 'published' as const,
    name: item.name,
    size: item.size,
    path: artifactContentPath(dir, item.id),
  }));
}

async function listTaskArtifacts(
  dataDir: string,
  run: RunRecord,
  allEvents: readonly RunEvent[],
): Promise<StoredTaskResult['artifacts']> {
  const publishedItems = await listPublishedItems(dataDir, run.id);
  const attachmentIds = collectAttachmentIds(run, allEvents);
  const attachmentItems = attachmentIds.map((id) => attachmentItem(dataDir, run.id, id));
  const total = publishedItems.length + attachmentItems.length;
  return { state: 'available', items: [...publishedItems, ...attachmentItems].slice(0, 32), truncated: total > 32 };
}

async function revalidateStoredItem(
  dataDir: string,
  runId: string,
  item: StoredTaskResultArtifactItem,
): Promise<StoredTaskResultArtifactItem> {
  const meta = {
    ...(item.name === undefined ? {} : { name: item.name }),
    ...(item.size === undefined ? {} : { size: item.size }),
    ...(item.path === undefined ? {} : { path: item.path }),
  };
  if (item.kind === 'published' && item.id.startsWith('published:') && z.uuid().safeParse(runId).success) {
    const status = await readArtifactStatus(artifactDirectory(dataDir, runId), runId, item.id.slice('published:'.length));
    if (status.state === 'available') return { state: 'available', id: item.id, kind: 'published', ...meta };
    if (status.state === 'unreadable') return { state: 'unavailable', reason: 'unreadable', id: item.id, kind: 'published', ...meta };
    return { state: 'deleted', reason: 'missing', id: item.id, kind: 'published', ...meta };
  }
  return attachmentItem(dataDir, runId, item.id);
}

async function revalidateTaskArtifacts(
  dataDir: string,
  run: RunRecord,
  allEvents: readonly RunEvent[],
  previous: StoredTaskResult['artifacts'],
): Promise<StoredTaskResult['artifacts']> {
  const live = await listTaskArtifacts(dataDir, run, allEvents);
  if (live.state !== 'available' || previous.state !== 'available') return live;
  const seen = new Set(live.items.map((item) => item.id));
  const missingFromLive: StoredTaskResultArtifactItem[] = [];
  for (const oldItem of previous.items) {
    if (!seen.has(oldItem.id)) {
      seen.add(oldItem.id);
      missingFromLive.push(await revalidateStoredItem(dataDir, run.id, oldItem));
    }
  }
  const combined = [...live.items, ...missingFromLive];
  return {
    state: 'available',
    items: combined.slice(0, 32),
    truncated: live.truncated || previous.truncated || combined.length > 32,
  };
}

function historicalHeadSha(head: StoredTaskResult['head'] | WorkerCollectedResult['head'] | undefined): string | undefined {
  return head && 'sha' in head ? head.sha : undefined;
}

function knownBaselineSha(run: RunRecord, previous: StoredTaskResult | undefined): string | undefined {
  if (run.baseBranch && COMMIT_SHA_RE.test(run.baseBranch)) return run.baseBranch;
  return previous?.baselineSha;
}

function toWorkerArtifacts(artifacts: StoredTaskResult['artifacts']): WorkerCollectedResult['artifacts'] {
  if (artifacts.state !== 'available') return artifacts;
  return {
    state: 'available',
    truncated: artifacts.truncated,
    items: artifacts.items.map((item) => {
      const path = item.path ?? '';
      if (item.state === 'available') return { state: 'available' as const, id: item.id, path };
      if (item.state === 'deleted') return { state: 'deleted' as const, reason: item.reason, id: item.id, path };
      return {
        state: 'unavailable' as const,
        reason: item.reason,
        ...(item.detail === undefined ? {} : { detail: item.detail }),
        id: item.id,
        path,
      };
    }),
  };
}

function toWorkerSummary(runId: string, summary: StoredTaskResult['summary']): WorkerCollectedResult['summary'] {
  if (summary.state !== 'available') return summary;
  return {
    ...summary,
    ...(summary.truncated ? { fullCommand: commandText(`cez worker summary ${runId}`) } : {}),
  };
}

async function readWorkerHeadEvidence(
  repoRoot: string,
  run: RunRecord,
  delegation: WorkerDelegation,
  previous: WorkerCollectedResult | undefined,
  workspaceRemoved: boolean,
): Promise<WorkerCollectedResult['head']> {
  const sha = historicalHeadSha(previous?.head);
  const base: WorkerCollectedResult['head'] = {
    state: workspaceRemoved ? 'deleted' : 'unavailable',
    reason: 'missing',
    ...(sha ? { sha } : {}),
  };
  try {
    const live = ownsDirectory(delegation.workspace)
      ? await readOwnedHead(repoRoot, run)
      : await readSharedHead(repoRoot, run);
    if (!COMMIT_SHA_RE.test(live)) throw new Error('invalid HEAD');
    return { state: 'available', sha: live };
  } catch {
    if (workspaceRemoved) return base;
    return { state: 'unavailable', reason: 'unverified', ...(sha ? { sha } : {}) };
  }
}

async function readWorkerDiffEvidence(
  repoRoot: string,
  store: WorkerTaskResultStore,
  run: RunRecord,
  delegation: WorkerDelegation,
  cleanup: { destroyed: boolean; workspaceRemoved: boolean; requireLiveDiff: boolean },
): Promise<{ diff: WorkerCollectedResult['diff']; diffSnapshot: string | undefined; fromStored: boolean }> {
  if (!ownsDirectory(delegation.workspace)) {
    return { diff: { state: 'unavailable', reason: 'unsupported', detail: SHARED_NO_DIFF }, diffSnapshot: undefined, fromStored: false };
  }
  let diff: WorkerCollectedResult['diff'] = { state: cleanup.workspaceRemoved ? 'deleted' : 'unavailable', reason: 'missing' };
  let diffSnapshot: string | undefined;
  try {
    const observation = await readOwnedDiff(repoRoot, run);
    diffSnapshot = observation.diff;
    const snapshotId = randomUUID();
    diff = {
      state: 'available',
      snapshotId,
      path: store.workerResults.workerResultSnapshotPath(delegation.parentRunId, run.id, snapshotId),
      truncated: observation.truncated,
    };
  } catch {
    if (!cleanup.destroyed) diff = { state: 'unavailable', reason: 'unverified' };
  }
  // Re-read after the live workspace checks: a concurrent reclaim can commit a snapshot while this read ran.
  if (diffSnapshot === undefined && !cleanup.requireLiveDiff) {
    const stored = store.workerResults.readWorkerResult(delegation.parentRunId, run.id);
    if (stored?.revision === taskExecutionRevision(run) && stored.diff.state === 'available') {
      const retained = store.workerResults.readWorkerResultDiff(delegation.parentRunId, run.id);
      if (retained !== undefined) {
        return { diff: { ...stored.diff, snapshotId: randomUUID() }, diffSnapshot: retained, fromStored: true };
      }
    }
  }
  return { diff, diffSnapshot, fromStored: false };
}

function isWorkerWorkspaceRemoved(
  run: RunRecord,
  delegation: WorkerDelegation,
): boolean {
  if (!ownsDirectory(delegation.workspace)) return false;
  if (delegation.destroy && !delegation.destroy.remaining.includes('worktree')) {
    return true;
  }
  return Boolean(run.worktreeReclaimedAt);
}

function workerOptionalFields(run: RunRecord): Pick<WorkerCollectedResult, 'error' | 'backend' | 'model'> {
  return {
    ...(run.error ? { error: run.error.slice(0, 2000) } : {}),
    ...(run.runner ? { backend: run.runner } : {}),
    ...(run.model ? { model: run.model } : {}),
  };
}

function taskOptionalFields(run: RunRecord): Pick<StoredTaskResult, 'error' | 'runner' | 'model'> {
  return {
    ...(run.error ? { error: run.error.slice(0, 2000) } : {}),
    ...(run.runner ? { runner: run.runner } : {}),
    ...(run.model ? { model: run.model } : {}),
  };
}

function workspaceStateFor(removed: boolean, head: StoredTaskResult['head']): StoredTaskResult['workspace']['state'] {
  if (removed) return 'deleted';
  return head.state === 'available' ? 'available' : 'unavailable';
}

/**
 * Build a worker task's lossless `WorkerCollectedResult` and projected `StoredTaskResult`.
 * Strictly read-only: writes nothing to disk or `runs.db`.
 */
export async function buildWorkerTaskResult(
  repoRoot: string,
  store: WorkerTaskResultStore,
  run: RunRecord,
  options: Pick<BuildTaskResultOptions, 'now' | 'requireLiveDiff'> = {},
): Promise<{ result: WorkerCollectedResult; storedResult: StoredTaskResult; diffSnapshot?: string; source: 'live' | 'stored' }> {
  if (run.delegation?.role !== 'worker') throw new Error('missing worker ownership');
  const delegation = run.delegation;
  const previous = store.workerResults.readWorkerResult(delegation.parentRunId, run.id);
  const allEvents = await store.eventLog.readEventsAsync(run.id);
  const summary = toWorkerSummary(run.id, boundedTaskSummary(finalTaskMessage(run, allEvents, { strictScope: true })));
  const destroyed = delegation.destroy?.phase === 'complete';
  const workspaceRemoved = isWorkerWorkspaceRemoved(run, delegation);
  const lastExecutionOutcome = taskExecutionOutcome(run.status);
  const execution = store.workerExecutions.readWorkerExecution(run.id);
  const observation = workerObservation(run, execution);
  const head = await readWorkerHeadEvidence(repoRoot, run, delegation, previous, workspaceRemoved);
  const { diff, diffSnapshot, fromStored } = await readWorkerDiffEvidence(
    repoRoot,
    store,
    run,
    delegation,
    { destroyed, workspaceRemoved, requireLiveDiff: Boolean(options.requireLiveDiff) },
  );
  const dataDir = store.claims.sourceDataDir(run.id);
  const changes = ownsDirectory(delegation.workspace)
    ? undefined
    : await workspaceChangeReport(dataDir, run.id, delegation.workspace.path, {
        generation: execution?.generation,
        settled: !isLiveStatus(run.status),
      });
  const artifacts = toWorkerArtifacts(await listTaskArtifacts(dataDir, run, allEvents));
  const result: WorkerCollectedResult = {
    workerId: run.id,
    parentRunId: delegation.parentRunId,
    revision: taskExecutionRevision(run),
    observedAt: (options.now ?? (() => new Date().toISOString()))(),
    status: run.status,
    outcome: destroyed ? 'destroyed' : lastExecutionOutcome,
    lastExecutionOutcome,
    ...observation,
    ...workerOptionalFields(run),
    baselineSha: delegation.workspace.baselineSha,
    workspace: { ...delegation.workspace, state: workspaceStateFor(workspaceRemoved, head) },
    cleanup: delegation.destroy?.phase ?? 'retained',
    summary,
    head,
    diff,
    ...(changes ? { changes } : {}),
    artifacts,
  };
  const storedResult = workerResultToStoredTaskResult(result, diffSnapshot);
  const source: 'live' | 'stored' = (workspaceRemoved || destroyed) && fromStored ? 'stored' : 'live';
  return { result, storedResult, ...(diffSnapshot === undefined ? {} : { diffSnapshot }), source };
}

interface NonWorkerWorkspaceEvidence {
  workspace: StoredTaskResult['workspace'];
  head: StoredTaskResult['head'];
  diff: StoredTaskResult['diff'];
  diffSnapshot?: string;
}

async function buildProjectWorkspaceEvidence(
  repoRoot: string,
  run: RunRecord,
  previous: StoredTaskResult | undefined,
): Promise<NonWorkerWorkspaceEvidence> {
  const baselineSha = knownBaselineSha(run, previous);
  const historicalSha = historicalHeadSha(previous?.head);
  const liveSha = await readTaskHead(repoRoot);
  const head: StoredTaskResult['head'] = liveSha
    ? { state: 'available', sha: liveSha }
    : { state: 'unavailable', reason: 'unverified', ...(historicalSha ? { sha: historicalSha } : {}) };
  return {
    workspace: {
      kind: 'project',
      state: workspaceStateFor(false, head),
      path: repoRoot,
      ...(baselineSha ? { baselineSha } : {}),
    },
    head,
    diff: { state: 'unavailable', reason: 'unsupported' },
  };
}

async function buildLiveOwnedWorktreeEvidence(
  store: TaskResultStore,
  run: RunRecord,
  worktreePath: string,
  previous: StoredTaskResult | undefined,
  requireLiveDiff: boolean,
): Promise<NonWorkerWorkspaceEvidence> {
  const baselineSha = knownBaselineSha(run, previous);
  const historicalSha = historicalHeadSha(previous?.head);
  const hasGit = existsSync(join(worktreePath, '.git'));
  const liveSha = hasGit ? await readTaskHead(worktreePath) : undefined;
  const head: StoredTaskResult['head'] = liveSha
    ? { state: 'available', sha: liveSha }
    : { state: 'unavailable', reason: 'unverified', ...(historicalSha ? { sha: historicalSha } : {}) };
  const { diff, diffSnapshot } = await readLiveOwnedWorktreeDiff(store, run, worktreePath, hasGit, requireLiveDiff);
  return {
    workspace: {
      kind: 'owned',
      state: workspaceStateFor(false, head),
      path: worktreePath,
      ...(run.branch ? { branch: run.branch } : {}),
      ...(baselineSha ? { baselineSha } : {}),
    },
    head,
    diff,
    ...(diffSnapshot === undefined ? {} : { diffSnapshot }),
  };
}

function readConcurrentRemovalDiff(
  store: TaskResultStore,
  run: RunRecord,
  worktreePath: string,
  requireLiveDiff: boolean,
): { diff: StoredTaskResult['diff']; diffSnapshot: string } | undefined {
  if (requireLiveDiff || existsSync(worktreePath)) return undefined;
  const stored = store.taskResults.readTaskResult(run.id);
  if (!stored || stored.result.revision !== taskExecutionRevision(run) || stored.result.diff.state !== 'available' || stored.diffSnapshot === undefined) {
    return undefined;
  }
  return { diffSnapshot: stored.diffSnapshot, diff: { ...stored.result.diff, snapshotId: randomUUID() } };
}

async function readLiveOwnedWorktreeDiff(
  store: TaskResultStore,
  run: RunRecord,
  worktreePath: string,
  hasGit: boolean,
  requireLiveDiff: boolean,
): Promise<{ diff: StoredTaskResult['diff']; diffSnapshot?: string }> {
  if (!hasGit) {
    const recovered = readConcurrentRemovalDiff(store, run, worktreePath, requireLiveDiff);
    if (recovered) return recovered;
    return { diff: { state: 'unavailable', reason: 'unverified', detail: 'worktree has no .git entry' } };
  }
  const read = await readTaskWorktreeDiff(worktreePath, run.baseBranch ?? 'HEAD', {
    taskBranch: run.branch,
    runStartedAt: run.startedAt,
  });
  if (read.ok) {
    const snapshotId = randomUUID();
    return {
      diffSnapshot: read.diff,
      diff: {
        state: 'available',
        snapshotId,
        path: store.taskResults.taskResultSnapshotPath(run.id, snapshotId),
        truncated: read.truncated,
        bytes: Buffer.byteLength(read.diff, 'utf8'),
      },
    };
  }
  // Re-read after live Git checks only if a concurrent removal deleted the worktree while Git ran.
  // Never reuse an earlier snapshot when live Git failed on an existing directory or during pre-removal capture.
  if (read.detail !== NO_PRIVATE_INDEX.detail) {
    const recovered = readConcurrentRemovalDiff(store, run, worktreePath, requireLiveDiff);
    if (recovered) return recovered;
  }
  return { diff: { state: 'unavailable', reason: read.reason, ...(read.detail ? { detail: read.detail } : {}) } };
}

function buildMissingWorktreeEvidence(
  run: RunRecord,
  previous: StoredTaskResult | undefined,
): NonWorkerWorkspaceEvidence {
  const baselineSha = knownBaselineSha(run, previous);
  const historicalSha = historicalHeadSha(previous?.head);
  const baseWorkspace = {
    kind: 'owned' as const,
    ...(run.worktreePath ? { path: run.worktreePath } : {}),
    ...(run.branch ? { branch: run.branch } : {}),
    ...(baselineSha ? { baselineSha } : {}),
  };
  if (run.worktreeReclaimedAt) {
    return {
      workspace: { ...baseWorkspace, state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', ...(historicalSha ? { sha: historicalSha } : {}) },
      diff: { state: 'deleted', reason: 'missing' },
    };
  }
  if (run.worktreePath) {
    return {
      workspace: { ...baseWorkspace, state: 'unavailable' },
      head: { state: 'unavailable', reason: 'unverified', ...(historicalSha ? { sha: historicalSha } : {}) },
      diff: { state: 'unavailable', reason: 'unverified' },
    };
  }
  return {
    workspace: { ...baseWorkspace, state: 'unavailable' },
    head: { state: 'unavailable', reason: 'missing', ...(historicalSha ? { sha: historicalSha } : {}) },
    diff: { state: 'unavailable', reason: 'missing' },
  };
}

function isManuallyRemovedOwnedSnapshot(run: RunRecord, previous: StoredTaskResult): boolean {
  return !run.worktreePath && previous.workspace.kind === 'owned';
}

function canUseStoredNonWorkerSnapshot(
  run: RunRecord,
  hasLiveWorktree: boolean,
  previous: { result: StoredTaskResult; diffSnapshot?: string },
  revision: number,
): boolean {
  if (run.worktree === false || hasLiveWorktree || previous.result.revision !== revision) return false;
  return Boolean(run.worktreeReclaimedAt)
    || previous.result.workspace.state === 'deleted'
    || Boolean(run.worktreePath)
    || isManuallyRemovedOwnedSnapshot(run, previous.result);
}

function selectNonWorkerEvidence(
  repoRoot: string,
  store: TaskResultStore,
  run: RunRecord,
  hasLiveWorktree: boolean,
  previous: StoredTaskResult | undefined,
  requireLiveDiff: boolean,
): Promise<NonWorkerWorkspaceEvidence> | NonWorkerWorkspaceEvidence {
  if (run.worktree === false) return buildProjectWorkspaceEvidence(repoRoot, run, previous);
  if (hasLiveWorktree) return buildLiveOwnedWorktreeEvidence(store, run, run.worktreePath!, previous, requireLiveDiff);
  return buildMissingWorktreeEvidence(run, previous);
}

async function buildStoredNonWorkerResult(
  dataDir: string,
  run: RunRecord,
  allEvents: readonly RunEvent[],
  previous: { result: StoredTaskResult; diffSnapshot?: string },
  isActive: boolean,
): Promise<BuiltTaskResult> {
  const observation = nonWorkerObservation(run, isActive);
  const outcome = taskExecutionOutcome(run.status);
  const deleted = Boolean(run.worktreeReclaimedAt)
    || previous.result.workspace.state === 'deleted'
    || isManuallyRemovedOwnedSnapshot(run, previous.result);
  const historicalSha = historicalHeadSha(previous.result.head);
  const artifacts = await revalidateTaskArtifacts(dataDir, run, allEvents, previous.result.artifacts);
  const result: StoredTaskResult = {
    ...previous.result,
    status: run.status,
    outcome,
    lastExecutionOutcome: outcome,
    ...observation,
    ...(run.error ? { error: run.error.slice(0, 2000) } : {}),
    workspace: { ...previous.result.workspace, state: deleted ? 'deleted' : 'unavailable' },
    head: deleted
      ? { state: 'deleted', reason: 'missing', ...(historicalSha ? { sha: historicalSha } : {}) }
      : { state: 'unavailable', reason: 'unverified', ...(historicalSha ? { sha: historicalSha } : {}) },
    artifacts,
  };
  return {
    result,
    ...(previous.diffSnapshot === undefined ? {} : { diffSnapshot: previous.diffSnapshot }),
    source: 'stored',
  };
}

async function buildNonWorkerTaskResult(
  repoRoot: string,
  store: TaskResultStore,
  run: RunRecord,
  options: BuildTaskResultOptions,
): Promise<BuiltTaskResult> {
  const revision = taskExecutionRevision(run);
  const isActive = options.isActive ?? false;
  const requireLiveDiff = Boolean(options.requireLiveDiff);
  const allEvents = await store.eventLog.readEventsAsync(run.id);
  const dataDir = store.claims.sourceDataDir(run.id);
  const hasLiveWorktree = run.worktree !== false && Boolean(run.worktreePath && existsSync(run.worktreePath));
  const previous = store.taskResults.readTaskResult(run.id);
  if (!requireLiveDiff && previous && canUseStoredNonWorkerSnapshot(run, hasLiveWorktree, previous, revision)) {
    return buildStoredNonWorkerResult(dataDir, run, allEvents, previous, isActive);
  }
  const observation = nonWorkerObservation(run, isActive);
  const outcome = taskExecutionOutcome(run.status);
  const summary = boundedTaskSummary(finalTaskMessage(run, allEvents, { strictScope: false }));
  const artifacts = await listTaskArtifacts(dataDir, run, allEvents);
  const evidence = await selectNonWorkerEvidence(repoRoot, store, run, hasLiveWorktree, previous?.result, requireLiveDiff);
  const baselineSha = evidence.workspace.baselineSha;
  const result: StoredTaskResult = {
    taskId: run.id,
    revision,
    observedAt: (options.now ?? (() => new Date().toISOString()))(),
    status: run.status,
    outcome,
    lastExecutionOutcome: outcome,
    ...observation,
    ...taskOptionalFields(run),
    ...(baselineSha ? { baselineSha } : {}),
    workspace: evidence.workspace,
    summary,
    head: evidence.head,
    diff: evidence.diff,
    artifacts,
  };
  return {
    result,
    ...(evidence.diffSnapshot === undefined ? {} : { diffSnapshot: evidence.diffSnapshot }),
    source: 'live',
  };
}

/**
 * Build a result for any task (standalone worktree, `--no-worktree`, or worker).
 * Strictly read-only: takes no claims and writes nothing to disk or `runs.db`.
 */
export async function buildTaskResult(
  repoRoot: string,
  store: TaskResultStore,
  run: RunRecord,
  options: BuildTaskResultOptions = {},
): Promise<BuiltTaskResult> {
  if (run.delegation?.role === 'worker') {
    if (!store.workerResults || !store.workerExecutions) {
      throw new Error('worker task result requires workerResults and workerExecutions store ports');
    }
    const built = await buildWorkerTaskResult(repoRoot, store as WorkerTaskResultStore, run, options);
    return {
      result: built.storedResult,
      ...(built.diffSnapshot === undefined ? {} : { diffSnapshot: built.diffSnapshot }),
      source: built.source,
      workerResult: built.result,
    };
  }
  return buildNonWorkerTaskResult(repoRoot, store, run, options);
}

/**
 * Read-only entry point for operator, CLI, MCP, and cockpit surfaces (S3).
 * Never writes to disk or `runs.db`, takes no claims, and never falls back to the real Git index.
 */
export async function readPublicTaskResult(
  repoRoot: string,
  store: TaskResultStore,
  run: RunRecord,
  options: ReadPublicTaskResultOptions = {},
): Promise<TaskResult> {
  const built = await buildTaskResult(repoRoot, store, run, options);
  return toPublicTaskResult(built.result, {
    source: built.source,
    ...(built.diffSnapshot === undefined ? {} : { diffSnapshot: built.diffSnapshot }),
    ...(options.includeDiff === undefined ? {} : { includeDiff: options.includeDiff }),
    ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
  });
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
            if (item.state === 'unavailable' && item.detail === 'History deletion is in progress') return item;
            if (item.id.startsWith('published:')) {
              const status = await readArtifactStatus(artifactDirectory(dataDir, previous.workerId), previous.workerId, item.id.slice('published:'.length));
              if (status.state === 'available') return { state: 'available' as const, id: item.id, path: item.path };
              if (status.state === 'unreadable') return { state: 'unavailable' as const, reason: 'unreadable' as const, id: item.id, path: item.path };
              return { state: 'deleted' as const, reason: 'missing' as const, id: item.id, path: item.path };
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
