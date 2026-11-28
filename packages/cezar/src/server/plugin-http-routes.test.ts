import { Hono } from 'hono';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HttpRouteDefinition } from '../core/http-route-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { RunStore } from '../runs/store.ts';
import { RunStoreOpenError } from '../runs/store-open-error.ts';
import type { RunManager } from '../workflows/run.ts';
import { clearProjectProbeCache, registerProject } from '../workspace/projects.ts';
import { CockpitOwnership } from './cockpit-ownership.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp, projectRouteManifest } from './server.ts';
import type { ProjectApiEnv } from './server-types.ts';
import '../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

describe('plugin HTTP route bundles (hearsay-tools/squawk#4441)', () => {
  let homeDir: string;
  let repoRoot: string;
  let store: RunStore;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'hsq-plugin-routes-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-plugin-routes-repo-'));
    useTestHome(Home.sandbox(homeDir));
    clearProjectProbeCache();
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    store = RunStore.open(projectPaths(repoRoot).write);
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
    useTestHome(undefined);
  });

  it('mounts project-scoped bundles under both prefixes with project scope, admission, and manifest coverage', async () => {
    const boot = await registerProject(repoRoot, undefined, testHome());
    const routes: HttpRouteDefinition[] = [
      {
        kind: 'bundle',
        id: 'widget-project',
        scope: 'project',
        createRoutes: () => new Hono<ProjectApiEnv>().get('/widgets', (c) => c.json({ projectId: c.get('project').id })),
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
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      httpRoutes: routes,
    });

    // Project-scoped bundle appears in the project route manifest; workspace and single-path do not.
    const manifestKeys = projectRouteManifest(app).map((entry) => `${entry.method} ${entry.path}`);
    expect(manifestKeys).toContain('GET /widgets');
    expect(manifestKeys).not.toContain('GET /widget-status/:id');
    expect(manifestKeys).not.toContain('GET /widget-ping');

    // All three project spellings reach the bundle with the resolved ProjectContext.
    for (const url of ['/api/v1/widgets', `/api/v1/p/${boot.id}/widgets`, '/api/v1/p/default/widgets']) {
      const res = await apiRequest(app, url);
      expect(res.status, url).toBe(200);
      expect(await res.json()).toEqual({ projectId: 'default' });
    }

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

  it('enforces store.unavailable (409) and project migration fence (409) on project-scoped bundles', async () => {
    const unavailable = RunStore.unavailable(
      projectPaths(repoRoot).write,
      new RunStoreOpenError('busy', join(projectPaths(repoRoot).write, 'runs.db'), 'database locked'),
    );
    const projectBundle: HttpRouteDefinition = {
      kind: 'bundle',
      id: 'guarded-project',
      scope: 'project',
      createRoutes: () => new Hono<ProjectApiEnv>().get('/guarded', (c) => c.json({ ok: Boolean(c.get('project')) })),
    };

    const unavailableApp = createApp({
      home: testHome(),
      repoRoot,
      store: unavailable,
      manager: {} as RunManager,
      version: '0.0.0-test',
      httpRoutes: [projectBundle],
    });
    const unavailableRes = await apiRequest(unavailableApp, '/api/v1/guarded');
    expect(unavailableRes.status).toBe(409);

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
      const fencedRes = await apiRequest(fencedApp, '/api/v1/p/default/guarded');
      expect(fencedRes.status).toBe(409);
    } finally {
      fence.release();
      ownership.releaseAll();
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
});
