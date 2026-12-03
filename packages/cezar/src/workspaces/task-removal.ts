/**
 * Unified verified workspace removal across all four callers (`worker destroy`,
 * `POST /runs/:id/remove-worktree`, `DELETE /runs/:id`, and directory-only `reclaimWorktree`).
 * Implements E4 Decision 2 (pre-E4 legacy proof), Decision 3 (seven phases + reversible reclaim),
 * and ADR 0032 (prove ownership and process stop before destructive removal).
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type {
  OwnedWorkerWorkspace,
  TaskWorkspaceRemoval,
  TaskWorkspaceRemovalMode,
  WorkerDestroyResult,
  WorkerDestroyWork,
} from '@open-mercato/cezar-contract';
import { loadConfig, readRawConfig } from '../config.ts';
import { describeProcesses, isCurrentProcess, recordedProcessLive } from '../core/process-stat.ts';
import { branchesInUse, inspectWorktreeReclaimBlocker, ownedCleanupProtection } from '../git-worktree.ts';
import { withWorktreeMutation } from '../git-worktree-lock.ts';
import { releaseThenRemoveWorktree } from '../git-worktree-release.ts';
import type { Home } from '../home/home.ts';
import { fallbackProjectWriteError, isFallbackProjectPath, projectPaths, runDataDir } from '../project-paths.ts';
import type {
  RunAccess,
  RunEventLog,
  RunFamilyReads,
  RunQueries,
  RunRetention,
  TaskExecutions,
  WorkerExecutions,
} from '../runs/ports.ts';
import type { ReclaimStore } from '../runs/removal-slots.ts';
import { hostsLiveSharedWorker, SHARED_HOST_REFUSAL } from '../runs/shared-hosts.ts';
import type { RunRecord } from '../runs/store.ts';
import { captureTaskResultBeforeRemoval, markTaskResultWorktreeDeleted } from '../runs/task-result-preparation.ts';
import { taskWorkspaceOf } from '../runs/task-workspace.ts';
import { controllerRefusal } from '../runs/worker-execution.ts';
import { headLeftTaskBranch } from '../task-branch-head.ts';
import type { WorkerTerminationBlocker } from '../workflows/run/types.ts';
import { entryExists } from './entry-exists.ts';
import { releaseThenRemoveOwnedWorkspace } from './owned-workspace-release.ts';
import { checkedGit, gitCommonDir, workspaceGit, worktreeEntries } from './workspace-git.ts';
import { readReceipt, receiptLocation, replaceIdentityFile } from './workspace-record.ts';
import { headKeptByRef } from './workspace-removal.ts';
import { describeWork, workspaceWork } from './workspace-work.ts';
import { runLegacyWorktreeTeardown, runWorktreeTeardown } from './worktree-teardown.ts';

const DEFAULT_TERMINATION_TIMEOUT_MS = 30_000;
const uuidSchema = z.uuid();

export function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

/** Shared per-process serialization tails keyed by `task-remove:<canonicalRepoRoot>:<runId>`. */
const removalQueues = new Map<string, Promise<unknown>>();

export function taskRemovalLockKey(repoRoot: string, runId: string): string {
  return `task-remove:${canonicalPath(repoRoot)}:${runId}`;
}

/** Serialize concurrent removal operations sharing `key` within this process. */
export function serializeTaskRemoval<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = removalQueues.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  const tail = next.then(() => undefined, () => undefined).finally(() => {
    if (removalQueues.get(key) === tail) removalQueues.delete(key);
  });
  removalQueues.set(key, tail);
  return next;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export interface TaskRemovalStore {
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: {
    worktreePath?: string | undefined;
    branch?: string | undefined;
    worktreeReclaimedAt?: string | undefined;
    workspaceRemoval?: TaskWorkspaceRemoval | undefined;
  }): unknown;
  readonly claims?: Partial<Pick<RunAccess, 'sourceDataDir' | 'isFallbackRun' | 'writeRefusal'>> | undefined;
  readonly retention?: Partial<Pick<RunRetention, 'fallbackDeleteError'>> | undefined;
  readonly queries?: Partial<Pick<RunFamilyReads, 'listWorkersOf'> & Pick<RunQueries, 'listRunsWithWorktree'>> | undefined;
  readonly eventLog?: Partial<Pick<RunEventLog, 'appendEvent' | 'readEventsAsync'>> | undefined;
  readonly taskExecutions?: Partial<Pick<TaskExecutions,
    'readTaskExecution' | 'readTaskExecutionState' | 'readTaskProcesses' | 'taskResourceHolders' | 'taskResourcesSafe' | 'scopes'
  >> | undefined;
  readonly workerExecutions?: Partial<Pick<WorkerExecutions,
    'readWorkerExecution' | 'readWorkerProcesses' | 'workerResourceHolders' | 'workerResourcesSafe' | 'scopes'
  >> | undefined;
  readonly taskResults?: ReclaimStore['taskResults'] | undefined;
  readonly workerResults?: ReclaimStore['workerResults'] | undefined;
}

export type RemovalResource = 'process' | 'worktree' | 'branch';
export type RemovalPhase = 'requested' | 'terminating' | 'cleaning' | 'complete' | 'incomplete';

export interface RemovalGitContext {
  release?: (() => void) | undefined;
  assertCurrent?: (() => void) | undefined;
  assertUnheld?: (() => void) | undefined;
  onPostRemoval?: ((result: TaskRemovalResult) => void) | undefined;
}

