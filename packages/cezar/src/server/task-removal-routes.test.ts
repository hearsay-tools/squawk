// real-clock: tests drive real git worktrees and child processes via HTTP routes without clock-dependent calendar math.
import '../built-in-run-slots.testkit.ts';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { processStartToken } from '../core/process-stat.ts';
import { createWorktree } from '../git-worktree.ts';
import { createOwnedWorkspace } from '../workspaces/workspace.ts';
import { receiptLocation } from '../workspaces/workspace-record.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { setHostScope } from '../task-scope/task-scopes.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { claimsManager, GIT_ID, removeWorktreesRepo, worktreesRepo } from './worktrees-api.testkit.ts';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function spawnHoldProcess(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return child;
}

describe('HTTP task removal routes — Behavior change A (E4 S3)', { timeout: 30_000 }, () => {
  let repoRoot: string;
  let cezHome: string;
  let store: RunStore;
  let app: Hono;
  const savedHome = process.env.HSQ_HOME;
  const liveChildren: ChildProcess[] = [];

  beforeEach(async () => {
    setHostScope({ backend: 'groups', reason: 'task-removal-routes-test' });
    ({ repoRoot, cezHome } = await worktreesRepo());
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    app = createApp({ home: testHome(), repoRoot, store, manager: claimsManager(store), version: '0.0.0-test' });
  });

  afterEach(() => {
    for (const child of liveChildren.splice(0)) {
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    vi.restoreAllMocks();
    setHostScope(undefined);
    store.close();
    removeWorktreesRepo({ repoRoot, cezHome }, savedHome);
  });

  async function seedPlainWorktreeTask() {
    const rec = store.createRun({ title: 'plain wt', workflow: 'quick-task', task: 'work', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    setRunStatus(store, rec.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined });
    return { rec: store.getRun(rec.id)!, wt };
  }

  it('DELETE /runs/:id runs failing worktreeTeardown, warns, returns 200 TaskRemoveResult with teardownWarning, and removes history (D3)', async () => {
    const { rec, wt } = await seedPlainWorktreeTask();
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeTeardown: { commands: ['node -e "process.exit(7)"'] } }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: rec.id,
      state: 'complete',
      removedWorktree: true,
      removedHistory: true,
      teardownWarning: expect.stringMatching(/^worktree teardown failed:.*exited 7/),
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('worktree teardown failed:'));
    expect(existsSync(wt.path)).toBe(false);
    expect(store.getRun(rec.id)).toBeUndefined();
  });

  it('POST /runs/:id/remove-worktree records worktree teardown failed lifecycle event and still removes worktree', async () => {
    const { rec, wt } = await seedPlainWorktreeTask();
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeTeardown: { commands: ['node -e "process.exit(4)"'] } }));

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(existsSync(wt.path)).toBe(false);
    // Successful remove-worktree clears workspaceRemoval so later scoped starts (Continue) remain allowed.
    expect(store.getRun(rec.id)?.workspaceRemoval).toBeUndefined();
    expect(store.taskExecutions.scopes.spawnScope(rec.id).command('echo', ['ok'])).toEqual(['echo', ['ok']]);
    const events = store.eventLog.readEvents(rec.id);
    expect(events.some(e => e.type === 'lifecycle' && String(e.message).startsWith('worktree teardown failed:'))).toBe(true);
  });

  it('POST /runs/:id/remove-worktree on a project task stops its scoped process without touching repoRoot', async () => {
    const rec = store.createRun({ title: 'project remove-wt', workflow: 'quick-task', task: 'run', steps: [] });
    setRunStatus(store, rec.id, RUN_STATUS.done, { worktree: false, workspace: { kind: 'project' } });
    const child = spawnHoldProcess();
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    liveChildren.push(child);
    store.taskExecutions.scopes.spawnScope(rec.id).started(child.pid!);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    await exited;
    expect(isPidAlive(child.pid!)).toBe(false);
    expect(existsSync(join(repoRoot, 'base.txt'))).toBe(true);
    expect(store.getRun(rec.id)?.workspaceRemoval).toBeUndefined();
  });

  it('DELETE /runs/:id and remove-worktree return 409 naming blocker and keep worktree + record on foreign controller (D2)', async () => {
    const { rec, wt } = await seedPlainWorktreeTask();
    const foreign = spawnHoldProcess();
    liveChildren.push(foreign);
    const generation = randomUUID();
    const runsDir = join(repoRoot, '.ai/squawk/runs');
    mkdirSync(runsDir, { recursive: true });
    const execFile = join(runsDir, `${rec.id}.execution.json`);
    const procFile = join(runsDir, `${rec.id}.processes.json`);
    const token = processStartToken(foreign.pid!);
    writeFileSync(execFile, JSON.stringify({ generation, phase: 'complete' }));
    writeFileSync(procFile, JSON.stringify({ generation, controller: { pid: foreign.pid!, ...(token ? { startToken: token } : {}) }, processes: [] }));
    chmodSync(execFile, 0o600);
    chmodSync(procFile, 0o600);

    const rmRes = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(rmRes.status).toBe(409);
    expect(((await rmRes.json()) as { error: string }).error).toContain(String(foreign.pid));
    expect(existsSync(wt.path)).toBe(true);
    expect(store.getRun(rec.id)).toBeDefined();

    const delRes = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(409);
    expect(((await delRes.json()) as { error: string }).error).toContain(String(foreign.pid));
    expect(existsSync(wt.path)).toBe(true);
    expect(store.getRun(rec.id)).toBeDefined();
    // Terminal remove intent remains recorded after 409, blocking new spawns until an explicit retry succeeds.
    expect(store.getRun(rec.id)?.workspaceRemoval?.mode).toBe('remove');
    expect(() => store.taskExecutions.scopes.spawnScope(rec.id).command('echo', ['hi'])).toThrow(/remove has begun/);

    // Once the foreign controller exits, explicit retry of DELETE succeeds.
    const foreignExited = new Promise<void>(resolve => foreign.once('exit', () => resolve()));
    process.kill(-foreign.pid!, 'SIGKILL');
    await foreignExited;
    const retryRes = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual({ id: rec.id, state: 'complete', removedWorktree: true, removedHistory: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(store.getRun(rec.id)).toBeUndefined();
  });

  it('DELETE /runs/:id stops live scoped process on a project task without touching repoRoot', async () => {
    const rec = store.createRun({ title: 'project task', workflow: 'quick-task', task: 'run', steps: [] });
    setRunStatus(store, rec.id, RUN_STATUS.done, { worktree: false, workspace: { kind: 'project' } });
    const child = spawnHoldProcess();
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    liveChildren.push(child);
    store.taskExecutions.scopes.spawnScope(rec.id).started(child.pid!);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: rec.id, state: 'complete', removedWorktree: false, removedHistory: true });
    await exited;
    expect(isPidAlive(child.pid!)).toBe(false);
    expect(existsSync(join(repoRoot, 'base.txt'))).toBe(true);
    expect(store.getRun(rec.id)).toBeUndefined();
  });

  it('DELETE /runs/:id discards dirty files and unlanded commits on operator delete (D1)', async () => {
    const { rec, wt } = await seedPlainWorktreeTask();
    writeFileSync(join(wt.path, 'unlanded.txt'), 'commit\n');
    execFileSync('git', ['add', 'unlanded.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'unlanded'], { cwd: wt.path });
    writeFileSync(join(wt.path, 'dirty.txt'), 'uncommitted\n');

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: rec.id, state: 'complete', removedWorktree: true, removedHistory: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(store.getRun(rec.id)).toBeUndefined();
  });

  it('DELETE /runs/:id deletes a legacy task whose recorded worktreePath no longer exists (moved repo)', async () => {
    const rec = store.createRun({ title: 'moved legacy', workflow: 'quick-task', task: 'work', steps: [] });
    const branch = `cez/${rec.id.slice(0, 8)}`;
    execFileSync('git', ['branch', branch, 'main'], { cwd: repoRoot });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: join('/nonexistent-old-repo', '.ai/squawk/worktrees', rec.id), branch, workspace: undefined,
    });
    const res = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: rec.id, state: 'complete', removedWorktree: true, removedHistory: true });
    expect(store.getRun(rec.id)).toBeUndefined();
    expect(() => execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoRoot })).toThrow();
  });

  it('DELETE /runs/:id returns 409 UNREADABLE_RUN_ERROR when the row is unreadable', async () => {
    const badId = randomUUID();
    const corruptDir = join(repoRoot, '.ai/squawk/runs');
    mkdirSync(corruptDir, { recursive: true });
    vi.spyOn(store, 'isUnreadable').mockImplementation(id => id === badId);
    const res = await apiRequest(app, `/api/v1/runs/${badId}`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('could not be read');
  });

  it('DELETE /runs/:id removes plain owned receipt and cleanup checkpoint after verified deletion (B2)', async () => {
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const rec = store.createRun({ title: 'plain-receipted-del', workflow: 'quick-task', task: 'work', steps: [] });
    const planned = rec.workspace!;
    if (planned.kind !== 'owned') throw new Error('expected owned workspace');
    const owned = await createOwnedWorkspace(repoRoot, rec.id, baseSha, {
      ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
      path: planned.path, branch: planned.branch, baselineSha: baseSha,
    });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: owned.path,
      branch: owned.branch,
      baseBranch: 'main',
      workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: baseSha },
    });
    const loc = await receiptLocation(repoRoot, owned);
    expect(existsSync(loc)).toBe(true);

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: rec.id, state: 'complete', removedWorktree: true, removedHistory: true });
    expect(store.getRun(rec.id)).toBeUndefined();
    expect(existsSync(owned.path)).toBe(false);
    expect(existsSync(loc)).toBe(false);
    expect(existsSync(loc.replace(/\.json$/, '.cleanup.json'))).toBe(false);
  });
});
