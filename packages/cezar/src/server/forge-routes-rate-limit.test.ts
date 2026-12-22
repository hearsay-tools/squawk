import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForgeRateLimitedError, type ForgeProjectClient } from '../core/forge-registry.ts';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { fakeForge, FAKE_FORGE_REMOTE, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

const manager = { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager;

describe('forge routes degrade ForgeRateLimitedError quietly instead of returning 500', () => {
  let dir: string;
  let store: RunStore;
  let app: Hono;
  const now = Date.parse('2026-12-18T12:00:00Z');
  const until = now + 90_000;

  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ['Date'] });
    vi.stubEnv('HSQ_DRY_RUN', '');
    dir = mkdtempSync(join(tmpdir(), 'hsq-forge-rl-'));
    mkdirSync(join(dir, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(dir, '.ai/squawk'));
    const rateLimited = async (): Promise<never> => {
      throw new ForgeRateLimitedError('GitHub rate limit; next request after 2026-12-18T12:01:30.000Z.', until);
    };
    const baseForge = fakeForge();
    const wrappedForge = {
      ...baseForge,
      open: (input: { repoRoot: string; remote: typeof FAKE_FORGE_REMOTE }): ForgeProjectClient => ({
        ...baseForge.open(input),
        list: rateLimited,
        item: rateLimited,
        pullRequestComments: rateLimited,
        issueComments: rateLimited,
        commentCounts: rateLimited,
        checks: rateLimited,
        searchItems: rateLimited,
        refStatus: rateLimited,
        prMergeState: rateLimited,
        prDiff: rateLimited,
        prOverview: () => ({ size: rateLimited(), reviews: rateLimited(), threads: rateLimited() }),
      }),
    };
    app = createApp({
      home: testHome(),
      repoRoot: dir,
      store,
      manager,
      version: '0.0.0-test',
      projectForge: projectForgeOf(wrappedForge, FAKE_FORGE_REMOTE),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['/api/v1/github', { available: false, issues: [], prs: [] }],
    ['/api/v1/github/comments/pr/42', { available: false, comments: [] }],
    ['/api/v1/github/comments/issue/42', { available: false, comments: [] }],
    ['/api/v1/github/items/pr/42', { available: false }],
    ['/api/v1/github/checks?prs=42', { available: false }],
    ['/api/v1/github/comment-counts?kind=pr&numbers=42', { available: false }],
    ['/api/v1/github/search?kind=pr&q=bug', { available: false, items: [] }],
    ['/api/v1/github/ref-status?prs=42', { available: false, recheckAfterMs: 90_000 }],
    ['/api/v1/github/prs/42/merge-state', { available: false }],
    ['/api/v1/github/prs/42/changes', { available: false }],
    ['/api/v1/github/prs/42/facts', { available: false }],
  ])('returns 200 quiet-degrade envelope for %s when rate-limited', async (path, expected) => {
    const res = await apiRequest(app, path);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ...expected, reason: expect.stringMatching(/rate limit/i) });
  });
});
