import { RunnerSkillCatalog } from './core/runner-skill-catalog.ts';
import { hostSkillCatalogAdapters } from './core/host-skill-catalog.ts';
import { removedFromWorkspace } from './workspace/projects.ts';
import { projectPaths } from './project-paths.ts';
import { hostname } from 'node:os';
import type { UpdateLaunch } from './update-check/launch.ts';
import { announceStable, type UpdateSource } from './update-check/review.ts';
import { once } from 'node:events';
import { createHostDiscovery } from './discovery/catalog.ts';
import { CoreSessionController } from './core/session-controller.ts';
import type { TaskCleanupFactory } from './workspaces/task-cleanup.ts';
import { ProviderAuthService } from './core/provider-auth.ts';
import { detectEnvironment } from './core/backend-detect.ts';
import { getRepoInfo } from './core/git.ts';
import { SWEEP_MIN_INTERVAL_MS, sweepMergedBranches } from './server/repo-branch-sweep.ts';
import { bootServeHooks, notifyProjectStoreOpened } from './server/plugin-server-hooks.ts';
import type { RunStore } from './runs/store.ts';
import type { Home } from './home/home.ts';
import { RunManager } from './workflows/run.ts';
import { acquireCiResources } from './ci-wait/resources.ts';
import { createRunner } from './core/runner-registry.ts';
import { startServer } from './server/start-server.ts';
import { cockpitOriginFor, WorkspaceEventBus } from './server/server.ts';
import { ProviderRuntimeAuthObserver } from './server/provider-auth-runtime.ts';
import { checkForUpdate } from './update-check.ts';
import { WorkspaceSemaphore } from './workspace/semaphore.ts';
import { terminalOmpNotice } from './workspace/saved-omp-notice.ts';
import { terminalWebhooksNotice } from './workspace/saved-webhooks-notice.ts';
import { openUrl } from './open-url.ts';
import { reconcileServeWorktrees, recoverServeProject, sweepServeGithubApps, warnServeBind, printServeBanner, stopServe } from './serve-boot.ts';
import { CockpitOwnership, withProjectAdmission } from './server/cockpit-ownership.ts';
import { createSessionRunsRouter, sessionRunsDepsFromDiscovery } from './server/session-runs-mount.ts';
import { ForgeCacheCoordinator, createCachedProjectForgeResolver, createWriteThroughLiveProjectForgeResolver } from './server/forge-cache-client.ts';
import { ForgeCacheStore } from './server/forge-cache-store.ts';
import { heldPullRequestReader, liveProjectForgeResolver, type ProjectForgeResolver } from './server/project-forge.ts';
import { prepareProject } from './project-migration/auto.ts';
import { acquireServeListener, onTerminal, ignoreHangupOffTerminal, waitForHealth } from './serve-listener.ts';
import { installServeStop, partialServe, type ServeStop } from './serve-stop.ts';
import { claimHostServerStart, markHostServerRunning } from './host-server-store.ts';
import { ownProcessStartToken } from './home/process-identity.ts';

export interface ServeCommandOptions {
  /** Starter home install id: claim `<state>/host-server.db` before opening any resource. */
  startClaim?: string | undefined;
}

export const defaultServeDeps = {
  CockpitOwnership, prepareProject, acquireServeListener, WorkspaceSemaphore, notifyProjectStoreOpened, bootServeHooks,
  cockpitOriginFor, RunManager, createRunner, sweepMergedBranches, CoreSessionController,
  ProviderAuthService, createHostDiscovery, WorkspaceEventBus, ProviderRuntimeAuthObserver, detectEnvironment,
  getRepoInfo, sweepServeGithubApps, reconcileServeWorktrees, recoverServeProject, checkForUpdate, warnServeBind, startServer, once, printServeBanner, stopServe, onTerminal, ignoreHangupOffTerminal,
  waitForHealth, openUrl, claimHostServerStart, markHostServerRunning, ownProcessStartToken, process, console,
};

export type ServeDeps = typeof defaultServeDeps & {
  initWorkspace: (repoRoot: string | undefined, home: Home) => Promise<string | undefined>;
  openBootStore: (repoRoot: string) => RunStore;
  readOwnVersion: () => string;
  dev?: boolean;
  launch?: UpdateLaunch;
  machine?: () => string;
  /** The process entry's task cleanup, so session and delegation controllers can destroy workers. */
  workerCleanup: TaskCleanupFactory;
};

