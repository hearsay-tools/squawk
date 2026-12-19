import { Hono } from 'hono';
import { workerCancelWaitRequestSchema } from '@open-mercato/cezar-contract/delegation';
import { hostDiscoveryRequestSchema } from '@open-mercato/cezar-contract/discovery';
import { capabilitiesSealed, registeredCapabilities } from '../core/capability-registry.ts';
import { delegationFailure } from '../core/delegation-error.ts';
import type { Home } from '../home/home.ts';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import { registeredRunnerId } from '../core/runner-registry.ts';
import type { TaskActorRouteEnv, TaskActorRoutesBuilder } from '../core/session-controller.ts';
import { authorizeTaskSpawnReplay, denyTaskScope, requireWorkersAllowed } from '../core/task-actor-policy.ts';
import { discoveredRunners, type HostDiscovery } from '../discovery/choices.ts';
import { familyRecordOf } from '../runs/task-rights.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import { createRunsRoutes } from './runs-routes.ts';
import type { ProjectForgeResolver } from './project-forge.ts';
import { cancelTaskActorWait } from './task-actor-runs.ts';
import { resolveCapabilities } from './capabilities.ts';
import type { ProviderStatusBundle, ServerCapabilitiesFn } from './server-types.ts';
import { jsonZodValidator } from './validators.ts';

export interface SessionRunsMountDeps {
  home: Home;
  modelCatalog: Pick<RunnerModelCatalog, 'get'>;
  providerStatus: ProviderStatusBundle['providerStatus'];
  workerCleanup?: TaskCleanupFactory | undefined;
  conversationsAvailable?: boolean | undefined;
  projectForge?: ProjectForgeResolver | undefined;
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
      conversationsAvailable: deps.conversationsAvailable ?? (capabilitiesSealed() && registeredCapabilities().some(cap => cap.name === 'conversations')),
      capabilities: SESSION_ONLY_CAPABILITIES,
      modelCatalog: deps.modelCatalog,
      providerStatus: deps.providerStatus,
      providerActionError: async () => null,
      resolveWorkspaceProfile: async () => ({ error: 'unavailable' }),
      projectForge: deps.projectForge,
      openTerminal: UNREACHABLE_SESSION_DEP,
      openFile: UNREACHABLE_SESSION_DEP,
      openApp: UNREACHABLE_SESSION_DEP,
    });
    const app = new Hono<TaskActorRouteEnv>();
    app.use('*', async (c, next) => {
      // `createRunsRoutes` reads `c.get('project')`; `CoreSessionController` already authenticated
      // the bearer token, checked `:projectId`, enforced the 14-route allowlist and admission.
      c.set('project' as never, c.get('sessionProject') as never);
      return next();
    });
    app.post('/runs/cancel-wait', jsonZodValidator(workerCancelWaitRequestSchema, { code: 'invalid_input', message: 'Invalid cancel-wait input' }), (c) => {
      try {
        return c.json(cancelTaskActorWait(c.get('sessionProject'), c.get('caller'), c.req.valid('json').waitId), 200);
      } catch (error) {
        const failure = delegationFailure(error);
        return c.json(failure.body, failure.status);
      }
    });
    app.post('/discover', jsonZodValidator(hostDiscoveryRequestSchema, { code: 'invalid_input', message: 'Invalid discovery input', runners: { ids: ['runner'] } }), async (c) => {
      try {
        const project = c.get('sessionProject');
        const caller = c.get('caller');
        const actorRun = project.store.getRun(caller.runId);
        authorizeTaskSpawnReplay(caller, actorRun, project.id);
        const family = familyRecordOf(actorRun, id => project.store.getRun(id));
        if (!family) denyTaskScope();
        requireWorkersAllowed(family);
        const request = c.req.valid('json');
        const body = request.kind === 'models'
          ? await deps.modelCatalog.get(registeredRunnerId(request.runner))
          : discoveredRunners(await deps.providerStatus());
        return c.json(body, 200);
      } catch (error) {
        const failure = delegationFailure(error);
        return c.json(failure.body, failure.status);
      }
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
  projectForge?: ProjectForgeResolver,
): SessionRunsMountDeps {
  return {
    home,
    modelCatalog: discovery.models,
    providerStatus: discovery.providers,
    workerCleanup,
    ...(projectForge ? { projectForge } : {}),
  };
}
