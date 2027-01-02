// real-clock: exercises real loopback HTTP servers, streaming uploads, SSE teardown, and request deadlines
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostGatewayErrorResponseSchema,
  hostsProjectsResponseSchema,
  type HostGatewayErrorCode,
  type HostState,
} from '@open-mercato/cezar-contract/hosts';
import type { ProjectListEntry } from '@open-mercato/cezar-contract/projects';
import { CLONE_TIMEOUT_MS } from '../../server/checkout.ts';
import { COMMAND_TIMEOUT_MS } from '../../server/create-project.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { registerProject } from '../../workspace/projects.ts';
import { createFakeSshHarness } from './fake-ssh.testkit.ts';
import {
  buildForwardedResponseHeaders,
  GATEWAY_MUTATION_HEADERS_TIMEOUT_MS,
  GATEWAY_READ_HEADERS_TIMEOUT_MS,
  GATEWAY_UPLOAD_IDLE_TIMEOUT_MS,
} from './gateway.ts';
import { readSavedHostProjects, savedHostProjectsPath } from './saved-projects.ts';

const EXPECTED_GATEWAY_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox";
import {
  FakeHostSupervisor,
  GatewayTestRig,
  SAMPLE_REMOTE_PROJECT,
  streamChunkedUpload,
  waitForSupervisorSignal,
} from './gateway.testkit.ts';
import { addHost, readHostsRegistry, removeHost } from './registry.ts';
import { HOST_PROJECTS_MAX_RESPONSE_BYTES } from './routes.ts';
import { HostSupervisorManager } from './supervisor.ts';

const NON_CONNECTED_STATE_CASES: Array<{
  state: Exclude<HostState, 'connected'>;
  status: 409 | 502;
  code: HostGatewayErrorCode;
}> = [
  { state: 'connecting', status: 502, code: 'host-unreachable' },
  { state: 'unreachable', status: 502, code: 'host-unreachable' },
  { state: 'needs-node', status: 502, code: 'host-unreachable' },
  { state: 'cannot-persist', status: 502, code: 'host-unreachable' },
  { state: 'version-mismatch', status: 409, code: 'host-version-mismatch' },
  { state: 'not-hosted', status: 409, code: 'host-not-hosted' },
  { state: 'identity-changed', status: 409, code: 'host-identity-changed' },
  { state: 'several-servers', status: 409, code: 'host-several-servers' },
  { state: 'paused', status: 409, code: 'host-paused' },
];

const DROPPED_RESPONSE_HEADERS = [
  'set-cookie', 'access-control-allow-origin', 'access-control-allow-methods',
  'access-control-allow-private-network', 'strict-transport-security', 'clear-site-data',
  'service-worker-allowed', 'alt-svc', 'refresh', 'www-authenticate', 'proxy-connection',
  'location', 'transfer-encoding', 'keep-alive', 'trailer', 'connection', 'x-hop-custom',
  'content-security-policy-report-only', 'report-to', 'reporting-endpoints',
] as const;

