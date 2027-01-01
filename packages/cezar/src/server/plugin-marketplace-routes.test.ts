// real-clock: the fixed times are data of an answer and of a grant; nothing compares them with the clock
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginOperation, PluginOperationRequest } from '@open-mercato/cezar-contract/plugin-management';
import type { PluginMarketplaceResponse } from '@open-mercato/cezar-contract/plugin-marketplace';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import type { View } from '../plugin-marketplace/manage/disclosure.ts';
import type { StartAnswer } from '../plugin-marketplace/manage/management.ts';
import { enableRemoteSettings } from '../remote-settings.ts';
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

const OPERATION: PluginOperation = { state: 'running', id: '0b0e3a52-5a3b-4a8e-9a43-2f7e0e3d6a11', request: { action: 'remove', id: 'notes' }, startedAt: '2026-12-25T10:00:00.000Z' };

function routes({ settingsAdmin = true, localHandoff = true } = {}) {
  const browse = vi.fn(async (_query: string, _refresh: boolean) => EMPTY);
  const management = {
    installed: vi.fn((_view: View) => ({ plugins: [] })), current: vi.fn((_view: View): PluginOperation | null => null),
    start: vi.fn((_request: PluginOperationRequest, _view: View): StartAnswer => ({ ok: true, operation: OPERATION })),
  };
  return { browse, management, app: createPluginMarketplaceRoutes({ discovery: { browse }, management, settingsAdmin: () => settingsAdmin, localHandoff: () => localHandoff }) };
}
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const DISABLED = { error: 'Plugin changes are disabled on this remote cockpit. Run `hsq remote-settings enable` on the host to allow them.' };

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

describe('GET /plugins/installed', () => {
  it.each([true, false])('needs no settingsAdmin and says whether the answer may name host paths (%s)', async localHandoff => {
    const { app, management } = routes({ settingsAdmin: false, localHandoff });
    const response = await app.request('/plugins/installed');
    expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([200, 'no-store', { plugins: [] }]);
    expect(management.installed.mock.calls).toEqual([[{ hostDetails: localHandoff }]]);
  });
});

describe('GET /plugins/operations/current', () => {
  it('gives the operation or null', async () => {
    const { app, management } = routes({ localHandoff: false });
    const none = await app.request('/plugins/operations/current');
    expect([none.status, none.headers.get('cache-control'), await none.json()]).toEqual([200, 'no-store', null]);
    management.current.mockReturnValue(OPERATION);
    expect(await (await app.request('/plugins/operations/current')).json()).toEqual(OPERATION);
    expect(management.current).toHaveBeenLastCalledWith({ hostDetails: false });
  });

  it('gives nothing without settingsAdmin', async () => {
    const { app, management } = routes({ settingsAdmin: false });
    const response = await app.request('/plugins/operations/current');
    expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([409, 'no-store', DISABLED]);
    expect(management.current).not.toHaveBeenCalled();
  });
});

describe('POST /plugins/operations', () => {
  it('starts the request', async () => {
    const { app, management } = routes({ localHandoff: false });
    const response = await app.request('/plugins/operations', post(OPERATION.request));
    expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([202, 'no-store', OPERATION]);
    expect(management.start.mock.calls).toEqual([[OPERATION.request, { hostDetails: false }]]);
  });

  it('gives 409 with the reason when it cannot start', async () => {
    const { app, management } = routes();
    management.start.mockReturnValue({ ok: false, error: 'Another plugin operation runs.' });
    const response = await app.request('/plugins/operations', post(OPERATION.request));
    expect([response.status, await response.json()]).toEqual([409, { error: 'Another plugin operation runs.' }]);
  });

  it.each([
    ...['./notes', '/srv/notes', '~/notes', 'file:notes', 'notes.tgz', 'https://example.com/notes.tgz', 'https://gitlab.com/ann/notes', 'https://ann:secret@github.com/ann/notes',
      'https://github.com/ann/..', 'https://github.com/ann/%2e%2e', '--registry=https://evil.example', 'notes --yes', 'notes@..'].map(source => ({ action: 'review-install', source })),
    { action: 'remove', id: '--json' }, { action: 'install', source: 'notes' }, { action: 'remove', id: 'notes', yes: true }, { action: 'list' }, 'text', null,
  ])('gives 400 for %j and starts nothing', async body => {
    const { app, management } = routes();
    const response = await app.request('/plugins/operations', post(body));
    expect([response.status, await response.json()]).toEqual([400, { error: expect.any(String) }]);
    expect(management.start).not.toHaveBeenCalled();
  });

  it('asks for settingsAdmin before it reads the body', async () => {
    const { app } = routes({ settingsAdmin: false });
    const response = await app.request('/plugins/operations', { method: 'POST', body: '{' });
    expect([response.status, response.headers.get('cache-control'), await response.json()]).toEqual([409, 'no-store', DISABLED]);
  });
});

