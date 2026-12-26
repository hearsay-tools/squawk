import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import {
  createProjectRoutes, createWorkspaceRoutes, jsonZodValidator, queryZodValidator,
  type ProjectRouteContext, type RouteContext, type RouteNext,
} from '@hearsay-tools/squawk/plugin/feature';
import {
  automationCheckRequestSchema,
  automationCreateSchema,
  automationLogQuerySchema,
  automationUpdateSchema,
} from '@hearsay-tools/squawk/plugin/contract/automation-requests';
import { automationListQuerySchema } from '@hearsay-tools/squawk/plugin/contract/automations';
import { localTimeZone } from '@hearsay-tools/squawk/plugin/contract/zoned-time';
import { AutomationCoordinator } from './coordinator.ts';
import { AutomationProjectUnavailableError, type ScheduleRunnerHandle } from './schedule-runner.ts';
import { ProjectAutomationScheduler, WorkspaceAutomationScheduler } from './scheduler.ts';
import { createAutomationService, onceCreateAnswer, type AutomationServiceProject } from './service.ts';
import { AutomationStore } from './store.ts';
import {
  launchAutomationRun,
  launchScheduledRun,
  rebaselineIdleAutomations,
  reconcileAutomationReceipts,
} from './task-template.ts';
import { AUTOMATION_TOOL_SERVICE_KEY, createAutomationToolService } from './tool-adapter.ts';
import { projectGithub } from './tool-github.ts';
import { isGithubAutomation } from './types.ts';
import type {
  ServerPluginContext,
  ServerProjectHandle,
  ServerStartContext,
} from '../../core/server-hook-registry.ts';
import { RunStoreOpenError } from '../../runs/store-open-error.ts';
import { retryAutomationLogReceipt } from './automation-log-retry.ts';
import { assertBackgroundCurrent, BackgroundWorkEnded, inBackground } from './background.ts';
import { ownedByAnotherCockpit, projectAdmissionRefusal, withProjectAdmission } from '../../project-fence.ts';

const AUTOMATIONS_OFF = 'Automations are disabled — unset HSQ_AUTOMATIONS or set it to 1 and restart to enable them';

/** Per-project plugin state key for an explicitly injected `AutomationStore` (tests). */
export const AUTOMATIONS_STORE_STATE_KEY = 'automations:store';
/** Optional boot-project state key for test mutation observers (`() => void`). */
export const AUTOMATIONS_CHANGED_STATE_KEY = 'automations:changed';

type ManualCheck = {
  id: string;
  automationId: string;
  mode: 'preview' | 'execute';
  status: 'queued' | 'running' | 'complete' | 'error';
  createdAt: string;
  completedAt?: string;
  matches?: number;
  truncated?: boolean;
  error?: string;
};

export interface AutomationsServerRuntime {
  readonly bundles: ReturnType<typeof createAutomationsRouteBundles>;
  onProjectContextBuilt(project: ServerProjectHandle): void;
  onProjectContextDisposed(project: ServerProjectHandle): void;
  onServerStart(start: ServerStartContext): void;
  onServerStop(): void;
}

const runtimesByServer = new WeakMap<ServerPluginContext, AutomationsServerRuntime>();

/** Return the single `AutomationsServerRuntime` owned by `context` (created lazily once per app). */
export function getAutomationsServerRuntime(context: ServerPluginContext): AutomationsServerRuntime {
  let runtime = runtimesByServer.get(context);
  if (!runtime) {
    runtime = createAutomationsServerRuntime(context);
    runtimesByServer.set(context, runtime);
  }
  return runtime;
}

