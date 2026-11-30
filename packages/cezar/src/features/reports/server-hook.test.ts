import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from '../../core/runner-registry.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { Home } from '../../home/home.ts';
import { testHome, useTestHome } from '../../home/test-home.testkit.ts';
import { projectPaths } from '../../project-paths.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { RunStore } from '../../runs/store.ts';
import type { RunManager } from '../../workflows/run.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../../workspace/projects.ts';
import { createFakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { apiRequest } from '../../server/loopback-request.testkit.ts';
import { ProjectContexts } from '../../server/project-context.ts';
import { createApp } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import { WS_PATH } from '../../server/ws.ts';
import { reportsIndex } from './reports-index.ts';
import { reportsServerHook } from './server-hook.ts';
import '../../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

describe('reports server hook index-start moments', () => {
  let homeDir: string;
  let bootRoot: string;
  let otherRoot: string;
  let store: RunStore;
  let contexts: ProjectContexts | undefined;
  let server: ReturnType<typeof startServer> | undefined;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'hsq-reports-hook-home-'));
    bootRoot = mkdtempSync(join(tmpdir(), 'hsq-reports-hook-boot-'));
    otherRoot = mkdtempSync(join(tmpdir(), 'hsq-reports-hook-other-'));
    useTestHome(Home.sandbox(homeDir));
    clearProjectProbeCache();
    mkdirSync(projectPaths(bootRoot).write, { recursive: true });
    mkdirSync(projectPaths(otherRoot).write, { recursive: true });
    store = RunStore.open(projectPaths(bootRoot).write);
    contexts = undefined;
    server = undefined;
  });

  afterEach(async () => {
    if (server) {
      await server.shutdownForRestart();
      server = undefined;
    }
    await contexts?.disposeAll();
    store.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(bootRoot, { recursive: true, force: true });
    rmSync(otherRoot, { recursive: true, force: true });
    useTestHome(undefined);
    vi.restoreAllMocks();
  });

  it('starts no boot index when createApp runs without a listener, and resolves cockpitOrigin to ""', async () => {
    const startSpy = vi.spyOn(reportsIndex(store), 'start');
    let observedOrigin: string | undefined;
    createApp({
      home: testHome(),
      repoRoot: bootRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [
        reportsServerHook,
        {
          id: 'origin-probe',
          onAppCreated(context) {
            void context.cockpitOrigin.then((origin) => { observedOrigin = origin; });
          },
        },
      ],
    });
    // bound: cockpitOrigin resolves immediately on the next microtask; default waitFor timeout is only a hang guard.
    await vi.waitFor(() => expect(observedOrigin).toBe(''));
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('starts the boot project index after the HTTP listener binds', async () => {
    const startSpy = vi.spyOn(reportsIndex(store), 'start');
    let observedOrigin: string | undefined;
    const listener: Server = createServer();
    server = startServer({
      home: testHome(),
      repoRoot: bootRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [
        reportsServerHook,
        {
          id: 'origin-probe',
          onAppCreated(context) {
            void context.cockpitOrigin.then((origin) => { observedOrigin = origin; });
          },
        },
      ],
    }, 0, listener);
    // Listener has not bound yet: neither cockpitOrigin nor the boot index has started.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observedOrigin).toBeUndefined();
    expect(startSpy).not.toHaveBeenCalled();

    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    // bound: listening resolves cockpitOrigin immediately; default waitFor timeout is only a hang guard.
    await vi.waitFor(() => {
      expect(observedOrigin).toBe(`http://127.0.0.1:${port}`);
      expect(startSpy).toHaveBeenCalledOnce();
    });
  });

  it('starts a lazily opened project index when its context is built', async () => {
    const boot = await registerProject(bootRoot, undefined, testHome());
    const other = await registerProject(otherRoot, undefined, testHome());
    contexts = new ProjectContexts({
      createRunner,
      createManager: createFakeRunManager,
      home: testHome(),
      listProjects: () => listProjects(testHome()),
    });
    const bootStart = vi.spyOn(reportsIndex(store), 'start');
    const startedStores: RunStore[] = [];
    const originalStart = reportsIndex(store).constructor.prototype.start as () => void;
    vi.spyOn(reportsIndex(store).constructor.prototype as { start(): void }, 'start').mockImplementation(function (this: { store: RunStore }) {
      startedStores.push(this.store);
      return originalStart.call(this);
    });

    createApp({
      home: testHome(),
      repoRoot: bootRoot,
      bootProjectId: boot.id,
      store,
      manager: {} as RunManager,
      contexts,
      version: '0.0.0-test',
      serverHooks: [reportsServerHook],
    });
    expect(bootStart).not.toHaveBeenCalled();
    expect(startedStores).toEqual([]);

    const otherContext = await contexts.context(other.id);
    expect(startedStores).toEqual([otherContext.store]);
    await reportsIndex(otherContext.store).idle();
  });
});

