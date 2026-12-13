import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from '../core/runner-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import type { ServerHookDefinition } from '../core/server-hook-registry.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { RunStore } from '../runs/store.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunManager } from '../workflows/run.ts';
import { clearProjectProbeCache, listProjects, registerProject } from '../workspace/projects.ts';
import { createFakeRunManager } from './fake-run-manager.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { bootServeHooks, collectUpgradeRoutes, notifyProjectStoreOpened, serverAppLifecycle } from './plugin-server-hooks.ts';
import { ProjectContexts } from './project-context.ts';
import { createApp } from './server.ts';
import '../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

describe('plugin server hooks (hearsay-tools/squawk#4442)', () => {
  let homeDir: string;
  let repoRoot: string;
  let otherRoot: string;
  let store: RunStore;
  let contexts: ProjectContexts | undefined;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'hsq-server-hooks-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-server-hooks-boot-'));
    otherRoot = mkdtempSync(join(tmpdir(), 'hsq-server-hooks-other-'));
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

  it('invokes app, project context, start/stop (idempotent), and runSearchLabels hooks', async () => {
    const boot = await registerProject(repoRoot, undefined, testHome());
    const other = await registerProject(otherRoot, undefined, testHome());
    contexts = new ProjectContexts({
      createRunner,
      createManager: createFakeRunManager,
      home: testHome(),
      listProjects: () => listProjects(testHome()),
    });
    const events: string[] = [];
    const hook: ServerHookDefinition = {
      id: 'trace-hook',
      onAppCreated: () => { events.push('app-created'); },
      onProjectContextBuilt: (project) => {
        project.state.set('trace:tag', `built:${project.id}`);
        events.push(`built:${project.id}`);
      },
      onProjectContextDisposed: (project) => {
        events.push(`disposed:${project.id}:${String(project.state.get('trace:tag'))}`);
      },
      onServerStart: (_ctx, start) => { events.push(`start:${start.isListening()}`); },
      onServerStop: () => { events.push('stop'); },
      runSearchLabels: () => new Map([['auto-1', 'Release check']]),
    };

    const app = createApp({
      home: testHome(),
      repoRoot,
      bootProjectId: boot.id,
      store,
      manager: {} as RunManager,
      contexts,
      version: '0.0.0-test',
      serverHooks: [hook],
    });

    expect(events).toEqual(['app-created', `built:${boot.id}`]);
    await contexts.context(other.id);
    expect(events).toEqual(['app-created', `built:${boot.id}`, `built:${other.id}`]);
    contexts.dispose(other.id);
    expect(events).toEqual(['app-created', `built:${boot.id}`, `built:${other.id}`, `disposed:${other.id}:built:${other.id}`]);

    const lifecycle = serverAppLifecycle(app);
    expect(lifecycle).toBeDefined();
    lifecycle!.onServerStart({ isListening: () => true, stopped: () => false, projectsReady: Promise.resolve([]) });
    lifecycle!.onServerStop();
    lifecycle!.onServerStop();
    expect(events.slice(-3)).toEqual(['start:true', 'stop', `disposed:${boot.id}:built:${boot.id}`]);
  });

  it('isolates failing and thenable-returning host hooks without breaking startup or other hooks', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const healthyEvents: string[] = [];
    try {
      const broken: ServerHookDefinition = {
        id: 'broken-host-hook',
        onAppCreated: () => { throw new Error('boom in onAppCreated'); },
        onProjectContextBuilt: () => Promise.reject(new Error('thenable leak')) as unknown as void,
        onServerStart: () => Promise.reject(new Error('async start boom')),
        runSearchLabels: () => { throw new Error('label boom'); },
      };
      const healthy: ServerHookDefinition = {
        id: 'healthy-host-hook',
        onAppCreated: () => { healthyEvents.push('created'); },
        onProjectContextBuilt: (project) => { healthyEvents.push(`built:${project.id}`); },
        runSearchLabels: () => new Map([['id-1', 'Healthy label']]),
      };

      const app = createApp({
        home: testHome(),
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.0.0-test',
        serverHooks: [broken, healthy],
      });
      serverAppLifecycle(app)?.onServerStart({ isListening: () => true, stopped: () => false, projectsReady: Promise.resolve([]) });

      expect((await apiRequest(app, '/api/v1/run-summaries/archived')).status).toBe(200);
      // One check-phase turn lets Node emit unhandledRejection if any Promise rejection was unconsumed.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(healthyEvents).toEqual(['created', 'built:default']);
      const warnings = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(warnings).toContain('broken-host-hook');
      expect(warnings).toContain('boom in onAppCreated');
      expect(warnings).toContain('async start boom');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('resolves the registered boot project ID to the boot context when bootProjectId is omitted and accepts ReadonlyMap facades', async () => {
    const boot = await registerProject(repoRoot, undefined, testHome());
    let capturedBoot: unknown;
    let capturedResolve: ((id: string) => Promise<unknown>) | undefined;
    const facadeEntries: Array<[string, string]> = [['auto-facade', 'Nightly Facade']];
    const readonlyMapFacade: ReadonlyMap<string, string> = Object.assign(() => undefined, {
      size: facadeEntries.length,
      get: (key: string) => facadeEntries.find(([k]) => k === key)?.[1],
      has: (key: string) => facadeEntries.some(([k]) => k === key),
      entries: () => facadeEntries[Symbol.iterator](),
      keys: () => facadeEntries.map(([k]) => k)[Symbol.iterator](),
      values: () => facadeEntries.map(([, v]) => v)[Symbol.iterator](),
      forEach: (cb: (value: string, key: string, map: ReadonlyMap<string, string>) => void) => {
        for (const [k, v] of facadeEntries) cb(v, k, readonlyMapFacade);
      },
      [Symbol.iterator]: () => facadeEntries[Symbol.iterator](),
    });
    const now = new Date().toISOString();
    const record = store.createRun({
      title: 'Facade test',
      workflow: 'quick-task',
      task: 'run nightly',
      steps: [],
      automationTrigger: { automationId: 'auto-facade', automationRevision: 1, receiptId: 'r1', trigger: 'schedule', occurrenceAt: now },
    });
    setRunStatus(store, record.id, 'done');
    store.archive.setArchived(record.id, true);

    const app = createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [{
        id: 'facade-hook',
        onAppCreated: (ctx) => {
          capturedBoot = ctx.projects.boot;
          capturedResolve = (id) => ctx.projects.resolve(id);
        },
        runSearchLabels: () => readonlyMapFacade,
      }],
    });

    expect(capturedResolve).toBeDefined();
    expect(await capturedResolve!(boot.id)).toBe(capturedBoot);
    expect(await capturedResolve!('default')).toBe(capturedBoot);

    const search = await apiRequest(app, '/api/v1/run-summaries/archived?q=Nightly%20Facade');
    expect(search.status).toBe(200);
    const body = await search.json() as { runs: Array<{ id: string }> };
    expect(body.runs.map((run) => run.id)).toEqual([record.id]);
  });

  it('resolves cockpitOrigin to "" on createApp without a listener and forwards an injected origin promise', async () => {
    let defaultOrigin: Promise<string> | undefined;
    createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [{ id: 'default-origin', onAppCreated: (ctx) => { defaultOrigin = ctx.cockpitOrigin; } }],
    });
    expect(await defaultOrigin).toBe('');

    let resolveOrigin!: (origin: string) => void;
    const injected = new Promise<string>((resolve) => { resolveOrigin = resolve; });
    let capturedOrigin: Promise<string> | undefined;
    createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      cockpitOrigin: injected,
      serverHooks: [{ id: 'injected-origin', onAppCreated: (ctx) => { capturedOrigin = ctx.cockpitOrigin; } }],
    });
    expect(capturedOrigin).toBe(injected);
    resolveOrigin('http://127.0.0.1:4321');
    expect(await capturedOrigin).toBe('http://127.0.0.1:4321');
  });

  it('fires onProjectStoreOpened at most once per store across boot and createApp and exposes resolveId/registryEntry', async () => {
    const boot = await registerProject(repoRoot, undefined, testHome());
    const opened: string[] = [];
    const hook: ServerHookDefinition = {
      id: 'once-per-store',
      onProjectStoreOpened: (project) => { opened.push(`${project.id}:${project.dataDir}`); },
    };
    const handle = { home: testHome(), id: boot.id, root: repoRoot, dataDir: projectPaths(repoRoot).write, store };
    notifyProjectStoreOpened(handle, { serverHooks: [hook] });
    notifyProjectStoreOpened(handle, { serverHooks: [hook] });

    let capturedProjects: Parameters<NonNullable<ServerHookDefinition['onAppCreated']>>[0]['projects'] | undefined;
    createApp({
      home: testHome(),
      repoRoot,
      bootProjectId: boot.id,
      store,
      manager: {} as RunManager,
      version: '0.0.0-test',
      serverHooks: [hook, { id: 'lookup-hook', onAppCreated: (ctx) => { capturedProjects = ctx.projects; } }],
    });

    expect(opened).toEqual([`${boot.id}:${projectPaths(repoRoot).write}`]);
    expect(await capturedProjects!.resolveId('default')).toEqual({ id: boot.id });
    expect(await capturedProjects!.resolveId(boot.id)).toEqual({ id: boot.id });
    expect(await capturedProjects!.resolveId('../bad')).toEqual({ error: 'unknown project: ../bad' });
    expect((await capturedProjects!.registryEntry('default'))?.id).toBe(boot.id);
    expect((await capturedProjects!.registryEntry(boot.id))?.id).toBe(boot.id);
    expect(await capturedProjects!.registryEntry('../bad')).toBeUndefined();
  });
});

