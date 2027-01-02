import './built-in-wait-kinds.testkit.ts';
import { registerProject, removeProject } from './workspace/projects.ts';
import { projectPaths } from './project-paths.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { savedWebhooksNotice } from '@open-mercato/cezar-contract/saved-webhooks-notice';
import { serveCommand, defaultServeDeps, type ServeDeps } from './serve-command.ts';
import { Home } from './home/home.ts';
import { HostServerStoreError, claimHostServerStart, hostServerDbPath, markHostServerRunning } from './host-server-store.ts';
import { testHome } from './home/test-home.testkit.ts';
import type { TaskCleanupFactory as WorkerCleanupFactory } from './workspaces/task-cleanup.ts';
import type { ServeBootContext } from './core/server-hook-registry.ts';

type ManagerOptions = ConstructorParameters<ServeDeps['RunManager']>[2];

function fixture() {
  const home = testHome();
  const ownership = { acquire: vi.fn().mockResolvedValue(undefined), releaseAll: vi.fn(), publishUrl: vi.fn() };
  const semaphore = { refresh: vi.fn().mockResolvedValue(undefined) };
  const store = { close: vi.fn() };
  const manager = {};
  const sessionController = { attachProject: vi.fn(), armDestroyRetries: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  const discovery = { models: {} };
  const serveHooks = { close: vi.fn().mockResolvedValue(undefined) };
  const events = { emit: vi.fn() };
  const listener = { address: vi.fn(() => ({ address: '127.0.0.1', port: 4322 })), close: vi.fn(), closeAllConnections: vi.fn() };
  const server = Object.assign(new EventEmitter(), {
    listening: true,
    address: vi.fn<() => { address: string; port: number } | string | null>(() => ({ address: '127.0.0.1', port: 4322 })),
  });
  const processStub = Object.assign(new EventEmitter(), { pid: 4242, exit: vi.fn(), cwd: vi.fn(() => '/work') });
  const claimHostServerStart = vi.fn<ServeDeps['claimHostServerStart']>(() => ({
    outcome: 'claimed',
    replaced: false,
    claim: { pid: 4242, startToken: 'tok-4242', phase: 'starting', port: null, version: '1.2.3', starterInstallId: 'main-1', updatedAt: '' },
  }));
  const markHostServerRunning = vi.fn<ServeDeps['markHostServerRunning']>(() => ({
    outcome: 'running',
    claim: { pid: 4242, startToken: 'tok-4242', phase: 'running', port: 4322, version: '1.2.3', starterInstallId: 'main-1', updatedAt: '' },
  }));
  const ownProcessStartToken = vi.fn(() => 'tok-4242');
  const effects = {
    ...defaultServeDeps,
    CockpitOwnership: vi.fn(function () { return ownership; }),
    prepareProject: vi.fn().mockResolvedValue(undefined),
    acquireServeListener: vi.fn().mockResolvedValue(listener),
    initWorkspace: vi.fn().mockResolvedValue('boot-id'),
    WorkspaceSemaphore: vi.fn(function () { return semaphore; }),
    openBootStore: vi.fn(() => store),
    notifyProjectStoreOpened: vi.fn(),
    bootServeHooks: vi.fn((_context: ServeBootContext, options?: { onHandle?: ((hooks: typeof serveHooks) => void) | undefined }) => {
      options?.onHandle?.(serveHooks);
      return serveHooks;
    }),
    RunManager: vi.fn(function (_store: unknown, _root: string, _opts: ManagerOptions) { return manager; }),
    CoreSessionController: { start: vi.fn(async () => sessionController) },
    ProviderAuthService: vi.fn(function () { return {}; }),
    createHostDiscovery: vi.fn(() => discovery),
    WorkspaceEventBus: vi.fn(function () { return events; }),
    ProviderRuntimeAuthObserver: vi.fn(function (_auth: unknown, _notify: (status: unknown) => void) { return {}; }),
    readOwnVersion: vi.fn(() => '1.2.3'),
    detectEnvironment: vi.fn().mockResolvedValue([]),
    getRepoInfo: vi.fn().mockResolvedValue(null),
    reconcileServeWorktrees: vi.fn().mockResolvedValue(undefined),
    recoverServeProject: vi.fn().mockResolvedValue(undefined),
    checkForUpdate: vi.fn().mockResolvedValue(undefined),
    warnServeBind: vi.fn(),
    startServer: vi.fn(() => server),
    printServeBanner: vi.fn(),
    stopServe: vi.fn().mockResolvedValue(undefined),
    onTerminal: vi.fn(() => true),
    ignoreHangupOffTerminal: vi.fn(),
    waitForHealth: vi.fn().mockResolvedValue(true),
    openUrl: vi.fn(),
    claimHostServerStart,
    markHostServerRunning,
    ownProcessStartToken,
    sweepMergedBranches: vi.fn().mockResolvedValue(undefined),
    process: processStub,
    console: { log: vi.fn(), error: vi.fn() },
    workerCleanup: vi.fn<WorkerCleanupFactory>(),
  };
  const deps = effects as unknown as ServeDeps;
  const run = (openBrowser = false, bindHost: string | undefined = undefined) => {
    return serveCommand(home, '/repo', 0, openBrowser, bindHost, deps);
  };
  return { home, ownership, semaphore, store, manager, sessionController, discovery, serveHooks, events, listener, server, processStub, effects, deps, run };
}

describe('serveCommand', () => {
  it('starts core session with worker cleanup, so a worker can be destroyed', async () => {
    const f = fixture();
    await f.run();
    expect(f.effects.CoreSessionController.start).toHaveBeenCalledWith(expect.objectContaining({
      cleanup: f.effects.workerCleanup,
      buildTaskRoutes: expect.any(Function),
    }));
  });

  it('holds ownership and the actual listener before workspace writes, then recovers before serving', async () => {
    const f = fixture();
    await f.run();
    expect(f.ownership.acquire).toHaveBeenCalledWith(projectPaths('/repo').write);
    expect(f.ownership.acquire).toHaveBeenCalledBefore(f.effects.acquireServeListener);
    expect(f.effects.acquireServeListener).toHaveBeenCalledWith(0, undefined);
    expect(f.effects.acquireServeListener).toHaveBeenCalledBefore(f.effects.initWorkspace);
    expect(f.effects.initWorkspace).toHaveBeenCalledBefore(f.semaphore.refresh);
    expect(f.semaphore.refresh).toHaveBeenCalledBefore(f.effects.openBootStore);
    expect(f.effects.openBootStore).toHaveBeenCalledBefore(f.effects.notifyProjectStoreOpened);
    expect(f.effects.notifyProjectStoreOpened).toHaveBeenCalledBefore(f.effects.RunManager);
    expect(f.effects.RunManager).toHaveBeenCalledBefore(f.sessionController.attachProject);
    expect(f.effects.reconcileServeWorktrees).toHaveBeenCalledBefore(f.effects.recoverServeProject);
    expect(f.effects.recoverServeProject).toHaveBeenCalledBefore(f.effects.startServer);
    expect(f.effects.startServer).toHaveBeenCalledWith(expect.objectContaining({ store: f.store, manager: f.manager, bootProjectId: 'boot-id' }), 0, f.listener);
    expect(f.ownership.publishUrl).toHaveBeenCalledBefore(f.effects.printServeBanner);
    f.processStub.emit('exit');
    expect(f.ownership.releaseAll).toHaveBeenCalledOnce();
  });

  it('prints the notice for saved webhooks once, after the banner, and nothing without them', async () => {
    const f = fixture();
    const home = Home.sandbox(mkdtempSync(join(tmpdir(), 'serve-saved-webhooks-')));
    try {
      const serve = () => serveCommand(home, '/repo', 0, false, undefined, f.deps);
      await serve();
      expect(f.effects.console.log).not.toHaveBeenCalled();
      mkdirSync(join(home.workspaceConfig, '..'), { recursive: true });
      writeFileSync(home.workspaceConfig, JSON.stringify({ version: 1, projects: [{ id: 'shop', root: '/shop', webhooks: [{ url: 'https://bot.example/hook', token: 'secret' }] }] }));
      f.effects.printServeBanner.mockClear();
      await serve();
      expect(f.effects.console.log.mock.calls).toEqual([[`\n  ${savedWebhooksNotice(1)}\n`]]);
      expect(f.effects.printServeBanner).toHaveBeenCalledBefore(f.effects.console.log);
    } finally {
      rmSync(home.config, { recursive: true, force: true });
    }
  });

  it('does no workspace work when listener acquisition fails', async () => {
    const f = fixture();
    f.effects.acquireServeListener.mockRejectedValue(new Error('occupied'));
    await expect(f.run()).rejects.toThrow('occupied');
    expect(f.effects.initWorkspace).not.toHaveBeenCalled();
    expect(f.effects.openBootStore).not.toHaveBeenCalled();
    expect(f.effects.startServer).not.toHaveBeenCalled();
  });

  it('closes what the serve hooks started when a later boot step fails, then surfaces the failure', async () => {
    const f = fixture();
    f.effects.startServer.mockImplementation(() => { throw new Error('upgrade route overlaps'); });
    await expect(f.run()).rejects.toThrow('upgrade route overlaps');
    expect(f.serveHooks.close).toHaveBeenCalledOnce();
  });

  it('boots the serve hooks once before the boot store opens, with the held listener port', async () => {
    const f = fixture();
    let portAtRecovery: number | undefined;
    f.effects.recoverServeProject.mockImplementation(async () => {
      portAtRecovery = f.effects.bootServeHooks.mock.calls[0]![0].cockpitPort();
    });
    await f.run();
    expect(f.effects.bootServeHooks).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ home: f.home, env: process.env }), { onHandle: expect.any(Function) });
    expect(f.effects.bootServeHooks).toHaveBeenCalledBefore(f.effects.openBootStore);
    // The listener is bound before recovery, so a recovered session already knows the cockpit port.
    expect(portAtRecovery).toBe(4322);
    expect(f.effects.startServer).toHaveBeenCalledWith(expect.objectContaining({ serveHooks: f.serveHooks }), 0, f.listener);
  });

  it('gives recovery the held cockpit address', async () => {
    const f = fixture();
    await f.run();
    const options = f.effects.RunManager.mock.calls[0]![2]!;
    expect(options.cockpit).toEqual({ origin: 'http://127.0.0.1:4322', projectId: 'boot-id' });
    expect(f.sessionController.attachProject).toHaveBeenCalledWith({ id: 'boot-id', root: '/repo', dataDir: projectPaths('/repo').write, store: f.store, manager: f.manager, home: f.home });
    options.sweepBranches?.(7);
    expect(f.effects.sweepMergedBranches).toHaveBeenCalledWith(
      { root: '/repo', store: f.store, manager: f.manager, home: f.home },
      expect.objectContaining({ keep: 7 }),
    );
  });

  it('gives the boot manager the reader of held pull request states', async () => {
    const f = fixture();
    await f.run();
    expect(f.effects.RunManager.mock.calls[0]![2].heldPullRequests).toBeTypeOf('function');
  });

  it('uses the default project identity when workspace registration is unavailable', async () => {
    const f = fixture();
    f.effects.initWorkspace.mockResolvedValue(undefined);
    await f.run();
    expect(f.effects.notifyProjectStoreOpened).toHaveBeenCalledWith({
      home: f.home,
      id: 'default',
      root: '/repo',
      dataDir: projectPaths('/repo').write,
      store: f.store,
    });
    expect(f.effects.RunManager.mock.calls[0]![2]!.cockpit).toMatchObject({ projectId: 'default' });
    expect(f.sessionController.attachProject).toHaveBeenCalledWith(expect.objectContaining({ id: 'default' }));
  });

  it('publishes runtime provider changes', async () => {
    const f = fixture();
    await f.run();
    const notify = f.effects.ProviderRuntimeAuthObserver.mock.calls[0]![1];
    notify({ provider: 'codex' });
    expect(f.events.emit).toHaveBeenCalledWith('provider-status', { provider: 'codex' });
  });

  it.each([true, false])('opens the browser only after health succeeds: %s', async (healthy) => {
    const f = fixture();
    f.effects.waitForHealth.mockResolvedValue(healthy);
    await f.run(true);
    expect(f.effects.printServeBanner).toHaveBeenCalledBefore(f.effects.waitForHealth);
    expect(f.effects.waitForHealth).toHaveBeenCalledWith('http://127.0.0.1:4322/api/v1/health', 5000);
    if (healthy) {
      expect(f.effects.waitForHealth).toHaveBeenCalledBefore(f.effects.openUrl);
      expect(f.effects.openUrl).toHaveBeenCalledWith('http://127.0.0.1:4322');
    } else expect(f.effects.openUrl).not.toHaveBeenCalled();
  });

  it('skips both the health wait and browser when opening is disabled', async () => {
    const f = fixture();
    await f.run();
    expect(f.effects.waitForHealth).not.toHaveBeenCalled();
    expect(f.effects.openUrl).not.toHaveBeenCalled();
  });

  it('waits for the server listening signal before publishing its address', async () => {
    const f = fixture();
    f.server.listening = false;
    f.effects.startServer.mockImplementation(() => {
      queueMicrotask(() => f.server.emit('listening'));
      return f.server;
    });
    await f.run();
    expect(f.server.listenerCount('listening')).toBe(0);
    expect(f.ownership.publishUrl).toHaveBeenCalledWith('http://127.0.0.1:4322');
  });

  it.each([null, 'pipe'])('rejects an unavailable TCP address: %s', async (address) => {
    const f = fixture();
    f.server.address.mockReturnValue(address);
    await expect(f.run()).rejects.toThrow('cockpit TCP listener is unavailable');
    expect(f.ownership.publishUrl).not.toHaveBeenCalled();
  });

  it('publishes an IPv6 URL', async () => {
    const f = fixture();
    f.server.address.mockReturnValue({ address: '::1', port: 5432 });
    await f.run(false);
    expect(f.ownership.publishUrl).toHaveBeenCalledWith('http://[::1]:5432');
  });

  it('performs one shutdown after repeated signals and waits for teardown before exit', async () => {
    const f = fixture();
    let finish!: () => void;
    f.effects.stopServe.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
    await f.run();
    f.processStub.emit('SIGINT');
    f.processStub.emit('SIGTERM');
    f.processStub.emit('SIGHUP');
    expect(f.effects.stopServe).toHaveBeenCalledExactlyOnceWith(f.server, 'SIGINT', { store: f.store });
    expect(f.processStub.exit).not.toHaveBeenCalled();
    const exited = new Promise<void>((resolve) => {
      f.processStub.exit.mockImplementation(() => { resolve(); });
    });
    finish();
    await exited;
    expect(f.processStub.exit).toHaveBeenCalledWith(0);
  });

  it('installs the stop before the first boot step', async () => {
    const f = fixture();
    let listenersAtFirstStep: number[] = [];
    f.effects.prepareProject.mockImplementation(async () => {
      listenersAtFirstStep = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((signal) => f.processStub.listenerCount(signal));
    });
    await f.run();
    expect(listenersAtFirstStep).toEqual([1, 1, 1]);
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('stops the parts boot built when %s arrives during recovery, and serves nothing', async (signal) => {
    const f = fixture();
    f.effects.recoverServeProject.mockImplementation(async () => { f.processStub.emit(signal); });
    await f.run();
    expect(f.effects.stopServe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ shutdownForRestart: expect.any(Function) }), signal, { store: f.store });
    expect(f.effects.stopServe.mock.calls[0]![0]).not.toBe(f.server);
    expect(f.effects.startServer).not.toHaveBeenCalled();
    expect(f.effects.printServeBanner).not.toHaveBeenCalled();
    expect(f.processStub.exit).toHaveBeenCalledWith(0);
    await f.effects.stopServe.mock.calls[0]![0].shutdownForRestart();
    expect(f.serveHooks.close).toHaveBeenCalledBefore(f.sessionController.close);
    expect(f.sessionController.close).toHaveBeenCalledBefore(f.listener.close);
    expect(f.listener.closeAllConnections).toHaveBeenCalledOnce();
    expect(f.listener.close).toHaveBeenCalledBefore(f.store.close);
  });

  it('stops before recovery when the signal arrives earlier, and closes only what exists', async () => {
    const f = fixture();
    f.effects.initWorkspace.mockImplementation(async () => { f.processStub.emit('SIGTERM'); return 'boot-id'; });
    await f.run();
    expect(f.effects.recoverServeProject).not.toHaveBeenCalled();
    expect(f.effects.startServer).not.toHaveBeenCalled();
    await f.effects.stopServe.mock.calls[0]![0].shutdownForRestart();
    expect(f.listener.close).toHaveBeenCalledOnce();
    expect(f.store.close).toHaveBeenCalledOnce();
  });

  it('waits for the stop instead of failing when a boot step fails under it', async () => {
    const f = fixture();
    let finish!: () => void;
    let stopStarted!: () => void;
    const started = new Promise<void>((resolve) => { stopStarted = resolve; });
    f.effects.stopServe.mockImplementation(() => {
      stopStarted();
      return new Promise<void>((resolve) => { finish = resolve; });
    });
    f.effects.recoverServeProject.mockImplementation(async () => {
      f.processStub.emit('SIGINT');
      throw new Error('store closed');
    });
    let settled = false;
    const serving = f.run().then(() => { settled = true; });
    await started;
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    await serving;
    expect(f.processStub.exit).toHaveBeenCalledWith(0);
  });

  it('still fails a boot step that fails with no stop, after closing each part it built once', async () => {
    const f = fixture();
    f.effects.recoverServeProject.mockRejectedValue(new Error('recovery failed'));
    await expect(f.run()).rejects.toThrow('recovery failed');
    expect(f.effects.stopServe).not.toHaveBeenCalled();
    expect(f.serveHooks.close).toHaveBeenCalledOnce();
    expect(f.sessionController.close).toHaveBeenCalledOnce();
    expect(f.listener.close).toHaveBeenCalledOnce();
    expect(f.store.close).toHaveBeenCalledOnce();
  });

  it('a signal during a failed boot shutdown joins it: each part closes once', async () => {
    const f = fixture();
    f.effects.recoverServeProject.mockRejectedValue(new Error('recovery failed'));
    f.effects.stopServe.mockImplementation(async (server) => server.shutdownForRestart());
    // Only the first close is held; any later one resolves at once, so a broken join fails on the
    // counts below instead of hanging on a close nobody releases.
    let finishHooks!: () => void;
    let closing!: () => void;
    const closeStarted = new Promise<void>(resolve => (closing = resolve));
    f.serveHooks.close.mockImplementation(() => {
      if (f.serveHooks.close.mock.calls.length > 1) return Promise.resolve();
      f.processStub.emit('SIGTERM');
      closing();
      return new Promise<void>(resolve => (finishHooks = resolve));
    });
    const serving = f.run();
    serving.catch(() => undefined);
    await closeStarted;
    finishHooks();
    await expect(serving).rejects.toThrow('recovery failed');
    await f.effects.stopServe.mock.results[0]!.value;
    expect(f.processStub.exit).toHaveBeenCalledWith(0);
    expect(f.effects.stopServe).toHaveBeenCalledOnce();
    expect(f.serveHooks.close).toHaveBeenCalledOnce();
    expect(f.sessionController.close).toHaveBeenCalledOnce();
    expect(f.listener.close).toHaveBeenCalledOnce();
    expect(f.store.close).toHaveBeenCalledOnce();
  });

  it("awaits a failed onServeBoot's rollback and releases the listener before the original failure surfaces", async () => {
    const f = fixture();
    let finishRollback!: () => void;
    let joined!: () => void;
    const serveJoined = new Promise<void>(resolve => (joined = resolve));
    const rollback = new Promise<void>((_resolve, reject) => { finishRollback = () => reject(new Error('rollback failed')); });
    rollback.catch(() => undefined);
    // The hook's own close starts the rollback; serve's later close joins that same rollback.
    const held = { close: vi.fn(() => { if (held.close.mock.calls.length === 2) joined(); return rollback; }) };
    f.effects.bootServeHooks.mockImplementation((_context, options) => {
      options?.onHandle?.(held);
      void held.close();
      throw new Error('preview boot failed');
    });
    let settled = false;
    const serving = f.run().finally(() => { settled = true; });
    serving.catch(() => undefined);
    await serveJoined;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.listener.close).not.toHaveBeenCalled();
    finishRollback();
    await expect(serving).rejects.toThrow('preview boot failed');
    expect(f.listener.close).toHaveBeenCalledOnce();
    expect(f.listener.closeAllConnections).toHaveBeenCalledOnce();
    expect(f.effects.openBootStore).not.toHaveBeenCalled();
    expect(f.effects.stopServe).not.toHaveBeenCalled();
    expect(f.processStub.exit).not.toHaveBeenCalled();
  });

  it('ignores off-terminal hangups', async () => {
    const f = fixture();
    f.effects.onTerminal.mockReturnValue(false);
    await f.run();
    expect(f.effects.ignoreHangupOffTerminal).toHaveBeenCalledOnce();
    expect(f.processStub.listenerCount('SIGHUP')).toBe(0);
  });

  it('leaves update discovery in the background and announces an available version', async () => {
    const f = fixture();
    f.deps.launch = { terminal: true, reason: 'Unsupported', inspect: async () => ({
      cwd: '/launch', options: " serve --repo 'other repo' --port 0", identity: 'same', pin: null,
    }) };
    f.deps.machine = () => 'studio';
    f.effects.checkForUpdate.mockResolvedValue('2.0.0');
    await f.run();
    expect(f.effects.console.log).toHaveBeenCalledWith("This server: studio (127.0.0.1:4322). Running 1.2.3. Stable: 2.0.0. Run manually in /launch with the same shell environment.\nnpx -p @hearsay-tools/squawk@2.0.0 hsq serve --repo 'other repo' --port 0");
    expect(f.effects.startServer).toHaveBeenCalledWith(expect.objectContaining({ update: { latest: '2.0.0' } }), 0, f.listener);
    const pending = fixture();
    pending.effects.checkForUpdate.mockReturnValue(new Promise(() => {}));
    await pending.run();
    expect(pending.effects.printServeBanner).toHaveBeenCalledOnce();
  });

  it('announces an unknown launch without guessing a command or waiting on launch evidence', async () => {
    const f = fixture();
    f.effects.checkForUpdate.mockResolvedValue('2.0.0');
    await f.run();
    expect(f.effects.console.log).toHaveBeenCalledWith(expect.stringContaining('Cannot confirm'));
    expect(f.effects.console.log).not.toHaveBeenCalledWith(expect.stringContaining('npx -p'));
    const pending = fixture();
    pending.deps.launch = { terminal: true, reason: 'Unsupported', inspect: () => new Promise(() => {}) };
    pending.effects.checkForUpdate.mockResolvedValue('2.0.0');
    await pending.run();
    expect(pending.effects.printServeBanner).toHaveBeenCalledOnce();
  });

  it('skips a removed startup root before claim and recovery, even when a service repeats --repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'removed-boot-'));
    try {
      const home = Home.sandbox(join(root, 'home'));
      const boot = await registerProject(root, 'local', home);
      await removeProject(boot.id, home);
      const f = fixture();
      await serveCommand(home, root, 0, false, undefined, f.deps);
      expect(f.effects.initWorkspace).toHaveBeenCalledExactlyOnceWith(undefined, home);
      expect(f.effects.prepareProject).not.toHaveBeenCalled();
      expect(f.ownership.acquire).not.toHaveBeenCalled();
      expect(f.effects.openBootStore).not.toHaveBeenCalled();
      expect(f.effects.recoverServeProject).not.toHaveBeenCalled();
      expect(f.effects.printServeBanner).toHaveBeenCalledWith('1.2.3', undefined, null, [], 'http://127.0.0.1:4322');
      await registerProject(root, 'local', home);
      const restored = fixture();
      await serveCommand(home, root, 0, false, undefined, restored.deps);
      expect(restored.effects.initWorkspace).toHaveBeenCalledExactlyOnceWith(root, home);
      expect(restored.effects.openBootStore).toHaveBeenCalledWith(root);
      expect(restored.effects.recoverServeProject).toHaveBeenCalledOnce();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('starts cleanly with no boot project when repoRoot is undefined', async () => {
    const f = fixture();
    f.effects.initWorkspace.mockResolvedValue(undefined);
    await serveCommand(f.home, undefined, 0, false, undefined, f.deps);
    expect(f.effects.prepareProject).not.toHaveBeenCalled();
    expect(f.ownership.acquire).not.toHaveBeenCalled();
    expect(f.effects.initWorkspace).toHaveBeenCalledExactlyOnceWith(undefined, f.home);
    expect(f.effects.openBootStore).not.toHaveBeenCalled();
    expect(f.effects.notifyProjectStoreOpened).not.toHaveBeenCalled();
    expect(f.effects.RunManager).not.toHaveBeenCalled();
    expect(f.sessionController.attachProject).not.toHaveBeenCalled();
    expect(f.effects.getRepoInfo).not.toHaveBeenCalled();
    expect(f.effects.reconcileServeWorktrees).not.toHaveBeenCalled();
    expect(f.effects.recoverServeProject).not.toHaveBeenCalled();
    expect(f.effects.createHostDiscovery).toHaveBeenCalledWith(expect.anything(), f.home);
    const [startArgs] = f.effects.startServer.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(startArgs.repoRoot).toBeUndefined();
    expect(startArgs.store).toBeUndefined();
    expect(startArgs.manager).toBeUndefined();
    expect(startArgs.bootProjectId).toBeUndefined();
    expect(startArgs.createRunner).toBe(f.effects.createRunner);
    expect(f.effects.printServeBanner).toHaveBeenCalledWith('1.2.3', undefined, null, [], 'http://127.0.0.1:4322');
    expect(f.effects.claimHostServerStart).not.toHaveBeenCalled();
    expect(f.effects.markHostServerRunning).not.toHaveBeenCalled();
    expect(existsSync(hostServerDbPath(f.home))).toBe(false);
  });

  it('claims starting as its first action under --start-claim and promotes to running after listening', async () => {
    const f = fixture();
    await serveCommand(f.home, undefined, 0, false, '127.0.0.1', f.deps, { startClaim: 'main-1' });
    expect(f.effects.claimHostServerStart).toHaveBeenCalledWith(f.home, { pid: 4242, startToken: 'tok-4242', version: '1.2.3', starterInstallId: 'main-1' });
    expect(f.effects.claimHostServerStart).toHaveBeenCalledBefore(f.effects.acquireServeListener);
    expect(f.effects.startServer).toHaveBeenCalledBefore(f.effects.markHostServerRunning);
    expect(f.effects.markHostServerRunning).toHaveBeenCalledWith(f.home, { pid: 4242, startToken: 'tok-4242', port: 4322, starterInstallId: 'main-1' });
  });

  it.each([
    ['already-claimed', { outcome: 'already-claimed' as const, claim: { pid: 9999, startToken: 'tok-9999', phase: 'running' as const, port: 4321, version: '1.2.3', starterInstallId: 'main-1', updatedAt: '' } }, /start-claim skipped: live claim already held by pid 9999/],
    ['paused', { outcome: 'paused' as const, starterInstallId: 'main-1' }, /start-claim skipped: host server is paused/],
  ])('exits before opening anything and logs one stderr line when --start-claim returns %s', async (_label, outcome, expectedMessage) => {
    const f = fixture();
    f.effects.claimHostServerStart.mockReturnValue(outcome);
    await serveCommand(f.home, undefined, 0, false, '127.0.0.1', f.deps, { startClaim: 'main-1' });
    expect(f.effects.console.error).toHaveBeenCalledWith(expect.stringMatching(expectedMessage));
    expect(f.effects.CockpitOwnership).not.toHaveBeenCalled();
    expect(f.effects.acquireServeListener).not.toHaveBeenCalled();
    expect(f.effects.initWorkspace).not.toHaveBeenCalled();
    expect(f.effects.CoreSessionController.start).not.toHaveBeenCalled();
    expect(f.effects.startServer).not.toHaveBeenCalled();
    expect(f.effects.markHostServerRunning).not.toHaveBeenCalled();
  });

  it.each([
    ['paused mid-start', { outcome: 'paused' as const, starterInstallId: 'main-1' }, /start-claim aborted: host server was paused/],
    ['live superseding owner', { outcome: 'lost-claim' as const, liveOwner: { pid: 8888, startToken: 'tok-8888', phase: 'running' as const, port: 4399, version: '1.2.3', starterInstallId: 'main-1', updatedAt: '' } }, /start-claim aborted: live claim now held by pid 8888/],
  ])('stops cleanly when promoting to running reports %s', async (_label, outcome, expectedMessage) => {
    const f = fixture();
    f.effects.markHostServerRunning.mockReturnValue(outcome);
    await serveCommand(f.home, undefined, 0, false, '127.0.0.1', f.deps, { startClaim: 'main-1' });
    expect(f.effects.console.error).toHaveBeenCalledWith(expect.stringMatching(expectedMessage));
    expect(f.effects.stopServe).toHaveBeenCalledWith(f.server, 'SIGTERM', { store: undefined });
    expect(f.processStub.exit).toHaveBeenCalledWith(0);
    expect(f.effects.printServeBanner).not.toHaveBeenCalled();
  });

  it('continues serving as unmanaged if the claim row was deleted before promoting to running', async () => {
    const f = fixture();
    f.effects.markHostServerRunning.mockReturnValue({ outcome: 'lost-claim' });
    await serveCommand(f.home, undefined, 0, false, '127.0.0.1', f.deps, { startClaim: 'main-1' });
    expect(f.effects.stopServe).not.toHaveBeenCalled();
    expect(f.processStub.exit).not.toHaveBeenCalled();
    expect(f.effects.printServeBanner).toHaveBeenCalledOnce();
  });

  it('uses the real store: plain serve creates no host-server.db, while --start-claim creates it and fails on corrupt db', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hsq-serve-real-store-'));
    try {
      const realHome = Home.sandbox(join(dir, 'plain'));
      const plain = fixture();
      const realStoreDeps = { ...plain.deps, claimHostServerStart, markHostServerRunning };
      await serveCommand(realHome, undefined, 0, false, '127.0.0.1', realStoreDeps);
      expect(existsSync(hostServerDbPath(realHome))).toBe(false);

      // Contrast with --start-claim on the same real store: creates host-server.db.
      await serveCommand(realHome, undefined, 0, false, '127.0.0.1', realStoreDeps, { startClaim: 'main-1' });
      expect(existsSync(hostServerDbPath(realHome))).toBe(true);

      // Corrupt host-server.db: serve exits with HostServerStoreError before opening anything and preserves the file.
      const corruptHome = Home.sandbox(join(dir, 'corrupt'));
      const dbPath = hostServerDbPath(corruptHome);
      mkdirSync(corruptHome.state, { recursive: true });
      writeFileSync(dbPath, 'corrupt-db-bytes');
      const corrupt = fixture();
      await expect(
        serveCommand(corruptHome, undefined, 0, false, '127.0.0.1', { ...corrupt.deps, claimHostServerStart, markHostServerRunning }, { startClaim: 'main-1' }),
      ).rejects.toThrow(HostServerStoreError);
      expect(corrupt.effects.acquireServeListener).not.toHaveBeenCalled();
      expect(readFileSync(dbPath, 'utf8')).toBe('corrupt-db-bytes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
