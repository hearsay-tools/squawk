import '../built-in-wait-kinds.testkit.ts';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { updateGuidanceSchema } from '@open-mercato/cezar-contract/update-guidance';
import { testHome } from '../home/test-home.testkit.ts';
import { disableRemoteSettings, enableRemoteSettings } from '../remote-settings.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

sealTestRunners();
const port = 4370;
const endpoint = '/api/v1/update-guidance';
const headers = { 'content-type': 'application/json', 'x-hsq-direct': '1' };
const inspect = { action: 'inspect' };
const version = '0.21.0';
function fixture(bindHost = '127.0.0.1', dev = false, running = version) {
  const home = testHome();
  const log = vi.fn();
  const app = createApp({ home, version: running, bindHost, squawkPort: () => port,
    guidance: { dev, log, target: () => ({ version: running, machine: 'studio', listener: `127.0.0.1:${port}` }),
      launch: { terminal: true, reason: 'Unsupported', inspect: async () => ({ identity: 'same', cwd: '/launch', options: " serve --repo 'other repo' --port 0", pin: null }) } },
  });
  const post = (body: object, extra = {}) => apiRequest(app, endpoint, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const open = async () => {
    const response = await post(inspect);
    expect(response.status).toBe(200);
    const result = updateGuidanceSchema.parse(await response.json());
    if (result.state !== 'inspected') throw new Error('Expected inspected');
    return result.id;
  };
  return { app, post, open, home, log };
}
function release() {
  return Response.json({ name: '@hearsay-tools/squawk', version: '2.0.0', dist: { integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } });
}
beforeEach(() => { vi.stubEnv('HSQ_REMOTE', undefined); });
afterEach(async () => {
  await disableRemoteSettings(process.env, undefined, testHome());
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('mounts only the direct workspace POST, matches the terminal result and keeps guidance out of health', async () => {
  const { app, open, post, log } = fixture();
  const id = await open();
  vi.stubGlobal('fetch', vi.fn(async () => release()));
  const res = await post({ action: 'review', id, channel: 'stable' });
  expect(res.headers.get('cache-control')).toBe('no-store');
  const answer = updateGuidanceSchema.parse(await res.json());
  if (answer.state !== 'ready') throw new Error('Not ready');
  expect(answer.command).toBe("npx -p @hearsay-tools/squawk@2.0.0 hsq serve --repo 'other repo' --port 0");
  expect(answer.message).toBe('This server: studio (127.0.0.1:4370). Running 0.21.0. Stable: 2.0.0. Run manually in /launch with the same shell environment.');
  expect(log).toHaveBeenCalledWith(`${answer.message}\n${answer.command}`);
  expect((await post({ action: 'review', id })).status).toBe(409);
  const health = await apiRequest(app, '/api/v1/health');
  expect(health.status).toBe(200);
  expect(await health.text()).not.toContain('/launch');
  expect((await apiRequest(app, '/api/v1/p/demo/update-guidance', { method: 'POST', headers, body: JSON.stringify(inspect) })).ok).toBe(false);
});

it('rejects forged fields, locked choices, absent direct header, foreign Origin and Host', async () => {
  const { open, post, log } = fixture();
  const id = await open();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const body of [{ ...inspect, hostId: 'target' }, { ...inspect, admin: true }, { action: 'review', id, url: 'https://other.invalid' },
    { action: 'review' }, { action: 'copy', id: 'invalid' }, { action: 'review', id, channel: 'other' }]) expect((await post(body)).status).toBe(400);
  expect((await post(inspect, { 'x-hsq-direct': '' })).status).toBe(409);
  expect((await post(inspect, { host: 'outside.invalid' })).status).toBe(403);
  expect((await post(inspect, { origin: 'https://other.invalid' })).status).toBe(403);
  expect((await post({ action: 'review', id, channel: 'dev' })).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
  expect(log).not.toHaveBeenCalled();
});

it('requires the actual hosted loopback port and invalidates replaced grants before lookup', async () => {
  vi.stubEnv('HSQ_REMOTE', '1');
  const { home, post, open } = fixture();
  await enableRemoteSettings(4321, process.env, new Date(0), home);
  const denied = await post(inspect);
  expect(denied.status).toBe(409);
  expect(await denied.text()).toContain('hsq remote-settings enable --port 4370');
  await enableRemoteSettings(port, process.env, new Date(0), home);
  const id = await open();
  const outside = await fixture('0.0.0.0').post(inspect);
  expect(outside.status).toBe(409);
  expect(await outside.text()).not.toContain('enable');
  await enableRemoteSettings(port, process.env, new Date(1), home);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  expect((await post({ action: 'review', id })).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
});

it('redacts a pending reply and suppresses terminal output after revocation', async () => {
  vi.stubEnv('HSQ_REMOTE', '1');
  const { home, post, open, log } = fixture();
  await enableRemoteSettings(port, process.env, new Date(), home);
  const id = await open();
  vi.stubGlobal('fetch', vi.fn(async () => { await disableRemoteSettings(process.env, port, home); return release(); }));
  const response = await post({ action: 'review', id, channel: 'stable' });
  expect(response.status).toBe(409);
  expect(await response.text()).not.toMatch(/studio|launch|npx/);
  expect(log).not.toHaveBeenCalled();
});

it('drops a pending Dev choice on a same-version, same-port restart without the opt-in', async () => {
  const running = '0.21.0-dev.13280';
  const first = fixture('127.0.0.1', true, running);
  const id = await first.open();
  const next = fixture('127.0.0.1', false, running);
  const fresh = await next.open();
  const fetch = vi.fn(async () => release());
  vi.stubGlobal('fetch', fetch);
  for (const token of [id, fresh]) expect((await next.post({ action: 'review', id: token, channel: 'dev' })).status).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
  const stable = await next.post({ action: 'review', id: await next.open(), channel: 'stable' });
  expect(await stable.json()).toMatchObject({ state: 'ready', dev: false, message: expect.stringContaining(`Running ${running} (Dev)`) });
  expect(fetch).toHaveBeenCalledOnce();
});

it('fails closed on missing, malformed and unreadable hosted grant files', async () => {
  vi.stubEnv('HSQ_REMOTE', '1');
  const { home, post } = fixture();
  const path = join(home.remoteSettings, `${port}.json`);
  expect((await post(inspect)).status).toBe(409);
  await mkdir(home.remoteSettings, { recursive: true });
  await writeFile(path, '{"enabledAt":false}');
  expect((await post(inspect)).status).toBe(409);
  await rm(path);
  await mkdir(path);
  try { expect((await post(inspect)).status).toBe(409); }
  finally { await rm(path, { recursive: true }); }
});