export async function serveCommand(
  home: Home,
  repoRoot: string | undefined,
  preferredPort: number,
  openBrowser: boolean,
  bindHost: string | undefined,
  deps: ServeDeps,
  options?: ServeCommandOptions,
): Promise<void> {
  const startClaim = options?.startClaim;
  const startToken = startClaim !== undefined ? deps.ownProcessStartToken() : undefined;
  if (startClaim !== undefined) {
    const claimed = deps.claimHostServerStart(home, {
      pid: deps.process.pid,
      startToken,
      version: deps.readOwnVersion(),
      starterInstallId: startClaim,
    });
    if (claimed.outcome === 'already-claimed') {
      deps.console.error(`[hsq] start-claim skipped: live claim already held by pid ${claimed.claim.pid} (phase ${claimed.claim.phase})`);
      return;
    }
    if (claimed.outcome === 'paused') {
      deps.console.error('[hsq] start-claim skipped: host server is paused for this starter home');
      return;
    }
  }
  const ownership = new deps.CockpitOwnership();
  deps.process.once('exit', () => ownership.releaseAll());
  const stop = installServeStop(deps);
  try {
    // A service may repeat --repo on every start. Only Add project undoes a removal.
    const bootRoot = repoRoot !== undefined && await removedFromWorkspace(repoRoot, home) ? undefined : repoRoot;
    await bootServe(home, bootRoot, preferredPort, openBrowser, bindHost, deps, ownership, stop, startClaim, startToken);
  } catch (error) {
    // A stop closes the store under a boot step; that step's failure is not the boot's.
    if (!stop.stopping) {
      // A failed boot ends what it built before the error surfaces: before the server handoff every
      // part that exists (a failed `onServeBoot`'s rollback joined), after it what `onServeBoot`
      // started (the server's own stop already ran where a step stopped it).
      if (stop.parts.server) await stop.parts.serveHooks?.close().catch(() => undefined);
      else {
        // A signal during this shutdown stops `parts.server`: it joins this shutdown instead of repeating it.
        const partial = partialServe(stop.parts);
        stop.parts.server = partial;
        await partial.shutdownForRestart().catch(() => undefined);
      }
      throw error;
    }
  }
  // The stop ends the process; returning earlier would let the CLI exit before the agents hear it.
  await stop.stopped;
}

interface BootProjectState {
  store: RunStore;
  manager: RunManager;
  repo: Awaited<ReturnType<typeof getRepoInfo>>;
}

async function claimBootProject(
  home: Home,
  repoRoot: string | undefined,
  deps: ServeDeps,
  ownership: InstanceType<ServeDeps['CockpitOwnership']>,
): Promise<void> {
  if (repoRoot === undefined) return;
  // An unfinished project migration finishes before anything reads the project; the claim it
  // takes is the one boot keeps. A failure ends the boot with why.
  await deps.prepareProject(repoRoot, { ownership, keep: true, homes: [home] });
  await ownership.acquire(projectPaths(repoRoot).write);
}

function openBootProject(input: {
  home: Home;
  repoRoot: string;
  bootProjectId: string | undefined;
  bindHost: string | undefined;
  listener: Awaited<ReturnType<ServeDeps['acquireServeListener']>>;
  semaphore: InstanceType<ServeDeps['WorkspaceSemaphore']>;
  skillCatalog: RunnerSkillCatalog;
  deps: ServeDeps;
  stop: ServeStop;
  cachedProjectForge: ProjectForgeResolver;
}): Pick<BootProjectState, 'store' | 'manager'> {
  const { home, repoRoot, bootProjectId, bindHost, listener, semaphore, skillCatalog, deps, stop, cachedProjectForge } = input;
  // keepLive + recover() (#367): runs that were queued/running/waiting when
  // the previous process exited are re-queued or resumed instead of failed.
  const store = deps.openBootStore(repoRoot);
  stop.parts.store = store;
  // Before recovery (#589, hearsay-tools/squawk#4569): server hooks that watch startup
  // transitions attach here and wait until startServer binds its port.
  deps.notifyProjectStoreOpened({
    home,
    id: bootProjectId ?? 'default',
    root: repoRoot,
    dataDir: projectPaths(repoRoot).write,
    store,
  });
  // #774: the listener is already bound, so the boot manager knows its address before recovery
  // resumes anything; startServer re-sets the same value once it serves.
  const listenerAddress = listener.address();
  const cockpit = listenerAddress && typeof listenerAddress === 'object'
    ? { origin: deps.cockpitOriginFor(bindHost, listenerAddress.port), projectId: bootProjectId ?? 'default' }
    : undefined;
  const manager: RunManager = new deps.RunManager(store, repoRoot, {
    skillCatalog, home, createRunner: deps.createRunner, semaphore, cockpit, acquireCiResources,
    heldPullRequests: heldPullRequestReader(repoRoot, cachedProjectForge),
    sweepBranches: (keep) => void deps.sweepMergedBranches({ root: repoRoot, store, manager, home }, { keep, minIntervalMs: SWEEP_MIN_INTERVAL_MS }),
  });
  return { store, manager };
}

