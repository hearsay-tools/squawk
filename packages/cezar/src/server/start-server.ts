import { projectPaths } from '../project-paths.ts';
import { prepareHomeLifecycle } from '../home/entry.ts';
import { defined } from '../core/defined.ts';
import { ArchiveOnMergeCoordinator } from './archive-on-merge.ts';
import { CardAutoClearCoordinator } from './card-auto-clear.ts';
import { projectLogins } from '../core/project-forge-login.ts';
import { createCoreCardForgeServices } from '../workflows/run/card-forge.ts';
import { CompletionActionCoordinator } from './completion-actions.ts';
import { resolveArchiveOnMerge } from '../archive-on-merge-setting.ts';
import { createWorkspaceProjects, createWorkspaceProjectContexts } from './workspace-projects.ts';
import type { Server } from 'node:http';
import { getRequestListener, serve, type ServerType } from '@hono/node-server';
import type { ServerProjectEntry } from '../core/server-hook-registry.ts';
import type { RunManager } from '../workflows/run.ts';
import { getBranchHead } from '../core/git.ts';
import { loadConfig } from '../config.ts';
import { loadWorkspaceConfig } from '../workspace/config.ts';
import { projectWarmupEnabled } from './project-context.ts';
import { createLiveTrace } from './live-trace.ts';
import { createSocketHub, socketHubRoute, WS_PATH } from './ws.ts';
import { attachUpgradeRouter } from './upgrade-router.ts';
import { mergedPullRequestsByHost } from './archive-on-merge.ts';
import { projectForgeWebRoot } from './project-forge.ts';
import { createServerForgeResolvers, type ForgeCacheCoordinator } from './forge-cache-client.ts';
import { withProjectAdmission } from './cockpit-ownership.ts';
import { closingSignal, prepareBeforeTicks, prepareProjects } from '../project-migration/auto.ts';
import { cockpitOriginFor } from './server-deps.ts';
import { bootServeHooks, collectUpgradeRoutes, serverAppLifecycle } from './plugin-server-hooks.ts';
import { createApp, WorkspaceEventBus, verifyWsUpgrade, type ServerDeps } from './server.ts';

export type StartServerDeps = ServerDeps & {
  /** Shared coordinator transferred from `serve` so `startServer` reuses and closes it on shutdown. */
  forgeCacheCoordinator?: ForgeCacheCoordinator | undefined;
};

