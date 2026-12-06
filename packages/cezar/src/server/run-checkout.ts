import type { LiveIndexCheck } from '../git-private-index.ts';
import { SHARED_WORKSPACE_REFUSAL, ownsDirectory } from '@open-mercato/cezar-contract/delegation';
import { engineOwnsRun } from '@open-mercato/cezar-contract/run-predicates';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { fallbackProjectWriteError } from '../project-paths.ts';
import { rematerializeReclaimedWorktree } from '../runs/retention.ts';
import { hostsLiveSharedWorker, SHARED_HOST_REFUSAL } from '../runs/shared-hosts.ts';
import { supervisedWorkers } from '../runs/supervised.ts';
import { inspectWorktreeReclaimBlocker } from '../git-worktree.ts';
import { existsSync } from 'node:fs';
import { autosaveCleanupBlocker } from '../autosave-cleanup.ts';
import { isUuid } from '../workspaces/task-removal.ts';
import type { RunManager } from '../workflows/run.ts';
import type { RunRecord } from '../runs/store.ts';
import type { RunAccess, RunFamilyReads, RunLookup, RunRetention, RunWrites, TaskExecutions } from '../runs/ports.ts';

// ---- session git view (redesign R5 Step 1.2 — §"Git/session API additions").
// Structured sibling of the text-blob /diff route in server.ts.
// Isolated runs read their worktree; worktree-off runs
// read the repo checkout they executed in. Every predictable git failure
// degrades to 409 + human-readable reason, 404 only for unknown ids.
/** The directory a run's files are read from: its own worktree, or for a worker in its host's
 *  directory, the directory its workspace record names. */
const recordedDirectoryOf = (run: RunRecord): string | undefined =>
  run.worktreePath
    ?? (run.workspace?.kind === 'shared' ? run.workspace.path : undefined)
    ?? (run.delegation?.role === 'worker' && !ownsDirectory(run.delegation.workspace) ? run.delegation.workspace.path : undefined);
const worktreeOf = (run: RunRecord): string | null => {
  const directory = recordedDirectoryOf(run);
  return directory && existsSync(directory) ? directory : null;
};
/** Only explicit `--no-worktree` (`worktree === false`) or `workspace.kind === 'project'` routes
 *  to `repoRoot`; a removed pre-E4 worktree stays `null` / `409 NO_WORKTREE` (E4 Decision 1). */
const workingDirectoryOf = (run: RunRecord, repoRoot: string): string | null =>
  run.worktree === false || run.workspace?.kind === 'project'
    ? repoRoot
    : worktreeOf(run);
const NO_WORKTREE = 'no worktree — this task ran directly in the repo working tree';
const SHARED_REFUSALS = {
  mutate: `${SHARED_WORKSPACE_REFUSAL} — commit and push from the parent task`,
  publish: `${SHARED_WORKSPACE_REFUSAL} — open the pull request from the parent task`,
  remove: `${SHARED_WORKSPACE_REFUSAL} — it has no worktree or branch to remove`,
} as const;
/** A task that works in its host's worktree has no checkout of its own to commit, publish or remove. It reads the host's. */
function sharedWorkspaceRefusal(run: RunRecord, intent: keyof typeof SHARED_REFUSALS): CheckoutRefusal | undefined {
  if (run.workspace?.kind === 'shared') return { status: 409, body: { error: SHARED_REFUSALS[intent] } };
  if (run.delegation?.role !== 'worker' || ownsDirectory(run.delegation.workspace)) return undefined;
  return { status: 409, body: { error: SHARED_REFUSALS[intent] } };
}

export type CheckoutIntent = 'read' | 'mutate' | 'publish' | 'remove' | 'open';
export interface RunCheckoutHost {
  root: string;
  store: RunLookup & Pick<RunWrites, 'updateRun'> & { readonly claims: Pick<RunAccess, 'sourceDataDir' | 'writeRefusal'> } &
    { readonly retention: Pick<RunRetention, 'fallbackDeleteError' | 'canDeleteRun'> } & { readonly queries: Pick<RunFamilyReads, 'listWorkersOf'> };
  manager: Pick<RunManager, 'isActive' | 'claimForPublish' | 'claimWorktreeReclaim'>;
}

type ReadDirectoryRule = 'working-directory' | 'existing-worktree' | 'recorded-path-or-root';
interface ReadOptions<Rule extends ReadDirectoryRule> {
  directory: Rule;
}
type CheckoutRefusal = { status: 404 | 409; body: { error: string } };
type ReadHandle<Rule extends ReadDirectoryRule> = {
  run: RunRecord;
  directory: Rule extends 'existing-worktree' ? string | null : string;
};

interface ReadActions {
  beforeLiveIndex: LiveIndexCheck;
}

type OpenHandle = {
  run: RunRecord;
  directory: () => string;
  readonly worktree: string | null;
  defaultWorktree: () => string | CheckoutRefusal;
  readonly resumeAllowed: boolean;
};

