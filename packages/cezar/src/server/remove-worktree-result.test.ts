// real-clock: tests drive real git worktrees via HTTP routes without clock-dependent calendar math.
import '../built-in-run-slots.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { createWorktree } from '../git-worktree.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { readPublicTaskResult } from '../runs/task-result-builder.ts';
import { captureTaskResultBeforeRemoval } from '../runs/task-result-preparation.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { claimsManager, GIT_ID, removeWorktreesRepo, worktreesRepo } from './worktrees-api.testkit.ts';

describe('POST /runs/:id/remove-worktree result capture (E2 S2)', { timeout: 30_000 }, () => {
  let repoRoot: string;
  let cezHome: string;
  let store: RunStore;
  let app: Hono;
  const savedHome = process.env.HSQ_HOME;

  beforeEach(async () => {
    ({ repoRoot, cezHome } = await worktreesRepo());
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    app = createApp({ home: testHome(), repoRoot, store, manager: claimsManager(store), version: '0.0.0-test' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    removeWorktreesRepo({ repoRoot, cezHome }, savedHome);
  });

  it('captures and commits the task diff before removing the worktree and marks workspace/head deleted', async () => {
    const rec = store.createRun({ title: 'remove wt', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    writeFileSync(join(wt.path, 'removed-wt.txt'), 'kept in snapshot\n');
    execFileSync('git', ['add', 'removed-wt.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'work'], { cwd: wt.path });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    store.eventLog.appendEvent(rec.id, { type: 'text', text: 'Ready to remove worktree.' });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(store.getRun(rec.id)?.worktreePath).toBeUndefined();
    expect(store.getRun(rec.id)?.branch).toBeUndefined();

    const stored = store.taskResults.readTaskResult(rec.id);
    expect(stored?.diffSnapshot).toContain('removed-wt.txt');
    expect(stored?.diffSnapshot).toContain('+kept in snapshot');
    expect(stored?.result).toMatchObject({
      taskId: rec.id,
      workspace: { kind: 'owned', state: 'deleted', branch: wt.branch },
      head: { state: 'deleted', reason: 'missing', sha: headSha },
      diff: { state: 'available', truncated: false },
      summary: { state: 'available', text: 'Ready to remove worktree.' },
    });

    const publicResult = await readPublicTaskResult(repoRoot, store, store.getRun(rec.id)!, { includeDiff: true });
    expect(publicResult).toMatchObject({
      source: 'stored',
      workspace: { kind: 'owned', state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', sha: headSha },
      diff: { state: 'available', patch: expect.stringContaining('+kept in snapshot') },
    });
  });

  it('fails closed with 409 and keeps the worktree when result capture fails (even if body passes discardWork)', async () => {
    const rec = store.createRun({ title: 'broken remove', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z',
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      workspace: undefined,
    });
    rmSync(join(wt.path, '.git'), { force: true });

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ discardWork: true }),
    });
    expect(res.status).toBe(409);
    expect(existsSync(wt.path)).toBe(true);
    expect(store.getRun(rec.id)?.worktreePath).toBe(wt.path);
    expect(store.getRun(rec.id)?.branch).toBe(wt.branch);
  });

  it('refuses manual worktree removal with 409 when live Git fails even if an earlier snapshot exists', async () => {
    const rec = store.createRun({ title: 'stale-manual', workflow: 'quick-task', task: 'edit', steps: [] });
    const wt = await createWorktree(repoRoot, rec.id, 'main');
    setRunStatus(store, rec.id, RUN_STATUS.done, { worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined });
    writeFileSync(join(wt.path, 'work.txt'), 'v1\n');
    await captureTaskResultBeforeRemoval(repoRoot, store, store.getRun(rec.id)!);

    writeFileSync(join(wt.path, 'work.txt'), 'v2\n');
    writeFileSync(join(wt.path, '.git'), 'gitdir: /nonexistent/broken\n');

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(existsSync(wt.path)).toBe(true);
  });

  it('returns 409 for an unreadable runs.db row', async () => {
    const dataDir = join(repoRoot, '.ai/squawk');
    const rec = store.createRun({ title: 'corrupt', workflow: 'quick-task', task: 'edit', steps: [] });
    setRunStatus(store, rec.id, RUN_STATUS.done);
    store.close();
    overwriteRunColumns(dataDir, rec.id, { data: '{not-json' });
    store = RunStore.open(dataDir);
    app = createApp({ home: testHome(), repoRoot, store, manager: claimsManager(store), version: '0.0.0-test' });

    const res = await apiRequest(app, `/api/v1/runs/${rec.id}/remove-worktree`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: string }).toMatchObject({ error: expect.stringContaining('could not be read') });
    expect((await apiRequest(app, `/api/v1/runs/${randomUUID()}/remove-worktree`, { method: 'POST' })).status).toBe(404);
  });
});