describe('serve-process hooks: early startup and routed upgrades (hearsay-tools/squawk#5312)', () => {
  const boot = { home: {} as Home, env: {}, cockpitPort: () => 4321 };
  const upgrade = { verify: () => ({ trusted: true }), resolveProject: async () => undefined, cockpitOrigin: () => 'http://127.0.0.1:4321' };

  it('boots each hook once in order, closes every booted hook once, and a failed close skips none', async () => {
    const calls: string[] = [];
    const hooks: ServerHookDefinition[] = [
      { id: 'a', onServeBoot: context => { calls.push(`boot a ${context.cockpitPort()}`); }, onServeClose: async () => { calls.push('close a'); throw new Error('a would not stop'); } },
      { id: 'b', onServeClose: async () => { calls.push('close b'); } },
      { id: 'c', onAppCreated: () => { calls.push('app c'); } },
    ];
    const serve = bootServeHooks(boot, { serverHooks: hooks });
    expect(calls).toEqual(['boot a 4321']);
    await Promise.all([serve.close(), serve.close()]);
    expect(calls).toEqual(['boot a 4321', 'close a', 'close b']);
  });

  it('warns and skips a host plugin whose boot throws, and never closes it', () => {
    const warn = vi.fn();
    const closed = vi.fn();
    const serve = bootServeHooks(boot, { serverHooks: [{ id: 'host-plugin', onServeBoot: () => { throw new Error('boom'); }, onServeClose: async () => { closed(); } }], warn });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"host-plugin" failed in onServeBoot: boom/));
    return serve.close().then(() => expect(closed).not.toHaveBeenCalled());
  });

  it('collects every hook\'s upgrade routes for the one router and closes every set', () => {
    const closeA = vi.fn(() => { throw new Error('a'); });
    const closeB = vi.fn();
    const routeA = { paths: ['/a'], handle: () => undefined };
    const routeB = { paths: ['/b/:id'], handle: () => undefined };
    const seen: unknown[] = [];
    const collected = collectUpgradeRoutes(upgrade, { serverHooks: [
      { id: 'a', upgradeRoutes: context => { seen.push(context); return { routes: [routeA], close: closeA }; } },
      { id: 'none', upgradeRoutes: () => undefined },
      { id: 'b', upgradeRoutes: () => ({ routes: [routeB], close: closeB }) },
    ] });
    expect(collected.routes).toEqual([routeA, routeB]);
    expect(seen).toEqual([upgrade]);
    collected.close();
    // A restart closes the routes, then the server's 'close' closes them again.
    collected.close();
    expect(closeA).toHaveBeenCalledOnce();
    expect(closeB).toHaveBeenCalledOnce();
  });

  it('hands the caller the handle before any hook boots, so it can await a failed boot rollback', async () => {
    let finish!: () => void;
    const hooks: ServerHookDefinition[] = [
      { id: 'bundled', onServeBoot: () => { throw new Error('host would not start'); }, onServeClose: () => new Promise<void>(resolve => (finish = resolve)) },
    ];
    let handle: { close(): Promise<void> } | undefined;
    expect(() => bootServeHooks(boot, { serverHooks: hooks, bundledIds: new Set(['bundled']), onHandle: hooks => { handle = hooks; } })).toThrow('host would not start');
    let closed = false;
    const rollback = handle!.close().then(() => { closed = true; });
    await Promise.resolve();
    expect(closed).toBe(false);
    finish();
    await rollback;
    expect(closed).toBe(true);
  });

  it('closes every booted hook and the failing one when a bundled boot throws, then rethrows', async () => {
    const closed: string[] = [];
    const hooks: ServerHookDefinition[] = [
      { id: 'early', onServeBoot: () => undefined, onServeClose: async () => { closed.push('early'); } },
      { id: 'bundled', onServeBoot: () => { throw new Error('host would not start'); }, onServeClose: async () => { closed.push('bundled'); } },
      { id: 'late', onServeBoot: () => { closed.push('late booted'); }, onServeClose: async () => { closed.push('late'); } },
    ];
    expect(() => bootServeHooks(boot, { serverHooks: hooks, bundledIds: new Set(['bundled']) })).toThrow('host would not start');
    // The rollback has started before the error surfaced: a retry never finds the failed state live.
    expect(closed).toEqual(['early', 'bundled']);
  });

  it('refuses a bundled set that overlaps a reserved or earlier path, after closing every set', () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    const hooks: ServerHookDefinition[] = [
      { id: 'a', upgradeRoutes: () => ({ routes: [{ paths: ['/api/v1/runs/:id/preview/ws'], handle: () => undefined }], close: closeA }) },
      { id: 'b', upgradeRoutes: () => ({ routes: [{ paths: ['/api/v1/runs/x/preview/ws'], handle: () => undefined }], close: closeB }) },
    ];
    expect(() => collectUpgradeRoutes(upgrade, { serverHooks: hooks, bundledIds: new Set(['a', 'b']) }))
      .toThrow('Upgrade route /api/v1/runs/x/preview/ws overlaps /api/v1/runs/:id/preview/ws.');
    expect(closeA).toHaveBeenCalledOnce();
    expect(closeB).toHaveBeenCalledOnce();
    const closeReserved = vi.fn();
    expect(() => collectUpgradeRoutes(upgrade, { reserved: ['/api/v1/ws'], bundledIds: new Set(['ws']), serverHooks: [
      { id: 'ws', upgradeRoutes: () => ({ routes: [{ paths: ['/api/v1/:topic'], handle: () => undefined }], close: closeReserved }) },
    ] })).toThrow('overlaps /api/v1/ws');
    expect(closeReserved).toHaveBeenCalledOnce();
  });

  it('skips and closes a host set that overlaps, keeping the others', () => {
    const warn = vi.fn();
    const closeHost = vi.fn();
    const kept = { paths: ['/api/v1/runs/:id/preview/ws'], handle: () => undefined };
    const collected = collectUpgradeRoutes(upgrade, { warn, bundledIds: new Set(['preview']), serverHooks: [
      { id: 'preview', upgradeRoutes: () => ({ routes: [kept], close: () => undefined }) },
      { id: 'host', upgradeRoutes: () => ({ routes: [{ paths: ['/api/v1/runs/:x/preview/ws'], handle: () => undefined }], close: closeHost }) },
    ] });
    expect(collected.routes).toEqual([kept]);
    expect(closeHost).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"host" failed in upgradeRoutes: Upgrade route/));
  });

  it('closes every set already built when a later bundled hook throws', () => {
    const closeA = vi.fn();
    expect(() => collectUpgradeRoutes(upgrade, { bundledIds: new Set(['b']), serverHooks: [
      { id: 'a', upgradeRoutes: () => ({ routes: [{ paths: ['/a'], handle: () => undefined }], close: closeA }) },
      { id: 'b', upgradeRoutes: () => { throw new Error('no sockets'); } },
    ] })).toThrow('no sockets');
    expect(closeA).toHaveBeenCalledOnce();
  });
});
