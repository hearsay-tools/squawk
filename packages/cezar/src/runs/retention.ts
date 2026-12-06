import { isFallbackProjectPath, projectPaths } from '../project-paths.ts';
// Count-based worktree retention (#483). A busy cockpit leaves one full repo
// checkout per finished task under `.ai/cezar/worktrees/<runId>`; nothing bounds
// the total, so disk saturates. This module decides *which* finished worktrees
// to reclaim (directory only — the `cez/<id8>` branch is kept, so the work stays
// recoverable) and the thin I/O enforcer that performs the reclaim. The selector
// is pure and unit-testable; the enforcer never throws (helper discipline).
import { existsSync } from 'node:fs';
import type { TaskWorkspaceRemoval } from '@open-mercato/cezar-contract';
import type { Home } from '../home/home.ts';
import { assertRunSlotsSealed, deletionRefusal, prepareReclaim, type ReclaimStore } from './removal-slots.ts';
import { hostsLiveSharedWorker } from './shared-hosts.ts';
import { createWorktree } from '../git-worktree.ts';
import { isEndedRoot, isLiveRecord } from './run-row.ts';
import type { RunPins, RunAccess, RunFamilyReads, RunQueries, TaskExecutions, WorkerExecutions } from './ports.ts';
import type { RunRecord, RunStatus } from './store.ts';
import { isUuid, removeTaskWorkspace } from '../workspaces/task-removal.ts';
import { rematerializeOwnedWorkspace } from '../workspaces/workspace.ts';

/** The "finished" status set — mirrors the statuses `RunStore.archiveFinished` sweeps. A run at the
 *  `review` gate is deliberately excluded: it still needs its worktree to render
 *  the diff and open a draft PR, so reclaiming it would break the gate. */
const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'failed', 'cancelled']);

/** Recency key for retention ordering: when a run finished, falling back to when
 *  it was created (a finished run should always have `finishedAt`, but old
 *  records may not). Lexicographic compare is correct for ISO-8601 timestamps. */
function recencyKey(run: RunRecord): string {
  return run.finishedAt ?? run.createdAt;
}

/** Whether an owned worker's family has ended: its parent was archived, by the user or by history
 *  retention, and is settled (`isEndedRoot`, hearsay-tools/squawk#2987). */
export function workerFamilyEnded(run: RunRecord, lookup: (id: string) => RunRecord | undefined): boolean {
  if (run.delegation?.role !== 'worker') return false;
  const parent = lookup(run.delegation.parentRunId);
  return parent !== undefined && isEndedRoot(parent);
}

/** A run is reclaimable when it is finished, still has a materialized worktree directory, and
 *  has not already been reclaimed. A finished owned worker counts once its parent is gone or
 *  settled (done, failed or cancelled, hearsay-tools/squawk#2987): its evidence is snapshotted
 *  and its branch kept, and only a clean directory goes. A live parent, or one at `review`, may
 *  still collect or diff from it. A worker at `review` counts once its family has ended. Live
 *  runs, `review`, `invalid`, and workers mid-destroy do not. `lookup` finds the parent by id
 *  (the store's `getRun`; a parent need not have a worktree of its own). With `workersOf`, a run
 *  whose directory a live worker works in does not count either (`hostsLiveSharedWorker`). */
export function isReclaimable(run: RunRecord, lookup: (id: string) => RunRecord | undefined = () => undefined,
  workersOf?: (rootId: string) => readonly RunRecord[]): boolean {
  if (run.delegation?.role === 'invalid') return false;
  if (workersOf && hostsLiveSharedWorker(run, workersOf)) return false;
  if (run.delegation?.role === 'worker' && run.delegation.destroy) return false;
  if (run.workspaceRemoval) return false;
  // The record's own fields first: a store lookup decodes the parent's whole record.
  if (!FINISHED.has(run.status) && run.status !== 'review') return false;
  if (!run.worktreePath || run.worktreeReclaimedAt || !existsSync(run.worktreePath)) return false;
  if (run.delegation?.role === 'worker') {
    const parent = lookup(run.delegation.parentRunId);
    if (parent && !FINISHED.has(parent.status)) return false;
  }
  return FINISHED.has(run.status) || workerFamilyEnded(run, lookup);
}

