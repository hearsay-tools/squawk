// real-clock: tests drive real git worktrees, SQLite fallback stores and HTTP routes without clock-dependent math.
import '../built-in-run-slots.testkit.ts';
import '../delegation/worker-executions.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { taskResultSchema, type TaskResult } from '@open-mercato/cezar-contract/task-result';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { spawnCapacityRefusal } from '../delegation/capacity.ts';
import { parentReadiness } from '../workflows/run/supervisor-readiness.ts';
import { createWorktree } from '../git-worktree.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { closeClaimSession, openClaimSession } from '../runs/run-claims.ts';
import { RUNS_DB_FILE, RunDatabase } from '../runs/run-database.ts';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { reclaimWorktree } from '../runs/retention.ts';
import { RunStore } from '../runs/store.ts';
import { captureTaskResultBeforeRemoval } from '../runs/task-result-preparation.ts';
import { artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { claimsManager, executedWorker, GIT_ID, removeWorktreesRepo, worktreesRepo } from './worktrees-api.testkit.ts';

function assertNoHostPaths(result: TaskResult): void {
  expect(result.workspace).not.toHaveProperty('path');
  expect(result.diff).not.toHaveProperty('path');
  if (result.artifacts.state === 'available') {
    for (const item of result.artifacts.items) {
      expect(item).not.toHaveProperty('path');
    }
  }
}

describe('GET /runs/:id/result (E2 S3)', { timeout: 30_000 }, () => {
  let repoRoot: string;
  let cezHome: string;
  let store: RunStore;
  let manager: ReturnType<typeof claimsManager>;
  let app: Hono;
  const savedHome = process.env.CEZ_HOME;

  beforeEach(async () => {
    ({ repoRoot, cezHome } = await worktreesRepo());
    store = RunStore.open(join(repoRoot, '.ai/cezar'));
    manager = claimsManager(store);
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    removeWorktreesRepo({ repoRoot, cezHome }, savedHome);
  });

  it('serves a live task result with diff omitted by default, bounded on request, real isActive, and zero host paths', async () => {
    const rec = store.createRun({ title: 'live task', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    writeFileSync(join(wt.path, 'live.txt'), `${'line of diff content\n'.repeat(20)}`);
    execFileSync('git', ['add', 'live.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'live work'], { cwd: wt.path });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    const dataDir = join(repoRoot, '.ai/cezar');
    const sourceReport = join(repoRoot, 'report.txt');
    writeFileSync(sourceReport, 'artifact body\n');
    await publishArtifact(artifactDirectory(dataDir, rec.id), rec.id, sourceReport);
    const imagesDir = join(dataDir, 'runs', `${rec.id}-images`);
    mkdirSync(imagesDir, { recursive: true });
    writeFileSync(join(imagesDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    store.eventLog.appendEvent(rec.id, { type: 'image', url: `/api/v1/runs/${rec.id}/images/shot.png` });
    store.eventLog.appendEvent(rec.id, { type: 'text', text: 'Live task finished cleanly.' });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    // Real active-manager state drives `settled`: active run stays unsettled even in a terminal status.
    const activeSpy = vi.spyOn(manager, 'isActive').mockReturnValue(true);
    const activeRes = await apiRequest(app, `/api/v1/p/default/runs/${rec.id}/result`);
    expect(activeRes.status).toBe(200);
    const activeBody = taskResultSchema.parse(await activeRes.json());
    expect(activeBody).toMatchObject({
      taskId: rec.id,
      source: 'live',
      status: RUN_STATUS.done,
      settled: false,
      partial: true,
      workspace: { kind: 'owned', state: 'available', branch: wt.branch },
      head: { state: 'available', sha: headSha },
      summary: { state: 'available', text: 'Live task finished cleanly.' },
      diff: { state: 'available', truncated: false },
    });
    expect(activeBody.diff.state === 'available' ? activeBody.diff.patch : undefined).toBeUndefined();
    expect(activeBody.artifacts.state === 'available' ? activeBody.artifacts.items.length : 0).toBe(2);
    assertNoHostPaths(activeBody);

    activeSpy.mockReturnValue(false);
    const fullRes = await apiRequest(app, `/api/v1/runs/${rec.id}/result?includeDiff=1`);
    expect(fullRes.status).toBe(200);
    const fullBody = taskResultSchema.parse(await fullRes.json());
    expect(fullBody.settled).toBe(true);
    expect(fullBody.partial).toBe(false);
    expect(fullBody.diff).toMatchObject({
      state: 'available',
      patch: expect.stringContaining('+line of diff content'),
      patchTruncated: false,
    });
    assertNoHostPaths(fullBody);

    const cappedRes = await apiRequest(app, `/api/v1/runs/${rec.id}/result?includeDiff=1&maxChars=40`);
    expect(cappedRes.status).toBe(200);
    const cappedBody = taskResultSchema.parse(await cappedRes.json());
    expect(cappedBody.diff).toMatchObject({ state: 'available', patchTruncated: true });
    expect(cappedBody.diff.state === 'available' ? cappedBody.diff.patch?.length : 0).toBe(40);
    assertNoHostPaths(cappedBody);
  });

  it('returns the stored diff snapshot after automatic worktree reclaim', async () => {
    const rec = store.createRun({ title: 'reclaim me', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    writeFileSync(join(wt.path, 'reclaimed.txt'), 'survived reclaim\n');
    execFileSync('git', ['add', 'reclaimed.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'reclaim work'], { cwd: wt.path });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    store.eventLog.appendEvent(rec.id, { type: 'text', text: 'Reclaim summary.' });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    expect(await reclaimWorktree(repoRoot, store, store.getRun(rec.id)!)).toEqual(expect.any(String));
    expect(existsSync(wt.path)).toBe(false);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/result?includeDiff=1`);
    expect(res.status).toBe(200);
    const body = taskResultSchema.parse(await res.json());
    expect(body).toMatchObject({
      taskId: rec.id,
      source: 'stored',
      workspace: { kind: 'owned', state: 'deleted', branch: wt.branch },
      head: { state: 'deleted', reason: 'missing', sha: headSha },
      diff: { state: 'available', patch: expect.stringContaining('+survived reclaim'), patchTruncated: false },
      summary: { state: 'available', text: 'Reclaim summary.' },
    });
    assertNoHostPaths(body);
  });

  it('returns the stored diff snapshot after manual POST /runs/:id/remove-worktree', async () => {
    const rec = store.createRun({ title: 'manual remove', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    writeFileSync(join(wt.path, 'manual.txt'), 'survived manual removal\n');
    execFileSync('git', ['add', 'manual.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'manual work'], { cwd: wt.path });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    const removed = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(removed.status).toBe(200);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/result?includeDiff=1`);
    expect(res.status).toBe(200);
    const body = taskResultSchema.parse(await res.json());
    expect(body).toMatchObject({
      taskId: rec.id,
      source: 'stored',
      workspace: { kind: 'owned', state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', sha: headSha },
      diff: { state: 'available', patch: expect.stringContaining('+survived manual removal') },
    });
    assertNoHostPaths(body);
  });

  it('returns 404 for unknown id, 409 for unreadable row, and 400 for invalid id or query params', async () => {
    const missing = await apiRequest(app, `/api/v1/runs/${randomUUID()}/result`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not found' });

    const dataDir = join(repoRoot, '.ai/cezar');
    const corrupt = store.createRun({ title: 'corrupt', workflow: 'quick-task', task: 'x', steps: [] });
    setRunStatus(store, corrupt.id, RUN_STATUS.done);
    store.close();
    overwriteRunColumns(dataDir, corrupt.id, { data: '{bad-json' });
    store = RunStore.open(dataDir);
    manager = claimsManager(store);
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test' });

    const unreadable = await apiRequest(app, `/api/v1/runs/${corrupt.id}/result`);
    expect(unreadable.status).toBe(409);
    const unreadableBody = (await unreadable.json()) as { error?: unknown };
    expect(typeof unreadableBody.error).toBe('string');
    expect((unreadableBody.error as string).length).toBeGreaterThan(0);

    for (const invalidPath of [
      '/api/v1/runs/a..b/result',
      '/api/v1/runs/.hidden/result',
      '/api/v1/runs/bad%20id/result',
      `/api/v1/runs/${corrupt.id}/result?includeDiff=0`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=true`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=0`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=-1`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=200001`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=abc`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=1.5`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=1e3`,
      `/api/v1/runs/${corrupt.id}/result?includeDiff=1&maxChars=`,
      `/api/v1/runs/${corrupt.id}/result?extra=1`,
    ]) {
      const res = await apiRequest(app, invalidPath);
      expect(res.status, invalidPath).toBe(400);
      expect(await res.json(), invalidPath).toEqual({ error: expect.any(String) });
    }
  });

  it('reads a fallback run with zero writes to primary or fallback stores', async () => {
    const primary = join(repoRoot, '.ai/cezar');
    const fallback = join(repoRoot, '.ai/squawk');
    store.close();
    rmSync(primary, { recursive: true, force: true });

    const fbStore = RunStore.open(fallback);
    const rec = fbStore.createRun({ title: 'fallback run', workflow: 'quick-task', task: 'fb', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    writeFileSync(join(wt.path, 'fb.txt'), 'fallback diff line\n');
    execFileSync('git', ['add', 'fb.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'fb work'], { cwd: wt.path });
    fbStore.eventLog.appendEvent(rec.id, { type: 'text', text: 'Fallback summary.' });
    setRunStatus(fbStore, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
    });
    await captureTaskResultBeforeRemoval(repoRoot, fbStore, fbStore.getRun(rec.id)!);
    rmSync(wt.path, { recursive: true, force: true });
    fbStore.persistence.flush();
    fbStore.close();

    mkdirSync(primary, { recursive: true });
    const fallbackDbBefore = readFileSync(join(fallback, RUNS_DB_FILE));

    store = RunStore.open(primary);
    manager = claimsManager(store);
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test' });
    expect(store.claims.runOwnership(rec.id)).toBe('fallback');

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/result?includeDiff=1`);
    expect(res.status).toBe(200);
    const body = taskResultSchema.parse(await res.json());
    expect(body).toMatchObject({
      taskId: rec.id,
      source: 'stored',
      summary: { state: 'available', text: 'Fallback summary.' },
      diff: { state: 'available', patch: expect.stringContaining('+fallback diff line') },
    });
    assertNoHostPaths(body);

    // Zero writes: primary DB was never created, fallback DB is byte-identical, ownership stayed fallback.
    expect(existsSync(join(primary, RUNS_DB_FILE))).toBe(false);
    expect(readFileSync(join(fallback, RUNS_DB_FILE))).toEqual(fallbackDbBefore);
    expect(store.claims.runOwnership(rec.id)).toBe('fallback');
  });

  it('reads a foreign-owned run without taking run_claims or MaintenanceClaims', async () => {
    const dataDir = join(repoRoot, '.ai/cezar');
    const rec = store.createRun({ title: 'foreign run', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, rec.id, RUN_STATUS.done);
    store.persistence.flush();
    store.close();

    const owner = openClaimSession();
    const db = RunDatabase.open(join(dataDir, RUNS_DB_FILE));
    try {
      db.takeClaims(owner, [{ family: rec.id, expect: null }]);
      store = RunStore.open(dataDir);
      manager = claimsManager(store);
      const claimSpy = vi.spyOn(manager, 'claimForPublish');
      const reclaimSpy = vi.spyOn(manager, 'claimWorktreeReclaim');
      app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test' });

      expect(store.claims.runOwnership(rec.id)).toBe('foreign');
      const res = await apiRequest(app, `/api/v1/runs/${rec.id}/result`);
      expect(res.status).toBe(200);
      const body = taskResultSchema.parse(await res.json());
      expect(body).toMatchObject({ taskId: rec.id, settled: false, partial: true });
      expect(claimSpy).not.toHaveBeenCalled();
      expect(reclaimSpy).not.toHaveBeenCalled();
      expect(store.claims.runOwnership(rec.id)).toBe('foreign');
    } finally {
      db.close();
      closeClaimSession(owner.session);
    }
  });

  it('enforces existing /api/* Host authority without blocking GET on cross-origin Origin header', async () => {
    const rec = store.createRun({ title: 'auth check', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, rec.id, RUN_STATUS.done);

    const foreignHost = await app.request(`/api/v1/runs/${rec.id}/result`, { headers: { host: 'evil.tld' } });
    expect(foreignHost.status).toBe(403);

    const rebindingHost = await app.request(`/api/v1/runs/${rec.id}/result`, { headers: { host: '127.0.0.1.evil.com:4321' } });
    expect(rebindingHost.status).toBe(403);

    // GET is not in MUTATING_METHODS: loopback Host passes even with an Origin header.
    const crossOriginGet = await app.request(`/api/v1/runs/${rec.id}/result`, {
      headers: { host: '127.0.0.1:4321', origin: 'https://evil.tld' },
    });
    expect(crossOriginGet.status).toBe(200);
    expect(taskResultSchema.parse(await crossOriginGet.json()).taskId).toBe(rec.id);
  });

  it('reading a settled worker result does not clear the supervisor done gate or write workerAcknowledgements', async () => {
    const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'coordinate', steps: [] });
    store.updateRun(parent.id, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const workerId = randomUUID();
    const baselineSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const worker = store.createOwnedRun(
      { title: 'worker', workflow: 'quick-task', task: 'subtask', runner: 'claude', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] },
      parent.id,
      randomUUID(),
      {
        role: 'worker',
        permissions: [],
        parentRunId: parent.id,
        workspace: {
          ownerRunId: workerId,
          resourceId: randomUUID(),
          kind: 'owned-isolated',
          path: join(repoRoot, '.ai/cezar/worktrees', workerId),
          branch: `cez/${workerId.slice(0, 8)}`,
          baselineSha,
        },
      },
      'a'.repeat(64),
      spawnCapacityRefusal,
    );
    executedWorker(store, worker.id);
    store.eventLog.appendEvent(worker.id, { type: 'text', text: 'Worker completed work.' });
    setRunStatus(store, worker.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z' });

    const res = await apiRequest(app, `/api/v1/runs/${worker.id}/result?includeDiff=1`);
    expect(res.status).toBe(200);
    const body = taskResultSchema.parse(await res.json());
    expect(body).toMatchObject({
      taskId: worker.id,
      parentRunId: parent.id,
      settled: true,
      cleanup: 'retained',
      summary: { state: 'available', text: 'Worker completed work.' },
    });
    assertNoHostPaths(body);

    const freshParent = store.getRun(parent.id)!;
    const freshWorker = store.getRun(worker.id)!;
    expect(freshParent.workerAcknowledgements).toBeUndefined();
    expect(parentReadiness(freshParent, freshParent, [{
      workerId: worker.id,
      run: freshWorker,
      terminated: true,
      result: store.workerResults.readWorkerResult(parent.id, worker.id),
      legacyResult: store.taskResults.readLegacyWorkerResult(parent.id, worker.id),
    }])).toEqual([{ workerId: worker.id, reason: 'uncollected' }]);
  });
});
