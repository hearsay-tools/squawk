// real-clock: exercises real loopback HTTP servers, streaming uploads, SSE teardown, and request deadlines
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostGatewayErrorResponseSchema,
  hostsProjectsResponseSchema,
  type HostGatewayErrorCode,
  type HostState,
} from '@open-mercato/cezar-contract/hosts';
import { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { CLONE_TIMEOUT_MS } from '../../server/checkout.ts';
import { COMMAND_TIMEOUT_MS } from '../../server/create-project.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { createApp } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import type { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { addHost, removeHost } from './registry.ts';
import { createFakeSshHarness } from './fake-ssh.testkit.ts';
import { createHostGatewayHttpRoute } from './gateway-routes.ts';
import {
  buildForwardedResponseHeaders,
  GATEWAY_MUTATION_HEADERS_TIMEOUT_MS,
  GATEWAY_READ_HEADERS_TIMEOUT_MS,
  GATEWAY_UPLOAD_IDLE_TIMEOUT_MS,
  type HostGatewaySupervisor,
} from './gateway.ts';
import { createHostsHttpRoute } from './index.ts';
import { HOST_PROJECTS_MAX_RESPONSE_BYTES, type HostRoutesSupervisor } from './routes.ts';
import { HostSupervisorManager, type HostRuntimeSnapshot } from './supervisor.ts';

interface FakeSupervisorState {
  state: HostState;
  localPort?: number | undefined;
  reason?: string | undefined;
  onEnsure?: (() => Promise<HostRuntimeSnapshot | undefined>) | undefined;
}

class FakeHostSupervisor implements HostGatewaySupervisor, HostRoutesSupervisor {
  readonly states = new Map<string, FakeSupervisorState>();
  readonly ensureCalls: string[] = [];

  setHost(hostId: string, config: FakeSupervisorState): void {
    this.states.set(hostId, config);
  }

  isRunning(): boolean {
    return true;
  }

  reconcile(): void {
    // No-op in fake stand-in.
  }

  getState(hostId: string): HostRuntimeSnapshot | undefined {
    const entry = this.states.get(hostId);
    if (!entry) return undefined;
    return {
      hostId,
      state: entry.state,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.localPort !== undefined ? { localPort: entry.localPort } : {}),
      updatedAt: '2026-11-30T12:00:00.000Z',
    };
  }

  getTunnelPort(hostId: string): number | undefined {
    const entry = this.states.get(hostId);
    if (!entry || entry.state !== 'connected') return undefined;
    return entry.localPort;
  }

  async ensureConnected(hostId: string): Promise<HostRuntimeSnapshot | undefined> {
    this.ensureCalls.push(hostId);
    const entry = this.states.get(hostId);
    if (!entry) return undefined;
    if (entry.onEnsure) return entry.onEnsure();
    return this.getState(hostId);
  }
}

async function startStubHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

