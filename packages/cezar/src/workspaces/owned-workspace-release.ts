import type { WorkerDestroyResult, OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { removeOwnedWorkspace, type RemovalOptions } from './workspace-removal.ts';

/** A destroyed owned workspace's checkout: the same rule as `releaseThenRemoveWorktree` (`git-worktree-release.ts`),
 * through the verified removal. */
export async function releaseThenRemoveOwnedWorkspace(
  deps: { previewHost?: { release(runId: string): Promise<void> } | undefined },
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  assertCurrent?: () => void,
  assertUnheld?: () => void,
  options: RemovalOptions = {},
): Promise<WorkerDestroyResult> {
  return removeOwnedWorkspace(repoRoot, workspace, assertCurrent, async () => {
    await deps.previewHost?.release(workspace.ownerRunId).catch(() => undefined);
  }, assertUnheld, options);
}
