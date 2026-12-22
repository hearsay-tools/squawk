import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { takeRunExitViolations } from '../runs/run-exits.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { __clearPullRequestStatusesForTests } from './forge-pr-states.ts';
import { fakeForge, FAKE_FORGE_REMOTE, projectForgeOf, type FakeForge } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

/**
 * Forge callers dispatch through the project's matched forge (spec 2026-11-28-forge-plugin-seam,
 * S3): a fake forge with only the required members on a custom host opens the draft PR, serves
 * PR comments and PR state, and answers `available: false` on the routes it does not cover.
 */

// real-clock: the merge time below is a stored fact; nothing compares it with the clock.
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
const manager = { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager;
const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

describe('forge dispatch through a fake forge', () => {
  let dir: string;
  let worktree: string;
  let bare: string;
  let store: RunStore;
  let forge: FakeForge;
  let app: Hono;

  const build = (definition: FakeForge) => {
    forge = definition;
    app = createApp({ home: testHome(), repoRoot: dir, store, manager, version: '0.0.0-test', projectForge: projectForgeOf(forge, FAKE_FORGE_REMOTE) });
  };

  beforeEach(() => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    __clearPullRequestStatusesForTests();
    dir = mkdtempSync(join(tmpdir(), 'cez-forge-dispatch-'));
    mkdirSync(join(dir, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(dir, '.ai/squawk'));
    bare = join(dir, 'remote.git');
    worktree = join(dir, 'worktree');
    git(dir, ['init', '--bare', '-q', bare]);
    mkdirSync(worktree);
    git(worktree, ['init', '-q', '-b', 'cez/publish']);
    writeFileSync(join(worktree, 'a.txt'), 'base\n');
    git(worktree, ['add', '-A']);
    git(worktree, [...GIT_ID, 'commit', '-q', '-m', 'base']);
    git(worktree, ['remote', 'add', 'origin', bare]);
    build(fakeForge());
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    expect(takeRunExitViolations()).toEqual([]);
  });

  const seedReview = () => {
    const id = store.createRun({ title: 'publish it', task: 'publish', workflow: 'quick-task', steps: [] }).id;
    setRunStatus(store, id, RUN_STATUS.review, { worktreePath: worktree, branch: 'cez/publish' });
    return id;
  };

  it('saves, pushes, then asks the forge to create the PR and records the URL it returns', async () => {
    writeFileSync(join(worktree, 'b.txt'), 'final work\n');
    let pushedAtCreate: string | undefined;
    build(fakeForge({
      createPullRequest: () => {
        pushedAtCreate = git(bare, ['rev-parse', 'refs/heads/cez/publish']).trim();
        return { ok: true, url: 'https://git.example.com/o/r/pulls/7' };
      },
    }));
    const id = seedReview();

    const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ url: 'https://git.example.com/o/r/pulls/7', dryRun: false });
    expect(forge.created).toEqual([{ branch: 'cez/publish', title: 'publish it', body: expect.stringContaining('publish'), draft: true }]);
    // The autosave committed the final work and the push published it before the forge call.
    expect(pushedAtCreate).toBe(git(worktree, ['rev-parse', 'HEAD']).trim());
    expect(git(worktree, ['show', '--name-only', '--format=', 'HEAD']).trim()).toBe('b.txt');
    expect(store.getRun(id)).toMatchObject({ status: RUN_STATUS.done, pullRequestUrl: 'https://git.example.com/o/r/pulls/7' });
  });

  it('refuses a URL the forge cannot read back, and records no PR', async () => {
    build(fakeForge({ createPullRequest: () => ({ ok: true, url: 'https://elsewhere.example.com/o/r/pull/7' }) }));
    const id = seedReview();

    const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'forge returned no PR URL', manual: 'git merge cez/publish' });
    expect(store.getRun(id)).toMatchObject({ status: RUN_STATUS.review });
    expect(store.getRun(id)?.pullRequestUrl).toBeUndefined();
  });

  it('passes the forge error through and records no PR', async () => {
    build(fakeForge({ createPullRequest: () => ({ ok: false, error: 'forge said no' }) }));
    const id = seedReview();

    const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'forge said no', manual: 'git merge cez/publish' });
    expect(store.getRun(id)?.pullRequestUrl).toBeUndefined();
  });

  it('formats the dry-run URL with the forge and neither pushes nor calls it', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    const id = seedReview();

    const res = await apiRequest(app, `/api/v1/runs/${id}/pr`, { method: 'POST' });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ url: 'https://git.example.com/o/r/pulls/777', dryRun: true });
    expect(forge.created).toEqual([]);
    expect(git(bare, ['branch', '--list'])).toBe('');
  });

  it('answers the routes the forge does not cover with available: false, and comments from its required call', async () => {
    const unavailable = (body: unknown) => expect(body).toMatchObject({ available: false, reason: expect.stringContaining('Forge `fake` cannot') });
    unavailable(await (await apiRequest(app, '/api/v1/github')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/search?kind=pr&q=x')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/items/pr/7')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/checks?prs=7')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/comment-counts?kind=pr&numbers=7')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/prs/7/merge-state')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/prs/7/changes')).json());
    unavailable(await (await apiRequest(app, '/api/v1/github/comments/issue/7')).json());

    const comments = await apiRequest(app, '/api/v1/github/comments/pr/7');
    expect(comments.status).toBe(200);
    expect(await comments.json()).toMatchObject({ available: true, comments: [{ id: 7, body: 'comment on 7' }] });

    const merge = await apiRequest(app, '/api/v1/github/prs/7/merge', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'squash', expectedHeadSha: 'a'.repeat(40) }),
    });
    expect(merge.status).toBe(409);
    expect(await merge.json()).toEqual({ error: 'Forge `fake` cannot merge pull requests.' });
  });

  it('answers the facts of a PR with its head alone when the forge has no other read', async () => {
    forge.pulls.set(7, { number: 7, state: 'open', headSha: 'a'.repeat(40), headRef: 'cez/a', baseRef: 'main' });
    const res = await apiRequest(app, '/api/v1/github/prs/7/facts');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ available: true, facts: { number: 7, head: { available: true, sha: 'a'.repeat(40) } } });
    expect(await (await apiRequest(app, '/api/v1/github/prs/7/facts')).json()).not.toHaveProperty('facts.size');
    expect((await apiRequest(app, '/api/v1/github/prs/x/facts')).status).toBe(400);
  });

  it('shows task PR state through GET /github/ref-status from readPullRequest, issues unknown', async () => {
    forge.pulls.set(7, { number: 7, state: 'merged', headSha: 'a'.repeat(40), headRef: 'cez/a', baseRef: 'main', mergedAt: '2026-11-28T00:00:00.000Z' });
    forge.pulls.set(8, { number: 8, state: 'open', headSha: 'b'.repeat(40), headRef: 'cez/b', baseRef: 'main' });
    const read = vi.spyOn(forge, 'readPullRequest');

    const res = await apiRequest(app, '/api/v1/github/ref-status?prs=7,8,9&issues=3');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: true, prs: { 7: 'merged', 8: 'open' }, issues: {}, recheckAfterMs: 60_000 });
    expect(read.mock.calls.map(([identity]) => identity)).toEqual([7, 8, 9].map(number => ({ ...FAKE_FORGE_REMOTE, number })));
    // A second read inside the cache window asks only the PR the forge did not answer.
    await apiRequest(app, '/api/v1/github/ref-status?prs=7,8,9');
    expect(read).toHaveBeenCalledTimes(4);
  });
});
