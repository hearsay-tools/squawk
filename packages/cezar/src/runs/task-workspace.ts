import type {
  OwnedTaskWorkspace,
  SharedTaskWorkspace,
  WorkerWorkspace,
} from '@open-mercato/cezar-contract';
import type { RunRecord } from './run-decode.ts';

const COMMIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Minimal run fields required to resolve a task's workspace kind and metadata. */
export type TaskWorkspaceInput = Pick<
  RunRecord,
  'status' | 'workspace' | 'delegation' | 'worktree' | 'worktreePath' | 'branch' | 'baseBranch' | 'worktreeReclaimedAt'
>;

export type ResolvedOwnedTaskWorkspace = {
  readonly kind: 'owned';
  readonly resourceId?: string | undefined;
  readonly path?: string | undefined;
  readonly branch?: string | undefined;
  readonly baselineSha?: string | undefined;
  /** How this workspace was resolved: explicit `run.workspace`, mirrored worker `delegation.workspace`,
   *  pre-E4 worktree columns (`legacy`), unmaterialized queued plain task (`pending`), or a
   *  started/terminal pre-E4 plain task with no live worktree (`removed`). */
  readonly origin: 'record' | 'delegation' | 'legacy' | 'pending' | 'removed';
};

export type ResolvedSharedTaskWorkspace = {
  readonly kind: 'shared';
  readonly resourceId: string;
  readonly path: string;
  readonly hostRunId: string;
  readonly baselineSha: string;
  readonly origin: 'record' | 'delegation';
};

export type ResolvedProjectTaskWorkspace = {
  readonly kind: 'project';
  readonly path?: string | undefined;
  readonly baselineSha?: string | undefined;
  readonly origin: 'record' | 'legacy';
};

export type ResolvedTaskWorkspace =
  | ResolvedOwnedTaskWorkspace
  | ResolvedSharedTaskWorkspace
  | ResolvedProjectTaskWorkspace;

function commitShaOf(ref: string | undefined): string | undefined {
  return ref && COMMIT_SHA_RE.test(ref) ? ref : undefined;
}

/** Mirror a worker's strict `delegation.workspace` into the top-level `TaskWorkspace` shape. */
export function taskWorkspaceFromWorker(workspace: WorkerWorkspace): OwnedTaskWorkspace | SharedTaskWorkspace {
  if (workspace.kind === 'owned-isolated') {
    return {
      kind: 'owned',
      resourceId: workspace.resourceId,
      path: workspace.path,
      branch: workspace.branch,
      baselineSha: workspace.baselineSha,
    };
  }
  return {
    kind: 'shared',
    resourceId: workspace.resourceId,
    path: workspace.path,
    hostRunId: workspace.hostRunId,
    baselineSha: workspace.baselineSha,
  };
}

/**
 * Resolve the effective workspace of any run — explicit `run.workspace` when present, or derived
 * from saved legacy/delegation fields per E4 Decision 1 ("Saved runs without `workspace`").
 *
 * Invariant: started or terminal plain tasks with `worktree`, `worktreePath`, `branch`, and
 * `worktreeReclaimedAt` all absent derive `owned` (`origin: 'removed'`), never `project`, so a
 * removed pre-E4 worktree is never routed to `repoRoot`.
 */
export function taskWorkspaceOf(run: TaskWorkspaceInput): ResolvedTaskWorkspace {
  if (run.workspace) return { ...run.workspace, origin: 'record' };
  if (run.delegation?.role === 'worker') {
    return { ...taskWorkspaceFromWorker(run.delegation.workspace), origin: 'delegation' };
  }
  const baselineSha = commitShaOf(run.baseBranch);
  if (run.worktree === false) {
    return { kind: 'project', ...(baselineSha ? { baselineSha } : {}), origin: 'legacy' };
  }
  if (run.worktreePath || run.branch || run.worktreeReclaimedAt) {
    return {
      kind: 'owned',
      ...(run.worktreePath ? { path: run.worktreePath } : {}),
      ...(run.branch ? { branch: run.branch } : {}),
      ...(baselineSha ? { baselineSha } : {}),
      origin: 'legacy',
    };
  }
  if (run.status === 'queued') {
    return { kind: 'owned', ...(baselineSha ? { baselineSha } : {}), origin: 'pending' };
  }
  return { kind: 'owned', ...(baselineSha ? { baselineSha } : {}), origin: 'removed' };
}

/** True only when the run intentionally uses `repoRoot` (`worktree === false` or `workspace.kind === 'project'`). */
export function isProjectWorkspace(run: TaskWorkspaceInput): boolean {
  return taskWorkspaceOf(run).kind === 'project';
}
