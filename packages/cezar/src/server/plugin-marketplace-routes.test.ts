import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginMarketplaceResponse } from '@open-mercato/cezar-contract/plugin-marketplace';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createPluginMarketplaceRoutes } from './plugin-marketplace-routes.ts';
import { createApp } from './server.ts';

sealTestRunners(claudeRunner);

const ROUTE = '/plugins/marketplace';
const EMPTY: PluginMarketplaceResponse = {
  entries: [],
  sources: {
    npm: { state: 'ok', syncedAt: null, refreshing: false, retryAt: null },
    github: { state: 'ok', syncedAt: null, refreshing: false, retryAt: null },
  },
};

function routes() {
  const browse = vi.fn(async (_query: string, _refresh: boolean) => EMPTY);
  return { browse, app: createPluginMarketplaceRoutes({ browse }) };
}

describe('GET /plugins/marketplace', () => {
  it.each([
    ['', '', false], ['?q=notes&refresh=1', 'notes', true], ['?q=notes&refresh=0', 'notes', false], ['?q=one&q=two', 'one', false], [`?q=${'x'.repeat(100)}`, 'x'.repeat(100), false],
  ])('reads "%s"', async (search, query, refresh) => {
    const { app, browse } = routes();
    const response = await app.request(`${ROUTE}${search}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(browse.mock.calls).toEqual([[query, refresh]]);
  });

  it('refuses a query over 100 characters before any read', async () => {
    const { app, browse } = routes();
    const response = await app.request(`${ROUTE}?q=${'x'.repeat(101)}`);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'q: at most 100 characters' });
    expect(browse).not.toHaveBeenCalled();
  });
});

describe('the mounted route', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  const offline = () => {
    const fetched = vi.fn(async () => { throw new TypeError('offline'); });
    vi.stubGlobal('fetch', fetched);
    return fetched;
  };

  it('is behind the Host guard of ADR 0046 and gives another origin no read right', async () => {
    const fetched = offline();
    const app = createApp({ home: testHome(), version: '0.19.0' });
    expect((await app.request(`/api/v1${ROUTE}`, { headers: { host: 'evil.example' } })).status).toBe(403);
    expect(fetched).not.toHaveBeenCalled();
    const response = await apiRequest(app, `/api/v1${ROUTE}`, { headers: { origin: 'https://evil.example' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('answers a hosted cockpit without settingsAdmin', async () => {
    offline();
    vi.stubEnv('HSQ_REMOTE', '1');
    const response = await createApp({ home: testHome(), version: '0.19.0' }).request(`/api/v1${ROUTE}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ entries: [], sources: { npm: { state: 'offline' }, github: { state: 'offline' } } });
  });
});
