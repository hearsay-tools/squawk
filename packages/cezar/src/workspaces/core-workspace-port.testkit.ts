import type { WorkerWorkspacePort } from '../workflows/run/worker-workspace-port.ts';
import { verifySharedWorkspace } from './shared-workspace-core.ts';
import { ensureOwnedWorkspace, verifyOwnedWorkspace } from './workspace.ts';
import { clearWorkspaceEnds, recordWorkspaceEnd, recordWorkspaceStart } from './workspace-state.ts';

/**
 * Core-only `WorkerWorkspacePort` for test fixtures that exercise `RunManager` on owned or shared
 * workspaces without importing the bundled `features/workers/` folder (and therefore without context
 * attachment staging, which belongs to `features/workers/context.ts`).
 */
export const coreWorkerWorkspacePort: WorkerWorkspacePort = {
  async openForLaunch({ repoRoot, dataDir, run, firstLaunch }) {
    if (run.delegation?.role !== 'worker') throw new Error('Missing worker ownership');
    if (run.delegation.workspace.kind === 'shared') {
      if (run.delegation.destroy) throw new Error('Worker destruction has begun');
      const workspace = await verifySharedWorkspace(repoRoot, run);
      if (firstLaunch) await recordWorkspaceStart(dataDir, run.id, workspace.path).catch(() => undefined);
      await clearWorkspaceEnds(dataDir, run.id);
      return { path: workspace.path, baseBranch: workspace.baselineSha };
    }
    const workspace = await ensureOwnedWorkspace(repoRoot, run);
    return { path: workspace.path, branch: workspace.branch, baseBranch: workspace.baselineSha };
  },
  async openForContinue({ repoRoot, dataDir, run }) {
    if (run.delegation?.role !== 'worker') throw new Error('Missing worker ownership');
    if (run.delegation.workspace.kind === 'shared') {
      const workspace = await verifySharedWorkspace(repoRoot, run);
      await clearWorkspaceEnds(dataDir, run.id);
      return workspace.path;
    }
    return (await verifyOwnedWorkspace(repoRoot, run)).path;
  },
  async settle({ dataDir, run, generation }) {
    if (run.delegation?.role !== 'worker' || run.delegation.workspace.kind !== 'shared') return;
    await recordWorkspaceEnd(dataDir, run.id, run.delegation.workspace.path, generation).catch(() => undefined);
  },
};
