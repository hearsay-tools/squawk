import { ScratchActivity } from '../../runs/agent-activity.ts';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { normalize, relative } from 'node:path';
import type { OwnedTaskWorkspace, OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { ownedWorkspaceSchema, ownsDirectory } from '@open-mercato/cezar-contract/delegation';
import { atTaskHead } from './launch-read-resolver.ts';
import { branchFor, createWorktree, resolveBaseRef, worktreePathFor } from '../../git-worktree.ts';
import { isSafeGitRef } from '../../git-refs.ts';
import { getRepoInfo } from '../../core/git.ts';
import { projectConfigFile } from '../../project-paths.ts';
import { AgentTempDirError, agentTmpEnv } from '../../runs/agent-tmpdir.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { recordedDirectory } from '../../runs/shared-hosts.ts';
import { resolveWorktreeSetup, runWorktreeSetup, worktreeSetupAgentNote, worktreeSetupEndNote, worktreeSetupEnv, worktreeSetupRecordError, worktreeSetupStartNote, type WorktreeSetupOutcome } from '../../worktree-setup.ts';
import { isUuid } from '../../workspaces/task-removal.ts';
import { entryExists } from '../../workspaces/entry-exists.ts';
import { createOwnedWorkspace, plainReceiptReflogReadable, verifyOwnedWorkspace } from '../../workspaces/workspace.ts';
import { receiptLocation } from '../../workspaces/workspace-record.ts';
import { checkedGit } from '../../workspaces/workspace-git.ts';
import type { ActiveRun } from '../active-run.ts';
import { repositoryRootLockDisabled, type RepoRootLease } from './repo-root-lease.ts';
import type { Execution, ExecutionLaunch, RunModuleContext, WorkerDelegationRecord } from './types.ts';
import { requireWorkerWorkspaces, type WorkerWorkspaceOpened, type WorkerWorkspacePort } from './worker-workspace-port.ts';

export type ExecutionWorktreeOpened = WorkerWorkspaceOpened & { workspace?: OwnedTaskWorkspace };

export async function canonicalProjectRoot(repoRoot: string): Promise<string> {
  return realpath(repoRoot).catch(() => repoRoot);
}

export const REPOSITORY_ROOT_LOCK_DISABLED_NOTE =
  'repository-root lock disabled by HSQ_DISABLE_REPO_LOCK=1 (shared checkout is unsafe)';

/** Whether the run owns the directory it works in. A worker in its host's directory does not: it
 *  gets no recorded worktree or branch, no autosave commit, no worktree setup, no agent-config
 *  seeding and no repository-root lease, whatever that directory is. Asked once, where the engine
 *  opens the run's workspace with its record in hand; the answer is kept on the live session
 *  (`markSharedDirectory`), so no later step depends on reading the record again. */
export function runOwnsDirectory(run: RunRecord | undefined): boolean {
  return run?.delegation?.role !== 'worker' || ownsDirectory(run.delegation.workspace);
}

/** The directory the task that started a worker works in. */
function parentCwd(store: RunStore, repoRoot: string, delegation: WorkerDelegationRecord): string {
  return recordedDirectory(store.getRun(delegation.supervisorRunId ?? delegation.parentRunId), repoRoot);
}

/** Verify an owned worker's Continue workspace without recreating it. The caller settles refusal. */
export async function ownedContinuationWorkspace(
  store: RunStore,
  repoRoot: string,
  dataDir: string,
  record: RunRecord,
  delegation: WorkerDelegationRecord,
  workspaces: WorkerWorkspacePort | undefined,
): Promise<string> {
  if (delegation.destroy) throw new Error('Worker destruction has begun');
  return requireWorkerWorkspaces(workspaces).openForContinue({ repoRoot, dataDir, run: record, parentCwd: parentCwd(store, repoRoot, delegation) });
}

/** An explicit worker attachment takes precedence over the project's personal config copy. */
export function executionSeedFiles(ownedRun: RunRecord | undefined): Set<string> {
  return new Set(ownedRun?.delegation?.role === 'worker'
    ? (ownedRun.delegation.context?.inputs ?? []).flatMap(input => input.source.kind === 'parent-file' ? [input.source.path] : [])
    : []);
}

/**
 * Fork from the configured base branch (config.json `baseBranch`, e.g.
 * `develop`) — also the target of the eventual draft PR. Unresolvable
 * (typo, not fetched) → note + the currently checked-out branch.
 *
 * A task that already recorded a fork point keeps it: its worktree is
 * reused as-is, and re-resolving against a since-changed config would
 * silently re-anchor the `merge-base` every diff/shortstat is measured
 * from, shifting "what did this task change" under an existing task.
 */
export async function executionBaseRef(
  store: RunStore,
  repoRoot: string,
  execution: Execution,
  repo: Awaited<ReturnType<typeof getRepoInfo>>,
  launch: ExecutionLaunch,
): Promise<string> {
  const { runId, emit } = execution;
  const recorded = launch.owned?.baselineSha ?? store.getRun(runId)?.baseBranch;
  let base = recorded ?? repo?.branch ?? 'HEAD';
  const configured = recorded ? undefined : atTaskHead.baseBranch(launch.config);
  if (configured) {
    const resolved = await resolveBaseRef(repoRoot, configured);
    if (resolved) {
      base = resolved;
    } else {
      emit({
        type: 'note',
        message: `configured base branch "${configured}" not found (locally or on origin) — using "${base}"`,
      });
    }
  }
  return base;
}

async function assertRegisteredBranch(repoRoot: string, worktreePath: string, expectedBranch: string): Promise<void> {
  const expectedRef = `refs/heads/${expectedBranch}`;
  const listed = await checkedGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  const check = (): boolean => {
    if (currentPath !== worktreePath) return false;
    if (currentBranch !== expectedRef) {
      throw new Error(`managed worktree path is registered to ${currentBranch ?? 'a detached HEAD'}, expected ${expectedRef}`);
    }
    return true;
  };
  for (const token of listed.split('\0')) {
    if (token === '') {
      if (check()) return;
      currentPath = undefined;
      currentBranch = undefined;
    } else if (token.startsWith('worktree ')) {
      currentPath = normalize(token.slice('worktree '.length));
    } else if (token.startsWith('branch ')) {
      currentBranch = token.slice('branch '.length);
    }
  }
  if (check()) return;
  throw new Error('Owned workspace registration missing');
}

async function reopenPlainOwnedWorktree(
  repoRoot: string,
  run: RunRecord,
  workspace: OwnedTaskWorkspace & { baselineSha: string },
): Promise<ExecutionWorktreeOpened | undefined> {
  const intent: OwnedWorkerWorkspace = {
    ownerRunId: run.id,
    resourceId: workspace.resourceId,
    kind: 'owned-isolated',
    path: workspace.path,
    branch: workspace.branch,
    baselineSha: workspace.baselineSha,
  };
  if (!run.worktreePath && !await entryExists(await receiptLocation(repoRoot, intent))) {
    return undefined;
  }
  const verified = await verifyOwnedWorkspace(repoRoot, run);
  await assertRegisteredBranch(repoRoot, verified.path, verified.branch);
  return {
    path: verified.path,
    branch: verified.branch,
    baseBranch: run.baseBranch ?? verified.baselineSha,
    workspace,
  };
}

async function materializePlainOwnedWorktree(
  store: RunStore,
  repoRoot: string,
  runId: string,
  run: RunRecord,
  base: string,
): Promise<ExecutionWorktreeOpened> {
  const baseRef = !base || base === 'HEAD' ? 'HEAD' : base;
  if (!isSafeGitRef(baseRef)) throw new Error(`refusing option-like base ref: ${baseRef}`);
  const planned = run.workspace?.kind === 'owned' ? run.workspace : undefined;
  const baselineSha = planned?.baselineSha ?? ownedWorkspaceSchema.shape.baselineSha.parse(
    await checkedGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]),
  );
  const root = await realpath(repoRoot);
  const plannedWorkspace: OwnedTaskWorkspace = {
    kind: 'owned',
    resourceId: planned?.resourceId ?? randomUUID(),
    path: worktreePathFor(root, runId),
    branch: planned?.branch ?? branchFor(runId),
    baselineSha,
  };
  const baseBranch = run.baseBranch ?? (baseRef === 'HEAD' ? baselineSha : baseRef);
  store.updateRun(runId, { workspace: plannedWorkspace, baseBranch });
  const intent: OwnedWorkerWorkspace = {
    ownerRunId: runId,
    resourceId: plannedWorkspace.resourceId,
    kind: 'owned-isolated',
    path: plannedWorkspace.path,
    branch: plannedWorkspace.branch,
    baselineSha,
  };
  const created = await createOwnedWorkspace(repoRoot, runId, baselineSha, intent, {
    addTimeoutMs: null,
    retryFreshAdd: false,
    rollbackOnProofFailure: true,
  });
  return {
    path: created.path,
    branch: created.branch,
    baseBranch,
    workspace: {
      kind: 'owned',
      resourceId: created.resourceId,
      path: created.path,
      branch: created.branch,
      baselineSha: created.baselineSha,
    },
  };
}

