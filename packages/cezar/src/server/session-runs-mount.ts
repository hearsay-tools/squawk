import { Hono } from 'hono';
import type { Home } from '../home/home.ts';
import type { TaskActorRouteEnv, TaskActorRoutesBuilder } from '../core/session-controller.ts';
import type { HostDiscovery } from '../discovery/choices.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import type { ProjectForgeResolver } from './project-forge.ts';
import { createTaskActorRoutes, type SessionRunsMountDeps } from './task-actor-routes.ts';

export type { SessionRunsMountDeps };

/**
 * Build the task-actor `/runs*` router for `CoreSessionController.mountTaskRoutes`
 * (spec 2026-12-03-task-actors Decision 1).
 *
 * Mounts the dedicated 22-route `createTaskActorRoutes` table directly on `TaskActorRouteEnv`
 * (`sessionProject`, `actor`, `caller`, `sessionCleanup`) so cockpit (`hsq serve`) and headless
 * (`hsq run`) share the exact same task-actor `/runs*` surface with zero operator route coupling.
 */
export function createSessionRunsRouter(deps: SessionRunsMountDeps): TaskActorRoutesBuilder {
  return (sessionController) => {
    const app = new Hono<TaskActorRouteEnv>();
    app.route('/', createTaskActorRoutes(deps, sessionController));
    return app;
  };
}

/** Build a `SessionRunsMountDeps` from host discovery (`createHostDiscovery`). */
export function sessionRunsDepsFromDiscovery(
  home: Home,
  discovery: HostDiscovery,
  workerCleanup?: TaskCleanupFactory,
  projectForge?: ProjectForgeResolver,
  cachedProjectForge?: ProjectForgeResolver,
): SessionRunsMountDeps {
  return {
    home,
    modelCatalog: discovery.models,
    providerStatus: discovery.providers,
    workerCleanup,
    ...(projectForge ? { projectForge } : {}),
    ...(cachedProjectForge ? { cachedProjectForge } : {}),
  };
}