export interface TaskRemovalOptions {
  /** Caller already holds `task-remove:<canonicalRepoRoot>:<runId>` (used by `WorkerCleanup`). */
  alreadySerialized?: boolean | undefined;
  /** `remove` is terminal; `reclaim` is directory-only and reversible. */
  mode: TaskWorkspaceRemovalMode;
  home?: Home | undefined;
  teardownConfig?: unknown;
  hasTeardownConfig?: boolean | undefined;
  runTeardown?: ((repoRoot: string, rawConfig: unknown) => Promise<string | undefined>) | undefined;
  stopActive?: boolean | undefined;
  stopScope?: boolean | undefined;
  discardWork?: boolean | undefined;
  allowHeadOffTaskBranch?: boolean | undefined;
  removeBranch?: boolean | undefined;
  captureResult?: boolean | undefined;
  landedContent?: boolean | undefined;
  recordSurvives?: boolean | undefined;
  previewHost?: { release(runId: string): Promise<void> } | undefined;
  waitMs?: number | (() => number) | undefined;
  terminationTimeoutMs?: number | undefined;
  now?: (() => string) | undefined;
  /** Injected legacy directory remover (used by `reclaimWorktree` tests). */
  legacyRemove?: ((repoRoot: string, worktreePath: string) => Promise<void>) | undefined;
  /** Skip phase-1 pre-mutation work check when caller already checked it (used by `WorkerCleanup`). */
  skipPreWorkCheck?: boolean | undefined;
  checkRun?: (() => RunRecord) | undefined;
  assertAttached?: (() => void) | undefined;
  persistIntent?: ((phase: RemovalPhase, remaining: RemovalResource[], error?: string) => void) | undefined;
  beforeTerminate?: (() => Promise<string | undefined>) | undefined;
  stopExecution?: ((runId: string) => void) | undefined;
  awaitTermination?: ((runId: string, timeoutMs: number) => Promise<boolean>) | undefined;
  takeTerminationBlocker?: ((runId: string) => { blocker: WorkerTerminationBlocker; changed: boolean } | undefined) | undefined;
  beforeGitRemoval?: ((run: RunRecord) => Promise<RemovalGitContext>) | undefined;
  assertCurrent?: (() => void) | undefined;
  assertUnheld?: (() => void) | undefined;
  skipRecordUpdate?: boolean | undefined;
}

export interface TaskRemovalResult {
  readonly runId: string;
  readonly state: 'complete' | 'incomplete';
  readonly remaining: RemovalResource[];
  readonly deleted?: WorkerDestroyResult['deleted'] | undefined;
  readonly work?: WorkerDestroyWork | undefined;
  readonly error?: string | undefined;
  readonly teardownWarning?: string | undefined;
  readonly reclaimedAt?: string | undefined;
}

type RemovalTarget =
  | { readonly kind: 'receipted-owned'; readonly owned: OwnedWorkerWorkspace; readonly path: string; readonly branch: string }
  | { readonly kind: 'queued-owned'; readonly resourceId?: string | undefined; readonly path?: string | undefined }
  | { readonly kind: 'legacy-owned'; readonly path?: string | undefined; readonly branch?: string | undefined }
  | { readonly kind: 'no-git'; readonly workspaceKind: 'shared' | 'project' };

function resolveTarget(run: RunRecord): RemovalTarget {
  const resolved = taskWorkspaceOf(run);
  if (resolved.kind === 'shared' || resolved.kind === 'project') {
    return { kind: 'no-git', workspaceKind: resolved.kind };
  }
  if (resolved.resourceId !== undefined && resolved.baselineSha !== undefined && resolved.path !== undefined && resolved.branch !== undefined) {
    return {
      kind: 'receipted-owned',
      path: resolved.path,
      branch: resolved.branch,
      owned: {
        ownerRunId: run.id,
        resourceId: resolved.resourceId,
        kind: 'owned-isolated',
        path: resolved.path,
        branch: resolved.branch,
        baselineSha: resolved.baselineSha,
      },
    };
  }
  if (resolved.resourceId !== undefined && resolved.baselineSha === undefined) {
    return { kind: 'queued-owned', resourceId: resolved.resourceId, path: resolved.path };
  }
  if (!run.worktreePath && !run.branch) {
    return { kind: 'queued-owned' };
  }
  return { kind: 'legacy-owned', path: run.worktreePath, branch: run.branch };
}

function initialResources(run: RunRecord, target: RemovalTarget, removeBranch: boolean): Array<'worktree' | 'branch'> {
  if (run.delegation?.role === 'worker' && run.delegation.destroy?.remaining) {
    return run.delegation.destroy.remaining.filter((item): item is 'worktree' | 'branch' => item === 'worktree' || item === 'branch');
  }
  return targetResources(target, removeBranch);
}

function readTaskProcessRecord(store: TaskRemovalStore, runId: string, generation: string) {
  if (store.taskExecutions?.readTaskProcesses) return store.taskExecutions.readTaskProcesses(runId, generation);
  if (store.workerExecutions?.readWorkerProcesses) return store.workerExecutions.readWorkerProcesses(runId, generation);
  return 'absent' as const;
}

/** Why the task's scope is not this controller's to stop: its execution or process record is
 *  unreadable, or names another live Squawk controller. Undefined when it is ours (or absent). */
export function foreignControl(store: TaskRemovalStore, runId: string, worker = false): string | undefined {
  if (!isUuid(runId)) return undefined;
  const label = worker ? 'worker' : 'task';
  const execState = store.taskExecutions?.readTaskExecutionState?.(runId);
  if (execState === 'unknown') return `${label} execution record is unreadable`;
  const execution = typeof execState === 'object' ? execState : store.workerExecutions?.readWorkerExecution?.(runId);
  if (!execution) return undefined;
  const record = readTaskProcessRecord(store, runId, execution.generation);
  if (record === 'unknown') return `${label} process record is unreadable`;
  if (record === 'absent' || isCurrentProcess(record.controller) || !recordedProcessLive(record.controller)) return undefined;
  return controllerRefusal(record.controller.pid).message;
}

/** Non-worker phase-3 check when `stopActive: false`: confirms no dead controller left an
 *  uncompleted or unreadable `.execution.json` generation. */