async function openPlainOwnedWorktree(
  store: RunStore,
  repoRoot: string,
  runId: string,
  run: RunRecord,
  base: string,
): Promise<ExecutionWorktreeOpened> {
  if (run.delegation?.role === 'invalid') throw new Error('Missing worker ownership');
  if (run.workspaceRemoval) throw new Error('Workspace removal has begun');
  if (run.workspace?.kind === 'owned' && run.workspace.baselineSha !== undefined) {
    const reopened = await reopenPlainOwnedWorktree(repoRoot, run, { ...run.workspace, baselineSha: run.workspace.baselineSha });
    if (reopened) return reopened;
  }
  const reflog = await plainReceiptReflogReadable(repoRoot);
  if (!reflog.ok) {
    console.warn(`[hsq] run ${runId}: ownership receipt unavailable (${reflog.reason}); falling back to legacy unreceipted worktree`);
    store.updateRun(runId, { workspace: undefined });
    return createWorktree(repoRoot, runId, base);
  }
  return materializePlainOwnedWorktree(store, repoRoot, runId, run, base);
}

/** The task's worktree: an owned worker's verified workspace, a receipted plain `owned` workspace,
 *  or (for pre-E4 plain tasks that already started or materialized a worktree) the legacy worktree
 *  path without forging a receipt. A worker never gets an ordinary task worktree. */
