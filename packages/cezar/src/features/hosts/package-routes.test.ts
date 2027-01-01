import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { createPluginMarketplaceRoutes } from '../../server/plugin-marketplace-routes.ts';
import { addHost, hostRevision, recordHostInstallId, removeHost, getHostById } from './registry.ts';
import { createHostsRoutes } from './routes.ts';
import { hostEntryFingerprint } from './supervisor.ts';

const path = '/hosts/box/packages/';
const review = { action: 'review-install', source: 'notes' } as const;
const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

function fixture() {
  const home = Home.sandbox(storeRoot());
  addHost(home, { sshAlias: 'box' });
  const installId = randomUUID();
  recordHostInstallId(home, 'box', installId);
  const entry = getHostById(home, 'box').host!;
  const live = { admin: true, allowed: true, local: false, generation: randomUUID(), connectionId: randomUUID(), installId, port: 4321 };
  const start = vi.fn(() => ({ ok: true as const, operation: { id: randomUUID(), request: review, state: 'running' as const, startedAt: new Date().toISOString() } }));
  const target = () => createPluginMarketplaceRoutes({
    settingsAdmin: () => live.allowed, localHandoff: () => live.local,
    identity: () => ({ generation: live.generation, installId: live.installId, port: live.port, version: '1.0.0' }),
    management: { installed: () => ({ plugins: [] }), current: () => null, start },
    discovery: { browse: vi.fn() },
  });
  const send = vi.fn(async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    expect(url.origin).toBe('http://127.0.0.1:12345');
    expect(request.redirect).toBe('error');
    return target().fetch(new Request(request.url.replace('/api/v1', ''), request));
  });
  const app = createHostsRoutes({ home, capabilities: () => ({ settingsAdmin: live.admin }), packageFetch: send,
    supervisorManager: {
      getState: () => ({ hostId: 'box', updatedAt: '', state: 'connected', connectionId: live.connectionId, remotePort: 4321, remoteInstallId: installId, remoteVersion: '1.0.0' }),
      getTrackedFingerprint: () => hostEntryFingerprint(entry), getTunnelPort: () => 12345,
    },
  });
  const binding = { revision: hostRevision(entry), connectionId: live.connectionId };
  const query = new URLSearchParams(binding).toString();
  const bound = { ...binding, generation: live.generation };
  return { app, live, home, send, start, query, bound, submit: () => app.request(path + 'operations', post({ ...bound, request: review })) };
}

afterEach(cleanStoreRoots);