function createAutomationsServerRuntime(context: ServerPluginContext): AutomationsServerRuntime {
  const coordinator = new AutomationCoordinator({
    prepare: (id, root, store, firstDiscovery) => prepareAutomationStore(id, root, store, firstDiscovery),
    prepareInitial: (id, root, store) => prepareAutomationStore(id, root, store, true),
    listProjects: () => context.projects.list().then((projects) => context.ensureProjectsReady(projects)),
  });

  const fallbackStores = new WeakMap<ServerProjectHandle, AutomationStore>();
  const storeFor = (project: ServerProjectHandle): AutomationStore => {
    const explicit = project.state.get<AutomationStore>(AUTOMATIONS_STORE_STATE_KEY);
    if (explicit) return explicit;
    const coordinated = coordinator.store(project.id, project.root);
    if (coordinated) return coordinated;
    let fallback = fallbackStores.get(project);
    if (!fallback) {
      fallback = AutomationStore.open(project.dataDir);
      fallbackStores.set(project, fallback);
    }
    return fallback;
  };

  const asAutomationProject = (project: ServerProjectHandle): AutomationServiceProject => ({
    id: project.id,
    root: project.root,
    store: project.store,
    logins: context.projectLogins(project.root),
    manager: project.manager,
    get automationStore() {
      return storeFor(project);
    },
  });

  const automationProjects = new WeakMap<AutomationStore, { root: string; github: Awaited<ReturnType<typeof projectGithub>> }>();
  // Recovery may defer preparation. A replacement store after takeover or a move must not inherit the reset.
  const pendingBaseline = new WeakSet<AutomationStore>();
  let active: ServerStartContext | undefined;

  // Discovery runs again after takeover. Key the remote by store, not project id: the
  // same registration can now refer to another directory or a changed remote.
  async function prepareAutomationStore(id: string, root: string, store: AutomationStore, rebaseline = false): Promise<void> {
    const start = active;
    if (!start || automationProjects.has(store)) return;
    if (rebaseline) pendingBaseline.add(store);
    const github = await projectGithub(root, context.projectLogins(root));
    const current = () => active === start && !start.stopped() && start.isListening() && coordinator.isCurrent(id, store);
    if (!current() || projectAdmissionRefusal(store.dataDir) || automationProjects.has(store)) return;
    await inBackground(current, async () => {
      if (!await recoverReservations(id, root, store)) return;
      assertBackgroundCurrent();
      if (projectAdmissionRefusal(store.dataDir) || automationProjects.has(store)) return;
      if (pendingBaseline.has(store) && github) rebaselineIdleAutomations(store, emitWorkspaceAutomationChange(id));
      pendingBaseline.delete(store);
      automationProjects.set(store, { root, github });
    });
  }

  // A reserved item would be filtered as a duplicate before readiness ever opens
  // the run store. Only load a cold project for recovery. A busy lease or an
  // unavailable run store leaves the handle unprepared until the next wake.
  async function recoverReservations(id: string, root: string, store: AutomationStore): Promise<boolean> {
    const pending = [...store.latestReceipts().values()].some(row =>
      row.status === 'reserved' && !store.isReservationInFlight(row.receiptId));
    if (!pending) return true;
    const lease = store.acquireLease();
    if (!lease) return false;
    try {
      const boot = context.projects.boot;
      const cached = boot?.root === root ? boot : context.projects.peek(id);
      const target = cached?.root === root && !cached.store.unavailable ? cached : await context.projects.resolve(id);
      assertBackgroundCurrent();
      if (target.root !== root || target.store.unavailable || !lease.isCurrent() || projectAdmissionRefusal(store.dataDir)) return false;
      reconcileAutomationReceipts(store, target.store);
      return true;
    } finally { lease.release(); }
  }

  const emitWorkspaceAutomationChange = (projectId: string) => (automationId: string, revision: number, deleted = false) =>
    context.workspaceEvents.emit('automation-change', {
      project: projectId,
      automationId,
      revision,
      ...(deleted ? { deleted: true } : {}),
    });

  const scheduler = new WorkspaceAutomationScheduler({
    coordinator,
    handle: (projectId, store) => {
      const project = automationProjects.get(store);
      if (!project) return undefined;
      const timeZone = localTimeZone();
      const launchContext = async () => {
        assertBackgroundCurrent();
        const target = await context.projects.resolve(projectId);
        assertBackgroundCurrent();
        if (target.root !== project.root) {
          coordinator.remove(projectId);
          throw new BackgroundWorkEnded();
        }
        return target;
      };
      return {
        projectId,
        store,
        timeZone,
        ...(project.github ? { github: project.github } : {}),
        onChange: emitWorkspaceAutomationChange(projectId),
        reconcileReceipts: async () => {
          const target = await launchContext();
          assertBackgroundCurrent();
          reconcileAutomationReceipts(store, target.store);
        },
        ready: async () => {
          try {
            const { store: runs } = await launchContext();
            if (runs.unavailable) throw runs.unavailable;
          } catch (error) {
            if (error instanceof RunStoreOpenError) throw new AutomationProjectUnavailableError(error.message, { cause: error });
            throw error;
          }
        },
        launchSchedule: async (definition, occurrence, receiptId) => {
          const target = await launchContext();
          assertBackgroundCurrent();
          return launchScheduledRun({
            root: target.root,
            manager: target.manager,
            store: target.store,
            definition,
            occurrence,
            receiptId,
            projectName: basename(target.root),
            timeZone,
          });
        },
        launch: async (definition, candidate, receiptId) => {
          const target = await launchContext();
          assertBackgroundCurrent();
          return launchAutomationRun({
            root: target.root,
            manager: target.manager,
            store: target.store,
            logins: context.projectLogins(target.root),
            poller: project.github?.poller,
            definition,
            candidate,
            receiptId,
          });
        },
      };
    },
  });

  const reschedule = () => {
    const testHook = context.projects.boot?.state.get<() => void>(AUTOMATIONS_CHANGED_STATE_KEY);
    testHook?.();
    if (!active || !context.capabilities().automations) return;
    void scheduler.reschedule();
  };

  const bundles = createAutomationsRouteBundles({
    context,
    storeFor,
    asAutomationProject,
    automationsChanged: reschedule,
  });

  let unsubscribeWorkspaceEvents: (() => void) | undefined;

  return {
    bundles,

    onProjectContextBuilt(project: ServerProjectHandle): void {
      if (project !== context.projects.boot && project.store && !project.store.unavailable && project.store.queries) {
        const current = () => !ownedByAnotherCockpit(project.dataDir) && !projectAdmissionRefusal(project.dataDir);
        if (current()) inBackground(current, () => reconcileAutomationReceipts(storeFor(project), project.store));
      }
      project.manager.setToolService?.(
        AUTOMATION_TOOL_SERVICE_KEY,
        createAutomationToolService(bundles.automationService, asAutomationProject(project), { timeZone: localTimeZone }),
      );
    },

    onProjectContextDisposed(project: ServerProjectHandle): void {
      project.manager.setToolService?.(AUTOMATION_TOOL_SERVICE_KEY, undefined);
      fallbackStores.delete(project);
      project.state.delete(AUTOMATIONS_STORE_STATE_KEY);
    },

    onServerStart(start: ServerStartContext): void {
      active = start;
      unsubscribeWorkspaceEvents?.();
      unsubscribeWorkspaceEvents = context.workspaceEvents.on((event, data) => {
        if (event === 'project-added') {
          reschedule();
        } else if (event === 'project-removed') {
          const id = (data as { id?: unknown }).id;
          if (typeof id === 'string') {
            coordinator.remove(id);
            reschedule();
          }
        }
      });

      void start.projectsReady.then(async (all) => {
        if (active !== start || !context.capabilities().automations || !start.isListening() || start.stopped()) return;
        await coordinator.prepareInitial(all);
        if (active === start && start.isListening() && !start.stopped()) await scheduler.start();
      }).catch(() => undefined);
    },

    onServerStop(): void {
      active = undefined;
      unsubscribeWorkspaceEvents?.();
      unsubscribeWorkspaceEvents = undefined;
      scheduler.stop();
    },
  };
}

