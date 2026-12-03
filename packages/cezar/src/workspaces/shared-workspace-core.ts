/** Core shared-workspace operations: planning, verification, and HEAD read for a task that works
 *  in its host run's directory. Nothing here creates, changes, or removes that directory. */
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { delegationStateSchema, sharedWorkspaceSchema } from '@open-mercato/cezar-contract/delegation';
import type { SharedWorkerWorkspace } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../runs/store.ts';
import { checkedGit, gitCommonDir } from './workspace-git.ts';

export const SHARED_NO_DIFF = 'a shared workspace has no diff of its own: the worker works in its parent\'s worktree; read the result\'s `changes`';

/** No resource side effects: the record names the host's directory as it is now. */
export async function planSharedWorkspace(request: { workerId: string; hostRunId: string; hostDirectory: string; baselineSha: string }): Promise<SharedWorkerWorkspace> {
  return sharedWorkspaceSchema.parse({
    ownerRunId: request.workerId, resourceId: randomUUID(), kind: 'shared',
    path: await realpath(request.hostDirectory), hostRunId: request.hostRunId, baselineSha: request.baselineSha,
  });
}

function sharedWorkspace(run: RunRecord): SharedWorkerWorkspace {
  const delegation = delegationStateSchema.parse(run.delegation);
  if (delegation.role !== 'worker' || delegation.workspace.ownerRunId !== run.id) throw new Error('Missing worker ownership');
  return sharedWorkspaceSchema.parse(delegation.workspace);
}

/** The recorded directory still exists and is a worktree of this repository. Never creates it. */
export async function verifySharedWorkspace(repoRoot: string, run: RunRecord): Promise<SharedWorkerWorkspace> {
  const workspace = sharedWorkspace(run);
  const gone = () => new Error(`the shared directory ${workspace.path} is gone or is no longer a directory`);
  if (await realpath(workspace.path).catch(() => { throw gone(); }) !== workspace.path) throw new Error(`the shared directory ${workspace.path} is redirected`);
  if (!(await stat(workspace.path).catch(() => { throw gone(); })).isDirectory()) throw gone();
  const foreign = () => new Error(`the shared directory ${workspace.path} is no longer a worktree of this repository`);
  const [common, own, top] = await Promise.all([gitCommonDir(repoRoot), gitCommonDir(workspace.path),
    checkedGit(workspace.path, ['rev-parse', '--show-toplevel']).then(realpath)]).catch(() => { throw foreign(); });
  if (common !== own || top !== workspace.path) throw foreign();
  return workspace;
}

export async function readSharedHead(repoRoot: string, run: RunRecord): Promise<string> {
  const workspace = await verifySharedWorkspace(repoRoot, run);
  return checkedGit(workspace.path, ['rev-parse', '--verify', 'HEAD^{commit}']);
}