describe('direct host packages', () => {
  it('uses the verified listener for instructions, never the forwarding port; read-only grants no operation access', async () => {
    const { app, live, query, bound, submit, start } = fixture();
    live.allowed = false;
    const response = await app.request(`${path}installed?${query}`);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ plugins: [], target: { settingsAdmin: false, port: 4321, generation: live.generation } });
    expect((await app.request(`${path}operations/current?${new URLSearchParams(bound)}`)).status).toBe(409);
    expect((await submit()).status).toBe(409);
    expect(start).not.toHaveBeenCalled();
    live.allowed = true;
    expect((await submit()).status).toBe(202);
    expect(start.mock.calls).toEqual([[review, { hostDetails: false }]]);
  });

  it.each(['admin', 'tunnel', 'restart', 'port', 'installation', 'local', 'removed'])('rejects a changed %s without a start', async change => {
    const { live, home, submit, start } = fixture();
    if (change === 'admin') live.admin = false;
    if (change === 'tunnel') live.connectionId = randomUUID();
    if (change === 'restart') live.generation = randomUUID();
    if (change === 'port') live.port++;
    if (change === 'installation') live.installId = randomUUID();
    if (change === 'local') live.local = true;
    if (change === 'removed') removeHost(home, 'box');
    expect((await submit()).status).toBe(409);
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses missing, duplicate, encoded and extra fields and upgrades before sending anything', async () => {
    const { app, send, query, bound } = fixture();
    for (const suffix of ['', `?${query}&connectionId=${bound.connectionId}`, `?${query}&extra=1`]) {
      expect((await app.request(path + 'installed' + suffix)).status).toBe(400);
    }
    expect((await app.request(`${path}installed?${query}`, { headers: { upgrade: 'websocket' } })).status).toBe(400);
    expect((await app.request(`/hosts/%62ox/packages/installed?${query}`)).ok).toBe(false);
    expect((await app.request(`${path}installed?${query}`, { method: 'HEAD' })).ok).toBe(false);
    for (const request of [{ action: 'remove', id: 'notes' }, { ...review, source: './folder' }]) {
      expect((await app.request(path + 'operations', post({ ...bound, request }))).status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a late reply on grant loss even when the target accepted the request', async () => {
    const { live, send, submit, start } = fixture();
    const dispatch = send.getMockImplementation()!;
    send.mockImplementation(async request => {
      const answer = await dispatch(request);
      if (request.method === 'POST') live.admin = false;
      return answer;
    });
    const result = await submit();
    expect(result.status).toBe(502);
    expect(await result.text()).toContain('did not confirm');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not trust an unbound refusal after dispatch', async () => {
    const { send, submit, start } = fixture();
    const dispatch = send.getMockImplementation()!;
    send.mockImplementation(async request => {
      const answer = await dispatch(request);
      return request.method === 'POST' ? Response.json({ error: 'private' }, { status: 409 }) : answer;
    });
    expect((await submit()).status).toBe(502);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('allows transport time after the discovery wait and keeps read errors separate from unconfirmed changes', async () => {
    const { app, live, send, bound, query } = fixture();
    const source = { state: 'ok', syncedAt: null, refreshing: true, retryAt: null };
    const listing = { entries: [], sources: { npm: source, github: source } };
    const target = { generation: live.generation, settingsAdmin: true, port: live.port };
    // Simulate delivery just after discovery returns its ten-second snapshot, without sleeping.
    const deadline = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => ms <= 10_000 ? AbortSignal.abort() : new AbortController().signal);
    try {
      for (const refresh of ['', '&refresh=1']) {
        send.mockImplementationOnce(async request => {
          request.signal.throwIfAborted();
          return Response.json(listing, { headers: { 'x-hsq-package-target': JSON.stringify(target) } });
        });
        const response = await app.request(`${path}marketplace?${new URLSearchParams(bound)}${refresh}`);
        expect(await response.json()).toEqual(listing);
      }
      expect(deadline).toHaveBeenCalledTimes(2);
    } finally { deadline.mockRestore(); }
    for (const suffix of [`installed?${query}`, `operations/current?${new URLSearchParams(bound)}`, `marketplace?${new URLSearchParams(bound)}`]) {
      send.mockRejectedValueOnce(new Error('private'));
      const answer = await app.request(path + suffix);
      expect(answer.status).toBe(502);
      expect(await answer.json()).toEqual({ error: 'Could not read package information from the selected host. Try again.' });
    }
  });

  it('allows only public package links and matching install commands in read-only discovery', async () => {
    const { live, app, send, bound } = fixture();
    live.allowed = false;
    const source = { state: 'ok', syncedAt: null, refreshing: false, retryAt: null };
    const entry = {
      name: 'notes', id: 'npm:notes', description: null, version: null, tier: 'third-party', format: 'npm', compatible: true,
      squawkEngine: '*', deprecated: null, npm: { name: 'notes', url: 'https://www.npmjs.com/package/notes', integrity: null }, github: null,
      installSource: 'notes', installCommand: 'hsq plugins install notes',
    };
    const browse = async (item: unknown) => {
      const target = { generation: live.generation, settingsAdmin: false, port: live.port };
      send.mockResolvedValueOnce(Response.json({ entries: [item], sources: { npm: source, github: source } }, {
        headers: { 'x-hsq-package-target': JSON.stringify(target) },
      }));
      return app.request(`${path}marketplace?${new URLSearchParams({ ...bound, q: 'a&b', refresh: '1' })}`);
    };
    expect((await browse(entry)).status).toBe(200);
    expect(send.mock.calls[0]![0].url).toBe('http://127.0.0.1:12345/api/v1/plugins/marketplace?q=a%26b&refresh=1');
    for (const invalid of [
      { ...entry, npm: { ...entry.npm, url: 'https://private.example/notes' } },
      { ...entry, github: { fullName: 'org/notes', stars: 0, url: 'file:///private' } },
      { ...entry, installSource: 'file:private' }, { ...entry, installCommand: 'hsq plugins install other' },
    ]) expect((await browse(invalid)).status).toBe(502);
  });

  it('refuses before dispatch if the probe fails and treats a partial start reply as unknown', async () => {
    const { send, submit, start } = fixture();
    send.mockRejectedValueOnce(new Error('unavailable'));
    expect((await submit()).status).toBe(409);
    expect(start).not.toHaveBeenCalled();
    const dispatch = send.getMockImplementation()!;
    send.mockImplementation(async request => {
      const answer = await dispatch(request);
      if (request.method !== 'POST') return answer;
      return new Response('{', { status: 202, headers: answer.headers });
    });
    expect((await submit()).status).toBe(502);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('rejects unsupported, redirected or malformed answers without relaying private response fields', async () => {
    const { app, send, query } = fixture();
    for (const response of [Response.json({ plugins: [] }), Response.redirect('https://example.com'), new Response('{')]) {
      if (response.status === 200) response.headers.set('x-private', 'secret');
      send.mockResolvedValueOnce(response);
      const answer = await app.request(`${path}installed?${query}`);
      expect(answer.ok).toBe(false);
      expect(answer.headers.get('x-private')).toBeNull();
      expect(answer.headers.get('location')).toBeNull();
    }
  });
});