describe('bundled reports feature present vs absent', () => {
  let root: string;
  let emptyFeatures: string;
  let repoRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-reports-boot-'));
    emptyFeatures = mkdtempSync(join(root, 'empty-features-'));
    repoRoot = join(root, 'repo');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    vi.stubEnv('CEZ_DRY_RUN', '1');
    vi.stubEnv('HSQ_REMOTE', '');
    vi.stubEnv('CEZ_REMOTE', '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('exposes capabilities.reports: true on default boot and omits it with 404 routes and unknown topic when absent', async () => {
    // 1. Default install: bundled reports feature loaded.
    vi.resetModules();
    {
      const { bootRuntime } = await import('../../boot.ts');
      await bootRuntime();
      const { testHome: homeOf } = await import('../../home/test-home.testkit.ts');
      const { RunStore: Store } = await import('../../runs/store.ts');
      const { createApp: makeApp } = await import('../../server/server.ts');
      const s = Store.open(projectPaths(repoRoot).write);
      try {
        const app = makeApp({ home: homeOf(), repoRoot, store: s, manager: {} as RunManager, version: '0.0.0-test' });
        const healthRes = await apiRequest(app, '/api/v1/health');
        expect(healthRes.status).toBe(200);
        const health = (await healthRes.json()) as { capabilities: Record<string, boolean | undefined> };
        expect(health.capabilities.reports).toBe(true);
        expect((await apiRequest(app, '/api/v1/reports/state')).status).toBe(200);
        expect((await apiRequest(app, '/api/v1/reports')).status).toBe(200);
      } finally {
        s.close();
      }
    }

    // 2. Absent features folder: capabilities.reports omitted, routes 404, topic unknown.
    vi.resetModules();
    {
      const { bootRuntime } = await import('../../boot.ts');
      await bootRuntime({ bundledFeaturesDir: emptyFeatures });
      const { testHome: homeOf } = await import('../../home/test-home.testkit.ts');
      const { RunStore: Store } = await import('../../runs/store.ts');
      const { startServer: start } = await import('../../server/start-server.ts');
      const s = Store.open(projectPaths(repoRoot).write);
      const srv = start({ home: homeOf(), repoRoot, store: s, manager: {} as RunManager, version: '0.0.0-test' }, 0);
      try {
        if (!srv.listening) await once(srv, 'listening');
        const address = srv.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const base = `http://127.0.0.1:${port}`;

        const healthRes = await fetch(`${base}/api/v1/health`);
        expect(healthRes.status).toBe(200);
        const health = (await healthRes.json()) as { capabilities: Record<string, boolean | undefined> };
        expect(Object.hasOwn(health.capabilities, 'reports')).toBe(false);

        expect((await fetch(`${base}/api/v1/reports`)).status).toBe(404);
        expect((await fetch(`${base}/api/v1/reports/state`)).status).toBe(404);

        const ws = new WebSocket(`ws://127.0.0.1:${port}${WS_PATH}`);
        await once(ws, 'open');
        const frame = new Promise<unknown>((resolve) => ws.once('message', (raw) => resolve(JSON.parse(String(raw)))));
        ws.send(JSON.stringify({ type: 'subscribe', topic: 'reports:project:default' }));
        expect(await frame).toEqual({ type: 'error', topic: 'reports:project:default', error: 'unknown topic' });
        ws.close();
      } finally {
        await srv.shutdownForRestart();
        s.close();
      }
    }
  });
});
