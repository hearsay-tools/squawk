/** The project's `worktreeTeardown` commands (spec `.ai/specs/2026-10-07-worktree-setup.md`): they stop
 * what a task's worktree started for itself, such as a test server or a file watcher, before removal
 * stops its scope (hearsay-tools/squawk#914, hearsay-tools/squawk#1926, E4 Decision 3). The app knows
 * no tool here: a holder the commands leave is named in the refusal and never signalled. */
import { lstat, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import type { SpawnScope } from '../core/spawn-scope.ts';
import { ownedCleanupProtection } from '../git-worktree.ts';
import { projectPaths, runDataDir } from '../project-paths.ts';
import { resolveWorktreeSetup, runWorktreeSetup, worktreeSetupEnv, worktreeSetupRecordError } from '../worktree-setup.ts';
import { checkedGit, gitCommonDir, worktreeEntries } from './workspace-git.ts';
import { ownedWorktreePresent } from './workspace-removal.ts';

const SAFE_LEGACY_RUN_ID = /^[A-Za-z0-9._-]+$/;

/** Whether `workspace` is still the worktree destroy owns, and its path is its own real path. */
async function proven(root: string, workspace: OwnedWorkerWorkspace): Promise<boolean> {
  return await ownedWorktreePresent(root, workspace) && await realpath(workspace.path).catch(() => undefined) === workspace.path;
}

/**
 * Bounded legacy ownership proof for a pre-E4 plain task worktree (E4 Decision 2):
 * - `realpath(worktreePath) === worktreePath` with no symlinked prefix below `realpath(repoRoot)`
 * - `worktreePath === <runDataDir(projectPaths(root).write, runId)>/worktrees/<runId>`
 *   (handling both `.ai/cezar/` kept tasks in a moved project and `<writeDataDir>/worktrees/<runId>`)
 * - never `repoRoot` or a data directory itself
 * - linked Git worktree root belonging to `repoRoot`'s common dir and registered in `git worktree list`
 * - unclaimed in `ownedCleanupProtection` (no receipt, no admin marker, no uncertain evidence)
 */
export async function legacyWorktreePresent(repoRoot: string, runId: string, worktreePath: string): Promise<boolean> {
  if (!SAFE_LEGACY_RUN_ID.test(runId) || runId === '.' || runId === '..') return false;
  try {
    const root = await realpath(repoRoot);
    if (await realpath(worktreePath) !== worktreePath) return false;
    const writeDir = projectPaths(root).write;
    const expectedDataDir = runDataDir(writeDir, runId);
    const expectedPath = join(expectedDataDir, 'worktrees', runId);
    if (worktreePath !== expectedPath || worktreePath === root || worktreePath === expectedDataDir || worktreePath === writeDir) {
      return false;
    }
    let prefix = dirname(worktreePath);
    while (prefix !== root) {
      if (await realpath(prefix) !== prefix) return false;
      const next = dirname(prefix);
      if (next === prefix) return false;
      prefix = next;
    }
    const rootCommon = await gitCommonDir(root);
    if (await gitCommonDir(worktreePath) !== rootCommon) return false;
    const top = await realpath(await checkedGit(worktreePath, ['rev-parse', '--show-toplevel']));
    if (top !== worktreePath) return false;
    const listed = await checkedGit(root, ['worktree', 'list', '--porcelain', '-z']);
    if (!worktreeEntries(listed).includes(`worktree ${worktreePath}`)) return false;
    const gitDir = await realpath(await checkedGit(worktreePath, ['rev-parse', '--absolute-git-dir']));
    if (gitDir === rootCommon) return false;
    const markerExists = await lstat(join(gitDir, 'cezar-owned-resource')).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
    if (markerExists) return false;
    const protection = await ownedCleanupProtection(root);
    if (protection.uncertain || protection.paths.has(worktreePath)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Runs `raw`, the project's `worktreeTeardown` value, in a worktree whose ownership `prove`
 *  verifies before each command. `scope` is the task's, taken for teardown. Stops at the first failure; returns undefined when nothing failed
 *  or when the worktree is not present/proven on the first command. */
export async function runVerifiedWorktreeTeardown(
  root: string,
  raw: unknown,
  target: { runId: string; path: string; prove: () => Promise<boolean>; scope?: SpawnScope | undefined },
): Promise<string | undefined> {
  const plan = resolveWorktreeSetup(raw);
  if (plan.kind === 'none') return undefined;
  if (plan.kind === 'invalid') return `invalid config: ${plan.issue}`;
  const env = worktreeSetupEnv({ projectRoot: root, runId: target.runId, tmpEnv: {} });
  for (const [index, command] of plan.commands.entries()) {
    if (!await target.prove()) return index === 0 ? undefined : `the worktree's ownership is no longer proven before \`${command.slice(0, 120)}\``;
    const outcome = await runWorktreeSetup({ plan: { ...plan, commands: [command] }, cwd: target.path, env,
      setInterrupt: () => {}, isCancelled: () => false, onCommandResult: () => {}, scope: target.scope, purpose: 'worktree-teardown' });
    const error = worktreeSetupRecordError(outcome);
    if (error) return error;
  }
  return undefined;
}

/** Runs `raw`, the project's `worktreeTeardown` value, in a receipted owned worktree, proving
 *  receipt and marker ownership at the worktree's own real path before each command. */
export async function runWorktreeTeardown(root: string, raw: unknown, workspace: OwnedWorkerWorkspace, scope?: SpawnScope): Promise<string | undefined> {
  return runVerifiedWorktreeTeardown(root, raw, {
    runId: workspace.ownerRunId,
    path: workspace.path,
    prove: () => proven(root, workspace),
    scope,
  });
}

/** Runs `raw`, the project's `worktreeTeardown` value, in a pre-E4 legacy plain task worktree
 *  after proving bounded legacy ownership before each command (E4 Decision 2). */
export async function runLegacyWorktreeTeardown(root: string, raw: unknown, runId: string, worktreePath: string, scope?: SpawnScope): Promise<string | undefined> {
  return runVerifiedWorktreeTeardown(root, raw, {
    runId,
    path: worktreePath,
    prove: () => legacyWorktreePresent(root, runId, worktreePath),
    scope,
  });
}