type ClaimedHandle = { run: RunRecord; release: () => void };
interface RemoveOptions {
  claim: 'publish' | 'reclaim';
  checksActive: boolean;
  deletion: 'worktree' | 'record' | 'inline';
  nullClaimError: string;
}

export function runCheckout(host: RunCheckoutHost, id: string, intent: 'open'): CheckoutRefusal | OpenHandle;
/** Admission stays synchronous: no yield between lookup and claim. */
export function runCheckout(host: RunCheckoutHost, id: string, intent: 'publish'): CheckoutRefusal | ClaimedHandle;
export function runCheckout(host: RunCheckoutHost, id: string, intent: 'remove', options: RemoveOptions): CheckoutRefusal | ClaimedHandle;
export function runCheckout<Rule extends ReadDirectoryRule>(
  host: RunCheckoutHost,
  id: string,
  _intent: Extract<CheckoutIntent, 'read'>,
  options: ReadOptions<Rule>,
): CheckoutRefusal | (ReadHandle<Rule> & ReadActions);
export function runCheckout(
  host: RunCheckoutHost,
  id: string,
  intent: Extract<CheckoutIntent, 'mutate'>,
): CheckoutRefusal | ReadHandle<'working-directory'>;
export function runCheckout(
  host: RunCheckoutHost,
  id: string,
  intent: CheckoutIntent,
  options: ReadOptions<ReadDirectoryRule> | RemoveOptions = { directory: 'existing-worktree' },
): CheckoutRefusal | ReadHandle<ReadDirectoryRule> | ClaimedHandle | OpenHandle {
  if (intent === 'publish') return publishCheckout(host, id);
  if (intent === 'open') return openCheckout(host, id);
  if ('claim' in options) return removeCheckout(host, id, options);
  const { root, store } = host;
  const run = store.getRun(id);
  if (!run) return { status: 404, body: { error: 'not found' } };
  const refusal = intent === 'mutate' ? mutateRefusal(store, run) : undefined;
  if (refusal) return refusal;
  if (options.directory === 'recorded-path-or-root') {
    return readCheckoutHandle(host, run, recordedDirectoryOf(run) ?? root);
  }
  const directory = options.directory === 'existing-worktree' ? worktreeOf(run) : workingDirectoryOf(run, root);
  if (!directory && (intent === 'mutate' || options.directory === 'working-directory')) {
    return { status: 409, body: { error: NO_WORKTREE } };
  }
  return intent === 'read' ? readCheckoutHandle(host, run, directory) : { run, directory };
}

/** Why a commit or push in the run's checkout is refused now. */
function mutateRefusal(store: RunCheckoutHost['store'], run: RunRecord): CheckoutRefusal | undefined {
  const shared = sharedWorkspaceRefusal(run, 'mutate');
  if (shared) return shared;
  const error = (run.worktreePath && fallbackProjectWriteError(run.worktreePath)) ||
    (run.status === 'running' ? 'the agent is still working in this worktree' : autosaveCleanupBlocker(store.claims.sourceDataDir(run.id), run.id));
  return error ? { status: 409, body: { error } } : undefined;
}

function readCheckoutHandle(host: RunCheckoutHost, run: RunRecord, directory: string | null): ReadHandle<ReadDirectoryRule> & ReadActions {
  const beforeLiveIndex = () => autosaveCleanupBlocker(host.store.claims.sourceDataDir(run.id), run.id);
  return {
    run,
    directory,
    beforeLiveIndex,
  };
}

function publishCheckout({ store, manager }: RunCheckoutHost, id: string): CheckoutRefusal | ClaimedHandle {
  const held = store.getRun(id);
  if (!held) return { status: 404, body: { error: 'not found' } };
  const shared = sharedWorkspaceRefusal(held, 'publish');
  if (shared) return shared;
  const refusal = held.worktreePath && fallbackProjectWriteError(held.worktreePath);
  if (refusal) return { status: 409, body: { error: refusal } };
  if (manager.isActive(id)) return { status: 409, body: { error: 'run is still active — wait for the review gate' } };
  // A hold is live: done would drop its resume (S7 B13). Don’t resume (DELETE …/auto-resume) settles it failed.
  if (isUsageLimitHold(held)) return { status: 409, body: { error: 'run is waiting on a usage-limit hold — choose Don’t resume in the task’s usage-limit hint, then retry Draft PR' } };
  const release = manager.claimForPublish(id);
  if (!release) return { status: 409, body: { error: 'its worktree or branch is being cleaned up — retry in a moment' } };
  return { run: held, release };
}

/** The caller holds publish admission's claim until all publish work finishes. */
export async function preparePublishCheckout({ root, store }: RunCheckoutHost, id: string): Promise<
  CheckoutRefusal | { run: RunRecord }
