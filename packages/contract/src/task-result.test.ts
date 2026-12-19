// real-clock: static ISO timestamps validate schema formatting without reading system time.
import { describe, expect, it } from 'vitest';
import type { WorkerCollectedResult } from './delegation.ts';
import { RUN_STATUS } from './test-factories.testkit.ts';
import {
  storedTaskResultFileSchema,
  storedTaskResultSchema,
  taskResultFileSchema,
  taskResultParamsSchema,
  taskResultQuerySchema,
  taskResultReferenceSchema,
  taskResultSchema,
  toPublicTaskResult,
  workerAcknowledgementSchema,
  workerResultToStoredTaskResult,
  type StoredTaskResult,
} from './task-result.ts';

const SHA = 'a'.repeat(40);
const NOW = '2026-12-01T12:00:00.000Z';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function makeStoredResult(overrides: Partial<StoredTaskResult> = {}): StoredTaskResult {
  const taskId = uuid(1);
  const snapshotId = uuid(2);
  return {
    taskId,
    revision: 0,
    observedAt: NOW,
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    settled: true,
    partial: false,
    runner: 'codex',
    model: 'gpt-5',
    baselineSha: SHA,
    workspace: {
      kind: 'owned',
      state: 'available',
      path: `/tmp/repo/.ai/squawk/worktrees/${taskId}`,
      resourceId: uuid(4),
      branch: `cez/${taskId.slice(0, 8)}`,
      baselineSha: SHA,
    },
    summary: {
      state: 'available',
      text: 'Implemented task result storage.',
      source: 'assistant',
      seq: 5,
      truncated: false,
      totalLines: 1,
    },
    head: { state: 'available', sha: SHA },
    diff: {
      state: 'available',
      snapshotId,
      path: `/tmp/repo/.ai/squawk/runs/${taskId}-results/${snapshotId}.json`,
      truncated: false,
      bytes: 16,
    },
    artifacts: {
      state: 'available',
      items: [{
        state: 'available',
        id: `published:${uuid(3)}`,
        kind: 'published',
        name: 'report.md',
        size: 128,
        path: `/tmp/repo/.ai/squawk/runs/${taskId}-artifacts/a/content`,
      }],
      truncated: false,
    },
    ...overrides,
  };
}

