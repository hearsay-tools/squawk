import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import type { GithubCommentsData } from '@open-mercato/cezar-contract/github';
import { createApp } from './server.ts';
import { githubProjectForge } from '../features/github/forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';

/**
 * `GET /api/v1/github/comments/:kind/:number` (#499 Phase 2). The contract under test: zod-validated
 * params (400 on garbage, never a throw), and — driven through `HSQ_DRY_RUN=1` so no `gh` is
 * touched — a `ForgeCommentsData` payload for a valid issue/PR request. The gh-shelling and the
 * degrade paths live in the driver; here we prove the route wiring and the param gate.
 */
describe('the github comments API', () => {
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;
  const prevDryRun = process.env.HSQ_DRY_RUN;

  beforeAll(() => {
    process.env.HSQ_DRY_RUN = '1';
  });
  afterAll(() => {
    if (prevDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = prevDryRun;
  });

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-ghcomments-'));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    app = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: '0.0.0-test', projectForge: githubProjectForge() });
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('returns issue and PR threads with a merge event only for the PR', async () => {
    const issueResponse = await apiRequest(app, '/api/v1/github/comments/issue/142');
    expect(issueResponse.status).toBe(200);
    const issue = (await issueResponse.json()) as GithubCommentsData;
    expect(issue.available).toBe(true);
    expect(issue.comments.length).toBeGreaterThan(0);
    const pr = (await (await apiRequest(app, '/api/v1/github/comments/pr/137')).json()) as GithubCommentsData;
    expect(pr.events!.some((e) => e.kind === 'merged')).toBe(true);
    expect(issue.events!.some((e) => e.kind === 'merged')).toBe(false);
  });

  it('rejects an unknown kind with 400 and an { error } body, not a throw', async () => {
    const res = await apiRequest(app, '/api/v1/github/comments/banana/1');
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toHaveProperty('error');
  });

  it('rejects a non-numeric / non-positive number with 400', async () => {
    expect((await apiRequest(app, '/api/v1/github/comments/issue/abc')).status).toBe(400);
    expect((await apiRequest(app, '/api/v1/github/comments/issue/0')).status).toBe(400);
    expect((await apiRequest(app, '/api/v1/github/comments/issue/-3')).status).toBe(400);
  });
});