export function startServer(deps: StartServerDeps, port: number, listener?: Server): ServerType & { shutdownForRestart: () => Promise<void> } {
  const attachHomeLifecycle = prepareHomeLifecycle(deps.home);
  const workspaceEvents = deps.workspaceEvents ?? new WorkspaceEventBus();
  // The subscription hub rides the same HTTP server (one port, zero config):
  // createApp registers the topics, the `upgrade` hook below owns the socket.
  const socketHub = deps.socketHub ?? createSocketHub({ trace: createLiveTrace() });
  // The port the listener BOUND (`--port 0`), which plugins may need to refuse.
  let listeningPort: number | undefined;
  const squawkPort = deps.squawkPort ?? (() => listeningPort);
  // Early shared startup, before any store this server opens: the serve entry boots it before its
  // boot project's recovery and passes it in; a direct caller gets its own.
  const serveHooks = deps.serveHooks ?? bootServeHooks({
    home: deps.home,
    env: process.env,
    cockpitPort: () => {
      const address = listener?.address();
      return address && typeof address === 'object' ? address.port : squawkPort();
    },
  }, { serverHooks: deps.serverHooks });
  const workspaceProjects = deps.workspaceProjects ?? createWorkspaceProjects({ bootRoot: deps.repoRoot, bootProjectId: deps.bootProjectId, home: deps.home, workspaceEvents });
  // #774: the bound origin every agent env carries, so `cez automation` calls
  // this cockpit instead of probing ports. Unset until `listening`; a project built after that is
  // addressed in `prepareManager`, before its recovery resumes anything. Declared before the plugin
  // sockets, which may read it while they are collected.
  let cockpitOrigin: string | undefined;
  // Plugin sockets are collected before the app, the projects or any background service exist, so
  // a refused or failing set leaves nothing running; this call's own serve hooks close with it.
  let pluginSockets: ReturnType<typeof collectUpgradeRoutes>;
  try {
    pluginSockets = collectUpgradeRoutes({
      cockpitOrigin: () => cockpitOrigin,
      verify: (req) => verifyWsUpgrade(req, deps.bindHost),
      resolveProject: (projectId) => workspaceProjects.lookupProject(projectId),
    }, { serverHooks: deps.serverHooks, reserved: [WS_PATH] });
  } catch (error) {
    deps.forgeCacheCoordinator?.close();
    if (!deps.serveHooks) void serveHooks.close();
    throw error;
  }
  const forgeResolvers = createServerForgeResolvers({
    ...deps,
    forgeCache: deps.forgeCache ?? deps.forgeCacheCoordinator,
  });
  const { forgeCache, liveProjectForge: projectForge, cachedProjectForge } = forgeResolvers;
  const closeForgeCache = () => {
    forgeResolvers.close();
    deps.forgeCacheCoordinator?.close();
  };
  /** A setup step before the server serves: its failure closes the collected sockets and this call's serve hooks. */
  const setupStep = <T>(step: () => T): T => {
    try {
      return step();
    } catch (error) {
      closeForgeCache();
      pluginSockets.close();
      if (!deps.serveHooks) void serveHooks.close();
      throw error;
    }
  };
  const registeredProjects = () => workspaceProjects.listProjects();
  const hasBootProject = deps.repoRoot !== undefined;
  const bootProjectId = hasBootProject ? (deps.bootProjectId ?? 'default') : undefined;
  let resolveCockpitOrigin!: (origin: string) => void;
  const cockpitOriginPromise = new Promise<string>((resolve) => { resolveCockpitOrigin = resolve; });
  const addressManager = (project: { id: string; manager: Pick<RunManager, 'setCockpitAddress'> }) => {
    if (cockpitOrigin) project.manager.setCockpitAddress?.({ origin: cockpitOrigin, projectId: project.id });
  };
  const sharedContexts = createWorkspaceProjectContexts({ ...deps, projectForge, cachedProjectForge }, {
    ownership: deps.ownership,
    listProjects: registeredProjects,
    addressManager,
  });
  const archiveDeps: import('./archive-on-merge.ts').ArchiveOnMergeDeps = prepareBeforeTicks({ ownership: deps.ownership, homes: [deps.home] }, {
    projects: async () => {
      const registered = await registeredProjects();
      if (deps.repoRoot === undefined || bootProjectId === undefined) return registered;
      const boot = { id: bootProjectId, root: deps.repoRoot, status: 'ok' as const };
      return [boot, ...registered.filter(project => project.id !== bootProjectId && project.root !== deps.repoRoot)];
    },
    enabled: async project => resolveArchiveOnMerge(await loadConfig(project.root, deps.home), await loadWorkspaceConfig(deps.home.workspaceConfig)).enabled,
    repository: async project => {
      const forge = await projectForge(project.root);
      if (!forge) return undefined;
      // The forge's own name for the repository, which a rename changes; else the remote's.
      if (!forge.client.discoverRepository) return projectForgeWebRoot(forge);
      const repository = await forge.client.discoverRepository();
      return repository.status === 'resolved' ? `https://${forge.remote.host}/${repository.handle.owner}/${repository.handle.name}` : undefined;
    },
    withStore: (project, work) => withProjectAdmission(projectPaths(project.root).write, function admittedStore() {
      if (deps.repoRoot !== undefined && deps.store && deps.manager && project.root === deps.repoRoot) {
        return work(deps.store, id => deps.manager?.isActive?.(id) ?? false, () => server.listening);
      }
      return sharedContexts.withMaintenanceStore(project.id, (store, valid) =>
        work(store, id => sharedContexts.peek(project.id)?.manager.isActive(id) ?? false, valid));
    }, () => undefined),
    lookup: (root, identities, signal) => mergedPullRequestsByHost(identities, signal, projectLogins(root, deps.home)),
  });
  const archiveOnMerge = new ArchiveOnMergeCoordinator(archiveDeps);
  const completionActions = new CompletionActionCoordinator({
    projects: archiveDeps.projects,
    withStore: (project, work) => archiveDeps.withStore(project, (store, _active, valid) => work(store, valid)),
    forge: project => projectForge(project.root),
    head: (project, branch) => getBranchHead(project.root, branch),
  });
  const cardAutoClear = new CardAutoClearCoordinator({
    lookup: archiveDeps.lookup,
    projects: archiveDeps.projects,
    withStore: (project, work) => archiveDeps.withStore(project, (store, _active, valid) => work(store, valid)),
    activeManager: (project) => (deps.repoRoot !== undefined && deps.manager && project.root === deps.repoRoot
      ? deps.manager
      : sharedContexts.peek(project.id)?.manager),
    forge: (project) => createCoreCardForgeServices(project.root, projectLogins(project.root, deps.home), projectForge),
  });
  // Injected contexts (tests) skip `prepareManager`.
  sharedContexts.onContextBuilt(addressManager);
  const app = setupStep(() => createApp({
    ...deps,
    forgeCache,
    contexts: sharedContexts,
    workspaceEvents,
    socketHub,
    squawkPort,
    cockpitOrigin: cockpitOriginPromise,
    workspaceProjects,
    archiveOnMergeChanged: () => archiveOnMerge.invalidate(),
  }));
  // SECURITY: default to loopback. This server executes agents locally and its endpoints are
  // same-origin-trusted (only /api/health is CORS-open); binding to a non-loopback host would
  // expose an agent-executing box to the network. `bindHost` exists only for a deliberate
  // hosted/VPS deployment (which also flips HSQ_REMOTE to gate the local-handoff endpoints) —
  // The CLI passes it only when explicitly requested; normal startup stays on loopback.
  const serverOptions: Parameters<typeof serve>[0] = {
    fetch: (request, env) => app.fetch(request, env),
    port,
    hostname: deps.bindHost ?? '127.0.0.1',
  };
  // The CLI already owns this listener before recovery. Replace its temporary 503
  // handler without closing/rebinding; direct server callers retain normal startup.
  if (listener) {
    listener.removeAllListeners('request');
    listener.on('request', getRequestListener(serverOptions.fetch, defined({ hostname: serverOptions.hostname })));
  }
  const server = listener ?? setupStep(() => serve(serverOptions));
  attachHomeLifecycle(server);
  const lifecycle = closingSignal(server);
  let resolveProjectsReady!: (projects: readonly ServerProjectEntry[]) => void;
  const projectsReady = new Promise<readonly ServerProjectEntry[]>((resolve) => { resolveProjectsReady = resolve; });
  const appLifecycle = serverAppLifecycle(app);
  appLifecycle?.onServerStart({
    isListening: () => server.listening,
    stopped: lifecycle.stopped,
    projectsReady,
  });
  const startBackgroundServices = () => {
    void registeredProjects().then(async (projects) => {
      const all = deps.repoRoot === undefined || projects.some((project) => project.root === deps.repoRoot)
        ? projects : [{ id: bootProjectId ?? 'default', root: deps.repoRoot, status: 'ok' as const }, ...projects];
      await prepareProjects(all, { ownership: deps.ownership, homes: [deps.home], stopped: lifecycle.stopped }); // before any touch below
      if (!lifecycle.stopped()) { archiveOnMerge.start(); completionActions.start(); cardAutoClear.start(); }
      // #667: build every other project's context now, so the first click on one does not pay
      // its store open, worktree sweeps and recovery. The boot project is built already.
      // Not after a close that landed while the registry was being read: `disposeAll` has run, and
      // a warm-up started now would build contexts nothing will ever dispose.
      if (projectWarmupEnabled() && server.listening) {
        const targets = deps.repoRoot === undefined
          ? all
          : all.filter((project) => project.id !== bootProjectId && project.root !== deps.repoRoot);
        void sharedContexts.warmAll(targets).catch(() => undefined);
      }
      resolveProjectsReady(all);
    }).catch(() => { resolveProjectsReady([]); });
  };
  if (server.listening) startBackgroundServices();
  else server.once('listening', startBackgroundServices);
  server.once('close', () => {
    resolveCockpitOrigin('');
    resolveProjectsReady([]);
    archiveOnMerge.stop(); completionActions.stop(); cardAutoClear.stop(); void appLifecycle?.onServerStop().catch(() => undefined); void sharedContexts.disposeAll(); void Promise.resolve(deps.sessionController?.close()).catch(() => undefined);
    socketHub.close();
    pluginSockets.close();
    closeForgeCache();
    void serveHooks.close();
  });
  // The one `upgrade` listener: the subscription bus and plugin sockets (hearsay-tools/cezarion#781).
  attachUpgradeRouter(server, [socketHubRoute(socketHub, (req) => verifyWsUpgrade(req, deps.bindHost)), ...pluginSockets.routes]);
  const shutdownForRestart = async (): Promise<void> => {
    lifecycle.stop(); resolveCockpitOrigin(''); resolveProjectsReady([]); archiveOnMerge.stop(); completionActions.stop(); cardAutoClear.stop();
    const pluginsStopped = appLifecycle?.onServerStop();
    void sharedContexts.disposeAll(); // close every built secondary project before old process exits
    deps.store?.persistence.flush();
    socketHub.close();
    // A plugin's processes (Preview dev servers) run in their own process groups: they outlive
    // Squawk unless stopped here. A failed close never aborts the restart halfway.
    await Promise.all([serveHooks.close(), pluginsStopped?.catch(() => undefined)]);
    pluginSockets.close();
    await deps.sessionController?.close();
    closeForgeCache();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ('closeAllConnections' in server) server.closeAllConnections();
    });
    // Last, with no request left to serve: write what is still pending and release every claim,
    // so the replacement process finds the live runs nobody's, as a clean stop leaves them (#779).
    deps.store?.close();
  };
  // Thread links and `HSQ_COCKPIT_URL` name the port the listener BOUND (#594 review): `--port 0`
  // asks for an ephemeral one, so the requested number is not an address. Server hooks that need
  // the origin wait on `context.cockpitOrigin`.
  const publishBoundOrigin = () => {
    const address = server.address();
    const bound = address && typeof address === 'object' ? address.port : port;
    listeningPort = bound;
    cockpitOrigin = cockpitOriginFor(deps.bindHost, bound);
    resolveCockpitOrigin(cockpitOrigin);
    if (bootProjectId !== undefined && deps.manager) addressManager({ id: bootProjectId, manager: deps.manager });
    for (const id of sharedContexts.ids()) {
      const context = sharedContexts.peek(id);
      if (context) addressManager(context);
    }
  };
  if (server.listening) publishBoundOrigin();
  else server.once('listening', publishBoundOrigin);
  return Object.assign(server, { shutdownForRestart });
}