describe('host gateway route and GET /api/v1/hosts/projects (hearsay-tools/squawk#4540)', () => {
  const dirs: string[] = [];
  const rawServers: Server[] = [];
  const tcpServers: TcpServer[] = [];
  const managers: HostSupervisorManager[] = [];
  const squawkServers: Array<ReturnType<typeof startServer>> = [];
  const stores: RunStore[] = [];
  const prevHsqRemote = process.env.HSQ_REMOTE;
  const prevCezRemote = process.env.CEZ_REMOTE;

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  const makeHomeAndStore = () => {
    const homeDir = makeTempDir('hsq-gw-home-');
    const repoRoot = makeTempDir('hsq-gw-repo-');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const home = Home.sandbox(homeDir);
    const store = RunStore.open(projectPaths(repoRoot).write);
    stores.push(store);
    return { home, repoRoot, store };
  };

  const makeApp = (
    home: Home,
    repoRoot: string,
    store: RunStore,
    supervisor: HostGatewaySupervisor & HostRoutesSupervisor,
    options: {
      connectTimeoutMs?: number;
      uploadIdleTimeoutMs?: number;
      readHeadersTimeoutMs?: number;
      mutationHeadersTimeoutMs?: number;
      hostProjectsTimeoutMs?: number;
    } = {},
  ) =>
    createApp({
      home,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      httpRoutes: [
        createHostsHttpRoute({
          supervisorManager: supervisor,
          hostProjectsTimeoutMs: options.hostProjectsTimeoutMs,
        }),
        createHostGatewayHttpRoute({
          supervisor,
          connectTimeoutMs: options.connectTimeoutMs,
          uploadIdleTimeoutMs: options.uploadIdleTimeoutMs,
          readHeadersTimeoutMs: options.readHeadersTimeoutMs,
          mutationHeadersTimeoutMs: options.mutationHeadersTimeoutMs,
        }),
      ],
    });

  beforeEach(() => {
    delete process.env.HSQ_REMOTE;
    delete process.env.CEZ_REMOTE;
  });

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stop();
    }
    while (squawkServers.length > 0) {
      await squawkServers.pop()!.shutdownForRestart();
    }
    while (rawServers.length > 0) {
      await closeServer(rawServers.pop()!);
    }
    while (tcpServers.length > 0) {
      const srv = tcpServers.pop()!;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    while (stores.length > 0) {
      stores.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
    if (prevHsqRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = prevHsqRemote;
    if (prevCezRemote === undefined) delete process.env.CEZ_REMOTE;
    else process.env.CEZ_REMOTE = prevCezRemote;
  });

  it('preserves zero-host behavior: 404 on gateway routes and empty host list on /api/v1/hosts/projects', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    await registerProject(repoRoot, 'local', home);
    const supervisor = new FakeHostSupervisor();
    const app = makeApp(home, repoRoot, store, supervisor);

    const gwRes = await apiRequest(app, '/api/v1/hosts/any-box/api/v1/health');
    expect(gwRes.status).toBe(404);
    expect(gwRes.headers.get('cache-control')).toBe('no-store');

    const projRes = await apiRequest(app, '/api/v1/hosts/projects');
    expect(projRes.status).toBe(200);
    const body = hostsProjectsResponseSchema.parse(await projRes.json());
    expect(body.hosts).toEqual([]);
    expect(body.local.projects).toHaveLength(1);
    expect(body.local.bootProject).toBeTruthy();
  });

  it('answers the exact status, contract error code, and cache-control: no-store for every host error state', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'secret-alias.internal', label: 'Box 1' });
    const app = makeApp(home, repoRoot, store, supervisor);

    // Unknown and invalid host ids -> 404
    for (const path of [
      '/api/v1/hosts/unknown/api/v1/health',
      '/api/v1/hosts/local/api/v1/health',
      '/api/v1/hosts/BAD_ID/api/v1/health',
    ]) {
      const res = await apiRequest(app, path);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
    }

    // State -> status + code matrix (spec § 6)
    const cases: Array<{ state: Exclude<HostState, 'connected'>; status: 409 | 502; code: HostGatewayErrorCode }> = [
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

    for (const row of cases) {
      supervisor.setHost('box-1', { state: row.state, reason: 'ssh: secret-alias.internal failed' });
      const res = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/health');
      expect(res.status, row.state).toBe(row.status);
      expect(res.headers.get('cache-control'), row.state).toBe('no-store');
      const json = hostGatewayErrorResponseSchema.parse(await res.json());
      expect(json.code, row.state).toBe(row.code);
      // S1 rule: never leak SSH stderr reason or sshAlias in gateway errors.
      expect(json.error).not.toContain('secret-alias.internal');
    }

    // WebSocket / protocol upgrades get 400 host-upgrade-unsupported before any connect attempt.
    supervisor.ensureCalls.length = 0;
    const upgradeHeaderRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ws', {
      headers: { upgrade: 'websocket' },
    });
    expect(upgradeHeaderRes.status).toBe(400);
    expect(upgradeHeaderRes.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await upgradeHeaderRes.json()).code).toBe('host-upgrade-unsupported');

    const connUpgradeRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ws', {
      headers: { connection: 'keep-alive, Upgrade' },
    });
    expect(connUpgradeRes.status).toBe(400);
    expect(connUpgradeRes.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await connUpgradeRes.json()).code).toBe('host-upgrade-unsupported');
    expect(supervisor.ensureCalls).toEqual([]);
  });

  it('refuses nested gateway paths before connect while still forwarding remote /api/v1/hosts routes', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const receivedPaths: string[] = [];
    const upstream = await startStubHttpServer((req, res) => {
      receivedPaths.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ hosts: [] }));
    });
    rawServers.push(upstream.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'host-a', sshAlias: 'host-a', label: 'Host A' });
    supervisor.setHost('host-a', { state: 'unreachable' });
    const app = makeApp(home, repoRoot, store, supervisor);

    // Nested gateway paths (including percent-encoded & mixed-case hex escapes) are refused with 404 before any connect.
    for (const nested of [
      '/api/v1/hosts/host-a/api/v1/hosts/host-b/api/v1/health',
      '/api/v1/hosts/host-a/api/v1/hosts/host-b/api/v1',
      '/api/v1/hosts/host-a/api/v1/%68osts/host-b/api/v1/x',
      '/api/v1/hosts/host-a/api/v1/hosts/host-b/%61pi/v%31/x',
      '/api/v1/hosts/host-a/api/v1/h%6Fsts/host-b/%61p%69/v%31/x',
      '/api/v1/%68osts/host-a/api/v1/%68%6Fsts/host-b/%61pi/v%31/x',
    ]) {
      const res = await apiRequest(app, nested);
      expect(res.status, nested).toBe(404);
      expect(res.headers.get('cache-control'), nested).toBe('no-store');
      expect(hostGatewayErrorResponseSchema.parse(await res.json()).code).toBe('host-nested-gateway-unsupported');
    }
    expect(supervisor.ensureCalls).toEqual([]);
    expect(receivedPaths).toEqual([]);

    // Non-gateway remote `/api/v1/hosts` routes stay forwardable, including percent-encoded gateway prefix
    // (preserving the raw upstream path while matching the same decoded segments as Hono).
    supervisor.setHost('host-a', { state: 'connected', localPort: upstream.port });
    const listRes = await apiRequest(app, '/api/v1/hosts/host-a/api/v1/hosts');
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ hosts: [] });

    const encodedMainPrefix = await apiRequest(app, '/api/v1/%68osts/host-a/api/v1/hosts');
    expect(encodedMainPrefix.status).toBe(200);
    expect(await encodedMainPrefix.json()).toEqual({ hosts: [] });

    const encodedRemotePrefix = await apiRequest(app, '/api/v1/hosts/host-a/%61pi/v%31/hosts');
    expect(encodedRemotePrefix.status).toBe(200);
    expect(await encodedRemotePrefix.json()).toEqual({ hosts: [] });

    expect(receivedPaths).toEqual(['/api/v1/hosts', '/api/v1/hosts', '/%61pi/v%31/hosts']);
  });

  it('enforces the request header allowlist, response header denylist, main origin guard, and 3xx refusal', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const seenRequests: Array<{ method: string; url: string; headers: IncomingHttpHeaders }> = [];
    const upstream = await startStubHttpServer((req, res) => {
      seenRequests.push({ method: req.method ?? '', url: req.url ?? '', headers: { ...req.headers } });
      if (req.url === '/api/v1/redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:9999/api/v1/health' });
        res.end();
        return;
      }
      if (req.url === '/api/v1/not-modified') {
        res.writeHead(304, { etag: '"v1"', 'cache-control': 'private, max-age=60' });
        res.end();
        return;
      }
      if (req.url === '/api/v1/artifact') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          'set-cookie': 'remote_sess=secret; HttpOnly',
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET',
          'access-control-allow-private-network': 'true',
          'strict-transport-security': 'max-age=31536000',
          'clear-site-data': '"cookies", "storage"',
          'service-worker-allowed': '/',
          'alt-svc': 'h3=":443"; ma=86400',
          refresh: '0; url=https://evil.example/',
          'www-authenticate': 'Basic realm="Remote"',
          'proxy-connection': 'keep-alive',
          location: 'https://evil.example/non-3xx',
          'keep-alive': 'timeout=5',
          trailer: 'x-checksum',
          connection: 'keep-alive, x-hop-custom',
          'x-hop-custom': 'must-drop',
          'x-custom-api': 'preserved',
        });
        res.end('<h1>artifact</h1>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    rawServers.push(upstream.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    supervisor.setHost('box-1', { state: 'connected', localPort: upstream.port });
    const app = makeApp(home, repoRoot, store, supervisor);

    // Main server's /api/* guard runs BEFORE the gateway and rejects foreign Origin, non-loopback Host, and cross-site Sec-Fetch-Site.
    const crossOrigin = await app.request('/api/v1/hosts/box-1/api/v1/echo', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(crossOrigin.status).toBe(403);

    const badHost = await app.request('/api/v1/hosts/box-1/api/v1/echo', {
      method: 'GET',
      headers: {
        host: 'evil.example:4321',
      },
    });
    expect(badHost.status).toBe(403);

    const crossSiteFetch = await app.request('/api/v1/hosts/box-1/api/v1/echo', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: '{}',
    });
    expect(crossSiteFetch.status).toBe(403);
    expect(seenRequests).toHaveLength(0);

    // Allowed same-origin write forwards only allowlisted headers and rewrites Host to loopback tunnel port.
    const forwarded = await app.request('/api/v1/hosts/box-1/api/v1/echo?a=1&b=two', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321',
        origin: 'http://127.0.0.1:4321',
        'sec-fetch-site': 'same-origin',
        cookie: 'session=main-secret',
        authorization: 'Bearer main-token',
        'x-forwarded-for': '203.0.113.1',
        'x-unlisted': 'nope',
        'content-type': 'application/json',
        accept: 'application/json',
        'if-none-match': '"etag-1"',
        range: 'bytes=0-10',
        'last-event-id': '42',
        'cache-control': 'no-cache',
      },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(forwarded.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    const seen = seenRequests[0]!;
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/api/v1/echo?a=1&b=two');
    expect(seen.headers.host).toBe(`127.0.0.1:${upstream.port}`);
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.headers.accept).toBe('application/json');
    expect(seen.headers['if-none-match']).toBe('"etag-1"');
    expect(seen.headers.range).toBe('bytes=0-10');
    expect(seen.headers['last-event-id']).toBe('42');
    expect(seen.headers['cache-control']).toBe('no-cache');
    expect(seen.headers.origin).toBeUndefined();
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers['sec-fetch-site']).toBeUndefined();
    expect(seen.headers['x-forwarded-for']).toBeUndefined();
    expect(seen.headers['x-unlisted']).toBeUndefined();

    // Response denylist preserves security headers (CSP, nosniff) and drops origin-affecting and hop-by-hop headers.
    const artRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/artifact');
    expect(artRes.status).toBe(200);
    expect(artRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(artRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(artRes.headers.get('x-custom-api')).toBe('preserved');
    for (const dropped of [
      'set-cookie',
      'access-control-allow-origin',
      'access-control-allow-methods',
      'access-control-allow-private-network',
      'strict-transport-security',
      'clear-site-data',
      'service-worker-allowed',
      'alt-svc',
      'refresh',
      'www-authenticate',
      'proxy-connection',
      'location',
      'transfer-encoding',
      'keep-alive',
      'trailer',
      'connection',
      'x-hop-custom',
    ]) {
      expect(artRes.headers.get(dropped), `dropped ${dropped}`).toBeNull();
    }
    expect(await artRes.text()).toBe('<h1>artifact</h1>');

    const directFiltered = buildForwardedResponseHeaders({
      'transfer-encoding': 'chunked',
      'keep-alive': 'timeout=5',
      trailer: 'x-checksum',
      'proxy-connection': 'keep-alive',
      location: '/elsewhere',
      'www-authenticate': 'Bearer',
      'clear-site-data': '"cache"',
      'service-worker-allowed': '/',
      'alt-svc': 'h3=":443"',
      refresh: '1; url=/x',
      'content-type': 'text/plain',
    });
    expect(directFiltered.get('content-type')).toBe('text/plain');
    for (const dropped of [
      'transfer-encoding',
      'keep-alive',
      'trailer',
      'proxy-connection',
      'location',
      'www-authenticate',
      'clear-site-data',
      'service-worker-allowed',
      'alt-svc',
      'refresh',
    ]) {
      expect(directFiltered.get(dropped), `direct ${dropped}`).toBeNull();
    }

    // Conditional GET returning 304 Not Modified passes through without a body; redirects stay 502.
    const notModRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/not-modified', {
      headers: { 'if-none-match': '"v1"' },
    });
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get('etag')).toBe('"v1"');
    expect(notModRes.headers.get('cache-control')).toBe('private, max-age=60');
    expect(await notModRes.text()).toBe('');

    const redirRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/redirect');
    expect(redirRes.status).toBe(502);
    expect(redirRes.headers.get('cache-control')).toBe('no-store');
    expect(redirRes.headers.get('location')).toBeNull();
    expect(hostGatewayErrorResponseSchema.parse(await redirRes.json()).code).toBe('host-unexpected-redirect');
  });

  it('triggers on-demand connect, enforces method-based response-headers deadlines, and never caches tunnel port', async () => {
    // Non-GET gateway deadline must exceed the longest remote server route budgets (clone & create-project).
    expect(GATEWAY_MUTATION_HEADERS_TIMEOUT_MS).toBeGreaterThan(CLONE_TIMEOUT_MS);
    expect(GATEWAY_MUTATION_HEADERS_TIMEOUT_MS).toBeGreaterThan(COMMAND_TIMEOUT_MS);
    expect(GATEWAY_READ_HEADERS_TIMEOUT_MS).toBe(60_000);
    expect(GATEWAY_UPLOAD_IDLE_TIMEOUT_MS).toBe(60_000);

    const { home, repoRoot, store } = makeHomeAndStore();
    const server1 = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ server: 1 }));
    });
    const server2 = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ server: 2 }));
    });
    // Slow / hung listener: `/api/v1/hang` never writes headers; `/api/v1/slow-post` answers after read deadline.
    const hungSockets = new Set<IncomingMessage['socket']>();
    const hungServer = await startStubHttpServer((req, res) => {
      if (req.url === '/api/v1/slow-post') {
        // bound: answers after readHeadersTimeoutMs (100 ms) but well before mutationHeadersTimeoutMs (600 ms).
        const timer = setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ slowPost: true }));
          }
        }, 200);
        timer.unref();
        return;
      }
      hungSockets.add(req.socket);
    });
    rawServers.push(server1.server, server2.server, hungServer.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    supervisor.setHost('box-1', {
      state: 'unreachable',
      onEnsure: async () => {
        supervisor.setHost('box-1', { state: 'connected', localPort: server1.port });
        return supervisor.getState('box-1');
      },
    });
    const app = makeApp(home, repoRoot, store, supervisor, {
      connectTimeoutMs: 80,
      readHeadersTimeoutMs: 100,
      mutationHeadersTimeoutMs: 600,
    });

    // 1. Tunnel down -> triggers ensureConnected once -> forwards to server 1.
    const r1 = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping');
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ server: 1 });
    expect(supervisor.ensureCalls).toEqual(['box-1']);

    // 2. Tunnel port rotates on supervisor -> gateway reads fresh port without caching.
    supervisor.setHost('box-1', { state: 'connected', localPort: server2.port });
    const r2 = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping');
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ server: 2 });

    // 3. On-demand connect exceeds deadline -> answers 502 host-unreachable.
    supervisor.setHost('box-1', {
      state: 'connecting',
      onEnsure: () => new Promise(() => { /* intentionally never settles; connectTimeoutMs bounds the wait */ }),
    });
    const timedOutConnect = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ping');
    expect(timedOutConnect.status).toBe(502);
    expect(timedOutConnect.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await timedOutConnect.json()).code).toBe('host-unreachable');

    // 4. Hung GET and HEAD end at readHeadersTimeoutMs (502 host-unreachable); slow POST waits past read
    // deadline and succeeds, while a hung POST ends at mutationHeadersTimeoutMs (502 host-unreachable).
    supervisor.setHost('box-1', { state: 'connected', localPort: hungServer.port });
    const hungGetRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/hang');
    expect(hungGetRes.status).toBe(502);
    expect(hungGetRes.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await hungGetRes.json()).code).toBe('host-unreachable');

    const hungHeadRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/hang', { method: 'HEAD' });
    expect(hungHeadRes.status).toBe(502);
    expect(hungHeadRes.headers.get('cache-control')).toBe('no-store');
    expect(await hungHeadRes.text()).toBe('');

    const slowPostRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/slow-post', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/example/repo' }),
    });
    expect(slowPostRes.status).toBe(200);
    expect(await slowPostRes.json()).toEqual({ slowPost: true });

    const hungPostRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/hang', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hang: true }),
    });
    expect(hungPostRes.status).toBe(502);
    expect(hungPostRes.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await hungPostRes.json()).code).toBe('host-unreachable');

    for (const sock of hungSockets) sock.destroy();
  });

  it('answers 502 host-unreachable on pre-header drop and ends the stream cleanly on mid-stream drop', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const flaky = await startStubHttpServer((req, res) => {
      if (req.url === '/api/v1/drop-before-headers') {
        req.socket.destroy();
        return;
      }
      if (req.url === '/api/v1/drop-mid-stream') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write('first-chunk');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    rawServers.push(flaky.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    supervisor.setHost('box-1', { state: 'connected', localPort: flaky.port });
    const app = makeApp(home, repoRoot, store, supervisor);

    const beforeHeaders = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/drop-before-headers');
    expect(beforeHeaders.status).toBe(502);
    expect(beforeHeaders.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await beforeHeaders.json()).code).toBe('host-unreachable');

    const midStream = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/drop-mid-stream');
    expect(midStream.status).toBe(200);
    const reader = midStream.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('first-chunk');
    await expect(reader.read()).rejects.toThrow();

    // Server remains healthy after mid-stream drop.
    const healthy = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/ok');
    expect(healthy.status).toBe(200);
    expect(await healthy.json()).toEqual({ ok: true });
  });

  it('streams large uploads without buffering on the main server and cleans up SSE on client disconnect', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    let releaseSecondChunk!: () => void;
    const firstChunkReceivedByRemote = new Promise<void>((resolve) => { releaseSecondChunk = resolve; });
    let remoteReceivedBytes = 0;

    let remoteSseClosed!: () => void;
    const sseClosedOnRemote = new Promise<void>((resolve) => { remoteSseClosed = resolve; });
    let sseOpenCount = 0;

    const upstream = await startStubHttpServer((req, res) => {
      if (req.url === '/api/v1/upload') {
        let firstSeen = false;
        req.on('data', (chunk: Buffer) => {
          remoteReceivedBytes += chunk.byteLength;
          if (!firstSeen && remoteReceivedBytes >= 64 * 1024) {
            firstSeen = true;
            releaseSecondChunk();
          }
        });
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ receivedBytes: remoteReceivedBytes }));
        });
        return;
      }
      if (req.url === '/api/v1/events') {
        sseOpenCount++;
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        });
        res.write('event: ready\ndata: {"ok":true}\n\n');
        const heartbeat = setInterval(() => {
          if (!res.destroyed) res.write(': ping\n\n');
        }, 50);
        heartbeat.unref();
        res.on('close', () => {
          clearInterval(heartbeat);
          sseOpenCount--;
          remoteSseClosed();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    rawServers.push(upstream.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    supervisor.setHost('box-1', { state: 'connected', localPort: upstream.port });

    const mainServer = startServer(
      {
        home,
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.19.0-test',
        httpRoutes: [
          createHostsHttpRoute({ supervisorManager: supervisor }),
          createHostGatewayHttpRoute({ supervisor }),
        ],
      },
      0,
    );
    squawkServers.push(mainServer);
    if (!mainServer.listening) {
      await new Promise<void>((resolve) => mainServer.once('listening', resolve));
    }
    const mainPort = (mainServer.address() as AddressInfo).port;

    // 1. Live streaming upload (> 32 MiB chunked): receiver reads first 64 KiB BEFORE sender writes the rest!
    const totalBytes = 33 * 1024 * 1024;
    const chunk = Buffer.alloc(256 * 1024, 0x61);
    const uploadResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port: mainPort,
          method: 'POST',
          path: '/api/v1/hosts/box-1/api/v1/upload',
          headers: {
            'content-type': 'application/octet-stream',
            'transfer-encoding': 'chunked',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (buf: Buffer) => chunks.push(buf));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);

      // Write first 64 KiB and wait until the REMOTE server proves it already received it (impossible if buffered!).
      req.write(Buffer.alloc(64 * 1024, 0x61));
      void firstChunkReceivedByRemote.then(() => {
        let sent = 64 * 1024;
        const pump = () => {
          while (sent < totalBytes) {
            const remaining = totalBytes - sent;
            const slice = remaining >= chunk.byteLength ? chunk : chunk.subarray(0, remaining);
            sent += slice.byteLength;
            if (!req.write(slice)) {
              req.once('drain', pump);
              return;
            }
          }
          req.end();
        };
        pump();
      });
    });
    expect(uploadResult.status).toBe(200);
    expect(JSON.parse(uploadResult.body)).toEqual({ receivedBytes: totalBytes });

    // 2. SSE passes through immediately and closes upstream when the client disconnects.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${mainPort}/api/v1/hosts/box-1/api/v1/events`, {
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
    const reader = sseRes.body!.getReader();
    const firstFrame = await reader.read();
    expect(new TextDecoder().decode(firstFrame.value)).toContain('event: ready');
    expect(sseOpenCount).toBe(1);

    sseAbort.abort();
    await reader.cancel().catch(() => undefined);
    // bound: upstream TCP close notification after client abort should arrive well within 5 s.
    await Promise.race([
      sseClosedOnRemote,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('upstream SSE leaked')), 5_000)),
    ]);
    expect(sseOpenCount).toBe(0);
  });

  it('allows non-settingsAdmin hosted sessions to use the gateway and GET /api/v1/hosts/projects with S1 field limits', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    await registerProject(repoRoot, 'local', home);
    const remoteProject = {
      id: 'remote-app',
      name: 'Remote App',
      root: '/srv/remote-app',
      addedAt: '2026-11-30T12:00:00.000Z',
      lastOpenedAt: '2026-11-30T12:00:00.000Z',
      source: 'local' as const,
      status: 'ok' as const,
    };

    const fastUpstream = await startStubHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/v1/projects') {
        res.end(JSON.stringify({ projects: [remoteProject], bootProject: null, projectsDir: '/srv' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const emptyUpstream = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: [], bootProject: null, projectsDir: '/srv' }));
    });
    const malformedUpstream = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{not valid json');
    });
    const oversizedUpstream = await startStubHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: [], padding: 'x'.repeat(HOST_PROJECTS_MAX_RESPONSE_BYTES + 1024) }));
    });
    const vanishingUpstream = await startStubHttpServer((_req, res) => {
      removeHost(home, 'vanishing');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ projects: [remoteProject], bootProject: null, projectsDir: '/srv' }));
    });
    const slowSockets = new Set<IncomingMessage['socket']>();
    const slowUpstream = await startStubHttpServer((req, _res) => {
      slowSockets.add(req.socket);
    });
    rawServers.push(
      fastUpstream.server,
      emptyUpstream.server,
      malformedUpstream.server,
      oversizedUpstream.server,
      vanishingUpstream.server,
      slowUpstream.server,
    );

    addHost(home, { id: 'fast', sshAlias: 'secret-fast.lan', label: 'Fast Host' });
    addHost(home, { id: 'empty', sshAlias: 'secret-empty.lan', label: 'Empty Host' });
    addHost(home, { id: 'offline', sshAlias: 'secret-offline.lan', label: 'Offline Host' });
    addHost(home, { id: 'slow', sshAlias: 'secret-slow.lan', label: 'Slow Host' });
    addHost(home, { id: 'malformed', sshAlias: 'secret-malformed.lan', label: 'Malformed Host' });
    addHost(home, { id: 'oversized', sshAlias: 'secret-oversized.lan', label: 'Oversized Host' });
    addHost(home, { id: 'vanishing', sshAlias: 'secret-vanishing.lan', label: 'Vanishing Host' });

    const supervisor = new FakeHostSupervisor();
    supervisor.setHost('fast', { state: 'connected', localPort: fastUpstream.port });
    supervisor.setHost('empty', { state: 'connected', localPort: emptyUpstream.port });
    supervisor.setHost('offline', { state: 'paused', reason: 'secret-offline.lan paused' });
    supervisor.setHost('slow', { state: 'connected', localPort: slowUpstream.port });
    supervisor.setHost('malformed', { state: 'connected', localPort: malformedUpstream.port });
    supervisor.setHost('oversized', { state: 'connected', localPort: oversizedUpstream.port });
    supervisor.setHost('vanishing', { state: 'connected', localPort: vanishingUpstream.port });

    // Hosted mode with NO remote-settings grant -> settingsAdmin is false (Decision 5).
    process.env.HSQ_REMOTE = '1';
    const app = makeApp(home, repoRoot, store, supervisor, { hostProjectsTimeoutMs: 120 });

    // Host mutations are refused (409) without settingsAdmin, while gateway calls succeed.
    expect((await apiRequest(app, '/api/v1/hosts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sshAlias: 'another-box' }),
    })).status).toBe(409);

    const gwRes = await apiRequest(app, '/api/v1/hosts/fast/api/v1/ping');
    expect(gwRes.status).toBe(200);
    expect(await gwRes.json()).toEqual({ ok: true });

    // GET /api/v1/hosts/projects distinguishes 0 projects (`[]`) from failed reads (`null`),
    // caps sub-request bodies at 1 MiB, omits hosts removed during the call, skips ensureConnected
    // on offline hosts, and exposes ONLY { id, label, state, projects } per host.
    supervisor.ensureCalls.length = 0;
    const projRes = await apiRequest(app, '/api/v1/hosts/projects');
    expect(projRes.status).toBe(200);
    const rawJson = await projRes.json() as { hosts: Array<Record<string, unknown>> };
    const parsed = hostsProjectsResponseSchema.parse(rawJson);
    expect(parsed.local.projects).toHaveLength(1);
    expect(parsed.hosts).toEqual([
      { id: 'fast', label: 'Fast Host', state: 'connected', projects: [remoteProject] },
      { id: 'empty', label: 'Empty Host', state: 'connected', projects: [] },
      { id: 'offline', label: 'Offline Host', state: 'paused', projects: [] },
      { id: 'slow', label: 'Slow Host', state: 'connected', projects: null },
      { id: 'malformed', label: 'Malformed Host', state: 'connected', projects: null },
      { id: 'oversized', label: 'Oversized Host', state: 'connected', projects: null },
    ]);
    for (const hostRow of rawJson.hosts) {
      expect(Object.keys(hostRow).sort()).toEqual(['id', 'label', 'projects', 'state']);
    }
    expect(supervisor.ensureCalls).toEqual([]);
    for (const sock of slowSockets) sock.destroy();
  });

  it('frames chunked DELETE and OPTIONS bodies and fails closed on Content-Length mismatches', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const seen: Array<{ method: string; url: string; transferEncoding: string | undefined; body: string }> = [];
    const upstream = await startStubHttpServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          transferEncoding: req.headers['transfer-encoding'],
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    rawServers.push(upstream.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'box-1', sshAlias: 'box-1', label: 'Box 1' });
    supervisor.setHost('box-1', { state: 'connected', localPort: upstream.port });
    const app = makeApp(home, repoRoot, store, supervisor);

    const smugglePayload = 'POST /api/v1/smuggled HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n';
    for (const method of ['DELETE', 'OPTIONS'] as const) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(smugglePayload));
          controller.close();
        },
      });
      const res = await app.request('/api/v1/hosts/box-1/api/v1/item', {
        method,
        headers: {
          host: '127.0.0.1:4321',
          'content-type': 'text/plain',
        },
        body: stream,
        duplex: 'half',
      } as RequestInit);
      expect(res.status, method).toBe(200);
    }
    expect(seen).toEqual([
      { method: 'DELETE', url: '/api/v1/item', transferEncoding: 'chunked', body: smugglePayload },
      { method: 'OPTIONS', url: '/api/v1/item', transferEncoding: 'chunked', body: smugglePayload },
    ]);

    seen.length = 0;
    // Shorter stream than declared Content-Length fails closed (400) and upstream sees no completed request.
    const shortRes = await app.request('/api/v1/hosts/box-1/api/v1/item', {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain', 'content-length': '20' },
      body: 'short',
    });
    expect(shortRes.status).toBe(400);
    expect(shortRes.headers.get('cache-control')).toBe('no-store');

    // Longer stream than declared Content-Length fails closed (400).
    const longRes = await app.request('/api/v1/hosts/box-1/api/v1/item', {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain', 'content-length': '3' },
      body: 'too-long-payload',
    });
    expect(longRes.status).toBe(400);
    expect(longRes.headers.get('cache-control')).toBe('no-store');

    // Non-numeric Content-Length fails closed (400).
    const invalidLen = await app.request('/api/v1/hosts/box-1/api/v1/item', {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain', 'content-length': '5, 5' },
      body: 'hello',
    });
    expect(invalidLen.status).toBe(400);
    expect(seen).toEqual([]);
  });

  it('bounds stalled uploads with the upload idle deadline without cutting moving uploads, and bypasses main-server compression', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();

    // 1. Raw TCP listener that accepts and never reads -> upload stalls on backpressure -> 502 at uploadIdleTimeoutMs.
    const silentSockets = new Set<import('node:net').Socket>();
    const silentTcp = createTcpServer((sock) => {
      sock.pause();
      silentSockets.add(sock);
    });
    await new Promise<void>((resolve) => silentTcp.listen(0, '127.0.0.1', resolve));
    tcpServers.push(silentTcp);
    const silentPort = (silentTcp.address() as AddressInfo).port;

    // 2. Active server for moving upload + chunk-by-chunk slow text/plain streaming test.
    let releaseSecondChunk: (() => void) | undefined;
    const activeUpstream = await startStubHttpServer((req, res) => {
      if (req.url === '/api/v1/moving-upload') {
        let total = 0;
        req.on('data', (chunk: Buffer) => { total += chunk.byteLength; });
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ bytes: total }));
        });
        return;
      }
      if (req.url === '/api/v1/slow-text') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.write('A'.repeat(1024));
        const gate = new Promise<void>((resolve) => { releaseSecondChunk = resolve; });
        void gate.then(() => {
          if (!res.destroyed) res.end('B'.repeat(1024));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    rawServers.push(activeUpstream.server);

    const supervisor = new FakeHostSupervisor();
    addHost(home, { id: 'silent', sshAlias: 'silent', label: 'Silent' });
    addHost(home, { id: 'active', sshAlias: 'active', label: 'Active' });
    supervisor.setHost('silent', { state: 'connected', localPort: silentPort });
    supervisor.setHost('active', { state: 'connected', localPort: activeUpstream.port });

    const app = makeApp(home, repoRoot, store, supervisor, {
      uploadIdleTimeoutMs: 120,
      mutationHeadersTimeoutMs: 5_000,
      readHeadersTimeoutMs: 5_000,
    });

    // Stalled upload against a listener that never reads ends at uploadIdleTimeoutMs (well before 5 s header deadline).
    let produced = 0;
    const bigBlock = new Uint8Array(64 * 1024).fill(0x58);
    const floodStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= 16 * 1024 * 1024) {
          controller.close();
          return;
        }
        produced += bigBlock.byteLength;
        controller.enqueue(bigBlock);
      },
    });
    const stalledRes = await app.request('/api/v1/hosts/silent/api/v1/upload', {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'application/octet-stream' },
      body: floodStream,
      duplex: 'half',
    } as RequestInit);
    expect(stalledRes.status).toBe(502);
    expect(stalledRes.headers.get('cache-control')).toBe('no-store');
    expect(hostGatewayErrorResponseSchema.parse(await stalledRes.json()).code).toBe('host-unreachable');
    for (const sock of silentSockets) sock.destroy();

    // Moving upload that keeps writing every 35 ms for ~210 ms (> 120 ms idle deadline) is NOT cut.
    let sentChunks = 0;
    const movingStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sentChunks >= 6) {
          controller.close();
          return;
        }
        // bound: spaces 6 upload chunks across ~210 ms to exceed uploadIdleTimeoutMs (120 ms) while making progress.
        await new Promise((resolve) => setTimeout(resolve, 35));
        sentChunks++;
        controller.enqueue(new TextEncoder().encode(`chunk-${sentChunks}\n`));
      },
    });
    const movingRes = await app.request('/api/v1/hosts/active/api/v1/moving-upload', {
      method: 'POST',
      headers: { host: '127.0.0.1:4321', 'content-type': 'text/plain' },
      body: movingStream,
      duplex: 'half',
    } as RequestInit);
    expect(movingRes.status).toBe(200);
    expect((await movingRes.json() as { bytes: number }).bytes).toBeGreaterThan(0);

    // Slow text/plain response arrives chunk by chunk without compression buffering for both identity and gzip.
    for (const acceptEncoding of ['identity', 'gzip'] as const) {
      releaseSecondChunk = undefined;
      const streamRes = await app.request('/api/v1/hosts/active/api/v1/slow-text', {
        headers: { host: '127.0.0.1:4321', 'accept-encoding': acceptEncoding },
      });
      expect(streamRes.status, acceptEncoding).toBe(200);
      expect(streamRes.headers.get('content-encoding'), acceptEncoding).toBeNull();
      const reader = streamRes.body!.getReader();
      // First chunk MUST arrive BEFORE releaseSecondChunk() is called (proves compression did not buffer).
      const first = await reader.read();
      expect(first.done, acceptEncoding).toBe(false);
      expect(new TextDecoder().decode(first.value), acceptEncoding).toBe('A'.repeat(1024));
      expect(releaseSecondChunk, acceptEncoding).toBeTypeOf('function');
      releaseSecondChunk!();
      const rest: string[] = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        rest.push(new TextDecoder().decode(next.value));
      }
      expect(rest.join(''), acceptEncoding).toBe('B'.repeat(1024));
    }
  });

  it('rate-limits on-demand connect in unreachable (10 s) without resetting backoff and reads hosts.json once per gateway request', async () => {
    const { home, repoRoot, store } = makeHomeAndStore();
    const harness = await createFakeSshHarness({ mainVersion: '0.19.0-test' });
    let startedManager: HostSupervisorManager | undefined;
    try {
      const offlineMachine = await harness.createMachine();
      offlineMachine.unreachable = { stderr: 'ssh: connect failed', code: 255 };
      harness.pointAlias('offline-gw', offlineMachine);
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
      startedManager = new HostSupervisorManager(trackedHome, {
        nowMs: () => now,
        initialBackoffMs: 120,
        minBackoffMs: 120,
        maxBackoffMs: 120,
        jitterRatio: 0,
        unreachableOnDemandCooldownMs: 10_000,
        bootstrapDeps: harness.bootstrapDeps(),
      });
      const reconcileSpy = vi.spyOn(startedManager, 'reconcile');
      const syncEntrySpy = vi.spyOn(startedManager, 'syncHostEntry');

      const app = makeApp(trackedHome, repoRoot, store, startedManager, { connectTimeoutMs: 5_000 });
      startedManager.start();
      await new Promise<void>((resolve, reject) => {
        // bound: initial fake-SSH attempt resolves well within 2 s.
        const limit = setTimeout(() => reject(new Error('initial attempt did not settle')), 2_000);
        const off = startedManager!.onStateChange((ev) => {
          if (ev.state === 'unreachable') {
            clearTimeout(limit);
            off();
            resolve();
          }
        });
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      const callsAfterBoot = harness.calls.length;
      expect(callsAfterBoot).toBeGreaterThanOrEqual(1);

      // One on-demand gateway request starts 1 attempt and reads hosts.json exactly once (even through bootstrapHost).
      reconcileSpy.mockClear();
      syncEntrySpy.mockClear();
      hostsReads = 0;
      const res1 = await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health');
      expect(res1.status).toBe(502);
      const callsAfterFirstOnDemand = harness.calls.length;
      expect(callsAfterFirstOnDemand).toBeGreaterThan(callsAfterBoot);
      expect(reconcileSpy).not.toHaveBeenCalled();
      expect(syncEntrySpy).toHaveBeenCalledTimes(2);
      expect(hostsReads).toBe(1);

      // Rapid polling inside the 10 s window returns 502 immediately with 0 extra SSH calls, 1 hosts.json read each,
      // and does NOT reset the backoff timer.
      for (let i = 0; i < 3; i++) {
        hostsReads = 0;
        now += 2_000;
        const polled = await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health');
        expect(polled.status).toBe(502);
        expect(hostsReads).toBe(1);
      }
      expect(harness.calls.length).toBe(callsAfterFirstOnDemand);
      expect(reconcileSpy).not.toHaveBeenCalled();

      // The 120 ms backoff timer was NOT cancelled by the rate-limited polls and fires on its own.
      const callsBeforeBackoff = harness.calls.length;
      await new Promise<void>((resolve, reject) => {
        // bound: 120 ms backoff timer fires well within 2 s.
        const limit = setTimeout(() => reject(new Error('backoff timer was cancelled')), 2_000);
        const off = startedManager!.onStateChange((ev) => {
          if (ev.state === 'unreachable' && harness.calls.length > callsBeforeBackoff) {
            clearTimeout(limit);
            off();
            resolve();
          }
        });
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(harness.calls.length).toBeGreaterThan(callsBeforeBackoff);

      // Once 10 s has passed since the last on-demand attempt, the next gateway request starts 1 new attempt.
      const callsBeforeAfterWindow = harness.calls.length;
      now += 11_000;
      const afterWindow = await apiRequest(app, '/api/v1/hosts/offline-gw/api/v1/health');
      expect(afterWindow.status).toBe(502);
      expect(harness.calls.length).toBeGreaterThan(callsBeforeAfterWindow);
    } finally {
      await startedManager?.stop();
      await harness.cleanup();
    }
  });
});
