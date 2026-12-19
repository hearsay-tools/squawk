// real-clock: pure unit tests over static ISO timestamps and value transforms.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { StoredTaskResult, WorkerWorkspace } from '@open-mercato/cezar-contract';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { sameStoredTaskResult } from './task-result-snapshot-io.ts';
import {
  storedWorkspaceMatchesWorker,
  withArtifactsState,
  withCleanupOutcome,
  withWorktreeDeleted,
} from './task-result-transforms.ts';

const SHA = 'a'.repeat(40);
const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T10:05:00.000Z';
const T0 = '2026-12-01T09:55:00.000Z';

function makeResult(overrides: Partial<StoredTaskResult> = {}): StoredTaskResult {
  const taskId = randomUUID();
  const resourceId = randomUUID();
  return {
    taskId,
    parentRunId: randomUUID(),
    revision: 0,
    observedAt: T1,
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    settled: true,
    partial: false,
    baselineSha: SHA,
    workspace: {
      kind: 'owned',
      state: 'available',
      path: `/tmp/worktrees/${taskId}`,
      resourceId,
      branch: `cez/${taskId.slice(0, 8)}`,
      baselineSha: SHA,
    },
    cleanup: 'retained',
    summary: { state: 'available', text: 'Done.', source: 'assistant', seq: 1, truncated: false, totalLines: 1 },
    head: { state: 'available', sha: SHA },
    diff: { state: 'available', snapshotId: randomUUID(), path: '/tmp/old.json', truncated: false, bytes: 10 },
    artifacts: {
      state: 'available',
      truncated: false,
      items: [
        { state: 'available', id: `published:${randomUUID()}`, kind: 'published', name: 'report.md', size: 42, path: '/tmp/report.md' },
        { state: 'available', id: 'shot.png', kind: 'attachment', path: '/tmp/shot.png' },
      ],
    },
    ...overrides,
  };
}

describe('sameStoredTaskResult', () => {
  it('ignores observedAt, diff.{snapshotId, path, bytes}, and optional cleanup when ignoreCleanup is true', () => {
    const a = makeResult();
    const b: StoredTaskResult = {
      ...a,
      observedAt: T2,
      diff: { state: 'available', snapshotId: randomUUID(), truncated: false, bytes: 999 },
    };
    expect(sameStoredTaskResult(a, b)).toBe(true);

    const cleaning: StoredTaskResult = { ...b, cleanup: 'cleaning' };
    expect(sameStoredTaskResult(a, cleaning)).toBe(false);
    expect(sameStoredTaskResult(a, cleaning, { ignoreCleanup: true })).toBe(true);

    const differentTruncated: StoredTaskResult = {
      ...b,
      diff: { state: 'available', snapshotId: randomUUID(), truncated: true, bytes: 10 },
    };
    expect(sameStoredTaskResult(a, differentTruncated)).toBe(false);
  });
});

