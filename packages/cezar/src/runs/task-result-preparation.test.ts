// real-clock: tests drive real git worktrees and static ISO fixtures without wall-clock calendar math.
import '../built-in-run-slots.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { spawnCapacityRefusal } from '../delegation/capacity.ts';
import { parentReadiness } from '../workflows/run/supervisor-readiness.ts';
import { createOwnedWorkspace } from '../workspaces/workspace.ts';
import { createWorktree } from '../git-worktree.ts';
import { reclaimWorktree } from './retention.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { readPublicTaskResult } from './task-result-builder.ts';
import { captureTaskResultBeforeRemoval } from './task-result-preparation.ts';

const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

function initRepo(): { root: string; dataDir: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), 'hsq-task-result-prep-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'gc.auto', '0'], { cwd: root });
  execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: root });
  writeFileSync(join(root, 'base.txt'), 'base\n');
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: root });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dataDir = join(root, '.ai', 'cezar');
  mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, baseSha };
}

describe('taskResultPreparation and worktree reclaim (E2 S2)', { timeout: 30_000 }, () => {
  let root: string;
  let dataDir: string;
  let baseSha: string;
  let store: RunStore;

  beforeEach(() => {
    ({ root, dataDir, baseSha } = initRepo());
    store = RunStore.open(dataDir, { keepLive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('snapshots a non-worker task diff before removing the directory and marks workspace/head deleted', async () => {
    const run = store.createRun({ title: 'plain task', workflow: 'quick-task', task: 'change file', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    writeFileSync(join(wt.path, 'saved.txt'), 'survives reclaim\n');
    execFileSync('git', ['add', 'saved.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'task commit'], { cwd: wt.path });
    const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    store.eventLog.appendEvent(run.id, { type: 'text', text: 'Saved task work.' });
    setRunStatus(store, run.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    const stamp = await reclaimWorktree(root, store, store.getRun(run.id)!, {
      now: () => '2026-12-01T11:00:00.000Z',
    });
    expect(stamp).toBe('2026-12-01T11:00:00.000Z');
    expect(existsSync(wt.path)).toBe(false);

    const stored = store.taskResults.readTaskResult(run.id);
    expect(stored).toBeDefined();
    expect(stored?.diffSnapshot).toContain('saved.txt');
    expect(stored?.diffSnapshot).toContain('+survives reclaim');
    expect(stored?.result).toMatchObject({
      taskId: run.id,
      status: RUN_STATUS.done,
      settled: true,
      partial: false,
      workspace: { kind: 'owned', state: 'deleted', branch: wt.branch },
      head: { state: 'deleted', reason: 'missing', sha: commitSha },
      diff: { state: 'available', truncated: false },
      summary: { state: 'available', text: 'Saved task work.' },
    });

    // Subsequent read-only task result read returns the stored snapshot with source: 'stored'.
    const publicResult = await readPublicTaskResult(root, store, store.getRun(run.id)!, { includeDiff: true });
    expect(publicResult).toMatchObject({
      source: 'stored',
      workspace: { kind: 'owned', state: 'deleted', branch: wt.branch },
      head: { state: 'deleted', reason: 'missing', sha: commitSha },
      diff: { state: 'available', patch: expect.stringContaining('+survives reclaim') },
    });
  });

  it('snapshots an empty diff "" when a clean non-worker worktree matches base', async () => {
    const run = store.createRun({ title: 'clean task', workflow: 'quick-task', task: 'no-op', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    const stamp = await reclaimWorktree(root, store, store.getRun(run.id)!);
    expect(stamp).toEqual(expect.any(String));
    expect(existsSync(wt.path)).toBe(false);

    const stored = store.taskResults.readTaskResult(run.id);
    expect(stored?.diffSnapshot).toBe('');
    expect(stored?.result).toMatchObject({
      workspace: { kind: 'owned', state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', sha: baseSha },
      diff: { state: 'available', truncated: false, bytes: 0 },
    });
  });

  it('keeps the worktree when result capture or commit fails, and proceeds when discardWork is true (owner D5)', async () => {
    // Case A: commit failure keeps the worktree.
    const commitFailRun = store.createRun({ title: 'commit fail', workflow: 'quick-task', task: 'work', steps: [] });
    const commitFailWt = await createWorktree(root, commitFailRun.id, 'main');
    setRunStatus(store, commitFailRun.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: commitFailWt.path,
      branch: commitFailWt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });
    const commitSpy = vi.spyOn(store.taskResults, 'commitTaskResult').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    expect(await reclaimWorktree(root, store, store.getRun(commitFailRun.id)!)).toBeNull();
    expect(existsSync(commitFailWt.path)).toBe(true);
    expect(store.getRun(commitFailRun.id)?.worktreeReclaimedAt).toBeUndefined();
    commitSpy.mockRestore();

    // Case B: capture failure (missing .git) keeps the worktree unless discardWork: true.
    const brokenRun = store.createRun({ title: 'broken wt', workflow: 'quick-task', task: 'work', steps: [] });
    const brokenWt = await createWorktree(root, brokenRun.id, 'main');
    setRunStatus(store, brokenRun.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: brokenWt.path,
      branch: brokenWt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });
    rmSync(join(brokenWt.path, '.git'), { force: true });

    expect(await reclaimWorktree(root, store, store.getRun(brokenRun.id)!)).toBeNull();
    expect(existsSync(brokenWt.path)).toBe(true);
    expect(store.getRun(brokenRun.id)?.worktreeReclaimedAt).toBeUndefined();

    const discardedStamp = await reclaimWorktree(root, store, store.getRun(brokenRun.id)!, { discardWork: true });
    expect(discardedStamp).toEqual(expect.any(String));
    expect(existsSync(brokenWt.path)).toBe(false);
    expect(store.getRun(brokenRun.id)?.worktreeReclaimedAt).toBe(discardedStamp);
  });

  it('snapshots a reclaimed worker without writing workerAcknowledgements or clearing the supervisor done gate', async () => {
    const parent = store.createRun({ title: 'root', workflow: 'quick-task', task: 'coordinate', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:05:00.000Z',
      delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
    });
    const workerId = randomUUID();
    const workspace = await createOwnedWorkspace(root, workerId, baseSha);
    const worker = store.createOwnedRun(
      { title: 'worker', workflow: 'quick-task', task: 'subtask', steps: [] },
      parent.id,
      randomUUID(),
      { role: 'worker', parentRunId: parent.id, permissions: [], workspace },
      'b'.repeat(64),
      spawnCapacityRefusal,
    );
    writeFileSync(join(workspace.path, 'worker-work.txt'), 'worker diff survives\n');
    execFileSync('git', ['add', 'worker-work.txt'], { cwd: workspace.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'worker commit'], { cwd: workspace.path });
    const workerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.path, encoding: 'utf8' }).trim();
    store.eventLog.appendEvent(worker.id, { type: 'text', text: 'Worker finished.' });
    setRunStatus(store, worker.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: workspace.path,
      branch: workspace.branch,
    });
    const gen = store.workerExecutions.commitWorkerExecutionStart(worker.id);
    store.workerExecutions.commitWorkerExecutionComplete(worker.id, gen);

    const stamp = await reclaimWorktree(root, store, store.getRun(worker.id)!);
    expect(stamp).toEqual(expect.any(String));
    expect(existsSync(workspace.path)).toBe(false);

    // Evidence is stored under task-owned results and readable through both workerResults and taskResults.
    const workerResult = store.workerResults.readWorkerResult(parent.id, worker.id);
    expect(workerResult).toMatchObject({
      workerId: worker.id,
      parentRunId: parent.id,
      workspace: { kind: 'owned-isolated', state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', sha: workerHead },
      diff: { state: 'available' },
    });
    expect(store.workerResults.readWorkerResultDiff(parent.id, worker.id)).toContain('worker-work.txt');
    expect(store.taskResults.readTaskResultDiff(worker.id)).toContain('worker-work.txt');

    // Reclaim MUST NOT write workerAcknowledgements or clear parentReadiness.
    const latestParent = store.getRun(parent.id)!;
    expect(latestParent.workerAcknowledgements).toBeUndefined();
    expect(parentReadiness(latestParent, latestParent, [{
      workerId: worker.id,
      run: store.getRun(worker.id),
      terminated: true,
      result: workerResult,
      legacyResult: store.workerResults.readLegacyWorkerResult(parent.id, worker.id),
    }])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);
  });

  it('refuses removal when live Git fails after an earlier refused reclaim left a stale snapshot', async () => {
    const run = store.createRun({ title: 'stale-reclaim', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });
    writeFileSync(join(wt.path, 'dirty.txt'), 'uncommitted v1\n');

    // First reclaim snapshots dirty.txt during phase 6 preparation, then fails at Git removal.
    expect(await reclaimWorktree(root, store, store.getRun(run.id)!, {
      discardWork: true,
      remove: async () => { throw new Error('removal refused'); },
    })).toBeNull();
    expect(existsSync(wt.path)).toBe(true);
    expect(store.taskResults.readTaskResultDiff(run.id)).toContain('uncommitted v1');

    // Newer edit arrives, then live Git breaks: pre-removal capture must fail closed instead of reusing the stale snapshot.
    writeFileSync(join(wt.path, 'dirty.txt'), 'uncommitted v2\n');
    writeFileSync(join(wt.path, '.git'), 'gitdir: /nonexistent/broken\n');
    await expect(captureTaskResultBeforeRemoval(root, store, store.getRun(run.id)!)).rejects.toThrow();
    expect(store.taskResults.readTaskResultDiff(run.id)).toContain('uncommitted v1');
  });
});