/**
 * The routes of `app` that take a change without `settingsAdmin`. It throws when there is none to
 * check. Hono lists a middleware and a handler for every method alike as `ALL`, so each `ALL` path gets
 * a POST too: a path with only a middleware answers 404.
 */
async function openMutations(app: Hono): Promise<string[]> {
  const routes = app.routes.filter(({ method }) => method !== 'GET');
  if (routes.every(({ method }) => method === 'ALL')) throw new Error('the router has no mutation');
  const answers = await Promise.all(routes.map(async ({ method, path }) => {
    const response = await app.request(path.replace(/:\w+|\*/g, 'x'), { method: method === 'ALL' ? 'POST' : method });
    const refused = response.status === 409 && await response.text() === JSON.stringify(DISABLED);
    return { route: `${method} ${path}`, closed: refused || (method === 'ALL' && response.status === 404) };
  }));
  return [...new Set(answers.filter(answer => !answer.closed).map(answer => answer.route))];
}

describe('every mutation of the router', () => {
  it('is closed without settingsAdmin', async () => {
    const { app, management } = routes({ settingsAdmin: false });
    expect(await openMutations(app)).toEqual([]);
    expect(management.start).not.toHaveBeenCalled();
  });

  it('is found by the check when it is open', async () => {
    const { app } = routes({ settingsAdmin: false });
    expect(await openMutations(new Hono().route('/', app).delete('/plugins/installed/:id', c => c.json({})).post('/plugins/marketplace', c => c.json({})))).toEqual(expect.arrayContaining(['DELETE /plugins/installed/:id', 'POST /plugins/marketplace']));
    expect(await openMutations(new Hono().route('/', app).all('/plugins/x', c => c.json({})).all('/plugins/installed', c => c.json({})))).toEqual(['ALL /plugins/installed', 'ALL /plugins/x']);
    await expect(openMutations(new Hono().get('/plugins/installed', c => c.json({})))).rejects.toThrow('no mutation');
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

  it('closes the operations of a hosted cockpit until the host grants its port, and an older grant opens them', async () => {
    vi.stubEnv('HSQ_REMOTE', '1');
    const home = testHome();
    const app = createApp({ home, version: '0.19.0', bindHost: '127.0.0.1', squawkPort: () => 4321 });
    const current = async () => { const response = await app.request('/api/v1/plugins/operations/current'); return [response.status, await response.json()]; };
    expect(await current()).toEqual([409, DISABLED]);
    expect((await app.request('/api/v1/plugins/operations', post(OPERATION.request))).status).toBe(409);
    expect((await app.request('/api/v1/plugins/installed')).status).toBe(200);
    await enableRemoteSettings(4321, process.env, new Date('2026-01-01T00:00:00Z'), home);
    expect(await current()).toEqual([200, null]);
  });

  it('gives each path of the management routes to this router, and other paths of a plugin id do not match it', async () => {
    const app = createApp({ home: testHome(), version: '0.19.0' });
    const statuses = await Promise.all(['installed', 'operations/current', 'operations/other', 'installed/x'].map(async path => (await apiRequest(app, `/api/v1/plugins/${path}`)).status));
    expect(statuses).toEqual([200, 200, 404, 404]);
  });
});

describe('process-bound plugin changes', () => {
  it('drops the reply if the grant changes during marketplace discovery', async () => {
    const { management, browse } = routes();
    const peer = { installId: OPERATION.id, port: 4321, version: '1.0' };
    let release!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { enter = resolve; });
    let allowed = true;
    browse.mockImplementation(async () => { enter(); await gate; return EMPTY; });
    const app = createPluginMarketplaceRoutes({ management, discovery: { browse }, settingsAdmin: () => allowed,
      localHandoff: () => false, identity: () => ({ ...peer, generation: OPERATION.id }),
    });
    const reply = app.request(ROUTE, { headers: { 'x-hsq-package-peer': JSON.stringify(peer), 'x-hsq-package-generation': OPERATION.id } });
    await entered;
    allowed = false;
    release();
    expect((await reply).status).toBe(409);
  });

  it('refuses a stale local confirmation and rechecks the grant after parsing', async () => {
    const { management, browse } = routes();
    const generation = OPERATION.id;
    const grant = vi.fn(() => true);
    const app = createPluginMarketplaceRoutes({ management, discovery: { browse }, settingsAdmin: grant,
      localHandoff: () => true, identity: () => ({ generation }),
    });
    const request = { action: 'review-install', source: 'notes' };
    const change = (id: string) => app.request('/plugins/operations', post({ generation: id, request }));
    expect((await change('c459ebce-b582-47ce-b56e-c59e1aa054cc')).status).toBe(409);
    grant.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect((await change(generation)).status).toBe(409);
    expect(management.start).not.toHaveBeenCalled();
    expect((await change(generation)).status).toBe(202);
  });
});