describe('task-result-transforms', () => {
  it('withWorktreeDeleted preserves historical sha and keeps observedAt monotonic', () => {
    const base = makeResult();
    const updated = withWorktreeDeleted(base, T0);
    expect(updated.observedAt).toBe(T1);
    expect(updated.workspace.state).toBe('deleted');
    expect(updated.head).toEqual({ state: 'deleted', reason: 'missing', sha: SHA });

    const forward = withWorktreeDeleted(base, T2);
    expect(forward.observedAt).toBe(T2);
  });

  it('withCleanupOutcome sets destroyed outcome on complete and marks worktree deleted only when workspaceRemoved', () => {
    const base = makeResult();
    const incomplete = withCleanupOutcome(base, { cleanup: 'incomplete', workspaceRemoved: false, observedAt: T2 });
    expect(incomplete.cleanup).toBe('incomplete');
    expect(incomplete.outcome).toBe('review-ready');
    expect(incomplete.workspace.state).toBe('available');
    expect(incomplete.head.state).toBe('available');

    const complete = withCleanupOutcome(base, { cleanup: 'complete', workspaceRemoved: true, observedAt: T2 });
    expect(complete.cleanup).toBe('complete');
    expect(complete.outcome).toBe('destroyed');
    expect(complete.workspace.state).toBe('deleted');
    expect(complete.head).toEqual({ state: 'deleted', reason: 'missing', sha: SHA });
  });

  it('withArtifactsState preserves id, kind, name, size, and path on every item', () => {
    const base = makeResult();
    const inProgress = withArtifactsState(
      base,
      { state: 'unavailable', reason: 'unreadable', detail: 'History deletion is in progress' },
      T2,
    );
    expect(inProgress.observedAt).toBe(T2);
    expect(inProgress.artifacts).toEqual({
      state: 'available',
      truncated: false,
      items: [
        {
          state: 'unavailable',
          reason: 'unreadable',
          detail: 'History deletion is in progress',
          id: base.artifacts.state === 'available' ? base.artifacts.items[0]!.id : '',
          kind: 'published',
          name: 'report.md',
          size: 42,
          path: '/tmp/report.md',
        },
        {
          state: 'unavailable',
          reason: 'unreadable',
          detail: 'History deletion is in progress',
          id: 'shot.png',
          kind: 'attachment',
          path: '/tmp/shot.png',
        },
      ],
    });

    const deleted = withArtifactsState(inProgress, { state: 'deleted', reason: 'missing' }, T0);
    expect(deleted.observedAt).toBe(T2);
    expect(deleted.artifacts.state === 'available' && deleted.artifacts.items[0]).toMatchObject({
      state: 'deleted',
      reason: 'missing',
      kind: 'published',
      name: 'report.md',
      size: 42,
      path: '/tmp/report.md',
    });
  });

  it('storedWorkspaceMatchesWorker checks owned-isolated and shared workspaces structurally', () => {
    const ownedResult = makeResult();
    const ownedWorkspace: WorkerWorkspace = {
      ownerRunId: ownedResult.taskId,
      resourceId: ownedResult.workspace.resourceId!,
      kind: 'owned-isolated',
      path: ownedResult.workspace.path!,
      branch: ownedResult.workspace.branch!,
      baselineSha: SHA,
    };
    expect(storedWorkspaceMatchesWorker(ownedResult, ownedWorkspace)).toBe(true);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...ownedWorkspace, ownerRunId: randomUUID() })).toBe(false);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...ownedWorkspace, resourceId: randomUUID() })).toBe(false);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...ownedWorkspace, path: '/tmp/other' })).toBe(false);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...ownedWorkspace, branch: 'cez/other' })).toBe(false);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...ownedWorkspace, baselineSha: 'b'.repeat(40) })).toBe(false);
    expect(storedWorkspaceMatchesWorker(
      { ...ownedResult, workspace: { ...ownedResult.workspace, hostRunId: randomUUID() } },
      ownedWorkspace,
    )).toBe(false);

    const hostRunId = randomUUID();
    const sharedResourceId = randomUUID();
    const sharedResult = makeResult({
      workspace: {
        kind: 'shared',
        state: 'available',
        path: '/tmp/host',
        resourceId: sharedResourceId,
        hostRunId,
        baselineSha: SHA,
      },
    });
    const sharedWorkspace: WorkerWorkspace = {
      ownerRunId: sharedResult.taskId,
      resourceId: sharedResourceId,
      kind: 'shared',
      path: '/tmp/host',
      hostRunId,
      baselineSha: SHA,
    };
    expect(storedWorkspaceMatchesWorker(sharedResult, sharedWorkspace)).toBe(true);
    expect(storedWorkspaceMatchesWorker(sharedResult, { ...sharedWorkspace, hostRunId: randomUUID() })).toBe(false);
    expect(storedWorkspaceMatchesWorker(ownedResult, { ...sharedWorkspace, ownerRunId: ownedResult.taskId })).toBe(false);
    expect(storedWorkspaceMatchesWorker(
      { ...sharedResult, workspace: { ...sharedResult.workspace, branch: 'cez/unexpected' } },
      sharedWorkspace,
    )).toBe(false);
  });
});
