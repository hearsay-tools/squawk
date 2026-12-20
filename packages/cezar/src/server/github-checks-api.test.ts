import '../built-in-wait-kinds.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import type { GithubChecksData } from '@open-mercato/cezar-contract/github';
import { createApp } from './server.ts';
import { githubProjectForge } from '../features/github/forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';

const ghInteractive = vi.hoisted(() => vi.fn());
vi.mock('../features/github/github-cli.ts', async (original) => ({
  ...await original<typeof import('../features/github/github-cli.ts')>(), ghInteractive,
}));

/**
 * `GET /api/v1/github/checks?prs=…` (#664). The contract under test: the `prs` list is zod-free but
 * strictly validated at the boundary (positive integers, non-empty, ≤100 — 400 on anything else,
 * never a throw), and — driven through `HSQ_DRY_RUN=1` so no `gh` is touched — a `GithubChecksData`
 * payload mapping each requested PR number to its glyph. The gh-shelling and degrade paths live in
 * the driver; here we prove the route wiring and the param gate.
 */
describe('the github checks API', () => {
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
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-ghchecks-'));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    app = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: '0.0.0-test', projectForge: githubProjectForge() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    ghInteractive.mockReset();
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('returns a number → glyph map for the requested PRs (dry-run mock)', async () => {
    // The dry-run catalog has PR #128 passing and PR #124 failing.
    const res = await apiRequest(app, '/api/v1/github/checks?prs=128,124');
    expect(res.status).toBe(200);
    const body = (await res.json()) as GithubChecksData;
    expect(body.available).toBe(true);
    if (!body.available) throw new Error('expected available');
    expect(body.checks[128]).toBe('passing');
    expect(body.checks[124]).toBe('failing');
  });

  it('preserves checks on a GraphQL outage, evicts on denial and accepts real null glyphs', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    const reply = (p0: unknown) => JSON.stringify({ data: { repository: { p0 } } });
    ghInteractive.mockResolvedValueOnce('acme/demo')
      .mockResolvedValueOnce(reply({ commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] } }))
      .mockRejectedValueOnce(new Error('HTTP 503 unavailable'))
      .mockRejectedValueOnce(Object.assign(new Error('Command failed: gh api graphql'), { stderr: 'HTTP 403 forbidden' }))
      .mockResolvedValueOnce(reply(null));
    const read = async (suffix = '') => (await apiRequest(app, `/api/v1/github/checks?prs=42${suffix}`)).json();
    const good = { available: true, checks: { 42: 'passing' } };
    expect(await read()).toMatchObject({ ...good, sync: { status: 'fresh' } });
    expect(await read('&refresh=1')).toMatchObject({ ...good, sync: { status: 'stale', error: 'HTTP 503 unavailable' } });
    expect(await read()).toMatchObject({ ...good, sync: { status: 'stale' } });
    const denied = await read('&refresh=1');
    expect(denied).toMatchObject({ available: false, reason: 'HTTP 403 forbidden' });
    expect(denied).not.toHaveProperty('checks');
    expect(await read()).toMatchObject({ available: true, checks: { 42: null }, sync: { status: 'fresh' } });
    expect(ghInteractive).toHaveBeenCalledTimes(5);
  });

  it('rejects missing, malformed and over-limit PR lists', async () => {
    const many = Array.from({ length: 101 }, (_, i) => i + 1).join(',');
    for (const query of ['', '?prs=12,abc', '?prs=', `?prs=${many}`, '?prs=0', '?prs=-3']) {
      const res = await apiRequest(app, `/api/v1/github/checks${query}`);
      expect(res.status, query).toBe(400);
    }
  });
});
