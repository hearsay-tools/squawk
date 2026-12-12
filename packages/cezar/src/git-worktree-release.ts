import { removeWorktree, type RemoveWorktreeOptions } from './git-worktree.ts';
import { releaseBeforeRemoval } from './runs/removal-slots.ts';

/**
 * The one way a run's worktree is removed (#781, spec 2026-10-02-live-preview-v1 "Exit
 * triggers"): every registered removal release (`runs/removal-slots.ts`) runs once the removal is
 * going ahead and before git removes the checkout, so a feature's process never keeps running from
 * a directory that is gone. A removal that declines (a dirty tree under `onlyClean`, an owned or
 * protected path) releases nothing. A destroyed owned worker follows the same rule through
 * `releaseThenRemoveOwnedWorkspace` (`workspaces/owned-workspace-release.ts`).
 * `git-worktree-release.test.ts` scans the sources so no site calls `removeWorktree` or
 * `removeOwnedWorkspace` directly, and git's `worktree remove` runs only inside those two. A failed
 * release never blocks the removal.
 */
export async function releaseThenRemoveWorktree(
  runId: string,
  repoRoot: string,
  worktreePath: string,
  branch?: string,
  opts?: RemoveWorktreeOptions,
): Promise<void> {
  await removeWorktree(repoRoot, worktreePath, branch, {
    ...opts,
    beforeRemove: async () => {
      await releaseBeforeRemoval(runId);
      await opts?.beforeRemove?.();
    },
  });
}