/** `fn` answering each key once: one pass asks about the same parent for each of its workers. */
function once<T>(fn: (id: string) => T): (id: string) => T {
  const answers = new Map<string, T>();
  return (id) => {
    if (!answers.has(id)) answers.set(id, fn(id));
    return answers.get(id)!;
  };
}

/**
 * Given the runs with a worktree and the keep-count `keep`, return the ids of the finished
 * worktrees whose *directory* should be reclaimed: every worker of an ended family, then, of the rest, keep the `keep` most-recently-finished reclaimable
 * worktrees and reclaim the others. `lookup` finds an owned worker's parent; without it, the
 * parent is looked for among `runs`. A worker whose family has a live or destroying worker is kept,
 * and so is a run whose directory a live worker works in (`hostsLiveSharedWorker`).
 * `workersOf` lists a parent's workers; without it, among `runs`.
 *
 * `keep === 0` means "unlimited — never auto-reclaim" and returns `[]`.
 * Pure: no I/O, no mutation of the input.
 */
export function selectReclaimableWorktrees(
  runs: readonly RunRecord[],
  keep: number,
  lookup: (id: string) => RunRecord | undefined = (id) => runs.find((run) => run.id === id),
  workersOf: (parentId: string) => readonly RunRecord[] = (parentId) =>
    runs.filter((run) => run.delegation?.role === 'worker' && run.delegation.parentRunId === parentId),
): string[] {
  if (!Number.isFinite(keep) || keep <= 0) return [];
  const parentOf = once(lookup), family = once(workersOf), familyLive = once((parentId) => family(parentId).some(isLiveRecord));
  // A family with a live or destroying worker keeps every directory, inside the budget and past it.
  const reclaimable = runs.filter((run) => isReclaimable(run, parentOf, family) &&
    !(run.delegation?.role === 'worker' && familyLive(run.delegation.parentRunId)));
  const ended = new Set(reclaimable.filter((run) => workerFamilyEnded(run, parentOf)));
  const budgeted = reclaimable.filter((run) => !ended.has(run))
    .sort((a, b) => (recencyKey(a) < recencyKey(b) ? 1 : recencyKey(a) > recencyKey(b) ? -1 : 0));
  return [...ended, ...budgeted.slice(keep)].map((r) => r.id);
}

/** The store members a real store has and a structural test store may lack: each use checks for it. */
type RealStoreMembers = Partial<{
  readonly queries: Partial<RunFamilyReads>;
  readonly claims: Partial<RunAccess>;
  readonly runPins: Partial<RunPins>;
  readonly taskExecutions: Partial<TaskExecutions>;
  readonly workerExecutions: Partial<WorkerExecutions>;
}>;

/** The slice of the runs store the enforcer and its reclaim preparations need. Kept structural so
 *  the enforcer stays easy to test and never imports the concrete store. */
export interface RetentionStore extends ReclaimStore {
  /** The candidates: runs with a materialized worktree (an indexed query, #779). */
  readonly queries: Pick<RunQueries, 'listRunsWithWorktree'>;
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: { worktreeReclaimedAt?: string | undefined; workspaceRemoval?: TaskWorkspaceRemoval | undefined }): unknown;
}

/** The slice of the store the re-materializer needs. */
export interface RematerializeStore {
  getRun(id: string): RunRecord | undefined;
  updateRun(id: string, patch: { worktreeReclaimedAt?: string | undefined; workspace?: RunRecord['workspace'] }): unknown;
}