export async function openExecutionWorktree(
  store: RunStore,
  repoRoot: string,
  dataDir: string,
  execution: Execution,
  launch: ExecutionLaunch,
  base: string,
  workspaces: WorkerWorkspacePort | undefined,
): Promise<ExecutionWorktreeOpened> {
  const { runId, startAt } = execution;
  const preStart = launch.ownedRun ?? store.getRun(runId);
  const run = store.getRun(runId) ?? launch.ownedRun;
  const delegation = run?.delegation;
  if (delegation?.role === 'worker') {
    return requireWorkerWorkspaces(workspaces).openForLaunch({
      repoRoot, dataDir, run: run!,
      parentCwd: parentCwd(store, repoRoot, delegation), firstLaunch: startAt === 0,
    });
  }
  // Pre-E4 plain tasks (no `workspace` field) that already started or materialized a worktree
  // keep legacy behavior and never receive a forged retroactive receipt (E4 Decision 2).
  const alreadyStarted = startAt > 0 || preStart?.startedAt !== undefined || (preStart !== undefined && preStart.status !== 'queued');
  if (!run || (!run.workspace && (alreadyStarted || run.worktreePath || run.branch || run.worktreeReclaimedAt || !isUuid(runId)))) {
    return createWorktree(repoRoot, runId, base);
  }
  return openPlainOwnedWorktree(store, repoRoot, runId, run, base);
}

export type RepoRootAcquireResult = 'not-needed' | 'disabled' | 'acquired' | 'cancelled';

/** Acquire the exclusive repository-root lease when a run operates directly in `repoRoot`.
 *  Returns synchronously (`'not-needed'` / `'disabled'`) when no await is needed, so isolated
 *  worktree runs do not yield an extra tick. */
