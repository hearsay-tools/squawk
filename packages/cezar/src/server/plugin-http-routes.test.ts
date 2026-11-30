import { Hono } from 'hono';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpRouteDefinition } from '../core/http-route-registry.ts';
import { createRunner } from '../core/runner-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { RunStore } from '../runs/store.ts';
import { RunStoreOpenError } from '../runs/store-open-error.ts';
import type { RunManager } from '../workflows/run.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../workspace/projects.ts';
import { CockpitOwnership } from './cockpit-ownership.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { ProjectContexts } from './project-context.ts';
import { createApp, projectRouteManifest } from './server.ts';
import { compileHttpRoutePattern, pluginManagedBodyLimitMatcher } from './plugin-http-routes.ts';
import type { ProjectApiEnv } from './server-types.ts';
import '../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

describe('plugin HTTP route bundles (hearsay-tools/squawk#4441)', () => {
  let homeDir: string;
  let repoRoot: string;
  let otherRoot: string;
  let store: RunStore;
  let contexts: ProjectContexts | undefined;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'hsq-plugin-routes-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-plugin-routes-repo-'));
    otherRoot = mkdtempSync(join(tmpdir(), 'hsq-plugin-routes-other-'));
    useTestHome(Home.sandbox(homeDir));
    clearProjectProbeCache();
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    mkdirSync(projectPaths(otherRoot).write, { recursive: true });
    store = RunStore.open(projectPaths(repoRoot).write);
    contexts = undefined;
  });

  afterEach(() => {
    contexts?.disposeAll();
    store.persistence.flush();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
    useTestHome(undefined);
    vi.restoreAllMocks();
  });

  it('mounts project-scoped bundles under both prefixes, isolates non-boot projects, and keeps workspace routes unscoped', async () => {
    const boot = await registerProject(repoRoot, undefined, testHome());
    const other = await registerProject(otherRoot, undefined, testHome());
    contexts = new ProjectContexts({
      createRunner,
      createManager: createFakeRunManager,
      home: testHome(),
      listProjects: () => listProjects(testHome()),
    });
    const routes: HttpRouteDefinition[] = [
      {
        kind: 'bundle',
        id: 'widget-project',
        scope: 'project',
        createRoutes: () =>
          new Hono<ProjectApiEnv>()
            .get('/widgets', (c) => c.json({ projectId: c.get('project').id, root: c.get('project').root }))
            .all('/widget-any', (c) => c.json({ method: c.req.method, projectId: c.get('project').id, root: c.get('project').root })),
      },
      {
        kind: 'bundle',
        id: 'widget-workspace',
        scope: 'workspace',
        createRoutes: () => new Hono().get('/widget-status/:id', (c) => c.json({ id: c.req.param('id') })),
      },
      {
        id: 'widget-handler',
        method: 'GET',
        path: '/api/v1/widget-ping',
        handle: () => Response.json({ pong: true }),
      },
    ];

    const app = createApp({
      home: testHome(),
      repoRoot,
      bootProjectId: boot.id,
      store,
      manager: {} as RunManager,
      contexts,
      version: '0.0.0-test',
      httpRoutes: routes,
    });

    // Project-scoped bundle appears in the project route manifest; workspace and single-path do not.
    const manifestKeys = projectRouteManifest(app).map((entry) => `${entry.method} ${entry.path}`);
    expect(manifestKeys).toContain('GET /widgets');
    expect(manifestKeys).not.toContain('GET /widget-status/:id');
    expect(manifestKeys).not.toContain('GET /widget-ping');

    // All three boot spellings reach the bundle with the boot ProjectContext.
    for (const url of ['/api/v1/widgets', `/api/v1/p/${boot.id}/widgets`, '/api/v1/p/default/widgets']) {
      const res = await apiRequest(app, url);
      expect(res.status, url).toBe(200);
      expect(await res.json()).toEqual({ projectId: boot.id, root: repoRoot });
    }

    // A non-boot project keeps its own ProjectContext (never overwritten by the unscoped `/api/v1/*` resolver).
    const otherRes = await apiRequest(app, `/api/v1/p/${other.id}/widgets`);
    expect(otherRes.status).toBe(200);
    expect(await otherRes.json()).toEqual({ projectId: other.id, root: otherRoot });

    const otherAllRes = await apiRequest(app, `/api/v1/p/${other.id}/widget-any`, { method: 'POST' });
    expect(otherAllRes.status).toBe(200);
    expect(await otherAllRes.json()).toEqual({ method: 'POST', projectId: other.id, root: otherRoot });

    // Unknown project id answers 404 before reaching the bundle handler.
    const unknown = await apiRequest(app, '/api/v1/p/no-such-project/widgets');
    expect(unknown.status).toBe(404);

    // Workspace bundle answers only at `/api/v1/...`, never under `/api/v1/p/:projectId/...`.
    const wsOk = await apiRequest(app, '/api/v1/widget-status/abc');
    expect(wsOk.status).toBe(200);
    expect(await wsOk.json()).toEqual({ id: 'abc' });
    const wsScoped = await apiRequest(app, '/api/v1/p/default/widget-status/abc');
    expect(wsScoped.status).toBe(404);

    // Single-path handler continues to mount directly on `/api/v1/...`.
    const ping = await apiRequest(app, '/api/v1/widget-ping');
    expect(ping.status).toBe(200);
    expect(await ping.json()).toEqual({ pong: true });
  });

  it('enforces store.unavailable (409) and project migration fence (409) on concrete and .all() bundle handlers under both prefixes', async () => {
    const unavailable = RunStore.unavailable(
      projectPaths(repoRoot).write,
      new RunStoreOpenError('busy', join(projectPaths(repoRoot).write, 'runs.db'), 'database locked'),
    );
    const projectBundle: HttpRouteDefinition = {
      kind: 'bundle',
      id: 'guarded-project',
      scope: 'project',
      createRoutes: () =>
        new Hono<ProjectApiEnv>()
          .get('/guarded', (c) => c.json({ ok: Boolean(c.get('project')) }))
          .all('/guarded-all', (c) => c.json({ ok: Boolean(c.get('project')) })),
    };

    const unavailableApp = createApp({
      home: testHome(),
      repoRoot,
      store: unavailable,
      manager: {} as RunManager,
      version: '0.0.0-test',
      httpRoutes: [projectBundle],
    });
    for (const url of ['/api/v1/guarded', '/api/v1/p/default/guarded', '/api/v1/guarded-all', '/api/v1/p/default/guarded-all']) {
      expect((await apiRequest(unavailableApp, url)).status, url).toBe(409);
    }
    // Workspace health remains reachable when the boot store is unavailable.
    expect((await apiRequest(unavailableApp, '/api/v1/health')).status).toBe(200);

    const ownership = new CockpitOwnership();
    const fence = await ownership.fenceProject(projectPaths(repoRoot).write, { liveTasks: () => [] });
    try {
      const fencedApp = createApp({
        home: testHome(),
        repoRoot,
        store,
        manager: {} as RunManager,
        ownership,
        version: '0.0.0-test',
        httpRoutes: [projectBundle],
      });
      for (const url of ['/api/v1/guarded', '/api/v1/p/default/guarded', '/api/v1/guarded-all', '/api/v1/p/default/guarded-all']) {
        expect((await apiRequest(fencedApp, url)).status, url).toBe(409);
      }
      expect((await apiRequest(fencedApp, '/api/v1/health')).status).toBe(200);
    } finally {
      fence.release();
      ownership.releaseAll();
    }
  });

  it('isolates failing non-bundled route bundle factories so cockpit startup and remaining routes succeed', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const routes: HttpRouteDefinition[] = [
        {
          kind: 'bundle',
          id: 'broken-host-bundle',
          scope: 'project',
          createRoutes: () => { throw new Error('boom during route creation'); },
        },
        {
          kind: 'bundle',
          id: 'rejected-promise-host-bundle',
          scope: 'project',
          createRoutes: () => Promise.reject(new Error('async boom')) as unknown as Hono,
        },
        {
          kind: 'bundle',
          id: 'wildcard-host-bundle',
          scope: 'project',
          createRoutes: () => new Hono<ProjectApiEnv>().use('*', async (_c, next) => { await next(); }),
        },
        {
          kind: 'bundle',
          id: 'healthy-bundle',
          scope: 'project',
          createRoutes: () => new Hono<ProjectApiEnv>().get('/healthy-plugin', (c) => c.json({ ok: true, id: c.get('project').id })),
        },
      ];

      const app = createApp({
        home: testHome(),
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.0.0-test',
        httpRoutes: routes,
      });

      // One check-phase turn lets Node emit unhandledRejection if the rejected Promise was not consumed.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect((await apiRequest(app, '/api/v1/healthy-plugin')).status).toBe(200);
      expect((await apiRequest(app, '/api/v1/health')).status).toBe(200);
      const warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(warnings).toContain('broken-host-bundle');
      expect(warnings).toContain('boom during route creation');
      expect(warnings).toContain('rejected-promise-host-bundle');
      expect(warnings).toContain('must be synchronous');
      expect(warnings).toContain('wildcard-host-bundle');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('skips a host plugin whose createRoutes throws after bootRuntime without aborting createApp', async () => {
    vi.resetModules();
    const hostDir = mkdtempSync(join(tmpdir(), 'hsq-host-broken-bundle-'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      mkdirSync(join(hostDir, 'broken-routes'));
      writeFileSync(
        join(hostDir, 'broken-routes', 'index.mjs'),
        `export default function setup(api) {
          api.registerHttpRoute({
            kind: 'bundle',
            id: 'host-broken',
            scope: 'project',
            createRoutes() { throw new Error('host factory failed'); },
          });
        }\n`,
      );
      const { bootRuntime } = await import('../boot.ts');
      await bootRuntime({ pluginsDir: hostDir });
      const { createApp: freshCreateApp } = await import('./server.ts');
      const app = freshCreateApp({
        home: testHome(),
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.0.0-test',
      });
      expect((await apiRequest(app, '/api/v1/health')).status).toBe(200);
      expect((await apiRequest(app, '/api/v1/automations')).status).toBe(200);
      const warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(warnings).toContain('host-broken');
      expect(warnings).toContain('host factory failed');
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
    }
  });

  it('returns 404 on automations routes when no plugin HTTP routes are mounted', async () => {
    const app = createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      httpRoutes: [],
    });

    expect((await apiRequest(app, '/api/v1/automations')).status).toBe(404);
    expect((await apiRequest(app, '/api/v1/p/default/automations')).status).toBe(404);
    expect((await apiRequest(app, '/api/v1/automation-checks/check-1')).status).toBe(404);
  });

  it('exempts exact and pattern managesBodyLimit routes while keeping the global body limit on non-exempt routes', async () => {
    const gatewayPattern = compileHttpRoutePattern('/api/v1/hosts/:hostId/api/v1/*');
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v1/health')).toBe(true);
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v1/p/proj/runs')).toBe(true);
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v1/')).toBe(true);
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v1')).toBe(true);
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v10/health')).toBe(false);
    expect(gatewayPattern('/api/v1/hosts//api/v1/health')).toBe(false);
    expect(gatewayPattern('/api/v1/hosts/box-1/other')).toBe(false);
    expect(gatewayPattern('/api/v1/hosts/box-1/api/v1/../runs')).toBe(false);

    const exactPattern = compileHttpRoutePattern('/api/v1/mcp');
    expect(exactPattern('/api/v1/mcp')).toBe(true);
    expect(exactPattern('/api/v1/mcp/extra')).toBe(false);
    expect(exactPattern('/api/v1/mcp2')).toBe(false);

    let sawServerContext = false;
    const routes: HttpRouteDefinition[] = [
      {
        id: 'exact-stream',
        method: 'POST',
        path: '/api/v1/exact-stream',
        managesBodyLimit: true,
        handle: async (req) => Response.json({ len: Number(req.headers.get('content-length') ?? '0') }),
      },
      {
        id: 'pattern-stream',
        method: 'ALL',
        path: '/api/v1/hosts/:hostId/api/v1/*',
        managesBodyLimit: true,
        handle: async (req, ctx) => {
          sawServerContext = ctx.server !== undefined;
          return Response.json({ len: Number(req.headers.get('content-length') ?? '0') });
        },
      },
      {
        id: 'normal-handler',
        method: 'POST',
        path: '/api/v1/normal-handler',
        handle: async () => Response.json({ ok: true }),
      },
    ];

    const matcher = pluginManagedBodyLimitMatcher(routes);
    expect(matcher('/api/v1/exact-stream', 'POST')).toBe(true);
    expect(matcher('/api/v1/exact-stream', 'GET')).toBe(false);
    expect(matcher('/api/v1/hosts/box-1/api/v1/upload', 'POST')).toBe(true);
    expect(matcher('/api/v1/normal-handler', 'POST')).toBe(false);

    const app = createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      httpRoutes: routes,
    });

    const overLimitHeader = String(33 * 1024 * 1024);

    // Exact managesBodyLimit path skips global 32 MiB bodyLimit.
    const exactRes = await apiRequest(app, '/api/v1/exact-stream', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': overLimitHeader },
      body: 'x',
    });
    expect(exactRes.status).toBe(200);
    expect(await exactRes.json()).toEqual({ len: 33 * 1024 * 1024 });

    // Pattern managesBodyLimit route skips global 32 MiB bodyLimit and receives server context.
    const patternRes = await apiRequest(app, '/api/v1/hosts/box-1/api/v1/p/demo/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': overLimitHeader },
      body: 'x',
    });
    expect(patternRes.status).toBe(200);
    expect(await patternRes.json()).toEqual({ len: 33 * 1024 * 1024 });
    expect(sawServerContext).toBe(true);

    // Non-gateway routes still hit the global 32 MiB body limit (413).
    const normalRes = await apiRequest(app, '/api/v1/normal-handler', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': overLimitHeader },
      body: '{}',
    });
    expect(normalRes.status).toBe(413);

    const coreRes = await apiRequest(app, '/api/v1/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': overLimitHeader },
      body: '{}',
    });
    expect(coreRes.status).toBe(413);
  });
});