function provePlainRunTermination(store: TaskRemovalStore, runId: string): string | undefined {
  if (!isUuid(runId)) return undefined;
  const execState = store.taskExecutions?.readTaskExecutionState?.(runId) ?? 'absent';
  if (execState === 'absent') return undefined;
  if (execState === 'unknown') return 'Task termination is not proven: task execution record is unreadable';
  if (execState.phase === 'complete') return undefined;
  const record = store.taskExecutions?.readTaskProcesses?.(runId, execState.generation) ?? 'absent';
  if (record === 'unknown') return 'Task termination is not proven: task process record is unreadable';
  if (record !== 'absent' && !isCurrentProcess(record.controller) && recordedProcessLive(record.controller)) {
    return `Task termination is not proven: ${controllerRefusal(record.controller.pid).message}`;
  }
  if (record !== 'absent') {
    const livePids = record.processes.filter(recordedProcessLive).map(entry => entry.pid);
    if (livePids.length) {
      return `Task termination is not proven: previous execution ${livePids.length === 1 ? 'process' : 'processes'} ${describeProcesses(livePids)} still ${livePids.length === 1 ? 'runs' : 'run'}`;
    }
  }
  return 'Task termination is not proven: previous execution did not complete';
}

function fallbackRefusal(store: TaskRemovalStore, run: RunRecord, recordSurvives: boolean): string | undefined {
  const kind = recordSurvives ? 'worktree' : 'record';
  const storeRefusal = store.retention?.fallbackDeleteError?.(run.id, kind);
  if (storeRefusal) return storeRefusal;
  return run.worktreePath ? fallbackProjectWriteError(run.worktreePath) : undefined;
}

async function preCheckWork(
  repoRoot: string,
  target: RemovalTarget,
  options: TaskRemovalOptions,
  removeBranch: boolean,
): Promise<{ error: string; work?: WorkerDestroyWork } | undefined> {
  if (options.discardWork || options.skipPreWorkCheck) return undefined;
  if (target.kind === 'receipted-owned') {
    if (!options.allowHeadOffTaskBranch && await entryExists(target.path)) {
      const offBranch = await headLeftTaskBranch(target.path, target.branch).catch(() => undefined);
      if (offBranch) return { error: offBranch };
    }
    if (options.mode === 'reclaim' && await entryExists(target.path)) {
      const kept = await headKeptByRef(workspaceGit, repoRoot, target.path).catch(() => false);
      if (!kept) return { error: `worktree ${target.path} is on a detached HEAD whose commit is on no branch` };
    }
    const work = await workspaceWork(repoRoot, target.owned, { removeBranch }).catch(() => undefined);
    if (work) return { error: describeWork(target.owned.ownerRunId, work), work };
    return undefined;
  }
  if (options.mode === 'reclaim' && target.kind === 'legacy-owned' && !options.legacyRemove && target.path && existsSync(target.path)) {
    const blocker = await inspectWorktreeReclaimBlocker(repoRoot, target.path).catch(() => null);
    if (blocker) return { error: `Worktree cannot be reclaimed (${blocker.kind})` };
  }
  return undefined;
}

async function loadRawTeardownConfig(repoRoot: string, options: TaskRemovalOptions): Promise<unknown> {
  if (options.hasTeardownConfig) return options.teardownConfig;
  if (options.home) return (await loadConfig(repoRoot, options.home)).worktreeTeardown;
  const raw = await readRawConfig(projectPaths(repoRoot).write);
  return raw.ok ? raw.raw.worktreeTeardown : undefined;
}