export function acquireRepoRootIfNeeded(
  repoRoot: string,
  repoRootLease: Pick<RepoRootLease, 'acquireRepoRoot'>,
  runId: string,
  state: ActiveRun,
  emit: (event: { type: string; [k: string]: unknown }) => void,
): RepoRootAcquireResult | Promise<'acquired' | 'cancelled'> {
  if (state.liveSession.cwd !== repoRoot || state.liveSession.sharesDirectory) return 'not-needed';
  if (repositoryRootLockDisabled()) {
    emit({ type: 'note', message: REPOSITORY_ROOT_LOCK_DISABLED_NOTE });
    return 'disabled';
  }
  emit({ type: 'note', message: 'waiting for exclusive access to the repository working tree' });
  return repoRootLease.acquireRepoRoot(runId, state).then(granted => (granted ? 'acquired' : 'cancelled'));
}

/**
 * Worktree setup (#917, spec `.ai/specs/2026-10-07-worktree-setup.md`): run the project's
 * `worktreeSetup` commands in this run's isolated worktree when it needs them, and return the
 * paragraph for the agent's opening message. `start` is a new task or worker, `rematerialized`
 * a Continue that rebuilt a reclaimed directory, and `resume` any other Continue, which only
 * finishes a setup a restart interrupted. In-place and non-Git runs never get setup: that tree
 * is the user's own checkout.
 */
export async function prepareWorktree(
  context: Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir'>,
  runId: string,
  state: ActiveRun,
  raw: unknown,
  emit: (event: { type: string; [k: string]: unknown }) => void,
  trigger: 'start' | 'rematerialized' | 'resume',
): Promise<string | undefined> {
  const record = context.store.getRun(runId);
  if (!record || state.liveSession.cwd === context.repoRoot || state.liveSession.sharesDirectory) return undefined;
  const plan = resolveWorktreeSetup(raw);
  const interrupted = record.worktreeSetup?.status === 'running';
  if (plan.kind === 'none') {
    // A restart interrupted setup the project has since removed: nothing is left to finish.
    if (interrupted) context.store.updateRun(runId, { worktreeSetup: undefined });
    return undefined;
  }
  const fresh = trigger === 'start' && record.worktreeSetup === undefined &&
    !record.steps.some((step) => step.kind === 'agent' && step.iterations > 0);
  if (!interrupted && !fresh && trigger !== 'rematerialized') return undefined;

  const startedAt = new Date().toISOString();
  const configFile = relative(context.repoRoot, projectConfigFile(context.repoRoot));
  let outcome: WorktreeSetupOutcome;
  if (plan.kind === 'invalid') {
    outcome = { status: 'invalid', issue: plan.issue };
  } else {
    // Durable before the first command: recovery reads `running` to requeue a run a restart
    // interrupted here, instead of failing it with no agent session to resume.
    context.store.updateRun(runId, { worktreeSetup: { status: 'running', startedAt } });
    context.store.persistence.flush();
    emit({ type: 'note', message: worktreeSetupStartNote(plan.commands.length, configFile) });
    let tmpEnv: Record<string, string> = {};
    try {
      tmpEnv = agentTmpEnv(context.dataDir, runId, process.env, ScratchActivity.current(context.store.taskExecutions, runId));
    } catch (err) {
      if (!(err instanceof AgentTempDirError)) throw err;
    }
    outcome = await runWorktreeSetup({
      plan,
      cwd: state.liveSession.cwd,
      env: worktreeSetupEnv({ projectRoot: context.repoRoot, runId, tmpEnv }),
      setInterrupt: (stop) => { state.liveSession.installInterrupt(stop); },
      isCancelled: () => state.liveSession.cancelled,
      scope: context.store.taskExecutions.spawnScope(runId),
      onCommandResult: (result) => emit({
        type: 'check-output',
        command: result.command,
        text: result.output,
        exitCode: result.exitCode ?? -1,
      }),
    });
  }
  const finishedAt = new Date().toISOString();
  const error = worktreeSetupRecordError(outcome);
  context.store.updateRun(runId, {
    worktreeSetup: {
      status: outcome.status === 'done' ? 'done' : 'failed',
      startedAt,
      finishedAt,
      durationMs: 'durationMs' in outcome ? outcome.durationMs : 0,
      ...(error !== undefined ? { error } : {}),
    },
  });
  const endNote = worktreeSetupEndNote(outcome, configFile);
  emit({ type: 'note', message: endNote });
  return worktreeSetupAgentNote(outcome, configFile);
}