export interface AutomationsRouteDeps {
  context: ServerPluginContext;
  storeFor: (project: ServerProjectHandle) => AutomationStore;
  asAutomationProject: (project: ServerProjectHandle) => AutomationServiceProject;
  automationsChanged: () => void;
}

export function createAutomationsRouteBundles(deps: AutomationsRouteDeps) {
  const { context, storeFor, asAutomationProject, automationsChanged } = deps;

  const emitAutomationChange = (
    project: Pick<AutomationServiceProject, 'id'>,
    automationId: string,
    revision: number,
    deleted = false,
  ) => context.workspaceEvents.emit('automation-change', {
    project: project.id,
    automationId,
    revision,
    ...(deleted ? { deleted: true } : {}),
  });

  const manualChecks = new Map<string, ManualCheck>();

  const requireAutomations = async (c: RouteContext, next: RouteNext) => {
    if (!context.capabilities().automations) return c.json({ error: AUTOMATIONS_OFF }, 409);
    await next();
  };

  const scheduleHandle = (project: AutomationServiceProject): ScheduleRunnerHandle => {
    const timeZone = localTimeZone();
    return {
      projectId: project.id,
      store: project.automationStore,
      timeZone,
      launch: (definition, occurrence, receiptId) => launchScheduledRun({
        root: project.root,
        manager: project.manager,
        store: project.store,
        definition,
        occurrence,
        receiptId,
        projectName: basename(project.root),
        timeZone,
      }),
      onChange: (automationId, revision) => emitAutomationChange(project, automationId, revision),
      reconcile: async () => { reconcileAutomationReceipts(project.automationStore, project.store); },
    };
  };

  const githubForgeOf = async (root: string) => {
    const forge = await context.resolveProjectForge(root);
    return forge?.kind === 'github' ? forge : null;
  };

  const automationService = createAutomationService({
    home: context.home,
    timeZone: localTimeZone,
    discovery: { models: context.modelCatalog, providers: () => context.providerStatus() },
    scheduleHandle,
    emitChange: emitAutomationChange,
    onLabelsChanged: (project) => context.notifyCockpitTaskRowLabelsChanged(project.id),
    changed: automationsChanged,
    // GitHub polling stays GitHub-only: a project on another forge has no GitHub remote.
    githubAvailability: async (root) => {
      const forge = await githubForgeOf(root);
      return forge ? forge.detect() : { available: false, reason: 'No GitHub remote is configured' };
    },
    hasGithubRemote: async (root) => Boolean(await githubForgeOf(root)),
  });

  const automationStateAction = (action: 'enable' | 'pause' | 'cancel') => async (c: ProjectRouteContext) => {
    const result = await automationService[action](asAutomationProject(c.get('project')), c.req.param('id')!);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    return c.json({ automation: result.automation });
  };

  const automationsRoutes = createProjectRoutes()
    .use('/automations', requireAutomations)
    .use('/automations/*', requireAutomations)
    .use('/automation-log', requireAutomations)
    .use('/automation-log/*', requireAutomations)
    .get('/automations', queryZodValidator(automationListQuerySchema), async (c) => {
      return c.json(await automationService.list(asAutomationProject(c.get('project')), c.req.valid('query')));
    })

    .post('/automations', jsonZodValidator(() => automationCreateSchema, { runners: { ids: ['task.runner', 'task.steps.*.runner'] } }), async (c) => {
      const result = await automationService.create(asAutomationProject(c.get('project')), c.req.valid('json'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      const once = onceCreateAnswer(result.automation);
      return c.json({ automation: result.automation, ...(once ? { once } : {}) }, 201);
    })

    .get('/automations/:id', (c) => {
      const result = automationService.get(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json(result.body);
    })

    .put('/automations/:id', jsonZodValidator(() => automationUpdateSchema, { runners: { ids: ['task.runner', 'task.steps.*.runner'] } }), async (c) => {
      const result = await automationService.update(asAutomationProject(c.get('project')), c.req.param('id'), c.req.valid('json'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({ automation: result.automation });
    })

    .delete('/automations/:id', async (c) => {
      const result = await automationService.remove(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.body(null, 204);
    })

    .post('/automations/:id/enable', automationStateAction('enable'))

    .post('/automations/:id/pause', automationStateAction('pause'))

    .post('/automations/:id/cancel', automationStateAction('cancel'))

    .post('/automations/:id/run', async (c) => {
      const result = await automationService.runNow(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({ runId: result.runId }, 202);
    })

    .post('/automations/:id/check', jsonZodValidator(() => automationCheckRequestSchema), async (c) => {
      const project = c.get('project');
      const store = storeFor(project);
      const automation = store.get(c.req.param('id'));
      if (!automation) return c.json({ error: 'not found' }, 404);
      if (!isGithubAutomation(automation)) return c.json({ error: 'a schedule has nothing to preview; use run' }, 409);
      const parsed = { data: c.req.valid('json') };
      const id: string = randomUUID();
      const check: ManualCheck = { id, automationId: automation.id, mode: parsed.data.mode, status: 'queued', createdAt: new Date().toISOString() };
      if (manualChecks.size >= 200) manualChecks.delete(manualChecks.keys().next().value!);
      manualChecks.set(id, check);
      void withProjectAdmission(project.dataDir, async function manualCheck() {
        check.status = 'running';
        try {
          const repository = await projectGithub(project.root, context.projectLogins(project.root));
          if (!repository) throw new Error('No GitHub remote is configured');
          const scheduler = new ProjectAutomationScheduler({
            projectId: project.id,
            store,
            timeZone: localTimeZone(),
            github: repository,
            launch: parsed.data.mode === 'execute'
              ? (definition, candidate, receiptId) => launchAutomationRun({ root: project.root, manager: project.manager, store: project.store, logins: context.projectLogins(project.root), poller: repository.poller, definition, candidate, receiptId })
              : undefined,
            onChange: (automationId, revision) => emitAutomationChange(project, automationId, revision),
          });
          const result = await scheduler.check(automation, parsed.data.mode);
          Object.assign(check, { status: 'complete', completedAt: new Date().toISOString(), matches: result.candidates.length, truncated: result.truncated });
        } catch (error) {
          Object.assign(check, { status: 'error', completedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) });
        }
      }, (error) => { Object.assign(check, { status: 'error', completedAt: new Date().toISOString(), error: error.message }); });
      return c.json({ checkId: id }, 202);
    })

    .get('/automation-log', queryZodValidator(automationLogQuerySchema), (c) => {
      return c.json({ records: storeFor(c.get('project')).logs(c.req.valid('query')) });
    })

    .post('/automation-log/:receiptId/retry', async (c) => {
      const result = await retryAutomationLogReceipt({
        project: asAutomationProject(c.get('project')),
        receiptId: c.req.param('receiptId'),
        scheduleHandle,
        emitChange: emitAutomationChange,
      });
      if (result.status === 202) return c.json(result.body, 202);
      return result.status === 404 ? c.json(result.body, 404) : c.json(result.body, 409);
    });

  const automationChecksRoutes = createWorkspaceRoutes()
    .use('/automation-checks/*', requireAutomations)
    .get('/automation-checks/:checkId', (c) => {
      const check = manualChecks.get(c.req.param('checkId'));
      return check ? c.json(check) : c.json({ error: 'not found' }, 404);
    });

  return { automationsRoutes, automationChecksRoutes, automationService };
}