> {
  // Reclaim (open-mercato/cezar#483, issue 08 §B4) removed the directory and kept the branch, and Not landed
  // offers this on exactly those rows: restore the checkout first, as Continue does.
  await rematerializeReclaimedWorktree(root, store, id);
  const run = store.getRun(id);
  if (!run) return { status: 404, body: { error: 'not found' } };
  if (!run.worktreePath || !existsSync(run.worktreePath) || !run.branch) {
    return { status: 409, body: { error: 'no worktree/branch to publish — this task ran in the repo working tree' } };
  }
  return { run };
}

/** A removal's refusal while the run waits on a usage-limit hold: it may still resume. */
export const USAGE_HOLD_REMOVAL_REFUSAL = 'run is waiting on a usage-limit hold — choose Don’t resume in the task’s usage-limit hint, then retry';

function removalRefusal(store: RunCheckoutHost['store'], run: RunRecord, id: string, deletion: RemoveOptions['deletion']): string | undefined {
  if (deletion === 'inline') return store.retention.fallbackDeleteError(run.id, 'worktree') ?? store.claims.writeRefusal(run.id);
  if (deletion === 'worktree') {
    if (!store.retention.canDeleteRun(id, 'worktree', { allowPopulatedPlainScope: true }) || run.delegation?.role === 'worker') {
      return 'owned resources require verified worker cleanup';
    }
  } else {
    // Delete cleans up after itself: worktree + branch go with the run (spec 006).
    const started = supervisedWorkers(store.queries, run).map(worker => worker.id);
    if (run.delegation?.role === 'worker' && started.length) return `this worker started workers whose history still exists — delete their history first: ${started.join(', ')}`;
    if (!store.retention.canDeleteRun(id, 'record', { allowPopulatedPlainScope: true })) {
      return 'owned resources require verified worker cleanup and explicit child history deletion first';
    }
  }
  return undefined;
}

function removeCheckout({ store, manager }: RunCheckoutHost, id: string, options: RemoveOptions): CheckoutRefusal | ClaimedHandle {
  const active = { status: 409, body: { error: 'run is active — cancel it first' } } as const;
  const run = store.getRun(id);
  if (!run) return { status: 404, body: { error: 'not found' } };
  if (options.checksActive && manager.isActive(id)) return active;
  const shared = options.deletion === 'record' ? undefined : sharedWorkspaceRefusal(run, 'remove');
  if (shared) return shared;
  if (hostsLiveSharedWorker(run, (rootId) => store.queries.listWorkersOf(rootId))) return { status: 409, body: { error: SHARED_HOST_REFUSAL } };
  const refused = removalRefusal(store, run, id, options.deletion);
  if (refused) return { status: 409, body: { error: refused } };
  if (isUsageLimitHold(run)) return { status: 409, body: { error: USAGE_HOLD_REMOVAL_REFUSAL } };
  // Claimed, not merely checked: the claim holds Continue off until the directory is gone.
  const release = options.claim === 'reclaim' ? manager.claimWorktreeReclaim(run.id) : manager.claimForPublish(id);
  if (!release) return { status: 409, body: { error: options.nullClaimError } };
  return { run, release };
}

/** Reclaim calls this only after reclaimWorktree(...).finally(release) settles. */
export async function reclaimCheckoutError(
  repoRoot: string,
  run: RunRecord,
  store?: { readonly taskExecutions?: Pick<TaskExecutions, 'scopes'> | undefined },
): Promise<string> {
  // Reclaim keeps only what is committed, so it leaves a dirty, detached, or active-scope checkout alone; say which case this was.
  if (!run.worktreePath || !existsSync(run.worktreePath)) return 'the worktree directory could not be removed';
  if (isUuid(run.id) && store?.taskExecutions && !store.taskExecutions.scopes.empty(run.id)) {
    return 'task processes are still running in this worktree — stop them or delete the task first';
  }
  const blocker = await inspectWorktreeReclaimBlocker(repoRoot, run.worktreePath).catch(() => null);
  if (blocker?.kind === 'dirty') {
    const n = blocker.uncommittedFiles;
    return `the worktree has ${n} uncommitted file${n === 1 ? '' : 's'} that exist nowhere else — commit or discard them first`;
  }
  if (blocker?.kind === 'detached-head') {
    return 'the worktree is on a detached HEAD whose commit is on no branch — save it to a branch or discard it first';
  }
  if (blocker?.kind === 'submodules') {
    return 'the worktree contains initialized submodules — reclaim with discardWork to remove it';
  }
  if (blocker?.kind === 'invalid') {
    return 'the directory is not a registered Git worktree — inspect or discard it first';
  }
  return 'the worktree directory could not be removed';
}

function openCheckout({ root, store }: RunCheckoutHost, id: string): CheckoutRefusal | OpenHandle {
  const run = store.getRun(id);
  if (!run) return { status: 404, body: { error: 'not found' } };
  return {
    run,
    directory: () => worktreeOf(run) ?? root,
    get worktree() { return worktreeOf(run); },
    defaultWorktree() {
      return workingDirectoryOf(run, root) ?? { status: 409, body: { error: NO_WORKTREE } };
    },
    get resumeAllowed() { return !engineOwnsRun(run); },
  };
}