async function promoteStartClaim(
  home: Home,
  startClaim: string | undefined,
  startToken: string | undefined,
  boundPort: number,
  server: ReturnType<ServeDeps['startServer']>,
  deps: ServeDeps,
  stop: ServeStop,
): Promise<boolean> {
  if (startClaim === undefined) return true;
  try {
    const promoted = deps.markHostServerRunning(home, {
      pid: deps.process.pid,
      startToken,
      port: boundPort,
      starterInstallId: startClaim,
    });
    if (promoted.outcome === 'paused') {
      deps.console.error('[hsq] start-claim aborted: host server was paused before listening');
      await deps.stopServe(server, 'SIGTERM', { store: stop.parts.store });
      deps.process.exit(0);
      return false;
    }
    if (promoted.outcome === 'lost-claim' && promoted.liveOwner !== undefined) {
      deps.console.error(`[hsq] start-claim aborted: live claim now held by pid ${promoted.liveOwner.pid} (phase ${promoted.liveOwner.phase})`);
      await deps.stopServe(server, 'SIGTERM', { store: stop.parts.store });
      deps.process.exit(0);
      return false;
    }
    return true;
  } catch (error) {
    await deps.stopServe(server, 'SIGTERM', { store: stop.parts.store }).catch(() => undefined);
    throw error;
  }
}

async function openBrowserWhenHealthy(openBrowser: boolean, url: string, deps: ServeDeps): Promise<void> {
  if (!openBrowser) return;
  const healthy = await deps.waitForHealth(`${url}/api/v1/health`, 5_000);
  if (healthy) deps.openUrl(url);
}

/** Tell the user about saved data that needs a plugin Squawk bundled before. */
async function printPluginNotices(home: Home, deps: Pick<ServeDeps, 'console'>): Promise<void> {
  for (const notice of [await terminalWebhooksNotice(home), await terminalOmpNotice(home)]) {
    if (notice !== undefined) deps.console.log(`\n  ${notice}\n`);
  }
}

