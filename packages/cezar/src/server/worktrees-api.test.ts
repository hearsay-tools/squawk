// real-clock: real git worktree commands; finishedAt stamps test retention recency ordering, not wall-clock age
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import { Home } from '../home/home.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) };
});
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autosaveCleanupBlocker } from '../autosave-cleanup.ts';
import { processStartToken } from '../core/process-stat.ts';
import { createOwnedWorkspace } from '../workspaces/workspace.ts';
import { createWorktree } from '../git-worktree.ts';
import { reclaimWorktrees } from '../runs/retention.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { createApp } from './server.ts';
import { fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { claimsManager, executedWorker, GIT_ID, removeWorktreesRepo, run, seedWorktreeRun, worktreesRepo } from './worktrees-api.testkit.ts';
// Deletion, removal and reclaim ask the shipped autosave gate.
import '../built-in-run-slots.testkit.ts';

/**
 * The worktree management panel API (#483 Phase 2). `GET /api/v1/worktrees` lists
 * materialized worktrees with disk usage + retention state; `POST
 * /api/v1/worktrees/reclaim` force-runs the enforcer. Both additive and
 * best-effort — never error. The routes claim through the manager's maintenance claims, here the
 * real `MaintenanceClaims` behind a manager that runs nothing; the cases that Continue a run are in
 * worktrees-api-engine.test.ts.
 */
// Every case drives real git worktrees. Measured 2026-10-14: the slowest take 0.7-1.1 s alone, and the
// dirty owned-worker reclaim passed 5 s in a Squeal warmup at load ~38 on 24 cores.
describe('the worktrees API', { timeout: 30_000 }, () => {
  let repoRoot: string;
  let cezHome: string;
  let store: RunStore;
  let app: Hono;
  let manager: RunManager;
  const savedHome = process.env.HSQ_HOME;

  beforeEach(async () => {
    ({ repoRoot, cezHome } = await worktreesRepo());
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    manager = claimsManager(store);
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test', projectForge: projectForgeOf(fakeForge()) });
  });

  afterEach(() => {
    store.persistence.flush();
    removeWorktreesRepo({ repoRoot, cezHome }, savedHome);
  });

  const seed = (id: string, status: 'done' | 'review' | 'running', finishedAt?: string) => seedWorktreeRun(repoRoot, store, id, status, finishedAt);

  const getWorktrees = async () =>
    (await (
      await apiRequest(app, '/api/v1/worktrees')
    ).json()) as {
      worktrees: Array<{
        runId: string;
        title: string;
        status: string;
        branch: string | null;
        sizeBytes: number | null;
        finishedAt: string | null;
        reclaimable: boolean;
        pastKeep: boolean;
        reclaimBlocker:
          | { kind: 'dirty'; uncommittedFiles: number; detachedHead: boolean }
          | { kind: 'detached-head' }
          | { kind: 'submodules' }
          | { kind: 'invalid' }
          | null;
      }>;
      totalBytes: number | null;
      keep: number;
    };

  it('lists materialized worktrees with sizes, the keep-limit, and a reclaimable flag', async () => {
    const doneId = await seed('11111111-1111-4111-8111-111111111111', 'done', '2026-07-01T00:00:00Z');
    const reviewId = await seed('22222222-2222-4222-8222-222222222222', 'review', '2026-07-02T00:00:00Z');
    const runningId = await seed('33333333-3333-4333-8333-333333333333', 'running');

    const body = await getWorktrees();
    expect(body.keep).toBe(10); // schema default
    expect(body.worktrees).toHaveLength(3);

    const byRun = Object.fromEntries(body.worktrees.map((w) => [w.runId, w]));
    // reclaimable flag matches the selector's rule: finished + has dir + not stamped.
    expect(byRun[doneId]!.reclaimable).toBe(true);
    expect(byRun[reviewId]!.reclaimable).toBe(false); // review is spared
    expect(byRun[runningId]!.reclaimable).toBe(false); // live work

    // Shape + real du sizes on this (POSIX) host.
    expect(byRun[doneId]!.branch).toMatch(/^cez\//);
    expect(typeof byRun[doneId]!.sizeBytes).toBe('number');
    expect(body.totalBytes).not.toBeNull();
  });

  it('lists a task whose worktree a live shared worker works in as the enforcer treats it: not reclaimable, not past keep (hearsay-tools/squawk#3819)', async () => {
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 1 }), 'utf8');
    const hostId = await seed('44444444-4444-4444-8444-444444444444', 'done', '2026-07-01T00:00:00Z');
    await seed('55555555-5555-4555-8555-555555555555', 'done', '2026-07-02T00:00:00Z');
    store.commitDelegation([{ id: hostId, delegation: { role: 'root', permissions: [], receipts: [] } }]);
    const workerId = randomUUID();
    store.createOwnedRun({ title: 'shared', task: 'shared', workflow: 'quick-task', steps: [] }, hostId, randomUUID(), { role: 'worker', permissions: [], parentRunId: hostId,
      workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'shared', path: store.getRun(hostId)!.worktreePath!, hostRunId: hostId, baselineSha: 'a'.repeat(40) } }, 'b'.repeat(64), spawnCapacityRefusal);
    const host = async () => (await getWorktrees()).worktrees.find((w) => w.runId === hostId)!;
    // A worker in the middle of its run, as the selector and the claim read it from the store.
    setRunStatus(store, workerId, RUN_STATUS.waiting);
    expect(await host()).toMatchObject({ reclaimable: false, pastKeep: false });
    expect(await reclaimWorktrees(repoRoot, store, 1)).toEqual([]);
    expect((await apiRequest(app, `/api/v1/worktrees/${hostId}/reclaim`, { method: 'POST' })).status).toBe(409);
    setRunStatus(store, workerId, RUN_STATUS.done);
    expect(await host()).toMatchObject({ reclaimable: true, pastKeep: true });
  });

  it('inherits the workspace default when the repo sets no retention of its own', async () => {
    Home.seed(testHome(), testHome().workspaceConfig, { resources: { worktreeRetentionDefault: 4 } });
    expect((await getWorktrees()).keep).toBe(4);
    // A repo that sets its own still wins — the workspace value only seeds.
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 2 }), 'utf8');
    expect((await getWorktrees()).keep).toBe(2);
  });

  it('POST /reclaim reclaims down to the limit and returns the reclaimed ids', async () => {
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 1 }), 'utf8');
    const oldId = await seed('44444444-4444-4444-8444-444444444444', 'done', '2026-07-01T00:00:00Z');
    const newId = await seed('55555555-5555-4555-8555-555555555555', 'done', '2026-07-09T00:00:00Z');
    const reviewId = await seed('77777777-7777-4777-8777-777777777777', 'review', '2026-06-01T00:00:00Z');

    // `pastKeep` names exactly the rows Reclaim now takes: the older finished one. The newest is
    // kept inside keep=1, and a review row is never past it however old it is.
    const listed = Object.fromEntries((await getWorktrees()).worktrees.map((w) => [w.runId, w.pastKeep]));
    expect(listed).toEqual({ [oldId]: true, [newId]: false, [reviewId]: false });

    const res = await apiRequest(app, '/api/v1/worktrees/reclaim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    const { reclaimed } = (await res.json()) as { reclaimed: string[] };
    expect(reclaimed).toEqual([oldId]); // the oldest over the keep=1 budget

    // The reclaimed worktree drops out of the listing (its dir is gone).
    const body = await getWorktrees();
    expect(body.worktrees.map((w) => w.runId)).not.toContain(oldId);
  });

  it('POST /reclaim is a 200 no-op on empty state', async () => {
    const res = await apiRequest(app, '/api/v1/worktrees/reclaim', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reclaimed: [] });
  });

  it('GET returns an empty listing when there are no materialized worktrees', async () => {
    const body = await getWorktrees();
    expect(body.worktrees).toEqual([]);
    expect(body.totalBytes).toBe(0);
  });

  it('omits worktrees whose directory no longer exists on disk', async () => {
    const id = await seed('66666666-6666-4666-8666-666666666666', 'done', '2026-07-01T00:00:00Z');
    const wtPath = store.getRun(id)?.worktreePath as string;
    rmSync(wtPath, { recursive: true, force: true });
    expect(existsSync(wtPath)).toBe(false);
    expect((await getWorktrees()).worktrees.map((w) => w.runId)).not.toContain(id);
  });
  it('lists a finished worker as reclaimable and Reclaim now frees it when over keep (#575)', async () => {
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 1 }), 'utf8');
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.done, { finishedAt: '2026-07-09T00:00:00Z', delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
    const oldWorkspace = await createOwnedWorkspace(repoRoot, randomUUID(), sha);
    const newWorkspace = await createOwnedWorkspace(repoRoot, randomUUID(), sha);
    const oldWorker = store.createOwnedRun({ title: 'old worker', task: 'worker', workflow: 'quick-task', steps: [] }, parent.id, randomUUID(),
      { role: 'worker', parentRunId: parent.id, permissions: [], workspace: oldWorkspace }, 'a'.repeat(64), spawnCapacityRefusal);
    const newWorker = store.createOwnedRun({ title: 'new worker', task: 'worker', workflow: 'quick-task', steps: [] }, parent.id, randomUUID(),
      { role: 'worker', parentRunId: parent.id, permissions: [], workspace: newWorkspace }, 'b'.repeat(64), spawnCapacityRefusal);
    setRunStatus(store, oldWorker.id, RUN_STATUS.done, { finishedAt: '2026-07-01T00:00:00Z', worktreePath: oldWorkspace.path, branch: oldWorkspace.branch });
    setRunStatus(store, newWorker.id, RUN_STATUS.done, { finishedAt: '2026-07-09T00:00:00Z', worktreePath: newWorkspace.path, branch: newWorkspace.branch });
    for (const id of [oldWorker.id, newWorker.id]) executedWorker(store, id);

    const listed = await getWorktrees();
    const byRun = Object.fromEntries(listed.worktrees.map((w) => [w.runId, w]));
    expect(byRun[oldWorker.id]?.reclaimable).toBe(true);
    expect(byRun[newWorker.id]?.reclaimable).toBe(true);

    const res = await apiRequest(app, '/api/v1/worktrees/reclaim', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reclaimed: [oldWorker.id] });
    expect(existsSync(oldWorkspace.path)).toBe(false);
    expect(existsSync(newWorkspace.path)).toBe(true);
  });

  it('the row reclaim keeps a dirty owned-worker checkout: its diff snapshot would drop binary bytes', async () => {
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.done, { finishedAt: '2026-07-09T00:00:00Z', delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
    const dirty = await createOwnedWorkspace(repoRoot, randomUUID(), sha);
    const clean = await createOwnedWorkspace(repoRoot, randomUUID(), sha);
    const worker = (workspace: typeof dirty, seal: string) => {
      const rec = store.createOwnedRun({ title: 'worker', task: 'worker', workflow: 'quick-task', steps: [] }, parent.id, randomUUID(),
        { role: 'worker', parentRunId: parent.id, permissions: [], workspace }, seal, spawnCapacityRefusal);
      setRunStatus(store, rec.id, RUN_STATUS.done, { finishedAt: '2026-07-01T00:00:00Z', worktreePath: workspace.path, branch: workspace.branch });
      executedWorker(store, rec.id);
      return rec.id;
    };
    const dirtyId = worker(dirty, 'c'.repeat(64));
    const cleanId = worker(clean, 'd'.repeat(64));
    writeFileSync(join(dirty.path, 'uncommitted.bin'), Buffer.from([0, 1, 2, 255, 0, 7]));

    const res = await apiRequest(app, `/api/v1/worktrees/${dirtyId}/reclaim`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(existsSync(join(dirty.path, 'uncommitted.bin'))).toBe(true);
    expect((await apiRequest(app, `/api/v1/worktrees/${cleanId}/reclaim`, { method: 'POST' })).status).toBe(200);
    expect(existsSync(clean.path)).toBe(false);
  });

  it('does not mark a finished worker reclaimable while its parent is live without a worktree dir', async () => {
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.waiting, { worktree: false, delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const sha = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim();
    const workspace = await createOwnedWorkspace(repoRoot, randomUUID(), sha);
    const worker = store.createOwnedRun(
      { title: 'worker', task: 'worker', workflow: 'quick-task', steps: [] },
      parent.id,
      randomUUID(),
      { role: 'worker', parentRunId: parent.id, permissions: [], workspace },
      'a'.repeat(64),
      spawnCapacityRefusal,
    );
    setRunStatus(store, worker.id, RUN_STATUS.done, { finishedAt: '2026-07-01T00:00:00Z', worktreePath: workspace.path, branch: workspace.branch });
    const listed = await getWorktrees();
    const byRun = Object.fromEntries(listed.worktrees.map((w) => [w.runId, w]));
    expect(byRun[worker.id]?.reclaimable).toBe(false);
    expect(listed.worktrees.map((w) => w.runId)).not.toContain(parent.id);
  });

  describe('POST /worktrees/:runId/reclaim (issue 08 §B4)', () => {
    const reclaimOne = (id: string) => apiRequest(app, `/api/v1/worktrees/${id}/reclaim`, { method: 'POST' });
    const branchExists = async (branch: string) =>
      run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoRoot }).then(() => true, () => false);

    it('removes the directory, keeps the branch, and stamps worktreeReclaimedAt', async () => {
      const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const { worktreePath, branch } = store.getRun(id)!;
      const res = await reclaimOne(id);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { runId: string; worktreeReclaimedAt: string };
      expect(body.runId).toBe(id);
      expect(existsSync(worktreePath!)).toBe(false);
      expect(await branchExists(branch!)).toBe(true);
      expect(store.getRun(id)?.worktreeReclaimedAt).toBe(body.worktreeReclaimedAt);
      // Reclaimed once is reclaimed: a second press is a 409, not a second stamp.
      expect((await reclaimOne(id)).status).toBe(409);
    });

    it('409s for a live run, a review run, and a run the manager still holds; 404s an unknown id', async () => {
      const live = await seed(randomUUID(), 'running');
      const review = await seed(randomUUID(), 'review', '2026-07-02T00:00:00Z');
      const held = await seed(randomUUID(), 'done', '2026-07-03T00:00:00Z');
      const isActive = manager.isActive.bind(manager);
      vi.spyOn(manager, 'isActive').mockImplementation((runId) => runId === held || isActive(runId));
      for (const id of [live, review, held]) {
        expect((await reclaimOne(id)).status).toBe(409);
        expect(existsSync(store.getRun(id)!.worktreePath!)).toBe(true);
        expect(store.getRun(id)?.worktreeReclaimedAt).toBeUndefined();
      }
      expect((await reclaimOne(randomUUID())).status).toBe(404);
    });

    const savedDryRun = process.env.HSQ_DRY_RUN;
    beforeEach(() => { process.env.HSQ_DRY_RUN = '1'; });
    afterEach(() => {
      if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
      else process.env.HSQ_DRY_RUN = savedDryRun;
    });

    it('refuses a checkout with uncommitted work, in the row reclaim and in Reclaim now', async () => {
      writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 1 }), 'utf8');
      const dirty = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const untracked = await seed(randomUUID(), 'done', '2026-07-02T00:00:00Z');
      await seed(randomUUID(), 'done', '2026-07-09T00:00:00Z');
      const pathOf = (id: string) => store.getRun(id)!.worktreePath!;
      writeFileSync(join(pathOf(dirty), 'base.txt'), 'edited after the run\n');
      writeFileSync(join(pathOf(untracked), 'notes.md'), 'only here\n');

      const res = await reclaimOne(dirty);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('1 uncommitted file');
      // Both are over keep=1, and both stay: their work is on no branch.
      const bulk = await apiRequest(app, '/api/v1/worktrees/reclaim', { method: 'POST' });
      expect(await bulk.json()).toEqual({ reclaimed: [] });
      for (const id of [dirty, untracked]) {
        expect(existsSync(pathOf(id))).toBe(true);
        expect(store.getRun(id)?.worktreeReclaimedAt).toBeUndefined();
      }
      expect(existsSync(join(pathOf(untracked), 'notes.md'))).toBe(true);
    });

    it('releases the reclaim claim before counting uncommitted files for the refusal', async () => {
      const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const path = store.getRun(id)!.worktreePath!;
      writeFileSync(join(path, 'before-release.txt'), 'uncommitted work\n');
      const claim = manager.claimWorktreeReclaim.bind(manager);
      const released = vi.fn();
      vi.spyOn(manager, 'claimWorktreeReclaim').mockImplementation((runId) => {
        const release = claim(runId);
        if (!release) return release;
        return () => {
          release();
          writeFileSync(join(path, 'after-release.txt'), 'written after release\n');
          released();
        };
      });

      const res = await reclaimOne(id);
      expect(res.status).toBe(409);
      expect(released).toHaveBeenCalledOnce();
      expect(await res.json()).toEqual({
        error: 'the worktree has 2 uncommitted files that exist nowhere else — commit or discard them first',
      });
      expect(store.getRun(id)?.worktreeReclaimedAt).toBeUndefined();
    });

    it('refuses a checkout whose HEAD is a commit no branch keeps', async () => {
      const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const path = store.getRun(id)!.worktreePath!;
      // Committed, but on a detached HEAD: the kept cez/ branch never saw it.
      await run('git', ['checkout', '-q', '--detach'], { cwd: path });
      writeFileSync(join(path, 'detached.txt'), 'only on HEAD\n');
      await run('git', ['add', '-A'], { cwd: path });
      await run('git', [...GIT_ID, 'commit', '-q', '-m', 'detached work'], { cwd: path });
      const res = await reclaimOne(id);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('detached HEAD');
      expect(existsSync(join(path, 'detached.txt'))).toBe(true);
    });

    it('reports dirty, detached-HEAD, and broken-directory blockers in GET /worktrees and allows explicit discardWork reclaim while keeping branches', async () => {
      writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeRetention: 1 }), 'utf8');
      const dirtyId = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const detachedId = await seed(randomUUID(), 'done', '2026-07-02T00:00:00Z');
      const brokenId = await seed(randomUUID(), 'done', '2026-07-03T00:00:00Z');
      const keptId = await seed(randomUUID(), 'done', '2026-07-09T00:00:00Z');
      const reviewId = await seed(randomUUID(), 'review', '2026-06-01T00:00:00Z');

      const dirtyPath = store.getRun(dirtyId)!.worktreePath!;
      const detachedPath = store.getRun(detachedId)!.worktreePath!;
      const brokenPath = store.getRun(brokenId)!.worktreePath!;
      writeFileSync(join(dirtyPath, 'base.txt'), 'dirty edit\n');
      writeFileSync(join(dirtyPath, 'extra.txt'), 'untracked\n');

      await run('git', ['checkout', '-q', '--detach'], { cwd: detachedPath });
      writeFileSync(join(detachedPath, 'detached.txt'), 'only on HEAD\n');
      await run('git', ['add', '-A'], { cwd: detachedPath });
      await run('git', [...GIT_ID, 'commit', '-q', '-m', 'detached work'], { cwd: detachedPath });

      // Simulate an unregistered leftover directory with a read-only nested directory (missing .git)
      // containing a hard-linked executable from outside the worktree (must keep 0o755 on unlink).
      // Also make the parent repo dirty to prove blocker inspection does not walk up to repoRoot.
      writeFileSync(join(repoRoot, 'parent-untracked.txt'), 'main repo file\n');
      const sharedExec = join(repoRoot, 'shared-bin.sh');
      writeFileSync(sharedExec, '#!/bin/sh\necho ok\n');
      chmodSync(sharedExec, 0o755);
      rmSync(join(brokenPath, '.git'), { force: true });
      const roDir = join(brokenPath, 'readonly-fixture');
      mkdirSync(roDir, { recursive: true });
      linkSync(sharedExec, join(roDir, 'shared-bin.sh'));
      chmodSync(roDir, 0o555);

      try {
        const listed = Object.fromEntries((await getWorktrees()).worktrees.map((w) => [w.runId, w]));
        expect(listed[dirtyId]!.reclaimBlocker).toEqual({ kind: 'dirty', uncommittedFiles: 2, detachedHead: false });
        expect(listed[detachedId]!.reclaimBlocker).toEqual({ kind: 'detached-head' });
        expect(listed[brokenId]!.reclaimBlocker).toEqual({ kind: 'invalid' });
        expect(listed[keptId]!.reclaimBlocker).toBeNull();
        expect(listed[reviewId]!.reclaimBlocker).toBeNull();

        // Single-row discardWork reclaims the broken/read-only directory, keeps its branch, and preserves hard-linked inode mode.
        const brokenBranch = store.getRun(brokenId)!.branch!;
        const singleRes = await apiRequest(app, `/api/v1/worktrees/${brokenId}/reclaim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ discardWork: true }),
        });
        expect(singleRes.status).toBe(200);
        expect(existsSync(brokenPath)).toBe(false);
        expect(await branchExists(brokenBranch)).toBe(true);
        expect(statSync(sharedExec).mode & 0o777).toBe(0o755);

        // discardWork still refuses live/review runs.
        const reviewRes = await apiRequest(app, `/api/v1/worktrees/${reviewId}/reclaim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ discardWork: true }),
        });
        expect(reviewRes.status).toBe(409);

        // Bulk discardWork without explicit runIds is rejected at validation (400).
        const missingIdsRes = await apiRequest(app, '/api/v1/worktrees/reclaim', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ discardWork: true }),
        });
        expect(missingIdsRes.status).toBe(400);

        // Make the kept worktree dirty, then finish a newer task between listing and submission so
        // `keptId` also falls past keep=1; bulk discard must reclaim ONLY the confirmed runIds.
        writeFileSync(join(store.getRun(keptId)!.worktreePath!, 'kept-dirty.txt'), 'do not discard\n');
        const newerId = await seed(randomUUID(), 'done', '2026-07-10T00:00:00Z');

        const dirtyBranch = store.getRun(dirtyId)!.branch!;
        const detachedBranch = store.getRun(detachedId)!.branch!;
        const bulkRes = await apiRequest(app, '/api/v1/worktrees/reclaim', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ discardWork: true, runIds: [dirtyId, detachedId] }),
        });
        expect(bulkRes.status).toBe(200);
        const { reclaimed } = (await bulkRes.json()) as { reclaimed: string[] };
        expect(new Set(reclaimed)).toEqual(new Set([dirtyId, detachedId]));
        expect(existsSync(dirtyPath)).toBe(false);
        expect(existsSync(detachedPath)).toBe(false);
        expect(existsSync(join(store.getRun(keptId)!.worktreePath!, 'kept-dirty.txt'))).toBe(true);
        expect(existsSync(store.getRun(newerId)!.worktreePath!)).toBe(true);
        expect(existsSync(store.getRun(reviewId)!.worktreePath!)).toBe(true);
        expect(await branchExists(dirtyBranch)).toBe(true);
        expect(await branchExists(detachedBranch)).toBe(true);
      } finally {
        if (existsSync(roDir)) chmodSync(roDir, 0o755);
      }
    });

    it('detects initialized and deinited submodules as reclaim blockers and allows explicit discardWork reclaim', async () => {
      const subRepo = await mkdtemp(join(repoRoot, '..', 'cez-submod-'));
      try {
        await run('git', ['init', '-b', 'main'], { cwd: subRepo });
        writeFileSync(join(subRepo, 'sub.txt'), 'sub\n');
        await run('git', ['add', '-A'], { cwd: subRepo });
        await run('git', [...GIT_ID, 'commit', '-q', '-m', 'init sub'], { cwd: subRepo });

        const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
        const wtPath = store.getRun(id)!.worktreePath!;
        const branch = store.getRun(id)!.branch!;
        await run('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sub'], { cwd: wtPath });
        await run('git', [...GIT_ID, 'commit', '-q', '-m', 'add submodule'], { cwd: wtPath });

        let listed = Object.fromEntries((await getWorktrees()).worktrees.map((w) => [w.runId, w]));
        expect(listed[id]!.reclaimBlocker).toEqual({ kind: 'submodules' });

        // Even after `git submodule deinit`, Git keeps the worktree admin `modules` directory and
        // still refuses unforced `worktree remove`, so it must stay blocked until forced.
        await run('git', ['submodule', 'deinit', '-f', 'sub'], { cwd: wtPath });
        listed = Object.fromEntries((await getWorktrees()).worktrees.map((w) => [w.runId, w]));
        expect(listed[id]!.reclaimBlocker).toEqual({ kind: 'submodules' });

        // Clean reclaim fails with 409 naming submodules.
        const cleanRes = await reclaimOne(id);
        expect(cleanRes.status).toBe(409);
        expect(((await cleanRes.json()) as { error: string }).error).toContain('submodules');
        expect(existsSync(wtPath)).toBe(true);

        // Explicit discardWork force-removes the submodule checkout while keeping the branch.
        const forceRes = await apiRequest(app, `/api/v1/worktrees/${id}/reclaim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ discardWork: true }),
        });
        expect(forceRes.status).toBe(200);
        expect(existsSync(wtPath)).toBe(false);
        expect(await branchExists(branch)).toBe(true);
      } finally {
        rmSync(subRepo, { recursive: true, force: true });
      }
    });

    it('reports an unregistered standalone Git repo at the worktree path as invalid', async () => {
      const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const wtPath = store.getRun(id)!.worktreePath!;
      await run('git', ['worktree', 'remove', '--force', wtPath], { cwd: repoRoot });
      mkdirSync(wtPath, { recursive: true });
      await run('git', ['init', '-b', 'main'], { cwd: wtPath });
      writeFileSync(join(wtPath, 'standalone.txt'), 'separate repo\n');
      await run('git', ['add', '-A'], { cwd: wtPath });
      await run('git', [...GIT_ID, 'commit', '-q', '-m', 'standalone commit'], { cwd: wtPath });

      const listed = Object.fromEntries((await getWorktrees()).worktrees.map((w) => [w.runId, w]));
      expect(listed[id]!.reclaimBlocker).toEqual({ kind: 'invalid' });
      const res = await reclaimOne(id);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('not a registered Git worktree');
    });

    it('still reclaims a checkout whose only extra files are ignored build output', async () => {
      const id = await seed(randomUUID(), 'done', '2026-07-01T00:00:00Z');
      const path = store.getRun(id)!.worktreePath!;
      writeFileSync(join(repoRoot, '.git/info/exclude'), 'node_modules/\n');
      mkdirSync(join(path, 'node_modules/pkg'), { recursive: true });
      writeFileSync(join(path, 'node_modules/pkg/index.js'), 'module.exports = 1\n');
      expect((await reclaimOne(id)).status).toBe(200);
      expect(existsSync(path)).toBe(false);
    });

    it('a reclaimed task can still open its draft PR: the checkout is restored first', async () => {
      // The checkout under the run's OWN id, as a real task has it — what re-materializing rebuilds.
      const id = store.createRun({ title: 'reclaimed', workflow: 'w', task: 't', steps: [] }).id;
      const wt = await createWorktree(repoRoot, id, 'main');
      setRunStatus(store, id, RUN_STATUS.done, { finishedAt: '2026-07-01T00:00:00Z', worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined });
      const { worktreePath, branch } = store.getRun(id)!;
      writeFileSync(join(worktreePath!, 'work.txt'), 'task work\n');
      await run('git', ['add', '-A'], { cwd: worktreePath! });
      await run('git', [...GIT_ID, 'commit', '-q', '-m', 'task work'], { cwd: worktreePath! });
      expect((await reclaimOne(id)).status).toBe(200);
      expect(existsSync(worktreePath!)).toBe(false);

      const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });
      expect(res.status).toBe(201);
      expect(existsSync(join(worktreePath!, 'work.txt'))).toBe(true);
      // Cleared, whether the run is still held (the key set to undefined) or already read back
      // from runs.db once its write settled (the key absent) — #779.
      store.persistence.flush();
      expect(store.getRun(id)).toMatchObject({ branch, pullRequestUrl: expect.any(String) });
      expect(store.getRun(id)?.worktreeReclaimedAt).toBeUndefined();
    });

    it('claims a reclaimed checkout for publishing before restoring its directory', async () => {
      const id = store.createRun({ title: 'reclaimed', workflow: 'w', task: 't', steps: [] }).id;
      const wt = await createWorktree(repoRoot, id, 'main');
      setRunStatus(store, id, RUN_STATUS.done, {
        finishedAt: '2026-07-01T00:00:00Z', worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined,
      });
      expect((await reclaimOne(id)).status).toBe(200);
      expect(existsSync(wt.path)).toBe(false);
      const claim = manager.claimForPublish.bind(manager);
      const directoryAtClaim: boolean[] = [];
      vi.spyOn(manager, 'claimForPublish').mockImplementation((runId) => {
        directoryAtClaim.push(existsSync(wt.path));
        return claim(runId);
      });

      const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });
      expect(res.status).toBe(201);
      expect(directoryAtClaim).toEqual([false]);
      expect(existsSync(wt.path)).toBe(true);
      expect(store.getRun(id)?.worktreeReclaimedAt).toBeUndefined();
    });

  });

  it.each(['remove-worktree', 'history'] as const)('refuses %s while a settled run retains its maintenance hold', async operation => {
    const id = await seed(randomUUID(), 'done');
    const path = store.getRun(id)!.worktreePath!;
    writeFileSync(join(path, 'working.txt'), 'preserve this');
    const release = manager.claimForPublish(id)!;
    expect(manager.isActive(id)).toBe(false);
    try {
      const url = `/api/v1/runs/${id}${operation === 'remove-worktree' ? '/remove-worktree' : ''}`;
      expect((await apiRequest(app, url, { method: operation === 'history' ? 'DELETE' : 'POST' })).status).toBe(409);
      expect(store.getRun(id)?.worktreePath).toBe(path);
      expect(existsSync(join(path, 'working.txt'))).toBe(true);
    } finally { release(); }
  });


  it.each([false, true])('reads under autosave evidence with scratch allocation failing: %s', async noScratch => {
    const id = await seed(randomUUID(), 'done');
    const path = store.getRun(id)!.worktreePath!;
    writeFileSync(join(path, 'untracked.txt'), 'preserve this\n');
    const evidence = join(repoRoot, '.ai/squawk/runs', `${id}.autosave-cleanup.json`);
    writeFileSync(evidence, JSON.stringify({
      version: 1, cwd: path, controller: { pid: process.pid, startToken: processStartToken(process.pid) },
      processes: [], groups: [], uncertain: false, message: 'cleanup pending',
    }));
    const indexPath = (await run('git', ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: path })).stdout.trim();
    const status = (await run('git', ['status', '--porcelain=v1'], { cwd: path })).stdout;
    const index = readFileSync(indexPath);
    if (noScratch) vi.mocked(mkdtemp).mockRejectedValue(new Error('scratch unavailable'));
    try {
      for (const suffix of ['diff', 'changes']) {
        const response = await apiRequest(app, `/api/v1/runs/${id}/${suffix}`);
        expect(response.status).toBe(noScratch ? 409 : 200);
        if (noScratch) {
          expect(response.headers.get('content-type')).toContain('application/json');
          expect(await response.json()).toEqual({ error: autosaveCleanupBlocker(store.claims.sourceDataDir(id), id) });
        } else {
          expect(await response.text()).toContain('untracked.txt');
        }
        expect(readFileSync(indexPath)).toEqual(index);
        expect((await run('git', ['status', '--porcelain=v1'], { cwd: path })).stdout).toBe(status);
      }
      // Without evidence, the degraded fallback must still show untracked work.
      rmSync(evidence);
      for (const suffix of ['diff', 'changes']) {
        const response = await apiRequest(app, `/api/v1/runs/${id}/${suffix}`);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('untracked.txt');
      }
    } finally { vi.mocked(mkdtemp).mockReset().mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).mkdtemp); }
  });

  it('human deletion still cleans an ordinary terminal run', async () => {
    const id = await seed(randomUUID(), 'done'); const path = store.getRun(id)!.worktreePath!;
    expect((await apiRequest(app, `/api/v1/runs/${id}`, { method: 'DELETE' })).status).toBe(200);
    expect(store.getRun(id)).toBeUndefined(); expect(existsSync(path)).toBe(false);
  });

});