async function runPhase4Teardown(
  repoRoot: string,
  runId: string,
  target: RemovalTarget,
  options: TaskRemovalOptions,
): Promise<string | undefined> {
  if (target.kind !== 'receipted-owned' && target.kind !== 'legacy-owned') return undefined;
  let error: string | undefined;
  try {
    const raw = await loadRawTeardownConfig(repoRoot, options);
    error = options.runTeardown
      ? await options.runTeardown(repoRoot, raw)
      : target.kind === 'receipted-owned'
        ? await runWorktreeTeardown(repoRoot, raw, target.owned)
        : target.path ? await runLegacyWorktreeTeardown(repoRoot, raw, runId, target.path) : undefined;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  return error ? `worktree teardown failed: ${error}` : undefined;
}

async function verifyQueuedOwnedAbsent(repoRoot: string, target: Extract<RemovalTarget, { kind: 'queued-owned' }>): Promise<string | undefined> {
  if (target.path && await entryExists(target.path)) {
    return `Unmaterialized owned workspace path ${target.path} unexpectedly exists on disk`;
  }
  if (!target.resourceId) return undefined;
  const commonRes = await workspaceGit(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!commonRes.ok) {
    if (/not a git repository \(or any/i.test(commonRes.stderr)) return undefined;
    return `Unmaterialized owned workspace receipt evidence could not be verified: ${commonRes.stderr.trim() || 'git rev-parse failed'}`;
  }
  const receiptPath = join(canonicalPath(commonRes.stdout.trim()), 'cezar-owned-workspaces', `${target.resourceId}.json`);
  try {
    if (await entryExists(receiptPath)) {
      return `Unmaterialized owned workspace unexpectedly has receipt ${target.resourceId}`;
    }
  } catch (cause) {
    return `Unmaterialized owned workspace receipt evidence is unreadable: ${cause instanceof Error ? cause.message : String(cause)}`;
  }
  return undefined;
}

function isManagedLegacyWorktreePath(repoRoot: string, runId: string, worktreePath: string): boolean {
  if (!runId || runId === '.' || runId === '..' || runId.includes('/') || runId.includes('\\')) return false;
  try {
    const root = realpathSync(repoRoot);
    const expectedWorktreesDir = join(runDataDir(projectPaths(root).write, runId), 'worktrees');
    if (worktreePath !== join(expectedWorktreesDir, runId)) return false;
    let prefix = expectedWorktreesDir;
    while (prefix !== root) {
      if (existsSync(prefix) && realpathSync(prefix) !== prefix) return false;
      const next = dirname(prefix);
      if (next === prefix) return false;
      prefix = next;
    }
    try {
      if (lstatSync(worktreePath).isSymbolicLink()) return false;
      if (realpathSync(worktreePath) !== worktreePath) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function isRegisteredLegacyWorktree(
  repoRoot: string,
  worktreePath: string,
  requireCheckoutGitDir = true,
): Promise<boolean> {
  try {
    const root = realpathSync(repoRoot);
    if (requireCheckoutGitDir) {
      const rootCommon = await gitCommonDir(root);
      if (await gitCommonDir(worktreePath) !== rootCommon) return false;
    }
    const listed = await checkedGit(root, ['worktree', 'list', '--porcelain', '-z']);
    const targetReal = canonicalPath(worktreePath);
    return worktreeEntries(listed).some(entry =>
      entry.startsWith('worktree ') && canonicalPath(entry.slice('worktree '.length)) === targetReal,
    );
  } catch {
    return false;
  }
}

async function checkLegacyProtection(
  repoRoot: string,
  runId: string,
  target: Extract<RemovalTarget, { kind: 'legacy-owned' }>,
  options: TaskRemovalOptions,
  removeBranch: boolean,
  resources: Array<'worktree' | 'branch'>,
): Promise<TaskRemovalResult | undefined> {
  const protection = await ownedCleanupProtection(repoRoot);
  if (protection.uncertain) {
    return { runId, state: 'incomplete', remaining: resources, error: 'Owned workspace receipt evidence is unreadable or tampered' };
  }
  if (target.path && !isManagedLegacyWorktreePath(repoRoot, runId, target.path)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Worktree path ${target.path} is outside the managed worktrees directory` };
  }
  const allowBrokenDiscard = options.mode === 'reclaim' && options.discardWork === true;
  if (target.path && existsSync(target.path) && !await isRegisteredLegacyWorktree(repoRoot, target.path, !allowBrokenDiscard)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Worktree path ${target.path} is not a registered Git worktree of this repository` };
  }
  if (options.mode !== 'remove') return undefined;
  if (target.path && protection.paths.has(target.path)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Worktree path ${target.path} is protected by an owned workspace receipt` };
  }
  if (removeBranch && target.branch && protection.branches.has(target.branch)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Branch ${target.branch} is protected by an owned workspace receipt` };
  }
  return undefined;
}

async function branchRefSha(repoRoot: string, branch: string): Promise<string | undefined> {
  const res = await workspaceGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
  const sha = res.ok ? res.stdout.trim() : '';
  return sha || undefined;
}

const LEGACY_BRANCH_GIT_TIMEOUT_MS = 30_000;

async function deleteUncheckedLegacyBranch(
  repoRoot: string,
  branch: string,
  assertCurrent?: () => void,
): Promise<string | undefined> {
  return withWorktreeMutation(repoRoot, async mutationGit => {
    assertCurrent?.();
    const protection = await ownedCleanupProtection(repoRoot);
    if (protection.uncertain || protection.branches.has(branch)) {
      return `branch ${branch} is protected by an owned workspace receipt`;
    }
    const ref = `refs/heads/${branch}`;
    const tip = await mutationGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], LEGACY_BRANCH_GIT_TIMEOUT_MS);
    if (tip.timedOut) return `branch ${branch} tip lookup timed out`;
    const sha = tip.ok ? tip.stdout.trim() : '';
    if (!sha) return undefined;
    const inUse = await branchesInUse(args => mutationGit(repoRoot, args, LEGACY_BRANCH_GIT_TIMEOUT_MS));
    if (!inUse) return `branch ${branch} checkout state could not be verified`;
    if (inUse.has(branch)) return `branch ${branch} is checked out or reserved by another worktree`;
    assertCurrent?.();
    const del = await mutationGit(repoRoot, ['--no-replace-objects', 'update-ref', '--no-deref', '-d', ref, sha], LEGACY_BRANCH_GIT_TIMEOUT_MS);
    return del.ok ? undefined : `branch ${branch} could not be deleted`;
  }, { label: { operation: 'branch-delete' } });
}

async function verifyLegacyOutcome(
  repoRoot: string,
  runId: string,
  target: Extract<RemovalTarget, { kind: 'legacy-owned' }>,
  removeBranch: boolean,
  hadWorktree: boolean,
  hadBranch: boolean,
  branchError?: string,
): Promise<TaskRemovalResult> {
  const remaining: RemovalResource[] = [];
  if (target.path && existsSync(target.path)) remaining.push('worktree');
  const branchStillPresent = removeBranch && target.branch ? Boolean(await branchRefSha(repoRoot, target.branch)) : false;
  if (branchStillPresent) remaining.push('branch');
  const deleted: NonNullable<TaskRemovalResult['deleted']> = [
    ...(hadWorktree && target.path && !remaining.includes('worktree') ? [{ kind: 'worktree' as const, path: target.path }] : []),
    ...(removeBranch && hadBranch && target.branch && !remaining.includes('branch')
      ? [{ kind: 'branch' as const, ref: `refs/heads/${target.branch}` }]
      : []),
  ];
  if (remaining.length > 0) {
    const error = remaining.includes('worktree')
      ? 'the worktree directory could not be removed'
      : (branchError ?? `branch ${target.branch ?? ''} could not be deleted`);
    return { runId, state: 'incomplete', remaining, deleted, error };
  }
  return { runId, state: 'complete', remaining: [], deleted };
}

async function removeLegacyOwned(
  repoRoot: string,
  runId: string,
  target: Extract<RemovalTarget, { kind: 'legacy-owned' }>,
  options: TaskRemovalOptions,
  removeBranch: boolean,
  assertCurrent?: () => void,
): Promise<TaskRemovalResult> {
  const resources = targetResources(target, removeBranch);
  const hadWorktree = Boolean(target.path && existsSync(target.path));
  const hadBranch = removeBranch && target.branch ? Boolean(await branchRefSha(repoRoot, target.branch)) : false;
  let branchError: string | undefined;
  if (options.legacyRemove && target.path) {
    assertCurrent?.();
    await options.legacyRemove(repoRoot, target.path);
  } else {
    const blocked = await checkLegacyProtection(repoRoot, runId, target, options, removeBranch, resources);
    if (blocked) return blocked;
    if (target.path) {
      await releaseThenRemoveWorktree(
        { previewHost: options.previewHost },
        runId,
        repoRoot,
        target.path,
        removeBranch ? target.branch : undefined,
        {
          ...(options.mode === 'reclaim' ? { reclaimOwnedDirectory: true, onlyClean: !options.discardWork } : {}),
          ...(assertCurrent ? { assertCurrent } : {}),
        },
      );
    } else if (removeBranch && target.branch) {
      branchError = await deleteUncheckedLegacyBranch(repoRoot, target.branch, assertCurrent);
    }
  }
  return verifyLegacyOutcome(repoRoot, runId, target, removeBranch, hadWorktree, hadBranch, branchError);
}

async function executeGitRemoval(
  repoRoot: string,
  runId: string,
  target: RemovalTarget,
  options: TaskRemovalOptions,
  removeBranch: boolean,
  stamp: string,
  assertCurrent?: () => void,
  assertUnheld?: () => void,
): Promise<TaskRemovalResult> {
  if (target.kind === 'no-git') {
    assertCurrent?.();
    return { runId, state: 'complete', remaining: [], deleted: [] };
  }
  if (target.kind === 'queued-owned') {
    const unexpected = await verifyQueuedOwnedAbsent(repoRoot, target);
    if (unexpected) return { runId, state: 'incomplete', remaining: ['worktree'], error: unexpected };
    assertCurrent?.();
    return { runId, state: 'complete', remaining: [], deleted: [] };
  }
  if (target.kind === 'receipted-owned') {
    const waitMs = typeof options.waitMs === 'function' ? options.waitMs() : options.waitMs;
    const removed = await releaseThenRemoveOwnedWorkspace(
      { previewHost: options.previewHost },
      repoRoot,
      target.owned,
      assertCurrent,
      assertUnheld,
      {
        ...(waitMs === undefined ? {} : { waitMs }),
        ...(options.discardWork ? { discardWork: true } : {}),
        ...(options.landedContent ? { landedContent: true } : {}),
        ...(options.allowHeadOffTaskBranch ? { allowHeadOffTaskBranch: true } : {}),
        removeBranch,
        ...(options.mode === 'reclaim' ? { reclaimedAt: stamp } : {}),
      },
    );
    return {
      runId,
      state: removed.state,
      remaining: [...removed.remaining],
      ...(removed.deleted ? { deleted: removed.deleted } : {}),
      ...(removed.work ? { work: removed.work } : {}),
      ...(removed.error ? { error: removed.error } : {}),
    };
  }
  return removeLegacyOwned(repoRoot, runId, target, options, removeBranch, assertCurrent);
}

function formatWorkerTerminationFailure(
  runId: string,
  resources: Array<'worktree' | 'branch'>,
  store: TaskRemovalStore,
  takeBlocker: NonNullable<TaskRemovalOptions['takeTerminationBlocker']>,
): TaskRemovalResult {
  const taken = takeBlocker(runId);
  const reason = taken && (
    taken.blocker.kind === 'unreadable'
      ? 'worker process record is unreadable; termination cannot be proven'
      : taken.blocker.kind === 'controller'
        ? controllerRefusal(taken.blocker.pid).message
        : `the previous execution's ${taken.blocker.pids.length === 1 ? 'process' : 'processes'} ${describeProcesses(taken.blocker.pids)} still ${taken.blocker.pids.length === 1 ? 'runs' : 'run'}`
  );
  if (taken?.changed) store.eventLog?.appendEvent?.(runId, { type: 'lifecycle', message: `destroy blocked: ${reason}` });
  const error = !taken
    ? 'Worker termination is not proven; retry cleanup later'
    : taken.blocker.kind === 'unreadable'
      ? reason!
      : `Worker termination is not proven: ${reason}; retry cleanup later`;
  return { runId, state: 'incomplete', remaining: ['process', ...resources], error };
}

function clearReclaimIntentIfPresent(store: TaskRemovalStore, runId: string, target: RemovalTarget): void {
  const path = target.kind === 'receipted-owned' || target.kind === 'legacy-owned' ? target.path : undefined;
  if (!path || existsSync(path)) {
    const current = store.getRun(runId);
    if (current?.workspaceRemoval?.mode === 'reclaim') {
      store.updateRun(runId, { workspaceRemoval: undefined });
    }
  }
}

interface PhaseContext {
  readonly repoRoot: string;
  readonly store: TaskRemovalStore;
  readonly runId: string;
  readonly run: RunRecord;
  readonly isWorker: boolean;
  readonly target: RemovalTarget;
  readonly resources: Array<'worktree' | 'branch'>;
  readonly removeBranch: boolean;
  readonly recordSurvives: boolean;
  readonly timeoutMs: number;
  readonly options: TaskRemovalOptions;
  readonly persist: (phase: RemovalPhase, remaining: RemovalResource[], error?: string) => void;
}

function withWarning(result: TaskRemovalResult, teardownWarning: string | undefined): TaskRemovalResult {
  return teardownWarning ? { ...result, teardownWarning } : result;
}

function persistWorkerPhase1Refusal(ctx: PhaseContext, error: string): void {
  if (!ctx.isWorker || ctx.store.claims?.isFallbackRun?.(ctx.runId)) return;
  try { ctx.persist('incomplete', ['process', ...ctx.resources], error); } catch { /* fallback store row */ }
}

function checkReclaimAssertion(ctx: PhaseContext): TaskRemovalResult | undefined {
  if (ctx.options.mode !== 'reclaim') return undefined;
  try {
    ctx.options.assertCurrent?.();
    return undefined;
  } catch (error) {
    return { runId: ctx.runId, state: 'incomplete', remaining: ctx.resources, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runPhase1PreCheck(ctx: PhaseContext): Promise<TaskRemovalResult | undefined> {
  const { repoRoot, store, runId, run, isWorker, target, resources, removeBranch, recordSurvives, options } = ctx;
  const fbError = fallbackRefusal(store, run, recordSurvives);
  if (fbError) {
    persistWorkerPhase1Refusal(ctx, fbError);
    return { runId, state: 'incomplete', remaining: resources, error: fbError };
  }
  if (!options.beforeTerminate && store.queries?.listWorkersOf && hostsLiveSharedWorker(run, rootId => store.queries!.listWorkersOf!(rootId))) {
    return { runId, state: 'incomplete', remaining: resources, error: SHARED_HOST_REFUSAL };
  }
  const reclaimError = checkReclaimAssertion(ctx);
  if (reclaimError) return reclaimError;
  const workBlocker = await preCheckWork(repoRoot, target, options, removeBranch);
  if (!workBlocker) return undefined;
  const settled = isWorker && store.workerExecutions?.readWorkerExecution?.(runId)?.phase === 'complete';
  const remaining: RemovalResource[] = settled || options.mode === 'reclaim' ? resources : ['process', ...resources];
  return { runId, state: 'incomplete', remaining, error: workBlocker.error, ...(workBlocker.work ? { work: workBlocker.work } : {}) };
}

async function runPhase3Termination(ctx: PhaseContext): Promise<TaskRemovalResult | undefined> {
  const { store, runId, resources, timeoutMs, options, persist } = ctx;
  if (options.awaitTermination) {
    const terminated = await options.awaitTermination(runId, timeoutMs);
    options.assertAttached?.();
    if (terminated) return undefined;
    const failure = options.takeTerminationBlocker
      ? formatWorkerTerminationFailure(runId, resources, store, options.takeTerminationBlocker)
      : { runId, state: 'incomplete' as const, remaining: ['process', ...resources] as RemovalResource[], error: 'Task termination is not proven; retry cleanup later' };
    persist('incomplete', failure.remaining, failure.error);
    return failure;
  }
  if (options.mode !== 'remove') return undefined;
  const error = provePlainRunTermination(store, runId);
  return error ? { runId, state: 'incomplete', remaining: ['process', ...resources], error } : undefined;
}

function checkForeignScope(ctx: PhaseContext): TaskRemovalResult | undefined {
  const { store, runId, isWorker, resources, options, persist } = ctx;
  if (!options.stopScope) return undefined;
  const foreign = foreignControl(store, runId, isWorker);
  if (!foreign) return undefined;
  const prefix = isWorker ? 'Worker processes were not stopped' : 'Task processes were not stopped';
  const suffix = isWorker ? '; retry cleanup later' : '';
  const error = `${prefix}: ${foreign}${suffix}`;
  persist('incomplete', ['process', ...resources], error);
  return { runId, state: 'incomplete', remaining: ['process', ...resources], error };
}

async function runPhase5StopScope(ctx: PhaseContext): Promise<TaskRemovalResult | undefined> {
  const { store, runId, isWorker, resources, timeoutMs, options, persist } = ctx;
  if (!options.stopScope) return undefined;
  const foreignBlocked = checkForeignScope(ctx);
  if (foreignBlocked) return foreignBlocked;
  if (!isUuid(runId) || !store.taskExecutions?.scopes) return undefined;
  const stopped = await store.taskExecutions.scopes.stop(runId, timeoutMs);
  options.assertAttached?.();
  if (stopped.stopped) return undefined;
  const prefix = isWorker ? 'Worker processes were not stopped' : 'Task processes were not stopped';
  const suffix = isWorker ? '; retry cleanup later' : '';
  const error = `${prefix}: ${stopped.error}${suffix}`;
  persist('incomplete', ['process', ...resources], error);
  return { runId, state: 'incomplete', remaining: ['process', ...resources], error };
}

function asReclaimStore(store: TaskRemovalStore): ReclaimStore | undefined {
  if (!store.taskResults || !store.workerResults) return undefined;
  return store as unknown as ReclaimStore;
}

async function preparePhase6Context(
  ctx: PhaseContext,
  currentRun: RunRecord,
): Promise<{ gitCtx: RemovalGitContext } | { failed: TaskRemovalResult }> {
  const { repoRoot, store, runId, target, resources, options } = ctx;
  if (options.beforeGitRemoval) {
    try {
      return { gitCtx: await options.beforeGitRemoval(currentRun) };
    } catch (error) {
      if (options.mode === 'reclaim') clearReclaimIntentIfPresent(store, runId, target);
      throw error;
    }
  }
  const hasCheckout = (target.kind === 'receipted-owned' || target.kind === 'legacy-owned') && Boolean(target.path && existsSync(target.path));
  const reclaimStore = asReclaimStore(store);
  if (options.captureResult && hasCheckout && reclaimStore) {
    try {
      await captureTaskResultBeforeRemoval(repoRoot, reclaimStore, currentRun);
    } catch (error) {
      const reason = error instanceof Error && error.message ? error.message : 'failed to capture task result';
      if (options.mode === 'reclaim') clearReclaimIntentIfPresent(store, runId, target);
      return { failed: { runId, state: 'incomplete', remaining: resources, error: `worktree kept — ${reason}` } };
    }
  }
  return { gitCtx: { assertCurrent: options.assertCurrent, assertUnheld: options.assertUnheld } };
}

function applyPhase7State(
  ctx: PhaseContext,
  currentRun: RunRecord,
  result: TaskRemovalResult,
  stamp: string,
  teardownWarning: string | undefined,
  onPostRemoval?: (result: TaskRemovalResult) => void,
): TaskRemovalResult {
  const { store, runId, target, options } = ctx;
  if (onPostRemoval) {
    onPostRemoval(result);
    return withWarning(result, teardownWarning);
  }
  if (result.state !== 'complete') {
    if (options.mode === 'reclaim') clearReclaimIntentIfPresent(store, runId, target);
    return withWarning(result, teardownWarning);
  }
  if (!options.skipRecordUpdate) {
    const reclaimStore = asReclaimStore(store);
    const hadWorktree = target.kind === 'receipted-owned' || target.kind === 'legacy-owned';
    if (options.mode === 'reclaim') {
      store.updateRun(runId, { worktreeReclaimedAt: stamp, workspaceRemoval: undefined });
      if (reclaimStore && hadWorktree) {
        try { markTaskResultWorktreeDeleted(reclaimStore, store.getRun(runId) ?? currentRun, stamp); } catch { /* best-effort */ }
      }
    } else {
      store.updateRun(runId, { worktreePath: undefined, branch: undefined, workspaceRemoval: undefined });
      if (reclaimStore && hadWorktree) {
        try { markTaskResultWorktreeDeleted(reclaimStore, store.getRun(runId) ?? currentRun); } catch { /* best-effort */ }
      }
    }
  }
  return {
    ...withWarning(result, teardownWarning),
    ...(options.mode === 'reclaim' ? { reclaimedAt: stamp } : {}),
  };
}

async function runPhase2Intent(ctx: PhaseContext, now: () => string): Promise<TaskRemovalResult | undefined> {
  const { store, runId, run, resources, options, persist } = ctx;
  if (options.persistIntent) persist('requested', ['process', ...resources]);
  else store.updateRun(runId, { workspaceRemoval: { mode: options.mode, requestedAt: now() } });
  if (!options.beforeTerminate) return undefined;
  const held = await options.beforeTerminate();
  options.assertAttached?.();
  if (held) {
    persist('incomplete', ['process', ...resources], held);
    return { runId, state: 'incomplete', remaining: ['process', ...resources], error: held };
  }
  const current = store.getRun(runId) ?? run;
  if (store.queries?.listWorkersOf && hostsLiveSharedWorker(current, rootId => store.queries!.listWorkersOf!(rootId))) {
    persist('incomplete', ['process', ...resources], SHARED_HOST_REFUSAL);
    return { runId, state: 'incomplete', remaining: ['process', ...resources], error: SHARED_HOST_REFUSAL };
  }
  return undefined;
}

async function runPhase4AndRecord(ctx: PhaseContext): Promise<string | undefined> {
  const { repoRoot, store, runId, target, recordSurvives, options } = ctx;
  const teardownWarning = await runPhase4Teardown(repoRoot, runId, target, options);
  options.assertAttached?.();
  if (teardownWarning) {
    if (recordSurvives) store.eventLog?.appendEvent?.(runId, { type: 'lifecycle', message: teardownWarning });
    else console.warn(`[hsq] run ${runId} ${teardownWarning}`);
  }
  return teardownWarning;
}

async function runPhase6And7(
  ctx: PhaseContext,
  now: () => string,
  teardownWarning: string | undefined,
): Promise<TaskRemovalResult> {
  const { repoRoot, store, runId, run, isWorker, target, resources, removeBranch, options, persist } = ctx;
  persist('cleaning', resources);
  const currentRun = options.checkRun ? options.checkRun() : (store.getRun(runId) ?? run);
  const prepared = await preparePhase6Context(ctx, currentRun);
  if ('failed' in prepared) return withWarning(prepared.failed, teardownWarning);
  const { gitCtx } = prepared;
  const stamp = now();
  let result: TaskRemovalResult;
  try {
    result = await executeGitRemoval(repoRoot, runId, target, options, removeBranch, stamp, gitCtx.assertCurrent, gitCtx.assertUnheld);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
    result = {
      runId,
      state: 'incomplete',
      remaining: resources,
      error: isWorker
        ? `Worker resources could not be verified: ${detail}; cleanup will retry`
        : `Workspace resources could not be verified: ${detail}`,
    };
  } finally {
    gitCtx.release?.();
  }
  options.assertAttached?.();
  return applyPhase7State(ctx, currentRun, result, stamp, teardownWarning, gitCtx.onPostRemoval);
}

function targetResources(target: RemovalTarget, removeBranch: boolean): Array<'worktree' | 'branch'> {
  if (target.kind === 'no-git' || target.kind === 'queued-owned') return [];
  return removeBranch ? ['worktree', 'branch'] : ['worktree'];
}

/** Unified pre-destructive admission gate (Class A): runs after phase 3 and before phase-4
 *  teardown and any Git call across all target kinds. */
async function proveRemovalGate(ctx: PhaseContext): Promise<TaskRemovalResult | undefined> {
  const { repoRoot, runId, target, resources, removeBranch, options } = ctx;
  const foreignBlocked = checkForeignScope(ctx);
  if (foreignBlocked) return foreignBlocked;
  if (target.kind === 'queued-owned') {
    const unexpected = await verifyQueuedOwnedAbsent(repoRoot, target);
    if (unexpected) return { runId, state: 'incomplete', remaining: ['worktree'], error: unexpected };
    return undefined;
  }
  if (target.kind === 'legacy-owned' && !options.legacyRemove) {
    return checkLegacyProtection(repoRoot, runId, target, options, removeBranch, resources);
  }
  return undefined;
}

async function runRemovalPhases(
  repoRoot: string,
  store: TaskRemovalStore,
  runId: string,
  options: TaskRemovalOptions,
): Promise<TaskRemovalResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const removeBranch = options.removeBranch ?? (options.mode === 'remove');
  const recordSurvives = options.recordSurvives ?? true;

  options.assertAttached?.();
  const run = options.checkRun ? options.checkRun() : store.getRun(runId);
  if (!run) return { runId, state: 'incomplete', remaining: [], error: 'not found' };
  const target = resolveTarget(run);
  const resources = initialResources(run, target, removeBranch);
  const ctx: PhaseContext = {
    repoRoot, store, runId, run, isWorker: run.delegation?.role === 'worker', target, resources,
    removeBranch, recordSurvives, timeoutMs: options.terminationTimeoutMs ?? DEFAULT_TERMINATION_TIMEOUT_MS, options,
    persist: (phase, remaining, error) => options.persistIntent?.(phase, remaining, error),
  };

  const preBlocked = await runPhase1PreCheck(ctx);
  if (preBlocked) return preBlocked;
  const intentBlocked = await runPhase2Intent(ctx, now);
  if (intentBlocked) return intentBlocked;
  let teardownWarning: string | undefined;
  if (options.stopActive) {
    ctx.persist('terminating', ['process', ...resources]);
    options.stopExecution?.(runId);
    const gateBlocked = await proveRemovalGate(ctx);
    if (gateBlocked) return gateBlocked;
    teardownWarning = await runPhase4AndRecord(ctx);
    const termBlocked = await runPhase3Termination(ctx);
    if (termBlocked) return withWarning(termBlocked, teardownWarning);
  } else {
    const termBlocked = await runPhase3Termination(ctx);
    if (termBlocked) {
      if (options.mode === 'reclaim') clearReclaimIntentIfPresent(store, runId, target);
      return termBlocked;
    }
    const gateBlocked = await proveRemovalGate(ctx);
    if (gateBlocked) {
      if (options.mode === 'reclaim') clearReclaimIntentIfPresent(store, runId, target);
      return gateBlocked;
    }
    teardownWarning = await runPhase4AndRecord(ctx);
  }
  const scopeBlocked = await runPhase5StopScope(ctx);
  if (scopeBlocked) return withWarning(scopeBlocked, teardownWarning);
  return runPhase6And7(ctx, now, teardownWarning);
}

/** Run the unified seven-phase verified removal for any task workspace (`owned`, legacy `owned`,
 *  queued `owned`, `shared`, or `project`). */
export function removeTaskWorkspace(
  repoRoot: string,
  store: TaskRemovalStore,
  runId: string,
  options: TaskRemovalOptions,
): Promise<TaskRemovalResult> {
  if (options.alreadySerialized) return runRemovalPhases(repoRoot, store, runId, options);
  const key = taskRemovalLockKey(repoRoot, runId);
  return serializeTaskRemoval(key, () => runRemovalPhases(repoRoot, store, runId, options));
}

export interface ReclaimRecoveryStore {
  readonly queries: Partial<Pick<RunQueries, 'listRunsWithWorktree'>>;
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: { worktreeReclaimedAt?: string | undefined; workspaceRemoval?: TaskWorkspaceRemoval | undefined }): unknown;
  readonly claims?: Partial<Pick<RunAccess, 'sourceDataDir' | 'isFallbackRun' | 'writeRefusal'>> | undefined;
  readonly taskResults?: ReclaimStore['taskResults'] | undefined;
  readonly workerResults?: ReclaimStore['workerResults'] | undefined;
}

async function finishReclaimedReceipt(repoRoot: string, run: RunRecord, fallbackStamp: string): Promise<string> {
  const target = resolveTarget(run);
  if (target.kind !== 'receipted-owned') return fallbackStamp;
  try {
    const path = await receiptLocation(repoRoot, target.owned);
    const receipt = await readReceipt(path);
    if (receipt?.reclaimedAt) return receipt.reclaimedAt;
    if (receipt) {
      await replaceIdentityFile(path, JSON.stringify({ ...receipt, reclaimedAt: fallbackStamp }));
    }
  } catch { /* best-effort recovery; run record still finishes phase 7 */ }
  return fallbackStamp;
}

async function listRegisteredWorktreePaths(repoRoot: string): Promise<Set<string> | undefined> {
  try {
    const listed = await checkedGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    return new Set(
      worktreeEntries(listed)
        .filter(entry => entry.startsWith('worktree '))
        .map(entry => canonicalPath(entry.slice('worktree '.length))),
    );
  } catch {
    return undefined;
  }
}

async function recoverOneReclaim(
  repoRoot: string,
  store: ReclaimRecoveryStore,
  run: RunRecord,
  registeredPaths: ReadonlySet<string>,
  now: () => string,
): Promise<{ runId: string; action: 'cleared' | 'completed' } | undefined> {
  if (store.claims?.isFallbackRun?.(run.id) || store.claims?.writeRefusal?.(run.id)) return undefined;
  if (run.worktreePath && isFallbackProjectPath(repoRoot, run.worktreePath)) return undefined;
  const stillPresent = Boolean(
    run.worktreePath && (existsSync(run.worktreePath) || registeredPaths.has(canonicalPath(run.worktreePath))),
  );
  if (stillPresent) {
    store.updateRun(run.id, { workspaceRemoval: undefined });
    return { runId: run.id, action: 'cleared' };
  }
  const stamp = await finishReclaimedReceipt(repoRoot, run, now());
  store.updateRun(run.id, { worktreeReclaimedAt: stamp, workspaceRemoval: undefined });
  if (store.taskResults && store.workerResults) {
    try {
      markTaskResultWorktreeDeleted(
        { taskResults: store.taskResults, workerResults: store.workerResults },
        store.getRun(run.id) ?? run,
        stamp,
      );
    } catch { /* best-effort state update */ }
  }
  return { runId: run.id, action: 'completed' };
}

/**
 * Startup crash recovery for interrupted directory-only reclaims (E4 Decision 3, "Reclaim is reversible"):
 * - Leftover `workspaceRemoval: { mode: 'reclaim' }` whose worktree is still registered (or still
 *   present on disk) is cleared so the next retention pass retries.
 * - Leftover `workspaceRemoval: { mode: 'reclaim' }` whose worktree is already gone finishes phase 7
 *   (`worktreeReclaimedAt` stamped and `workspaceRemoval` cleared in one record write, receipt
 *   `reclaimedAt` stamped, and E2 result marked deleted).
 */
export async function recoverInterruptedReclaims(
  repoRoot: string,
  store: ReclaimRecoveryStore,
  options: { now?: () => string } = {},
): Promise<Array<{ runId: string; action: 'cleared' | 'completed' }>> {
  if (typeof store.queries?.listRunsWithWorktree !== 'function') return [];
  const pending = store.queries.listRunsWithWorktree().filter(run => run.workspaceRemoval?.mode === 'reclaim');
  if (pending.length === 0) return [];
  const registeredPaths = await listRegisteredWorktreePaths(repoRoot);
  if (!registeredPaths) return [];
  const now = options.now ?? (() => new Date().toISOString());
  const outcomes: Array<{ runId: string; action: 'cleared' | 'completed' }> = [];
  for (const run of pending) {
    const recovered = await recoverOneReclaim(repoRoot, store, run, registeredPaths, now);
    if (recovered) outcomes.push(recovered);
  }
  return outcomes;
}
