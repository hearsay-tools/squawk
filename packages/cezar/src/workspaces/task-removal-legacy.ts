/**
 * Pre-E4 legacy worktree proof and removal helpers used by `workspaces/task-removal.ts`.
 */
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { TaskWorkspaceRemovalMode, WorkerDestroyResult } from '@open-mercato/cezar-contract';
import { retainingRef } from '../branch-keepers.ts';
import { branchesInUse, ownedCleanupProtection } from '../git-worktree.ts';
import { withWorktreeMutation } from '../git-worktree-lock.ts';
import { releaseThenRemoveWorktree } from '../git-worktree-release.ts';
import { projectPaths, runDataDir } from '../project-paths.ts';
import { withRemovalRelease } from '../runs/removal-slots.ts';
import { checkedGit, gitCommonDir, workspaceGit, worktreeEntries } from './workspace-git.ts';

export type LegacyRemovalResource = 'process' | 'worktree' | 'branch';

export interface LegacyRemovalTarget {
  readonly kind: 'legacy-owned';
  readonly path?: string | undefined;
  readonly branch?: string | undefined;
}

export interface LegacyRemovalOptions {
  readonly mode: TaskWorkspaceRemovalMode;
  readonly discardWork?: boolean | undefined;
  readonly legacyRemove?: ((repoRoot: string, worktreePath: string) => Promise<void>) | undefined;
}

