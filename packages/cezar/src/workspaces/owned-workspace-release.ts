import type { WorkerDestroyResult, OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { releaseBeforeRemoval } from '../runs/removal-slots.ts';
import { removeOwnedWorkspace, type RemovalOptions } from './workspace-removal.ts';

/** A destroyed owned workspace's checkout: the same rule as `releaseThenRemoveWorktree` (`git-worktree-release.ts`),
 * through the verified removal. The release is for `workspace.ownerRunId` only. */
export async function releaseThenRemoveOwnedWorkspace(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  assertCurrent?: () => void,
  assertUnheld?: () => void,
  options: RemovalOptions = {},
): Promise<WorkerDestroyResult> {
  return removeOwnedWorkspace(repoRoot, workspace, assertCurrent, async () => {
    await releaseBeforeRemoval(workspace.ownerRunId);
  }, assertUnheld, options);
}