/** Result of attempting to re-materialize a reclaimed worktree, preserving any failure reason. */
export type RematerializeOutcome =
  | { readonly rematerialized: true; readonly error?: undefined }
  | { readonly rematerialized: false; readonly error?: string };

/**
 * If retention (#483) reclaimed this run's worktree — directory gone,
 * `worktreeReclaimedAt` stamped — re-materialize the directory (reattaching
 * the surviving `cez/<id8>` branch, or recreating it from the base when the
 * merged-branch sweep deleted it, ADR 0054) and CLEAR the stamp. Called on the
 * resume/continue path so a resumed run regains its isolated tree and becomes
 * eligible for retention again; without it the run would keep a directory on
 * disk while staying invisible to the enforcer forever (a leak). Returns
 * `{ rematerialized: true }` on success or `{ rematerialized: false, error }`
 * when rematerialization failed, never throwing.
 * Owned workers still refuse this path: continue verifies the owned workspace
 * instead of recreating an unverified tree. `invalid` is never rematerialized.
 */
export async function rematerializeReclaimedWorktreeResult(
  repoRoot: string,
  store: RematerializeStore,
  runId: string,
): Promise<RematerializeOutcome> {
  const run = store.getRun(runId);
  if (run?.delegation?.role === 'worker' || run?.delegation?.role === 'invalid') return { rematerialized: false };
  if (run?.workspaceRemoval) return { rematerialized: false };
  if (!run?.worktreePath || !run.worktreeReclaimedAt) return { rematerialized: false };
  if (!run.workspace && existsSync(run.worktreePath)) return { rematerialized: false };
  try {
    if (run.workspace) {
      if (run.workspace.kind !== 'owned') return { rematerialized: false };
      const assertCurrent = () => {
        const current = store.getRun(runId);
        if (!current || current.delegation?.role === 'worker' || current.delegation?.role === 'invalid') {
          throw new Error('Run no longer eligible for rematerialization');
        }
        if (current.workspaceRemoval) throw new Error('Workspace removal has begun');
        if (!current.worktreeReclaimedAt) throw new Error('Worktree is no longer marked reclaimed');
      };
      const rematerialized = await rematerializeOwnedWorkspace(repoRoot, run, assertCurrent);
      const workspacePatch = rematerialized.baselineSha !== run.workspace.baselineSha
        ? { workspace: { ...run.workspace, baselineSha: rematerialized.baselineSha } }
        : {};
      store.updateRun(runId, { worktreeReclaimedAt: undefined, ...workspacePatch });
    } else {
      await createWorktree(repoRoot, runId, run.baseBranch ?? 'HEAD');
      store.updateRun(runId, { worktreeReclaimedAt: undefined });
    }
    return { rematerialized: true };
  } catch (error) {
    return { rematerialized: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Boolean wrapper over `rematerializeReclaimedWorktreeResult` for best-effort callers. */
export async function rematerializeReclaimedWorktree(
  repoRoot: string,
  store: RematerializeStore,
  runId: string,
): Promise<boolean> {
  return (await rematerializeReclaimedWorktreeResult(repoRoot, store, runId)).rematerialized;
}

/**
 * Enforce the retention budget: reclaim the *directory* of every over-limit
 * finished worktree (branch kept via `removeWorktree` without the branch arg),
 * stamping `worktreeReclaimedAt` on each run actually reclaimed. Returns the
 * reclaimed run ids (for logging/SSE).
 *
 * Never throws (helper discipline). `removeWorktree` is best-effort and does not
 * report failure, so a run is stamped only once its directory is confirmed gone
 * — a locked/permission failure leaves the stamp unset so the next pass retries.
 * Idempotent under races: `removeWorktree` is `--force` + `prune` and a repeated
 * stamp is harmless.
 */
export interface ReclaimOptions {
  /** Timestamp source for the stamp — injectable for deterministic tests. */
  now?: () => string;
  /** Directory reclaimer — defaults to the real `removeWorktree` (branch kept).
   *  Injectable so tests can exercise the "removal failed" branch without brittle
   *  filesystem-permission tricks. */
  remove?: (repoRoot: string, worktreePath: string) => Promise<void>;
  /** Claims the run for the whole reclaim, or returns null to skip it. A selection is made before
   *  any await, so without a claim a Continue admitted in between would resume into the directory
   *  the forced removal is about to delete. The run manager's `claimWorktreeReclaim` is the one
   *  that also blocks admission; startup sweeps run before any run can start and omit it. */
  claim?: (run: RunRecord) => (() => void) | null;
  /** The workspace preview host (#781): the default reclaimer releases the run's preview once the
   *  removal goes ahead. */
  previewHost?: { release(runId: string): Promise<void> } | undefined;
  /** Discard uncommitted changes, detached-HEAD commits, or broken non-owned directories when
   *  explicitly requested by the user. Never set by automatic retention; the branch is still kept. */
  discardWork?: boolean | undefined;
  /** Restrict bulk reclaim to these confirmed run ids (required when `discardWork` is true so a
   *  task finishing between confirmation and submission cannot widen a destructive discard). */
  runIds?: readonly string[] | undefined;
  /** Home used to load `worktreeTeardown` config fresh before directory removal (D5). */
  home?: Home | undefined;
}

function assertNonWorkerScopeSafe(store: RealStoreMembers, run: RunRecord): void {
  const exec = store.taskExecutions;
  if (!exec || !isUuid(run.id)) return;
  if (exec.scopes && !exec.scopes.empty(run.id)) {
    throw Error('Task processes are still running in this worktree');
  }
  const state = exec.readTaskExecutionState?.(run.id) ?? 'absent';
  if (state === 'unknown') throw Error('Task execution record is unreadable');
  if (state === 'absent') return;
  if (state.phase !== 'complete') throw Error('Task execution has not completed');
  const resourceId = run.workspace && 'resourceId' in run.workspace ? run.workspace.resourceId : undefined;
  if (typeof exec.taskResourcesSafe === 'function' && !exec.taskResourcesSafe(run.id, state.generation, resourceId)) {
    throw Error('Task resources are not safe to reclaim');
  }
}

/**
 * The proof a destructive step on `run`'s resources re-checks right before each step, as a
 * function that throws when it fails. Startup has no manager claim, and a terminal execution can
 * still have a retained autosave writer, so the deletion gates (`runs/removal-slots.ts`) are asked
 * each time. Every task checks `scopes.empty(id)` (D5); workers also check their generation and
 * resource holders. Structural test stores have no execution machinery and skip that part.
 */
export function cleanupSafety(repoRoot: string, store: RealStoreMembers, run: RunRecord): () => void {
  const execution = store.workerExecutions?.readWorkerExecution?.(run.id);
  return () => {
    const refusal = deletionRefusal(run.id, 'worktree', store.claims?.sourceDataDir?.(run.id) ?? projectPaths(repoRoot).write);
    if (refusal) throw Error(refusal);
    if (run.delegation?.role !== 'worker') {
      assertNonWorkerScopeSafe(store, run);
      return;
    }
    if (typeof store.workerExecutions?.workerResourcesSafe === 'function' && (!execution ||
      !store.workerExecutions.workerResourcesSafe(run.id, execution.generation, run.delegation.workspace.resourceId))) throw Error('Worker resources are not safe to reclaim');
  };
}

function readOnlyWorktree(repoRoot: string, store: RetentionStore, run: RunRecord): boolean {
  return (store as RealStoreMembers).claims?.isFallbackRun?.(run.id) === true ||
    Boolean(run.worktreePath && isFallbackProjectPath(repoRoot, run.worktreePath));
}

export async function reclaimWorktrees(
  repoRoot: string,
  store: RetentionStore,
  keep: number,
  opts: ReclaimOptions = {},
): Promise<string[]> {
  const runs = store.queries.listRunsWithWorktree();
  const byId = new Map(runs.map((r) => [r.id, r]));
  const reclaimed: string[] = [];
  // A real store lists every worker; a structural test store answers from the candidates.
  const workersOf = (store as RealStoreMembers).queries?.listWorkersOf?.bind(store.queries);
  if (opts.discardWork && !opts.runIds) return [];
  const selected = selectReclaimableWorktrees(runs, keep, (parentId) => store.getRun(parentId), workersOf);
  const allowedIds = opts.runIds ? new Set(opts.runIds) : undefined;
  const scoped = allowedIds ? selected.filter((id) => allowedIds.has(id)) : selected;
  const readonly = (id: string) => Boolean(byId.get(id) && readOnlyWorktree(repoRoot, store, byId.get(id)!));
  const skipped = scoped.filter(readonly).length;
  if (skipped) console.info(`[hsq] Worktree retention skipped ${skipped} read-only fallback item(s) under ${projectPaths(repoRoot).reads[1]}.`);
  for (const id of scoped.filter(id => !readonly(id))) {
    const run = byId.get(id);
    if (run && (await reclaimWorktree(repoRoot, store, run, opts))) reclaimed.push(id);
  }
  return reclaimed;
}

/**
 * Reclaim ONE run's worktree directory — the step `reclaimWorktrees` applies to each over-limit
 * run, and what `POST /worktrees/:runId/reclaim` (issue 08 §B4) calls for a single row. The
 * caller has already decided the run `isReclaimable`. Branch kept; owned workers get their
 * evidence snapshotted first, and any other run's checkout must be clean — uncommitted work is
 * not on the branch, so removing it would not be recoverable. Returns the stamp it wrote, or null
 * when nothing was reclaimed (the directory survived or was dirty, or evidence could not be
 * preserved). Never throws.
 */
export async function reclaimWorktree(
  repoRoot: string,
  store: RetentionStore,
  run: RunRecord,
  opts: ReclaimOptions = {},
): Promise<string | null> {
  assertRunSlotsSealed();
  if (readOnlyWorktree(repoRoot, store, run)) return null;
  const now = opts.now ?? (() => new Date().toISOString());
  const real = store as RealStoreMembers;
  const assertSafe = cleanupSafety(repoRoot, real, run);
  if (!run.worktreePath) return null;
  const release = opts.claim ? opts.claim(run) : () => undefined;
  if (!release) return null; // in use since it was selected
  // Claimed in the run database too, for the whole reclaim (#779, plan step 3): no other Squawk
  // process writes this run or reclaims it meanwhile, and another process's run is left alone.
  // Structural test stores have no claims.
  let pinned = typeof real.runPins?.pin !== 'function';
  try { pinned ||= real.runPins!.pin!(run.id, 'cleanup') !== undefined; } catch { /* busy: not claimed */ }
  if (!pinned) { release(); return null; }
  try {
    const outcome = await removeTaskWorkspace(repoRoot, store, run.id, {
      mode: 'reclaim',
      ...(opts.home ? { home: opts.home } : {}),
      stopActive: false,
      stopScope: false,
      discardWork: opts.discardWork === true,
      allowHeadOffTaskBranch: opts.discardWork === true,
      removeBranch: false,
      captureResult: true,
      recordSurvives: true,
      previewHost: opts.previewHost,
      now,
      ...(opts.remove ? { legacyRemove: opts.remove } : {}),
      assertCurrent: assertSafe,
      beforeGitRemoval: async current => {
        await prepareReclaim(current, { repoRoot, store, discardWork: opts.discardWork });
        return { assertCurrent: assertSafe };
      },
    });
    return outcome.state === 'complete' ? (outcome.reclaimedAt ?? now()) : null;
  } catch {
    // best-effort: never let retention crash a terminal transition or startup.
    return null;
  } finally {
    real.runPins?.unpin?.(run.id, 'cleanup');
    release();
  }
}
