/**
 * Pure zero-IO transforms and structural checks over `StoredTaskResult`.
 * Imports only types from `@open-mercato/cezar-contract`.
 */
import type { StoredTaskResult, WorkerWorkspace } from '@open-mercato/cezar-contract';

export type ArtifactItemStateUpdate =
  | { state: 'unavailable'; reason: 'no-assistant-output' | 'missing' | 'unreadable' | 'unverified' | 'unsupported'; detail?: string }
  | { state: 'deleted'; reason: 'missing' };

/** Monotonic ISO-8601 timestamp: never moves earlier than `previous`. */
export function monotonicObservedAt(previous: string, candidate?: string): string {
  const next = candidate ?? new Date().toISOString();
  return next >= previous ? next : previous;
}

/** Mark a stored task result's worktree and head as deleted while preserving historical `head.sha`. */
export function withWorktreeDeleted(result: StoredTaskResult, observedAt?: string): StoredTaskResult {
  const sha = 'sha' in result.head ? result.head.sha : undefined;
  return {
    ...result,
    observedAt: monotonicObservedAt(result.observedAt, observedAt),
    workspace: { ...result.workspace, state: 'deleted' },
    head: { state: 'deleted', reason: 'missing', ...(sha ? { sha } : {}) },
  };
}

/** Apply a post-cleanup phase, outcome, and optional worktree removal to a stored task result. */
export function withCleanupOutcome(
  result: StoredTaskResult,
  opts: { cleanup: NonNullable<StoredTaskResult['cleanup']>; workspaceRemoved: boolean; observedAt?: string },
): StoredTaskResult {
  const base = opts.workspaceRemoved
    ? withWorktreeDeleted(result, opts.observedAt)
    : { ...result, observedAt: monotonicObservedAt(result.observedAt, opts.observedAt) };
  return {
    ...base,
    cleanup: opts.cleanup,
    outcome: opts.cleanup === 'complete' ? 'destroyed' : result.lastExecutionOutcome,
  };
}

/** Update every artifact item's state while preserving `id`, `kind`, `name`, `size`, and `path`. */
export function withArtifactsState(
  result: StoredTaskResult,
  state: ArtifactItemStateUpdate,
  observedAt?: string,
): StoredTaskResult {
  const nextObservedAt = monotonicObservedAt(result.observedAt, observedAt);
  if (result.artifacts.state !== 'available') {
    return { ...result, observedAt: nextObservedAt };
  }
  const items = result.artifacts.items.map((item) => {
    const meta = {
      id: item.id,
      kind: item.kind,
      ...(item.name === undefined ? {} : { name: item.name }),
      ...(item.size === undefined ? {} : { size: item.size }),
      ...(item.path === undefined ? {} : { path: item.path }),
    };
    if (state.state === 'deleted') {
      return { state: 'deleted' as const, reason: state.reason, ...meta };
    }
    return {
      state: 'unavailable' as const,
      reason: state.reason,
      ...(state.detail === undefined ? {} : { detail: state.detail }),
      ...meta,
    };
  });
  return {
    ...result,
    observedAt: nextObservedAt,
    artifacts: { ...result.artifacts, items },
  };
}

/**
 * Verify that a `StoredTaskResult`'s workspace descriptor matches a worker's `WorkerWorkspace`
 * structurally: owner ID, mapped workspace kind, `resourceId`, `path`, `baselineSha`, and
 * `branch` or `hostRunId`.
 */
export function storedWorkspaceMatchesWorker(result: StoredTaskResult, workspace: WorkerWorkspace): boolean {
  if (
    result.taskId !== workspace.ownerRunId
    || result.workspace.resourceId !== workspace.resourceId
    || result.workspace.path !== workspace.path
    || result.workspace.baselineSha !== workspace.baselineSha
  ) {
    return false;
  }
  if (workspace.kind === 'owned-isolated') {
    return result.workspace.kind === 'owned'
      && result.workspace.branch === workspace.branch
      && result.workspace.hostRunId === undefined;
  }
  return result.workspace.kind === 'shared'
    && result.workspace.hostRunId === workspace.hostRunId
    && result.workspace.branch === undefined;
}
