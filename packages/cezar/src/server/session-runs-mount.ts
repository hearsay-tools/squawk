import { Hono } from 'hono';
import type { Home } from '../home/home.ts';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import type { TaskActorRouteEnv, TaskActorRoutesBuilder } from '../core/session-controller.ts';
import type { HostDiscovery } from '../discovery/choices.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import { createRunsRoutes } from './runs-routes.ts';
import { resolveCapabilities } from './capabilities.ts';
import type { ProviderStatusBundle, ServerCapabilitiesFn } from './server-types.ts';

export interface SessionRunsMountDeps {
  home: Home;
  modelCatalog: Pick<RunnerModelCatalog, 'get'>;
  providerStatus: ProviderStatusBundle['providerStatus'];
  workerCleanup?: TaskCleanupFactory | undefined;
  conversationsAvailable?: boolean | undefined;
}

const SESSION_ONLY_CAPABILITIES: ServerCapabilitiesFn = () =>
  resolveCapabilities({ bindHost: '127.0.0.1' });

const UNREACHABLE_SESSION_DEP = async () => {
  throw new Error('Operator-only route dependency is unavailable on the task session listener');
};

/**
 * Build the task-actor `/runs*` router for `CoreSessionController.mountTaskRoutes`
 * (spec 2026-12-03-task-actors Decision 1).
 *
 * Bridges `TaskActorRouteEnv` (`sessionProject`, `actor`, `caller`, `sessionCleanup`) into the
 * single `createRunsRoutes` table so cockpit (`hsq serve`) and headless (`hsq run`) share the
 * exact same `/runs*` implementation with zero cockpit server dependency.
 */
export function createSessionRunsRouter(deps: SessionRunsMountDeps): TaskActorRoutesBuilder {
  return (sessionController) => {
    const runsRoutes = createRunsRoutes({
      home: deps.home,
      sessionController,
      workerCleanup: deps.workerCleanup,
      conversationsAvailable: deps.conversationsAvailable ?? true,
      capabilities: SESSION_ONLY_CAPABILITIES,
      modelCatalog: deps.modelCatalog,
      providerStatus: deps.providerStatus,
      providerActionError: async () => null,
      resolveWorkspaceProfile: async () => ({ error: 'unavailable' }),
      projectRegistryEntry: async () => undefined,
      openTerminal: UNREACHABLE_SESSION_DEP,
      openFile: UNREACHABLE_SESSION_DEP,
      openApp: UNREACHABLE_SESSION_DEP,
      runSearchLabels: () => new Map(),
    });
    const app = new Hono<TaskActorRouteEnv>();
    app.use('*', async (c, next) => {
      // `createRunsRoutes` reads `c.get('project')`; `CoreSessionController` already authenticated
      // the bearer token, checked `:projectId`, enforced the 14-route allowlist and admission.
      c.set('project' as never, c.get('sessionProject') as never);
      return next();
    });
    app.route('/', runsRoutes as unknown as Hono<TaskActorRouteEnv>);
    return app;
  };
}

/** Build a `SessionRunsMountDeps` from host discovery (`createHostDiscovery`). */
export function sessionRunsDepsFromDiscovery(
  home: Home,
  discovery: HostDiscovery,
  workerCleanup?: TaskCleanupFactory,
): SessionRunsMountDeps {
  return {
    home,
    modelCatalog: discovery.models,
    providerStatus: discovery.providers,
    workerCleanup,
  };
}