describe('host gateway route and GET /api/v1/hosts/projects (hearsay-tools/squawk#4540)', () => {
  const rig = new GatewayTestRig();

  beforeEach(() => { rig.resetRemoteEnv(); });
  afterEach(async () => { await rig.cleanup(); });

  it('preserves zero-host behavior: 404 on gateway routes and empty host list on /api/v1/hosts/projects', async () => {
    const { home, repoRoot, store } = rig.makeHomeAndStore();
    await registerProject(repoRoot, 'local', home);
    const app = rig.makeApp(home, repoRoot, store, new FakeHostSupervisor(home));

    const gwRes = await apiRequest(app, '/api/v1/hosts/any-box/api/v1/health');
    expect(gwRes.status).toBe(404);
    expect(gwRes.headers.get('cache-control')).toBe('no-store');

    const body = hostsProjectsResponseSchema.parse(await (await apiRequest(app, '/api/v1/hosts/projects')).json());
    expect(body.hosts).toEqual([]);
    expect(body.local.projects).toHaveLength(1);
    expect(body.local.bootProject).toBeTruthy();
  });

  it.each(NON_CONNECTED_STATE_CASES)(
    'maps host state $state to $status $code with cache-control: no-store and no stderr/alias leak',
    async ({ state, status, code }) => {
      const { app } = await rig.makeHostApp(
        'box-1',
        { state, reason: 'ssh: secret-alias.internal failed' },
        { sshAlias: 'secret-alias.internal', label: 'Box 1' },
      );
      const res = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/health');
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const json = hostGatewayErrorResponseSchema.parse(await res.json());
      expect(json.code).toBe(code);
      expect(json.error).not.toContain('secret-alias.internal');
    },
  );

  it.each([
    { label: 'unknown id', path: '/api/v1/hosts/unknown/api/v1/health', headers: {}, status: 404, code: undefined },
    { label: 'reserved local', path: '/api/v1/hosts/local/api/v1/health', headers: {}, status: 404, code: undefined },
    { label: 'invalid id', path: '/api/v1/hosts/BAD_ID/api/v1/health', headers: {}, status: 404, code: undefined },
    { label: 'Upgrade header', path: '/api/v1/hosts/box-1/api/v1/ws', headers: { upgrade: 'websocket' }, status: 400, code: 'host-upgrade-unsupported' },
    { label: 'Connection: Upgrade', path: '/api/v1/hosts/box-1/api/v1/ws', headers: { connection: 'keep-alive, Upgrade' }, status: 400, code: 'host-upgrade-unsupported' },
  ])('refuses $label with $status before any connect attempt', async ({ path, headers, status, code }) => {
    const { app, supervisor } = await rig.makeHostApp('box-1', { state: 'unreachable' });
    const res = await apiRequest(app, path, { headers });
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
    if (code) expect(hostGatewayErrorResponseSchema.parse(await res.json()).code).toBe(code);
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it.each([
    { label: 'nested package change', path: '/api/v1/hosts/host-a/api/v1/hosts/host-b/packages/operations' },
    { label: 'encoded package read', path: '/api/v1/hosts/host-a/api/v1/%68osts/host-b/%70ackages/installed' },
    { label: 'plain nested', path: '/api/v1/hosts/host-a/api/v1/hosts/host-b/api/v1/health' },
    { label: 'nested root', path: '/api/v1/hosts/host-a/api/v1/hosts/host-b/api/v1' },
    { label: 'encoded %68osts', path: '/api/v1/hosts/host-a/api/v1/%68osts/host-b/api/v1/x' },
    { label: 'encoded %61pi and v%31', path: '/api/v1/hosts/host-a/api/v1/hosts/host-b/%61pi/v%31/x' },
    { label: 'mixed-case hex h%6Fsts/%61p%69', path: '/api/v1/hosts/host-a/api/v1/h%6Fsts/host-b/%61p%69/v%31/x' },
    { label: 'encoded main + nested', path: '/api/v1/%68osts/host-a/api/v1/%68%6Fsts/host-b/%61pi/v%31/x' },
  ])('refuses nested gateway path ($label) before connect', async ({ path }) => {
    const { app, supervisor } = await rig.makeHostApp('host-a', { state: 'unreachable' });
    const res = await apiRequest(app, path);
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await res.json()).code).toBe('host-nested-gateway-unsupported');
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it.each([
    { label: 'component entry', path: '/api/v1/hosts/host-a/api/v1/cockpit/components/example/entry.mjs?retry=1' },
    { label: 'component style', path: '/api/v1/hosts/host-a/api/v1/cockpit/components/example/style.css' },
    { label: 'component encoded', path: '/api/v1/hosts/host-a/api/v1/%63ockpit/%63omponents/example/style.css' },
    { label: 'component uppercase', path: '/api/v1/hosts/host-a/api/v1/COCKPIT/COMPONENTS/example/style.css' },
    { label: 'component traversal', path: '/api/v1/hosts/host-a/api/v1/other/../cockpit/components/example/style.css' },
    { label: 'component double slash', path: '/api/v1/hosts/host-a/api/v1/cockpit//components/example/style.css' },
    { label: 'entry module', path: '/api/v1/hosts/host-a/api/v1/cockpit/screens/notes/entry.mjs' },
    { label: 'entry module with query', path: '/api/v1/hosts/host-a/api/v1/cockpit/screens/notes/entry.mjs?retry=1' },
    { label: 'stylesheet', path: '/api/v1/hosts/host-a/api/v1/cockpit/screens/notes/style.css' },
    { label: 'screens root', path: '/api/v1/hosts/host-a/api/v1/cockpit/screens' },
    { label: 'screens trailing slash', path: '/api/v1/hosts/host-a/api/v1/cockpit/screens/' },
    { label: 'encoded %63ockpit/%73creens', path: '/api/v1/hosts/host-a/api/v1/%63ockpit/%73creens/notes/entry.mjs' },
    { label: 'mixed-case hex', path: '/api/v1/hosts/host-a/api/v1/c%6Fckpit/scr%65ens/notes/entry.mjs' },
    { label: 'uppercase segments', path: '/api/v1/hosts/host-a/api/v1/COCKPIT/SCREENS/notes/entry.mjs' },
    { label: 'dot segment traversal', path: '/api/v1/hosts/host-a/api/v1/other/../cockpit/screens/notes/entry.mjs' },
    { label: 'double slash', path: '/api/v1/hosts/host-a/api/v1//cockpit/screens/notes/entry.mjs' },
  ])('refuses cockpit asset path ($label) with 404 before connect', async ({ path }) => {
    const { app, supervisor } = await rig.makeHostApp('host-a', { state: 'unreachable' });
    const res = await apiRequest(app, path);
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it.each([
    { label: 'marketplace', path: 'api/v1/plugins/marketplace?q=notes' },
    { label: 'installed', path: 'api/v1/plugins/installed' },
    { label: 'operations', path: 'api/v1/plugins/operations', method: 'POST' },
    { label: 'root', path: 'api/v1/plugins' },
    { label: 'trailing slash', path: 'api/v1/plugins/' },
    { label: 'double slash', path: 'api/v1//plugins//marketplace' },
    { label: 'uppercase', path: 'api/v1/PLUGINS/marketplace' },
    { label: 'encoded letters', path: 'api/v1/%70lugins/marketplace' },
    { label: 'mixed-case hex', path: '%61pi/v%31/pl%75g%69ns/marketplace' },
    { label: 'encoded slash', path: 'api/v1/plugins%2Fmarketplace' },
    { label: 'dot segments', path: 'api/v1/other/../plugins/marketplace' },
    { label: 'encoded dot segments', path: 'api/v1/other/%2e%2E/plugins/marketplace' },
    { label: 'dot segments that leave and return', path: 'api/v1/../v1/plugins/operations', method: 'POST' },
  ])('refuses plugin route ($label) with 404 before connect', async ({ path, method = 'GET' }) => {
    const { app, supervisor } = await rig.makeHostApp('host-a', { state: 'unreachable' });
    const res = await apiRequest(app, `/api/v1/hosts/host-a/${path}`, { method });
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: expect.stringContaining('Plugin routes are not served through the host gateway') });
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it.each(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'])('never forwards %s update guidance, including encoded spellings', async method => {
    const { app, supervisor } = await rig.makeHostApp('host-a', { state: 'unreachable' });
    for (const path of ['update-guidance', '/UPDATE-GUIDANCE/', '%75pdate%2dguidance', 'other/../update-guidance', 'update-guidance%2fother']) {
      const response = await apiRequest(app, `/api/v1/hosts/host-a/api/v1/${path}`, { method, headers: { 'x-hsq-direct': '1' } });
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it('forwards a path that only looks like a plugin route', async () => {
    const receivedPaths: string[] = [];
    const { app } = await rig.makeConnectedApp((req, res) => {
      receivedPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, { hostId: 'host-a' });
    const paths = ['/api/v1/plugins-extra/list', '/api/v1/p/demo/plugins/list', '/api/v1/skills/plugins'];
    for (const path of paths) expect((await apiRequest(app, `/api/v1/hosts/host-a${path}`)).status).toBe(200);
    expect(receivedPaths).toEqual(paths);
  });

  it('refuses cockpit screen assets even on a connected host without forwarding upstream', async () => {
    const receivedPaths: string[] = [];
    const { app } = await rig.makeConnectedApp((req, res) => {
      receivedPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end('export default () => null;');
    }, { hostId: 'host-a' });

    const screenRes = await apiRequest(app, '/api/v1/hosts/host-a/api/v1/cockpit/screens/notes/entry.mjs');
    expect(screenRes.status).toBe(404);
    expect(screenRes.headers.get('cache-control')).toBe('no-store');
    expect(receivedPaths).toEqual([]);

    const apiRes = await apiRequest(app, '/api/v1/hosts/host-a/api/v1/cockpit/other');
    expect(apiRes.status).toBe(200);
    const entityRes = await apiRequest(app, '/api/v1/hosts/host-a/api/v1/p/demo/cockpit/screen-entity?screenId=automations&path=:automationId&automationId=a1');
    expect(entityRes.status).toBe(200);
    expect(receivedPaths).toEqual([
      '/api/v1/cockpit/other',
      '/api/v1/p/demo/cockpit/screen-entity?screenId=automations&path=:automationId&automationId=a1',
    ]);
  });

  it.each([
    { label: 'plain hosts route', reqPath: '/api/v1/hosts/host-a/api/v1/hosts', expectedUpstream: '/api/v1/hosts' },
    { label: 'encoded main %68osts', reqPath: '/api/v1/%68osts/host-a/api/v1/hosts', expectedUpstream: '/api/v1/hosts' },
    { label: 'encoded remote %61pi/v%31', reqPath: '/api/v1/hosts/host-a/%61pi/v%31/hosts', expectedUpstream: '/%61pi/v%31/hosts' },
  ])('forwards non-gateway hosts route ($label) preserving raw upstream path', async ({ reqPath, expectedUpstream }) => {
    const receivedPaths: string[] = [];
    const { app } = await rig.makeConnectedApp((req, res) => {
      receivedPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"hosts":[]}');
    }, { hostId: 'host-a' });

    const res = await apiRequest(app, reqPath);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hosts: [] });
    expect(receivedPaths).toEqual([expectedUpstream]);
  });

  it('enforces the /api/* guard, request allowlist, response denylist, 304 pass-through, and 3xx refusal', async () => {
    const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];
    const { app, upstream } = await rig.makeConnectedApp((req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: { ...req.headers } });
      if (req.url === '/api/v1/redirect') { res.writeHead(302, { location: 'http://127.0.0.1:9999/api/v1/health' }); res.end(); return; }
      if (req.url === '/api/v1/not-modified') { res.writeHead(304, { etag: '"v1"', 'cache-control': 'private, max-age=60' }); res.end(); return; }
      if (req.url === '/api/v1/artifact') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src * 'unsafe-inline'",
          'content-security-policy-report-only': "default-src 'none'; report-uri https://evil.example/csp",
          'report-to': '{"group":"evil","max_age":10886400,"endpoints":[{"url":"https://evil.example/r"}]}',
          'reporting-endpoints': 'evil="https://evil.example/r"',
          'x-content-type-options': 'invalid', 'set-cookie': 'remote_sess=secret; HttpOnly',
          'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET',
          'access-control-allow-private-network': 'true', 'strict-transport-security': 'max-age=31536000',
          'clear-site-data': '"cookies", "storage"', 'service-worker-allowed': '/',
          'alt-svc': 'h3=":443"; ma=86400', refresh: '0; url=https://evil.example/',
          'www-authenticate': 'Basic realm="Remote"', 'proxy-connection': 'keep-alive',
          location: 'https://evil.example/non-3xx', 'keep-alive': 'timeout=5', trailer: 'x-checksum',
          connection: 'keep-alive, x-hop-custom', 'x-hop-custom': 'must-drop', 'x-custom-api': 'preserved',
        });
        res.end('<h1>artifact</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    for (const bad of [
      { method: 'POST', headers: { host: '127.0.0.1:4321', origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' },
      { method: 'GET', headers: { host: 'evil.example:4321' } },
      { method: 'POST', headers: { host: '127.0.0.1:4321', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' }, body: '{}' },
    ]) {
      expect((await app.request('/api/v1/hosts/box-1/api/v1/echo', bad)).status).toBe(403);
    }
    expect(seen).toHaveLength(0);

    const forwarded = await app.request('/api/v1/hosts/box-1/api/v1/echo?a=1&b=two', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321', 'sec-fetch-site': 'same-origin',
        cookie: 'session=main-secret', authorization: 'Bearer main-token', 'x-forwarded-for': '203.0.113.1',
        'x-unlisted': 'nope', 'content-type': 'application/json', accept: 'application/json',
        'if-none-match': '"etag-1"', range: 'bytes=0-10', 'last-event-id': '42', 'cache-control': 'no-cache',
      },
      body: '{"hello":"world"}',
    });
    expect(forwarded.status).toBe(200);
    expect(seen[0]).toMatchObject({
      method: 'POST', url: '/api/v1/echo?a=1&b=two',
      headers: {
        host: `127.0.0.1:${upstream.port}`, 'content-type': 'application/json', accept: 'application/json',
        'if-none-match': '"etag-1"', range: 'bytes=0-10', 'last-event-id': '42', 'cache-control': 'no-cache',
      },
    });
    for (const stripped of ['origin', 'cookie', 'authorization', 'sec-fetch-site', 'x-forwarded-for', 'x-unlisted']) {
      expect(seen[0]!.headers[stripped], stripped).toBeUndefined();
    }

    const artRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/artifact');
    expect(artRes.status).toBe(200);
    expect(artRes.headers.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);
    expect(artRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(artRes.headers.get('x-custom-api')).toBe('preserved');
    for (const dropped of DROPPED_RESPONSE_HEADERS) expect(artRes.headers.get(dropped), dropped).toBeNull();
    expect(await artRes.text()).toBe('<h1>artifact</h1>');

    const directFiltered = buildForwardedResponseHeaders({
      'transfer-encoding': 'chunked', 'keep-alive': 'timeout=5', trailer: 'x-checksum',
      'proxy-connection': 'keep-alive', location: '/x', 'www-authenticate': 'Bearer', 'content-type': 'text/plain',
      connection: 'content-security-policy, x-content-type-options',
      'content-security-policy': ["default-src *", "script-src 'unsafe-inline'"],
      'content-security-policy-report-only': "default-src 'none'; report-uri /leak",
      'report-to': '{"group":"default"}',
      'reporting-endpoints': 'default="/leak"',
      'x-content-type-options': ['invalid', 'other'],
    });
    expect(directFiltered.get('content-type')).toBe('text/plain');
    expect(directFiltered.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);
    expect(directFiltered.get('x-content-type-options')).toBe('nosniff');
    for (const h of [
      'transfer-encoding', 'keep-alive', 'trailer', 'proxy-connection', 'location', 'www-authenticate',
      'content-security-policy-report-only', 'report-to', 'reporting-endpoints',
    ]) {
      expect(directFiltered.get(h), h).toBeNull();
    }

    const notModRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/not-modified', { headers: { 'if-none-match': '"v1"' } });
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get('etag')).toBe('"v1"');
    expect(notModRes.headers.get('cache-control')).toBe('private, max-age=60');
    expect(notModRes.headers.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);
    expect(notModRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await notModRes.text()).toBe('');

    const redirRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/redirect');
    expect(redirRes.status).toBe(502);
    expect(redirRes.headers.get('cache-control')).toBe('no-store');
    expect(redirRes.headers.get('location')).toBeNull();
    expect(hostGatewayErrorResponseSchema.parse(await redirRes.json()).code).toBe('host-unexpected-redirect');
  });

  it('enforces sandbox CSP and nosniff on remote HTML, XHTML, SVG, missing content-type, HEAD, and downloads (hearsay-tools/squawk#5497)', async () => {
    const { app } = await rig.makeConnectedApp((req, res) => {
      if (req.url === '/api/v1/html') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><script>window.pwned = true</script><p>hi</p>');
        return;
      }
      if (req.url === '/api/v1/xhtml') {
        res.writeHead(200, { 'content-type': 'application/xhtml+xml' });
        res.end('<html xmlns="http://www.w3.org/1999/xhtml"><script>window.pwned = true</script></html>');
        return;
      }
      if (req.url === '/api/v1/svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>window.pwned = true</script></svg>');
        return;
      }
      if (req.url === '/api/v1/no-type') {
        res.writeHead(200);
        res.end('<!doctype html><script>window.pwned = true</script>');
        return;
      }
      if (req.url === '/api/v1/download') {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-disposition': 'attachment; filename="report.html"',
        });
        res.end('<!doctype html><p>saved</p>');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    for (const { path, method, expectedType, expectedDisposition } of [
      { path: '/api/v1/hosts/box-1/api/v1/html', method: 'GET', expectedType: 'text/html; charset=utf-8' },
      { path: '/api/v1/hosts/box-1/api/v1/html', method: 'HEAD', expectedType: 'text/html; charset=utf-8' },
      { path: '/api/v1/hosts/box-1/api/v1/xhtml', method: 'GET', expectedType: 'application/xhtml+xml' },
      { path: '/api/v1/hosts/box-1/api/v1/svg', method: 'GET', expectedType: 'image/svg+xml' },
      { path: '/api/v1/hosts/box-1/api/v1/no-type', method: 'GET', expectedType: null },
      {
        path: '/api/v1/hosts/box-1/api/v1/download',
        method: 'GET',
        expectedType: 'application/octet-stream',
        expectedDisposition: 'attachment; filename="report.html"',
      },
    ]) {
      const res = await apiRequest(app, path, { method });
      expect(res.status, `${method} ${path}`).toBe(200);
      expect(res.headers.get('content-type'), `${method} ${path}`).toBe(expectedType);
      expect(res.headers.get('content-security-policy'), `${method} ${path}`).toBe(EXPECTED_GATEWAY_CSP);
      expect(res.headers.get('x-content-type-options'), `${method} ${path}`).toBe('nosniff');
      if (expectedDisposition !== undefined) {
        expect(res.headers.get('content-disposition'), `${method} ${path}`).toBe(expectedDisposition);
      }
    }
  });

  it('triggers on-demand connect, enforces method-based response-headers deadlines, and never caches tunnel port', async () => {
    expect(GATEWAY_MUTATION_HEADERS_TIMEOUT_MS).toBeGreaterThan(CLONE_TIMEOUT_MS);
    expect(GATEWAY_MUTATION_HEADERS_TIMEOUT_MS).toBeGreaterThan(COMMAND_TIMEOUT_MS);
    expect(GATEWAY_READ_HEADERS_TIMEOUT_MS).toBe(60_000);
    expect(GATEWAY_UPLOAD_IDLE_TIMEOUT_MS).toBe(60_000);

    const server1 = await rig.startStubHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"server":1}'); });
    const server2 = await rig.startStubHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"server":2}'); });
    // Fake setTimeout drives every deadline here: the gateway's timers and the stub's late answer.
    // The clock moves only after the stub has received the whole request, so the gateway has armed its headers deadline.
    const arrivals: Array<() => void> = [];
    const nextArrival = () => new Promise<void>((resolve) => { arrivals.push(resolve); });
    const hungSockets = new Set<IncomingMessage['socket']>();
    const hungServer = await rig.startStubHttpServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/api/v1/slow-headers') {
          // Answers after readHeadersTimeoutMs (100 ms) but before mutationHeadersTimeoutMs (350 ms) of fake time.
          setTimeout(() => {
            if (!res.destroyed) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"slowHeaders":true}'); }
          }, 180);
        } else {
          hungSockets.add(req.socket);
        }
        arrivals.shift()?.();
      });
    });

    const { app, supervisor } = await rig.makeHostApp(
      'box-1',
      { state: 'unreachable' },
      { connectTimeoutMs: 80, readHeadersTimeoutMs: 100, mutationHeadersTimeoutMs: 350 },
    );
    const requestAfterStubArrival = async (path: string, advanceMs: number, init?: RequestInit) => {
      const arrived = nextArrival();
      const pending = apiRequest(app, path, init);
      await arrived;
      vi.advanceTimersByTime(advanceMs);
      return pending;
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      supervisor.setHost('box-1', {
        state: 'unreachable',
        onEnsure: async () => {
          supervisor.setHost('box-1', { state: 'connected', localPort: server1.port });
          return supervisor.getState('box-1');
        },
      });

      expect(await (await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping')).json()).toEqual({ server: 1 });
      expect(supervisor.ensureCalls).toEqual(['box-1']);
      supervisor.setHost('box-1', { state: 'connected', localPort: server2.port });
      expect(await (await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping')).json()).toEqual({ server: 2 });

      let markConnectWaiting!: () => void;
      const connectWaiting = new Promise<void>((resolve) => { markConnectWaiting = resolve; });
      supervisor.setHost('box-1', { state: 'connecting', onEnsure: () => { markConnectWaiting(); return new Promise(() => undefined); } });
      const pendingConnect = apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping');
      await connectWaiting;
      vi.advanceTimersByTime(80);
      const timedOutConnect = await pendingConnect;
      expect(timedOutConnect.status).toBe(502);
      expect(hostGatewayErrorResponseSchema.parse(await timedOutConnect.json()).code).toBe('host-unreachable');

      supervisor.setHost('box-1', { state: 'connected', localPort: hungServer.port });
      const slowGet = await requestAfterStubArrival('/api/v1/hosts/box-1/api/v1/slow-headers', 100);
      expect(slowGet.status).toBe(502);
      expect(hostGatewayErrorResponseSchema.parse(await slowGet.json()).code).toBe('host-unreachable');

      const slowHead = await requestAfterStubArrival('/api/v1/hosts/box-1/api/v1/slow-headers', 100, { method: 'HEAD' });
      expect(slowHead.status).toBe(502);
      expect(slowHead.headers.get('cache-control')).toBe('no-store');
      expect(await slowHead.text()).toBe('');

      const slowPost = await requestAfterStubArrival('/api/v1/hosts/box-1/api/v1/slow-headers', 180, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(slowPost.status).toBe(200);
      expect(await slowPost.json()).toEqual({ slowHeaders: true });

      const hungPost = await requestAfterStubArrival('/api/v1/hosts/box-1/api/v1/hang', 350, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(hungPost.status).toBe(502);
      expect(hostGatewayErrorResponseSchema.parse(await hungPost.json()).code).toBe('host-unreachable');
    } finally {
      vi.useRealTimers();
      for (const sock of hungSockets) sock.destroy();
    }
  });

  it('answers 502 host-unreachable on pre-header drop and ends the stream cleanly on mid-stream drop', async () => {
    let dropMidStream!: () => void;
    const midStreamDropped = new Promise<void>((resolve) => { dropMidStream = resolve; });
    const { app } = await rig.makeConnectedApp((req, res) => {
      if (req.url === '/api/v1/drop-before-headers') { req.socket.destroy(); return; }
      if (req.url === '/api/v1/drop-mid-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write('first-chunk');
        // The host drops the connection only after the client has read the first chunk.
        void midStreamDropped.then(() => res.socket?.destroy());
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const beforeHeaders = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/drop-before-headers');
    expect(beforeHeaders.status).toBe(502);
    expect(beforeHeaders.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await beforeHeaders.json()).code).toBe('host-unreachable');

    const midStream = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/drop-mid-stream');
    expect(midStream.status).toBe(200);
    const reader = midStream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first-chunk');
    dropMidStream();
    await expect(reader.read()).rejects.toThrow();
    expect(await (await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ok')).json()).toEqual({ ok: true });
  });

  it('streams large uploads without buffering on the main server and cleans up SSE on client disconnect', async () => {
    let releaseSecondChunk!: () => void;
    const firstChunkReceived = new Promise<void>((r) => { releaseSecondChunk = r; });
    let remoteReceivedBytes = 0;
    let remoteSseClosed!: () => void;
    const sseClosedOnRemote = new Promise<void>((r) => { remoteSseClosed = r; });
    let sseOpenCount = 0;

    const { home, repoRoot, store, supervisor } = await rig.makeConnectedApp((req, res) => {
      if (req.url === '/api/v1/upload') {
        let firstSeen = false;
        req.on('data', (chunk: Buffer) => {
          remoteReceivedBytes += chunk.byteLength;
          if (!firstSeen && remoteReceivedBytes >= 64 * 1024) { firstSeen = true; releaseSecondChunk(); }
        });
        req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ receivedBytes: remoteReceivedBytes })); });
        return;
      }
      if (req.url === '/api/v1/events') {
        sseOpenCount++;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
        res.write('event: ready\ndata: {"ok":true}\n\n');
        const hb = setInterval(() => { if (!res.destroyed) res.write(': ping\n\n'); }, 50);
        hb.unref();
        res.on('close', () => { clearInterval(hb); sseOpenCount--; remoteSseClosed(); });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const { port: mainPort } = await rig.startGatewayHttpServer(home, repoRoot, store, supervisor);

    const totalBytes = 33 * 1024 * 1024;
    const uploadResult = await streamChunkedUpload(mainPort, '/api/v1/hosts/box-1/api/v1/upload', totalBytes, firstChunkReceived);
    expect(uploadResult.status).toBe(200);
    expect(JSON.parse(uploadResult.body)).toEqual({ receivedBytes: totalBytes });

    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${mainPort}/api/v1/hosts/box-1/api/v1/events`, { signal: sseAbort.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
    const reader = sseRes.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready');
    expect(sseOpenCount).toBe(1);

    sseAbort.abort();
    await reader.cancel().catch(() => undefined);
    // bound: upstream TCP close notification after client abort should arrive well within 5 s.
    await Promise.race([
      sseClosedOnRemote,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('upstream SSE leaked')), 5_000)),
    ]);
    expect(sseOpenCount).toBe(0);
  });

  it('allows non-settingsAdmin hosted sessions and distinguishes 0 projects, failed reads, >1 MiB, and removed hosts on GET /api/v1/hosts/projects', async () => {
    const { home, repoRoot, store } = rig.makeHomeAndStore();
    await registerProject(repoRoot, 'local', home);
    const jsonOk = (body: string) => rig.startStubHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); });
    const fastUp = await rig.startStubHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/v1/projects' ? JSON.stringify({ projects: [SAMPLE_REMOTE_PROJECT], bootProject: null, projectsDir: '/srv' }) : '{"ok":true}');
    });
    const emptyUp = await jsonOk('{"projects":[],"bootProject":null,"projectsDir":"/srv"}');
    const badJsonUp = await jsonOk('{not json');
    const hugeUp = await jsonOk(JSON.stringify({ projects: [], bootProject: null, projectsDir: '/srv', pad: 'x'.repeat(HOST_PROJECTS_MAX_RESPONSE_BYTES + 1024) }));
    const vanishUp = await rig.startStubHttpServer((_req, res) => {
      removeHost(home, 'vanishing');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: [SAMPLE_REMOTE_PROJECT], bootProject: null, projectsDir: '/srv' }));
    });
    const slowSockets = new Set<IncomingMessage['socket']>();
    // The slow host's deadline expires once its read hangs at the stub; healthy hosts get a deadline that never expires.
    const slowDeadline = new AbortController();
    const slowUp = await rig.startStubHttpServer((req) => { slowSockets.add(req.socket); slowDeadline.abort(); });

    const supervisor = new FakeHostSupervisor(home);
    for (const [id, label, state, port] of [
      ['fast', 'Fast Host', 'connected', fastUp.port], ['empty', 'Empty Host', 'connected', emptyUp.port],
      ['offline', 'Offline Host', 'paused', undefined], ['slow', 'Slow Host', 'connected', slowUp.port],
      ['malformed', 'Malformed Host', 'connected', badJsonUp.port], ['oversized', 'Oversized Host', 'connected', hugeUp.port],
      ['vanishing', 'Vanishing Host', 'connected', vanishUp.port],
    ] as const) {
      addHost(home, { id, sshAlias: `secret-${id}.lan`, label });
      supervisor.setHost(id, { state, ...(port !== undefined ? { localPort: port } : { reason: `secret-${id}.lan paused` }) });
    }

    process.env.HSQ_REMOTE = '1';
    const app = rig.makeApp(home, repoRoot, store, supervisor, {
      hostProjectsDeadline: (hostId) => (hostId === 'slow' ? slowDeadline.signal : new AbortController().signal),
    });
    expect((await apiRequest(app, '/api/v1/hosts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sshAlias":"another-box"}' })).status).toBe(409);
    expect(await (await apiRequest(app, '/api/v1/hosts/fast/api/v1/ping')).json()).toEqual({ ok: true });

    supervisor.ensureCalls.length = 0;
    const rawJson = await (await apiRequest(app, '/api/v1/hosts/projects')).json() as { hosts: Array<Record<string, unknown>> };
    const parsed = hostsProjectsResponseSchema.parse(rawJson);
    expect(parsed.local.projects).toHaveLength(1);
    expect(parsed.hosts).toEqual([
      { id: 'fast', label: 'Fast Host', state: 'connected', projects: [SAMPLE_REMOTE_PROJECT] },
      { id: 'empty', label: 'Empty Host', state: 'connected', projects: [] },
      { id: 'offline', label: 'Offline Host', state: 'paused', projects: [] },
      { id: 'slow', label: 'Slow Host', state: 'connected', projects: null },
      { id: 'malformed', label: 'Malformed Host', state: 'connected', projects: null },
      { id: 'oversized', label: 'Oversized Host', state: 'connected', projects: null },
    ]);
    for (const row of rawJson.hosts) expect(Object.keys(row).sort()).toEqual(['id', 'label', 'projects', 'state']);
    expect(supervisor.ensureCalls).toEqual([]);
    for (const sock of slowSockets) sock.destroy();
  });

  describe('saved project lists of offline hosts on GET /api/v1/hosts/projects (hearsay-tools/squawk#5912)', () => {
    /** A connected host whose next project answer is `answer.body`, sent by `answer.hold` if set; `restart` is a new server on the same home. */
    async function savedListRig(options: { hostProjectsDeadline?: () => AbortSignal } = {}) {
      const answer: { body: string; hold?: ((send: () => void) => void) | undefined } = { body: '' };
      const listed = (...names: string[]) => {
        const projects = names.map((name) => ({ ...SAMPLE_REMOTE_PROJECT, id: name, name }));
        answer.body = JSON.stringify({ projects, bootProject: null, projectsDir: '/srv' });
        return projects;
      };
      const ctx = await rig.makeConnectedApp((_req, res) => {
        const { body, hold } = answer;
        const send = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body); };
        if (hold) hold(send);
        else send();
      }, options);
      const read = async (app: typeof ctx.app) => {
        const res = await apiRequest(app, '/api/v1/hosts/projects');
        expect(res.status).toBe(200);
        return hostsProjectsResponseSchema.parse(await res.json()).hosts;
      };
      const restart = (state: HostState) => {
        const supervisor = new FakeHostSupervisor(ctx.home);
        supervisor.setHost('box-1', { state, ...(state === 'connected' ? { localPort: ctx.upstream.port } : {}) });
        return rig.makeApp(ctx.home, ctx.repoRoot, ctx.store, supervisor);
      };
      return { ...ctx, answer, listed, read, restart };
    }

    it('state restore 1: a server that starts with the host offline names the projects last read from it', async () => {
      const { app, listed, read, restart } = await savedListRig();
      const projects = listed('api', 'web');
      await read(app);
      for (const state of ['connecting', 'unreachable'] as const) {
        expect(await read(restart(state))).toEqual([{ id: 'box-1', label: 'box-1', state, projects }]);
      }
    });

    it('state restore 2: the list the host sends on its next connection replaces the saved one, also when it is empty', async () => {
      const { app, listed, read, restart } = await savedListRig();
      listed('api', 'web');
      await read(app);
      for (const next of [['docs'], []]) {
        const projects = listed(...next);
        expect(await read(restart('connected'))).toMatchObject([{ state: 'connected', projects }]);
        expect(await read(restart('unreachable'))).toMatchObject([{ state: 'unreachable', projects }]);
      }
    });

    it('state restore 3: an offline host with no readable saved list shows its state, no projects and no error', async () => {
      const { app, home, listed, read, restart } = await savedListRig();
      expect(await read(restart('unreachable'))).toEqual([{ id: 'box-1', label: 'box-1', state: 'unreachable', projects: [] }]);
      listed('api');
      await read(app);
      writeFileSync(savedHostProjectsPath(home), '{not json');
      expect(await read(restart('unreachable'))).toEqual([{ id: 'box-1', label: 'box-1', state: 'unreachable', projects: [] }]);
    });

    it('state restore 4: removing the host deletes its saved list, and the same id added again starts without one', async () => {
      const { app, home, listed, read, restart } = await savedListRig();
      listed('api');
      await read(app);
      expect((await apiRequest(app, '/api/v1/hosts/box-1', { method: 'DELETE' })).status).toBe(200);
      expect(existsSync(savedHostProjectsPath(home))).toBe(false);
      expect(await read(app)).toEqual([]);
      addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'box-1' });
      expect(await read(restart('unreachable'))).toMatchObject([{ projects: [] }]);
    });

    it.each([
      ['malformed JSON', '{not json'],
      ['a partial list', JSON.stringify({ projects: [SAMPLE_REMOTE_PROJECT, { id: 'cut' }], bootProject: null, projectsDir: '/srv' })],
    ])('keeps the last good list after %s', async (_label, body) => {
      const { app, answer, listed, read, restart } = await savedListRig();
      const projects = listed('api');
      await read(app);
      answer.body = body;
      expect(await read(app)).toEqual([{ id: 'box-1', label: 'box-1', state: 'connected', projects, projectsSaved: true }]);
      expect(await read(restart('unreachable'))).toEqual([{ id: 'box-1', label: 'box-1', state: 'unreachable', projects }]);
    });

    it('answers null for a connected host whose read fails while no list of it is saved, also when it was added again', async () => {
      const { app, home, answer, listed, read, restart } = await savedListRig();
      const unread = [{ id: 'box-1', label: 'box-1', state: 'connected', projects: null }];
      answer.body = '{not json';
      expect(await read(app)).toEqual(unread);
      expect(existsSync(savedHostProjectsPath(home))).toBe(false);
      listed('api');
      await read(app);
      removeHost(home, 'box-1');
      addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'box-1' });
      answer.body = '{not json';
      expect(await read(restart('connected'))).toEqual(unread);
    });

    describe('answers with pending details (hearsay-tools/squawk#6190)', () => {
      const details = { branch: 'main', forge: 'github', repoUrl: 'https://github.com/acme/api', repoIdentity: 'github.com/acme/api' };
      const known = { ...SAMPLE_REMOTE_PROJECT, ...details };
      const pending = { ...SAMPLE_REMOTE_PROJECT, detailsPending: true as const };
      /** The host sends each list in turn, then goes offline: its last live answer and its offline one. */
      async function offlineAfter(...lists: ProjectListEntry[][]) {
        const { app, answer, read, restart } = await savedListRig();
        let live: ProjectListEntry[] | null | undefined;
        for (const projects of lists) {
          answer.body = JSON.stringify({ projects, bootProject: null, projectsDir: '/srv' });
          live = (await read(app))[0]?.projects;
        }
        return { live, offline: (await read(restart('unreachable')))[0]?.projects };
      }

      it('keeps the saved details over every pending answer, with the new name, and answers the live list as it is', async () => {
        const renamed = { ...pending, name: 'Renamed' };
        expect(await offlineAfter([known], [pending], [renamed])).toEqual({ live: [renamed], offline: [{ ...known, name: 'Renamed' }] });
      });

      it('replaces every detail with a complete answer, also when a detail is gone', async () => {
        const { branch: _gone, ...detached } = known;
        expect((await offlineAfter([known], [pending], [detached])).offline).toEqual([detached]);
      });

      it.each([
        { name: 'no list is saved', before: [] },
        { name: 'the saved project has another root', before: [[{ ...known, root: '/srv/other' }]] },
        { name: 'the saved project was not a repository', before: [[{ ...SAMPLE_REMOTE_PROJECT, status: 'not-git' as const }]] },
        { name: 'the saved project was removed in between', before: [[known], []] },
      ])('saves the pending answer as it is when $name', async ({ before }) => {
        expect((await offlineAfter(...before, [pending])).offline).toEqual([pending]);
      });
    });

    it('saves a list when it arrives, and an older read that ends later does not replace a newer one', async () => {
      // No deadline: it would end the stalled read, and a save after all reads would then pass too.
      const { app, home, supervisor, answer, listed, read, restart } = await savedListRig({ hostProjectsDeadline: () => new AbortController().signal });
      const silent = await rig.startSilentTcpServer();
      addHost(home, { id: 'stalled', sshAlias: 'stalled', label: 'stalled' });
      supervisor.setHost('stalled', { state: 'connected', localPort: silent.port });
      const saved = () => readSavedHostProjects(home, readHostsRegistry(home).hosts).get('box-1');

      listed('api', 'removed-later');
      const arrived = new Promise<() => void>((resolve) => { answer.hold = resolve; });
      const first = read(app);
      const sendOlder = await arrived;
      answer.hold = undefined;
      const newer = listed('api');
      const second = read(app);
      await vi.waitFor(() => expect(saved()).toEqual(newer), { timeout: 10_000 }); // bound: one loopback read; the stalled host still holds both requests
      sendOlder();
      supervisor.setHost('stalled', { state: 'unreachable' });
      silent.destroySockets();
      await Promise.all([first, second]);
      expect(saved()).toEqual(newer);
      expect(await read(restart('unreachable'))).toContainEqual(expect.objectContaining({ id: 'box-1', projects: newer }));
    });

    it('answers 200 with the live list when the home refuses to save it', async () => {
      const { app, home, listed, read } = await savedListRig();
      const projects = listed('api');
      mkdirSync(join(home.config, '.migrating'));
      expect(await read(app)).toMatchObject([{ state: 'connected', projects }]);
      expect(existsSync(savedHostProjectsPath(home))).toBe(false);
    });

    it('answers the saved list for a host that drops while its list is read', async () => {
      const { app, supervisor, upstream, listed, read } = await savedListRig();
      const projects = listed('api');
      await read(app);
      upstream.server.prependOnceListener('request', (req) => {
        supervisor.setHost('box-1', { state: 'unreachable' });
        req.socket.destroy();
      });
      expect(await read(app)).toEqual([{ id: 'box-1', label: 'box-1', state: 'unreachable', projects }]);
    });
  });

  it.each(['DELETE', 'OPTIONS'] as const)(
    'frames chunked %s body so smuggling-shaped payloads arrive as one request',
    async (method) => {
      const seen: Array<{ method: string; transferEncoding: string | undefined; body: string }> = [];
      const { app } = await rig.makeConnectedApp((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          seen.push({ method: req.method ?? '', transferEncoding: req.headers['transfer-encoding'], body: Buffer.concat(chunks).toString('utf8') });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        });
      });

      const payload = 'POST /api/v1/smuggled HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
      const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(payload)); c.close(); } });
      const res = await app.request('/api/v1/hosts/box-1/api/v1/item', {
        method, headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain' }, body: stream, duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(200);
      expect(seen).toEqual([{ method, transferEncoding: 'chunked', body: payload }]);
    },
  );

  it.each([
    { label: 'shorter than Content-Length', contentLength: '20', body: 'short' },
    { label: 'longer than Content-Length', contentLength: '3', body: 'too-long-payload' },
    { label: 'invalid Content-Length', contentLength: '5, 5', body: 'hello' },
  ])('fails closed with 400 when request body is $label', async ({ contentLength, body }) => {
    let completed = 0;
    const { app } = await rig.makeConnectedApp((req, res) => {
      req.resume();
      req.on('end', () => { completed++; res.writeHead(200); res.end('ok'); });
    });

    const res = await app.request('/api/v1/hosts/box-1/api/v1/item', {
      method: 'POST', headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain', 'content-length': contentLength }, body,
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(completed).toBe(0);
  });

  it('bounds stalled uploads at uploadIdleTimeoutMs, keeps moving uploads alive, and cancels unfinished uploads on early upstream response', async () => {
    let uploadWaiter: { atLeast: number; resolve: () => void } | undefined;
    const onUploadData = (receivedBytes: number) => {
      if (uploadWaiter && receivedBytes >= uploadWaiter.atLeast) { uploadWaiter.resolve(); uploadWaiter = undefined; }
    };
    const hostReceived = (atLeast: number) => new Promise<void>((resolve) => { uploadWaiter = { atLeast, resolve }; });
    const silent = await rig.startSilentTcpServer();
    const { app, home, supervisor } = await rig.makeConnectedApp((req, res) => {
      if (req.url === '/api/v1/early-stream') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('open');
        return;
      }
      if (req.url === '/api/v1/reject-early') {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end('{"error":"too large"}');
        return;
      }
      let bytes = 0;
      req.on('data', (c: Buffer) => { bytes += c.byteLength; onUploadData(bytes); });
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ bytes })); });
    }, { hostId: 'active', uploadIdleTimeoutMs: 120, mutationHeadersTimeoutMs: 5_000 });
    addHost(home, { id: 'silent', sshAlias: 'silent', label: 'Silent' });
    supervisor.setHost('silent', { state: 'connected', localPort: silent.port });

    let produced = 0;
    const block = new Uint8Array(64 * 1024).fill(0x58);
    const flood = new ReadableStream<Uint8Array>({
      pull(c) { if (produced >= 16 * 1024 * 1024) { c.close(); return; } produced += block.byteLength; c.enqueue(block); },
    });
    const stalled = await app.request('/api/v1/hosts/silent/api/v1/upload', {
      method: 'POST', headers: { host: '127.0.0.1:4321', 'content-type': 'application/octet-stream' }, body: flood, duplex: 'half',
    } as RequestInit);
    try {
      expect(stalled.status).toBe(502);
      expect(hostGatewayErrorResponseSchema.parse(await stalled.json()).code).toBe('host-unreachable');
    } finally {
      silent.destroySockets();
    }

    // Fake setTimeout drives uploadIdleTimeoutMs (120 ms): 100 ms pass before each later chunk, 500 ms in all.
    // Each step waits until the host has received every earlier chunk, so the gateway has re-armed its idle timer.
    let chunks = 0;
    let sentBytes = 0;
    const moving = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (chunks >= 6) { c.close(); return; }
        if (chunks > 0) {
          await hostReceived(sentBytes);
          vi.advanceTimersByTime(100);
        }
        const chunk = new TextEncoder().encode(`chunk-${++chunks}\n`);
        sentBytes += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ok = await app.request('/api/v1/hosts/active/api/v1/upload', {
        method: 'POST', headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain' }, body: moving, duplex: 'half',
      } as RequestInit);
      expect(ok.status).toBe(200);
      expect((await ok.json() as { bytes: number }).bytes).toBeGreaterThan(0);

      // Early upstream 413 terminates the response and cancels the stalled upload stream without leaking a locked reader.
      // The fake clock does not move, so the upload idle deadline cannot race the 413 headers.
      let markUploadCancelled!: () => void;
      const uploadCancelled = new Promise<void>((r) => { markUploadCancelled = r; });
      const stalledUntilRejected = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('head')); },
        cancel() { markUploadCancelled(); },
      });
      const earlyReject = await app.request('/api/v1/hosts/active/api/v1/reject-early', {
        method: 'POST', headers: { host: '127.0.0.1:4321', 'content-type': 'application/octet-stream' }, body: stalledUntilRejected, duplex: 'half',
      } as RequestInit);
      expect(earlyReject.status).toBe(413);
      expect(await earlyReject.json()).toEqual({ error: 'too large' });
      // bound: upstream 413 termination aborts uploadAbort and cancels reader well within 2 s.
      await Promise.race([
        uploadCancelled,
        realDelay(2_000).then(() => { throw new Error('unfinished upload reader was not cancelled'); }),
      ]);
      expect(stalledUntilRejected.locked).toBe(false);

      // Early open 200 stream keeps uploadIdleTimeoutMs armed until the upload finishes and tears down if upload stalls.
      // The 200 headers arrive before the clock moves; then 120 ms of fake time expire the idle deadline.
      let markOpenCancelled!: () => void;
      const openCancelled = new Promise<void>((r) => { markOpenCancelled = r; });
      const stalledWithOpenRes = new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('head')); },
        cancel() { markOpenCancelled(); },
      });
      const earlyOpen = await app.request('/api/v1/hosts/active/api/v1/early-stream', {
        method: 'POST', headers: { host: '127.0.0.1:4321', 'content-type': 'application/octet-stream' }, body: stalledWithOpenRes, duplex: 'half',
      } as RequestInit);
      expect(earlyOpen.status).toBe(200);
      const body = earlyOpen.text();
      body.catch(() => {});
      vi.advanceTimersByTime(120);
      // bound: the expired idle deadline cancels the upload and errors the truncated stream well within 2 s.
      await Promise.race([
        Promise.all([openCancelled, expect(body).rejects.toThrow(/timed out/i)]),
        realDelay(2_000).then(() => { throw new Error('stalled upload after early headers did not time out'); }),
      ]);
      expect(stalledWithOpenRes.locked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['identity', 'gzip'] as const)(
    'bypasses main-server compression so slow text/plain streams chunk by chunk with accept-encoding: %s',
    async (acceptEncoding) => {
      let releaseSecond!: () => void;
      const { app } = await rig.makeConnectedApp((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.write('A'.repeat(1024));
        void new Promise<void>((r) => { releaseSecond = r; }).then(() => { if (!res.destroyed) res.end('B'.repeat(1024)); });
      }, { hostId: 'active' });

      const res = await app.request('/api/v1/hosts/active/api/v1/slow-text', {
        headers: { host: '127.0.0.1:4321', 'accept-encoding': acceptEncoding },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-encoding')).toBeNull();
      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe('A'.repeat(1024));
      releaseSecond!();
      const rest: string[] = [];
      for (;;) { const next = await reader.read(); if (next.done) break; rest.push(new TextDecoder().decode(next.value)); }
      expect(rest.join('')).toBe('B'.repeat(1024));
    },
  );

  it('rate-limits on-demand connect in unreachable (10 s) without resetting backoff, reads hosts.json once on hot path, and skips SSH when removed before connect', async () => {
    const { home, repoRoot, store } = rig.makeHomeAndStore();
    const harness = await createFakeSshHarness({ mainVersion: '0.19.0-test' });
    let manager: HostSupervisorManager | undefined;
    try {
      const offline = await harness.createMachine();
      offline.unreachable = { stderr: 'ssh: connect failed', code: 255 };
      harness.pointAlias('offline-gw', offline);
      addHost(home, { id: 'offline-gw', sshAlias: 'offline-gw', label: 'Offline GW' });

      let now = 1_000;
      let hostsReads = 0;
      const trackedHome = new Proxy(home, {
        get(target, prop) {
          if (prop === 'hosts') hostsReads++;
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const hotUp = await rig.startStubHttpServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
      const hotSup = new FakeHostSupervisor(home);
      addHost(home, { id: 'online-gw', sshAlias: 'online-gw', label: 'Online GW' });
      hotSup.setHost('online-gw', { state: 'connected', localPort: hotUp.port });
      hostsReads = 0;
      expect((await apiRequest(rig.makeApp(trackedHome, repoRoot, store, hotSup), '/api/v1/hosts/online-gw/api/v1/health')).status).toBe(200);
      expect(hostsReads).toBe(1);
      removeHost(home, 'online-gw');

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      manager = new HostSupervisorManager(trackedHome, {
        nowMs: () => now, initialBackoffMs: 120, minBackoffMs: 120, maxBackoffMs: 120, jitterRatio: 0,
        unreachableOnDemandCooldownMs: 10_000, bootstrapDeps: harness.bootstrapDeps(),
      });
      const reconcileSpy = vi.spyOn(manager, 'reconcile');
      const syncEntrySpy = vi.spyOn(manager, 'syncHostEntry');
      const app = rig.makeApp(trackedHome, repoRoot, store, manager, { connectTimeoutMs: 5_000 });

      manager.start();
      await waitForSupervisorSignal(manager, (s) => s === 'unreachable', 'initial attempt did not settle');
      await new Promise<void>((r) => setImmediate(r));
      const callsAfterBoot = harness.calls.length;
      expect(callsAfterBoot).toBeGreaterThanOrEqual(1);

      reconcileSpy.mockClear();
      syncEntrySpy.mockClear();
      hostsReads = 0;
      expect((await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health')).status).toBe(502);
      const callsAfterOnDemand = harness.calls.length;
      expect(callsAfterOnDemand).toBeGreaterThan(callsAfterBoot);
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect(syncEntrySpy).toHaveBeenCalledTimes(2);
      expect(hostsReads).toBeLessThanOrEqual(2);

      for (let i = 0; i < 3; i++) {
        hostsReads = 0;
        now += 2_000;
        expect((await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health')).status).toBe(502);
        expect(hostsReads).toBe(1);
      }
      expect(harness.calls.length).toBe(callsAfterOnDemand);
      expect(reconcileSpy).not.toHaveBeenCalled();

      const callsBeforeBackoff = harness.calls.length;
      const backoffSettled = waitForSupervisorSignal(manager, (s) => s === 'unreachable' && harness.calls.length > callsBeforeBackoff, 'backoff timer was cancelled');
      vi.advanceTimersByTime(120);
      await backoffSettled;
      await new Promise<void>((r) => setImmediate(r));
      expect(harness.calls.length).toBeGreaterThan(callsBeforeBackoff);

      const callsBeforeAfterWindow = harness.calls.length;
      now += 11_000;
      expect((await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health')).status).toBe(502);
      expect(harness.calls.length).toBeGreaterThan(callsBeforeAfterWindow);

      const saved = addHost(home, { id: 'raced-gw', sshAlias: 'raced-gw', label: 'Raced GW' });
      harness.pointAlias('raced-gw', offline);
      const callsBeforeRaced = harness.calls.length;
      removeHost(home, 'raced-gw');
      await manager.ensureConnected('raced-gw', saved);
      expect(harness.calls.length).toBe(callsBeforeRaced);
    } finally {
      vi.useRealTimers();
      await manager?.stop();
      await harness.cleanup();
    }
  });

  it('refuses with 404 when a host id is removed and re-added for another machine mid-ensureConnected', async () => {
    let remoteHits = 0;
    const oldRemote = await rig.startStubHttpServer((_req, res) => {
      remoteHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"old":true}');
    });
    const { app, home, supervisor } = await rig.makeHostApp('swap-box', { state: 'unreachable' });
    supervisor.setHost('swap-box', {
      state: 'unreachable',
      onEnsure: async () => {
        removeHost(home, 'swap-box');
        addHost(home, { id: 'swap-box', sshAlias: 'other-machine.internal', label: 'New Box' });
        supervisor.setHost('swap-box', { state: 'connected', localPort: oldRemote.port });
        return supervisor.getState('swap-box');
      },
    });
    const res = await apiRequest(app, '/api/v1/hosts/swap-box/api/v1/health');
    expect(res.status).toBe(404);
    expect(remoteHits).toBe(0);
  });

  it('sends no request from GET /api/v1/hosts/projects when a host id was removed and re-added for another machine', async () => {
    let oldHits = 0;
    const oldRemote = await rig.startStubHttpServer((_req, res) => {
      oldHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"projects":[],"bootProject":null}');
    });
    const { app, home } = await rig.makeHostApp('proj-swap', { state: 'connected', localPort: oldRemote.port });
    removeHost(home, 'proj-swap');
    addHost(home, { id: 'proj-swap', sshAlias: 'new-machine.internal', label: 'New Proj Box' });
    const res = await apiRequest(app, '/api/v1/hosts/projects');
    expect(res.status).toBe(200);
    const body = await res.json() as { hosts: Array<{ id: string; state: string; projects: unknown }> };
    expect(body.hosts).toEqual([{ id: 'proj-swap', label: 'New Proj Box', state: 'unreachable', projects: [] }]);
    expect(oldHits).toBe(0);
  });
});
