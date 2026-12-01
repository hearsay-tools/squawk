import type { WorkerWorkspaceEvidenceAdapter } from '../runs/worker-workspace-evidence-registry.ts';
import { workspaceDirectoryRemoved, workspaceKindOf } from './workspace-kinds.ts';

/**
 * Worker-specific workspace evidence adapter registered at boot (`built-in-run-slots.ts`) so core
 * task result building and reclaim preparation read worker workspaces without importing `delegation/`.
 */
export const workerWorkspaceEvidence: WorkerWorkspaceEvidenceAdapter = {
  workspaceDirectoryRemoved,
  noDiff: (run) => workspaceKindOf(run).noDiff,
  readHead: (repoRoot, run) => workspaceKindOf(run).readHead(repoRoot, run),
  readDiff: (repoRoot, run) => workspaceKindOf(run).readDiff(repoRoot, run),
  changeReport: (dataDir, run, target) => workspaceKindOf(run).changeReport(dataDir, run, target),
};