export interface LegacyRemovalResult {
  readonly runId: string;
  readonly state: 'complete' | 'incomplete';
  readonly remaining: LegacyRemovalResource[];
  readonly deleted?: WorkerDestroyResult['deleted'] | undefined;
  readonly error?: string | undefined;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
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

async function legacyWorktreeRegistrationState(
  repoRoot: string,
  worktreePath: string,
): Promise<'absent' | 'registered' | 'unverifiable'> {
  try {
    const root = realpathSync(repoRoot);
    const listed = await checkedGit(root, ['worktree', 'list', '--porcelain', '-z']);
    const targetReal = canonicalPath(worktreePath);
    const present = worktreeEntries(listed).some(entry =>
      entry.startsWith('worktree ') && canonicalPath(entry.slice('worktree '.length)) === targetReal,
    );
    return present ? 'registered' : 'absent';
  } catch {
    return 'unverifiable';
  }
}

async function isRegisteredLegacyWorktree(
  repoRoot: string,
  worktreePath: string,
  requireCheckoutGitDir = true,
): Promise<boolean> {
  try {
    if (requireCheckoutGitDir) {
      const rootCommon = await gitCommonDir(realpathSync(repoRoot));
      if (await gitCommonDir(worktreePath) !== rootCommon) return false;
    }
    return await legacyWorktreeRegistrationState(repoRoot, worktreePath) === 'registered';
  } catch {
    return false;
  }
}

function isPathAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export async function checkLegacyProtection(
  repoRoot: string,
  runId: string,
  target: LegacyRemovalTarget,
  options: LegacyRemovalOptions,
  removeBranch: boolean,
  resources: Array<'worktree' | 'branch'>,
): Promise<LegacyRemovalResult | undefined> {
  const protection = await ownedCleanupProtection(repoRoot);
  if (protection.uncertain) {
    return { runId, state: 'incomplete', remaining: resources, error: 'Owned workspace receipt evidence is unreadable or tampered' };
  }
  const pathAbsent = !target.path || isPathAbsent(target.path);
  if (!pathAbsent && target.path && !isManagedLegacyWorktreePath(repoRoot, runId, target.path)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Worktree path ${target.path} is outside the managed worktrees directory` };
  }
  const allowBrokenDiscard = options.mode === 'reclaim' && options.discardWork === true;
  if (!pathAbsent && target.path && !await isRegisteredLegacyWorktree(repoRoot, target.path, !allowBrokenDiscard)) {
    return { runId, state: 'incomplete', remaining: resources, error: `Worktree path ${target.path} is not a registered Git worktree of this repository` };
  }
  if (!pathAbsent && target.path && protection.paths.has(target.path)) {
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

export async function legacyBranchWorkBlocker(repoRoot: string, branch: string): Promise<string | undefined> {
  const sha = await branchRefSha(repoRoot, branch);
  if (!sha) return undefined;
  const witness = await retainingRef(args => workspaceGit(repoRoot, args), sha, new Set([`refs/heads/${branch}`]));
  return witness ? undefined : `Branch ${branch} has unlanded commits not kept by another branch`;
}

const LEGACY_BRANCH_GIT_TIMEOUT_MS = 30_000;

async function pruneAndDeleteLegacyBranch(
  repoRoot: string,
  branch: string | undefined,
  pruneWorktrees: boolean,
  assertCurrent?: () => void,
  requireRetainingRef = false,
): Promise<string | undefined> {
  if (!pruneWorktrees && !branch) return undefined;
  return withWorktreeMutation(repoRoot, async mutationGit => {
    assertCurrent?.();
    const protection = await ownedCleanupProtection(repoRoot);
    if (pruneWorktrees && !protection.uncertain && !protection.pruneProtected) {
      await mutationGit(repoRoot, ['worktree', 'prune'], LEGACY_BRANCH_GIT_TIMEOUT_MS);
    }
    if (!branch) return undefined;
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
    if (requireRetainingRef) {
      const witness = await retainingRef(
        args => mutationGit(repoRoot, args, LEGACY_BRANCH_GIT_TIMEOUT_MS),
        sha,
        new Set([ref]),
      );
      if (!witness) return `branch ${branch} has unlanded commits not kept by another branch`;
      assertCurrent?.();
      const del = await mutationGit(
        repoRoot,
        ['--no-replace-objects', 'update-ref', '--no-deref', '--stdin'],
        LEGACY_BRANCH_GIT_TIMEOUT_MS,
        `verify ${witness.ref} ${witness.sha}\ndelete ${ref} ${sha}\n`,
      );
      return del.ok ? undefined : `branch ${branch} has unlanded commits not kept by another branch`;
    }
    assertCurrent?.();
    const del = await mutationGit(repoRoot, ['--no-replace-objects', 'update-ref', '--no-deref', '-d', ref, sha], LEGACY_BRANCH_GIT_TIMEOUT_MS);
    return del.ok ? undefined : `branch ${branch} could not be deleted`;
  }, { label: { operation: 'branch-delete' } });
}

async function legacyWorktreeRemainingError(
  repoRoot: string,
  worktreePath: string | undefined,
  checkRegistration: boolean,
): Promise<string | undefined> {
  if (!worktreePath) return undefined;
  if (!isPathAbsent(worktreePath)) return 'the worktree directory could not be removed';
  if (!checkRegistration) return undefined;
  const regState = await legacyWorktreeRegistrationState(repoRoot, worktreePath);
  if (regState === 'absent') return undefined;
  return regState === 'registered'
    ? 'the worktree is still registered in Git'
    : 'Git worktree registration state could not be verified';
}

async function verifyLegacyOutcome(
  repoRoot: string,
  runId: string,
  target: LegacyRemovalTarget,
  removeBranch: boolean,
  hadWorktree: boolean,
  hadBranch: boolean,
  checkRegistration: boolean,
  branchError?: string,
): Promise<LegacyRemovalResult> {
  const worktreeError = await legacyWorktreeRemainingError(repoRoot, target.path, checkRegistration);
  const remaining: LegacyRemovalResource[] = [];
  if (worktreeError) remaining.push('worktree');
  const branchStillPresent = removeBranch && target.branch ? Boolean(await branchRefSha(repoRoot, target.branch)) : false;
  if (branchStillPresent) remaining.push('branch');
  const deleted: NonNullable<LegacyRemovalResult['deleted']> = [
    ...(hadWorktree && target.path && !remaining.includes('worktree') ? [{ kind: 'worktree' as const, path: target.path }] : []),
    ...(removeBranch && hadBranch && target.branch && !remaining.includes('branch')
      ? [{ kind: 'branch' as const, ref: `refs/heads/${target.branch}` }]
      : []),
  ];
  if (remaining.length > 0) {
    return {
      runId,
      state: 'incomplete',
      remaining,
      deleted,
      error: worktreeError ?? branchError ?? `branch ${target.branch ?? ''} could not be deleted`,
    };
  }
  return { runId, state: 'complete', remaining: [], deleted };
}

async function removeLegacyWorktreeAndBranch(
  repoRoot: string,
  runId: string,
  target: LegacyRemovalTarget,
  options: LegacyRemovalOptions,
  removeBranch: boolean,
  pathAbsent: boolean,
  assertCurrent?: () => void,
): Promise<string | undefined> {
  const preserveWork = !options.discardWork;
  const branch = removeBranch ? target.branch : undefined;
  if (target.path && !pathAbsent) {
    await releaseThenRemoveWorktree(
      runId,
      repoRoot,
      target.path,
      preserveWork ? undefined : branch,
      {
        ...(options.mode === 'reclaim' ? { reclaimOwnedDirectory: true } : {}),
        ...(preserveWork ? { onlyClean: true } : {}),
        ...(assertCurrent ? { assertCurrent } : {}),
      },
    );
    if (preserveWork && branch && isPathAbsent(target.path)) {
      return pruneAndDeleteLegacyBranch(repoRoot, branch, false, assertCurrent, true);
    }
    return undefined;
  }
  const path = target.path;
  if (!path) return pruneAndDeleteLegacyBranch(repoRoot, branch, false, assertCurrent, preserveWork);
  return withRemovalRelease({ runId, worktreePath: path }, async begin => {
    await begin();
    return pruneAndDeleteLegacyBranch(repoRoot, branch, true, assertCurrent, preserveWork);
  });
}

export async function removeLegacyOwned(
  repoRoot: string,
  runId: string,
  target: LegacyRemovalTarget,
  options: LegacyRemovalOptions,
  removeBranch: boolean,
  assertCurrent?: () => void,
): Promise<LegacyRemovalResult> {
  const resources: Array<'worktree' | 'branch'> = removeBranch ? ['worktree', 'branch'] : ['worktree'];
  const pathAbsent = !target.path || isPathAbsent(target.path);
  const hadWorktree = Boolean(target.path && !pathAbsent);
  const hadBranch = removeBranch && target.branch ? Boolean(await branchRefSha(repoRoot, target.branch)) : false;
  let branchError: string | undefined;
  if (options.legacyRemove && target.path) {
    assertCurrent?.();
    await options.legacyRemove(repoRoot, target.path);
  } else {
    const blocked = await checkLegacyProtection(repoRoot, runId, target, options, removeBranch, resources);
    if (blocked) return blocked;
    if (!options.discardWork && removeBranch && target.branch) {
      const unlanded = await legacyBranchWorkBlocker(repoRoot, target.branch);
      if (unlanded) return { runId, state: 'incomplete', remaining: resources, error: unlanded };
    }
    branchError = await removeLegacyWorktreeAndBranch(repoRoot, runId, target, options, removeBranch, pathAbsent, assertCurrent);
  }
  return verifyLegacyOutcome(
    repoRoot,
    runId,
    target,
    removeBranch,
    hadWorktree,
    hadBranch,
    options.mode === 'reclaim' && !options.legacyRemove,
    branchError,
  );
}