describe('task-result contract schemas', () => {
  it('validates taskResultReferenceSchema and workerAcknowledgementSchema', () => {
    const ref = {
      revision: 1,
      snapshotId: uuid(10),
      observedAt: NOW,
      lastExecutionOutcome: 'completed' as const,
      previous: { revision: 0, observedAt: '2026-12-01T11:00:00.000Z', lastExecutionOutcome: 'review-ready' as const },
    };
    expect(taskResultReferenceSchema.parse(ref)).toEqual(ref);

    const ack = { workerId: uuid(11), revision: 2, status: RUN_STATUS.review, observedAt: NOW };
    expect(workerAcknowledgementSchema.parse(ack)).toEqual(ack);
    expect(workerAcknowledgementSchema.safeParse({ ...ack, extra: true }).success).toBe(false);
  });

  it('keeps public TaskResult free of host filesystem paths (D3)', () => {
    const stored = makeStoredResult();
    expect(storedTaskResultSchema.parse(stored)).toEqual(stored);
    expect(storedTaskResultFileSchema.parse({ result: stored, diffSnapshot: 'diff --git a/x b/x' })).toBeDefined();
    expect(taskResultFileSchema.parse({ result: stored, diffSnapshot: 'diff --git a/x b/x' })).toBeDefined();

    const publicResult = toPublicTaskResult(stored, { source: 'stored', diffSnapshot: 'diff --git a/x b/x', includeDiff: true, maxChars: 8 });
    expect(taskResultSchema.parse(publicResult)).toEqual(publicResult);
    expect('path' in publicResult.workspace).toBe(false);
    expect('resourceId' in publicResult.workspace).toBe(false);
    expect(publicResult.diff.state === 'available' && 'path' in publicResult.diff).toBe(false);
    expect(publicResult.diff).toEqual({
      state: 'available',
      truncated: false,
      bytes: 16,
      patch: 'diff --g',
      patchTruncated: true,
    });
    expect(publicResult.artifacts.state === 'available' && 'path' in publicResult.artifacts.items[0]!).toBe(false);

    // Public wire schema strictly rejects host paths and internal workspace resourceId.
    expect(taskResultSchema.safeParse({
      ...publicResult,
      workspace: { ...publicResult.workspace, path: '/host/path' },
    }).success).toBe(false);
    expect(taskResultSchema.safeParse({
      ...publicResult,
      workspace: { ...publicResult.workspace, resourceId: uuid(4) },
    }).success).toBe(false);
  });

  it('projects WorkerCollectedResult snapshots into StoredTaskResult and public TaskResult', () => {
    const workerId = uuid(20);
    const parentRunId = uuid(21);
    const snapshotId = uuid(22);
    const worker: WorkerCollectedResult = {
      workerId,
      parentRunId,
      revision: 1,
      observedAt: NOW,
      status: RUN_STATUS.review,
      outcome: 'review-ready',
      lastExecutionOutcome: 'review-ready',
      partial: false,
      settled: true,
      backend: 'claude',
      model: 'claude-sonnet',
      baselineSha: SHA,
      workspace: {
        ownerRunId: workerId,
        resourceId: uuid(23),
        kind: 'owned-isolated',
        path: `/tmp/worktrees/${workerId}`,
        branch: 'cez/worker',
        baselineSha: SHA,
        state: 'available',
      },
      cleanup: 'retained',
      summary: {
        state: 'available',
        text: 'Done',
        source: 'assistant',
        seq: 3,
        truncated: false,
        fullCommand: `cez worker summary ${workerId}`,
      },
      head: { state: 'available', sha: SHA },
      diff: { state: 'available', snapshotId, path: `/tmp/runs/${workerId}-results/${snapshotId}.json`, truncated: false },
      artifacts: {
        state: 'available',
        items: [
          { state: 'available', id: `published:${uuid(24)}`, path: '/tmp/published' },
          { state: 'available', id: 'shot.png', path: '/tmp/shot.png' },
        ],
        truncated: false,
      },
    };
    expect(taskResultFileSchema.parse({ result: worker, diffSnapshot: '+line\n' })).toBeDefined();

    const stored = workerResultToStoredTaskResult(worker, '+line\n');
    expect(storedTaskResultSchema.parse(stored)).toEqual(stored);
    expect(stored.workspace).toMatchObject({ kind: 'owned', path: `/tmp/worktrees/${workerId}`, resourceId: uuid(23), branch: 'cez/worker' });
    expect(stored.artifacts.state === 'available' && stored.artifacts.items.map(i => i.kind)).toEqual(['published', 'attachment']);

    // Shared worker workspace also retains resourceId and hostRunId.
    const sharedWorker: WorkerCollectedResult = {
      ...worker,
      workspace: {
        ownerRunId: workerId,
        resourceId: uuid(25),
        kind: 'shared',
        path: `/tmp/worktrees/${parentRunId}`,
        hostRunId: parentRunId,
        baselineSha: SHA,
        state: 'available',
      },
    };
    const sharedStored = workerResultToStoredTaskResult(sharedWorker);
    expect(storedTaskResultSchema.parse(sharedStored)).toEqual(sharedStored);
    expect(sharedStored.workspace).toEqual({
      kind: 'shared',
      state: 'available',
      path: `/tmp/worktrees/${parentRunId}`,
      resourceId: uuid(25),
      baselineSha: SHA,
      hostRunId: parentRunId,
    });
    expect('resourceId' in toPublicTaskResult(sharedStored, { source: 'stored' }).workspace).toBe(false);

    const pub = toPublicTaskResult(stored, { source: 'stored', diffSnapshot: '+line\n' });
    expect(taskResultSchema.parse(pub)).toEqual(pub);
    expect(pub.summary.state === 'available' && pub.summary.totalLines).toBe(1);
    expect(pub.diff).toEqual({ state: 'available', truncated: false, bytes: 6 });
    expect(pub.parentRunId).toBe(parentRunId);
    expect(pub.cleanup).toBe('retained');
  });

  it('rejects path-traversal task ids', () => {
    const stored = makeStoredResult({ taskId: '../escape' });
    expect(storedTaskResultSchema.safeParse(stored).success).toBe(false);
    expect(storedTaskResultSchema.safeParse(makeStoredResult({ taskId: 'legacy-run-1' })).success).toBe(true);
  });

  it('validates taskResultParamsSchema and taskResultQuerySchema', () => {
    expect(taskResultParamsSchema.parse({ id: uuid(1) })).toEqual({ id: uuid(1) });
    expect(taskResultParamsSchema.parse({ id: 'legacy_run-1', projectId: 'proj' })).toEqual({ id: 'legacy_run-1' });
    expect(taskResultParamsSchema.safeParse({ id: 'a..b' }).success).toBe(false);
    expect(taskResultParamsSchema.safeParse({ id: '.hidden' }).success).toBe(false);

    expect(taskResultQuerySchema.parse({})).toEqual({});
    expect(taskResultQuerySchema.parse({ includeDiff: '1', maxChars: '32000' })).toEqual({ includeDiff: '1', maxChars: 32_000 });
    expect(taskResultQuerySchema.parse({ includeDiff: '1', maxChars: '1' })).toEqual({ includeDiff: '1', maxChars: 1 });
    expect(taskResultQuerySchema.parse({ includeDiff: '1', maxChars: '200000' })).toEqual({ includeDiff: '1', maxChars: 200_000 });

    for (const invalid of [
      { includeDiff: '0' },
      { includeDiff: 'true' },
      { maxChars: '0' },
      { maxChars: '-1' },
      { maxChars: '200001' },
      { maxChars: '1.5' },
      { maxChars: '1e3' },
      { maxChars: '' },
      { extra: '1' },
    ]) {
      expect(taskResultQuerySchema.safeParse(invalid).success, JSON.stringify(invalid)).toBe(false);
    }
  });
});