async function bootServe(
  home: Home,
  repoRoot: string | undefined,
  preferredPort: number,
  openBrowser: boolean,
  bindHost: string | undefined,
  deps: ServeDeps,
  ownership: InstanceType<ServeDeps['CockpitOwnership']>,
  stop: ServeStop,
  startClaim?: string,
  startToken?: string,
): Promise<void> {
  const { parts } = stop;
  await claimBootProject(home, repoRoot, deps, ownership);
  // Hold the real listener before workspace writes, recovery or background resources.
  // A probe followed by a later bind would allow another cwd to win in between.
  const listener = await deps.acquireServeListener(preferredPort, bindHost);
  parts.listener = listener;
  const bootProjectId = await deps.initWorkspace(repoRoot, home);
  deps.sweepServeGithubApps(home);
  // ONE workspace semaphore for the whole process (spec 2026-07-20, step 2.5):
  // the boot manager and every lazily-built project context count their runs
  // against the same `resources.maxParallel`. The boot refresh() below is the
  // cache hook's first call; PUT /api/workspace/config (step 2.7) re-fires it.
  const semaphore = new deps.WorkspaceSemaphore({ home });
  await semaphore.refresh();
  // The port the cockpit bound, once `startServer` listens.
  let boundPort: number | undefined;
  const squawkPort = () => boundPort;
  // Early shared startup, before the boot store opens or recovers (one Preview host for the whole
  // process: ports are host-global). The listener is bound already, so its port is known.
  const listenerAddress = listener.address();
  const listenerPort = listenerAddress && typeof listenerAddress === 'object' ? listenerAddress.port : undefined;
  // The handle is the stop's before any hook boots, so a failed boot's rollback is awaited.
  const serveHooks = deps.bootServeHooks({ home, env: process.env, cockpitPort: () => boundPort ?? listenerPort }, { onHandle: (hooks) => { parts.serveHooks = hooks; } });
  const skillCatalog = new RunnerSkillCatalog({ adapters: hostSkillCatalogAdapters() });
  const forgeCacheCoordinator = new ForgeCacheCoordinator(() => new ForgeCacheStore({ home }));
  parts.forgeCacheCoordinator = forgeCacheCoordinator;
  const liveProjectForge = liveProjectForgeResolver(home);
  const cachedProjectForge = createCachedProjectForgeResolver(liveProjectForge, forgeCacheCoordinator);
  const bootProject = repoRoot === undefined
    ? undefined
    : openBootProject({ home, repoRoot, bootProjectId, bindHost, listener, semaphore, skillCatalog, deps, stop, cachedProjectForge });
  const providerAuth = new deps.ProviderAuthService();
  const discovery = deps.createHostDiscovery(providerAuth, home);
  const sessionProjectForge = createWriteThroughLiveProjectForgeResolver(liveProjectForge, forgeCacheCoordinator);
  const sessionController = await deps.CoreSessionController.start({
    cleanup: deps.workerCleanup,
    discovery,
    withAdmission: (dataDir, operation, onRefused) => withProjectAdmission(dataDir, operation, onRefused),
    buildTaskRoutes: createSessionRunsRouter(sessionRunsDepsFromDiscovery(home, discovery, deps.workerCleanup, sessionProjectForge, cachedProjectForge)),
  });
  parts.sessionController = sessionController;
  let detachBootSession: (() => void) | undefined;
  if (repoRoot !== undefined && bootProject) {
    const projectId = bootProjectId ?? 'default';
    detachBootSession = sessionController.attachProject({
      id: projectId,
      root: repoRoot,
      dataDir: projectPaths(repoRoot).write,
      store: bootProject.store,
      manager: bootProject.manager,
      home,
    });
  }
  const workspaceEvents = new deps.WorkspaceEventBus();
  const providerRuntimeAuth = new deps.ProviderRuntimeAuthObserver(providerAuth, (status) => {
    workspaceEvents.emit('provider-status', status);
  }, undefined, home);
  const version = deps.readOwnVersion();

  const checks = await deps.detectEnvironment();
  const repo = repoRoot === undefined ? null : await deps.getRepoInfo(repoRoot);

  if (repoRoot !== undefined && bootProject) {
    await deps.reconcileServeWorktrees(repoRoot, repo, bootProject.store, bootProject.manager, undefined, home);
    // A stopping boot starts no agent and serves nothing: the stop closes what boot built so far.
    if (stop.stopping) return;
    await deps.recoverServeProject(bootProject.store, bootProject.manager, providerRuntimeAuth, sessionController, bootProjectId);
  }
  if (stop.stopping) return;

  const update: { latest?: string } = {};
  const guidance = updateSource(deps, listener, version, startClaim, stop);
  const port = preferredPort;
  deps.warnServeBind(bindHost, port);
  const server = deps.startServer({
    home,
    skillCatalog,
    createRunner: deps.createRunner,
    createManager: (store, root, options) => new deps.RunManager(store, root, { ...options, skillCatalog, acquireCiResources }),
    ownership,
    sessionController,
    ...(repoRoot !== undefined && bootProject
      ? { repoRoot, store: bootProject.store, manager: bootProject.manager, bootProjectId, detachBootSession }
      : {}),
    version,
    update,
    guidance,
    semaphore,
    bindHost,
    providerAuth,
    modelCatalog: discovery.models,
    providerRuntimeAuth,
    workspaceEvents,
    serveHooks,
    squawkPort,
    forgeCacheCoordinator,
  }, port, listener);
  parts.server = server;
  if (!server.listening) await deps.once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('cockpit TCP listener is unavailable');
  boundPort = address.port;
  if (!(await promoteStartClaim(home, startClaim, startToken, boundPort, server, deps, stop))) return;
  const boundHost = address.address;
  const url = `http://${boundHost.includes(':') ? `[${boundHost}]` : boundHost}:${boundPort}`;

  ownership.publishUrl(url);
  // Neither launch verification nor npm may delay listening or browser startup.
  void deps.checkForUpdate(version).then(async latest => {
    if (!latest || stop.stopping) return;
    update.latest = latest;
    await announceStable(guidance, latest);
  }).catch(() => {});

  deps.printServeBanner(version, repoRoot, repo, checks, url);
  await printPluginNotices(home, deps);

  // Open the browser only once the server actually answers, so the first
  // paint is the cockpit and never a connection error.
  await openBrowserWhenHealthy(openBrowser, url, deps);
}

function updateSource(deps: ServeDeps, listener: Awaited<ReturnType<ServeDeps['acquireServeListener']>>,
  version: string, startClaim: string | undefined, stop: ServeStop): UpdateSource {
  const launch = startClaim === undefined ? deps.launch : undefined;
  return {
    dev: deps.dev === true,
    launch: launch ?? { terminal: false, inspect: async () => null,
      reason: 'Cannot confirm an interactive npx launch. Check the original installation before updating manually.' },
    target() {
      const address = listener.address();
      if (!address || typeof address === 'string' || stop.stopping) throw new Error('No active listener');
      const host = address.address.includes(':') ? `[${address.address}]` : address.address;
      return { machine: (deps.machine ?? hostname)(), listener: `${host}:${address.port}`, version };
    },
    log(line) { if (!stop.stopping) deps.console.log(line); },
  };
}
