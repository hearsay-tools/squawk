/**
 * The bundled multi-host feature (`packages/cezar/src/features/hosts/`, spec
 * `.ai/specs/2026-11-30-multi-host-cockpit.md`, hearsay-tools/squawk#4537): registers `hsq host`
 * and workspace-scoped `/api/v1/hosts*` routes solely through `SquawkPluginApi`. Nothing outside
 * this folder imports it.
 */
import type {
  CliCommandDefinition,
  HttpBundleRouteDefinition,
  ServerHookDefinition,
  SquawkPluginApi,
} from '@hearsay-tools/squawk/plugin';
import { hostGatewayHttpRoute } from './gateway-routes.ts';
import { getHostRegistryReconciler } from './registry-reconciler.ts';
import {
  createHostsRoutes,
  type HostRoutesRunsIndex,
  type HostRoutesSupervisor,
} from './routes.ts';
import { getHostRunsIndexManager } from './runs-index.ts';
import type { HostSearchFetcher } from './runs-search.ts';
import { getHostSupervisorManager } from './supervisor.ts';

/** `hsq host`: operator CLI for `<config>/hosts.json` and remote host lifecycle. */
export const hostCliCommand: CliCommandDefinition = {
  name: 'host',
  usage: [
    '  cez host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>]  add a remote host',
    '  cez host list [--json]                   list saved remote hosts and states',
    '  cez host remove <id>                     remove a saved remote host',
    '  cez host test <id> [--json]              run SSH bootstrap once and print each step',
    '  cez host start|stop|update <id> [--now]  manage a remote host server',
  ],
  parseMode: 'subcommand',
  homeMode: 'conditional',
  runtimeMode: 'none',
  load: async (home) => async (argv, env) =>
    (await import('./cli.ts')).runHostCommand(argv, env, { home: () => home(env) }),
};

/** `hsq host-server`: remote-side lifecycle and runtime installer for a managed host server. */
export const hostServerCliCommand: CliCommandDefinition = {
  name: 'host-server',
  usage: [
    '  cez host-server ensure|status|stop|resume --json  manage a remote hosted Squawk server',
  ],
  parseMode: 'subcommand',
  homeMode: 'conditional',
  runtimeMode: 'none',
  load: async (home) => async (argv, env) =>
    (await import('./host-server-cli.ts')).runHostServerCommand(argv, env, { home: () => home(env) }),
};

export interface HostsHttpRouteOptions {
  supervisorManager?: HostRoutesSupervisor | undefined;
  runsIndexManager?: HostRoutesRunsIndex | undefined;
  hostProjectsDeadline?: ((hostId: string) => AbortSignal) | undefined;
  hostSearchTimeoutMs?: number | undefined;
  hostSearchFetch?: HostSearchFetcher | undefined;
}

/** Workspace-scoped `/api/v1/hosts`, `/api/v1/hosts/projects`, `/api/v1/hosts/runs-index`, `/api/v1/hosts/runs-search`, and `/api/v1/hosts/:id` HTTP route bundle. */
export function createHostsHttpRoute(options: HostsHttpRouteOptions = {}): HttpBundleRouteDefinition {
  return {
    kind: 'bundle',
    id: 'hosts',
    scope: 'workspace',
    createRoutes: (context) => {
      if (!context.server) {
        throw new Error('HTTP routes: hosts bundle requires server plugin context.');
      }
      const supervisorManager = options.supervisorManager ?? getHostSupervisorManager(context.server);
      const runsIndexManager = options.runsIndexManager ?? getHostRunsIndexManager(context.server);
      const useSharedReconciler = options.supervisorManager === undefined && options.runsIndexManager === undefined;
      return createHostsRoutes({
        home: context.home,
        capabilities: context.server.capabilities,
        supervisorManager,
        runsIndexManager,
        reconcileHosts: useSharedReconciler
          ? (mode) => {
              const reconciler = getHostRegistryReconciler(context.server!);
              if (mode === 'write') {
                reconciler.reconcileNow();
              } else {
                reconciler.syncIfChanged();
              }
            }
          : undefined,
        generation: context.server.workspaceSummaryFeed.generation,
        fetchApp: context.fetchApp,
        projects: context.server.projects,
        ensureProjectsReady: context.server.ensureProjectsReady,
        hostProjectsDeadline: options.hostProjectsDeadline,
        hostSearchTimeoutMs: options.hostSearchTimeoutMs,
        hostSearchFetch: options.hostSearchFetch,
      });
    },
  };
}

export const hostsHttpRoute: HttpBundleRouteDefinition = createHostsHttpRoute();

/** Server lifecycle hook owning per-host SSH supervisors, local tunnels, in-memory task indexes, and registry sync. */
export const hostsServerHook: ServerHookDefinition = {
  id: 'hosts',
  onAppCreated: (context) => {
    getHostSupervisorManager(context);
    getHostRunsIndexManager(context);
    getHostRegistryReconciler(context);
  },
  onServerStart: (context) => {
    const reconciler = getHostRegistryReconciler(context);
    reconciler.captureSignature();
    getHostSupervisorManager(context).start();
    getHostRunsIndexManager(context).start();
    reconciler.start();
  },
  onServerStop: (context) => {
    getHostRegistryReconciler(context).stop();
    getHostRunsIndexManager(context).stop();
    void getHostSupervisorManager(context).stop();
  },
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(hostCliCommand);
  api.registerCliCommand(hostServerCliCommand);
  api.registerHttpRoute(hostsHttpRoute);
  api.registerHttpRoute(hostGatewayHttpRoute);
  api.registerServerHook(hostsServerHook);
}
