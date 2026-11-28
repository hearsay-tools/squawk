import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { Hono, type Context, type Next } from 'hono';
import {
  automationCheckRequestSchema,
  automationCreateSchema,
  automationLogQuerySchema,
  automationUpdateSchema,
} from '@open-mercato/cezar-contract/automation-requests';
import { automationListQuerySchema } from '@open-mercato/cezar-contract/automations';
import { localTimeZone } from '@open-mercato/cezar-contract/zoned-time';
import { AutomationCoordinator } from '../automations/coordinator.ts';
import { GithubPoller } from '../automations/github-poller.ts';
import { githubRepository, type GithubRepository } from '../automations/github-repository.ts';
import { AutomationProjectUnavailableError, type ScheduleRunnerHandle } from '../automations/schedule-runner.ts';
import { ProjectAutomationScheduler, WorkspaceAutomationScheduler } from '../automations/scheduler.ts';
import { createAutomationService, onceCreateAnswer, type AutomationServiceProject } from '../automations/service.ts';
import { AutomationStore } from '../automations/store.ts';
import {
  launchAutomationRun,
  launchScheduledRun,
  rebaselineIdleAutomations,
  reconcileAutomationReceipts,
} from '../automations/task-template.ts';
import { AUTOMATION_TOOL_SERVICE_KEY, createAutomationToolService } from '../automations/tool-adapter.ts';
import { isGithubAutomation } from '../automations/types.ts';
import type {
  ServerPluginContext,
  ServerProjectHandle,
  ServerStartContext,
} from '../core/server-hook-registry.ts';
import { RunStoreOpenError } from '../runs/store-open-error.ts';
import { retryAutomationLogReceipt } from './automation-log-retry.ts';
import { withProjectAdmission } from './cockpit-ownership.ts';
import { getRepoInfo } from './git.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator, queryZodValidator } from './validators.ts';

const AUTOMATIONS_OFF = 'Automations are disabled — unset CEZ_AUTOMATIONS or set it to 1 and restart to enable them';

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
  runSearchLabels(project: ServerProjectHandle): ReadonlyMap<string, string> | undefined;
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
    listProjects: () => context.projects.list().then((projects) => context.prepareProjects(projects)),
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
    manager: project.manager,
    get automationStore() {
      return storeFor(project);
    },
  });

  const automationProjects = new Map<string, { root: string; github?: GithubRepository }>();
  const rememberAutomationProject = async (id: string, root: string): Promise<void> => {
    const github = githubRepository(root, (await getRepoInfo(root))?.remote);
    automationProjects.set(id, { root, ...(github ? { github } : {}) });
  };

  const emitWorkspaceAutomationChange = (projectId: string) => (automationId: string, revision: number, deleted = false) =>
    context.workspaceEvents.emit('automation-change', {
      project: projectId,
      automationId,
      revision,
      ...(deleted ? { deleted: true } : {}),
    });

  const brakeIdleAutomations = (id: string, automationStore: AutomationStore | undefined): void => {
    if (!automationStore || !automationProjects.get(id)?.github) return;
    rebaselineIdleAutomations(automationStore, emitWorkspaceAutomationChange(id));
  };

  const scheduler = new WorkspaceAutomationScheduler({
    coordinator,
    handle: (projectId, store) => {
      const project = automationProjects.get(projectId);
      if (!project) return undefined;
      const timeZone = localTimeZone();
      const launchContext = async () =>
        projectId === context.bootProjectId ? context.projects.boot : await context.projects.resolve(projectId);
      return {
        projectId,
        store,
        timeZone,
        ...(project.github ? { github: { ...project.github, poller: new GithubPoller() } } : {}),
        onChange: emitWorkspaceAutomationChange(projectId),
        reconcileReceipts: async () => { reconcileAutomationReceipts(store, (await launchContext()).store); },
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
          return launchAutomationRun({
            root: target.root,
            manager: target.manager,
            store: target.store,
            definition,
            candidate,
            receiptId,
          });
        },
      };
    },
  });

  let schedulerArmed = false;
  const reschedule = () => {
    const testHook = context.projects.boot.state.get<() => void>(AUTOMATIONS_CHANGED_STATE_KEY);
    testHook?.();
    if (!schedulerArmed || !context.capabilities().automations) return;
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
        reconcileAutomationReceipts(storeFor(project), project.store);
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
      schedulerArmed = true;
      unsubscribeWorkspaceEvents?.();
      unsubscribeWorkspaceEvents = context.workspaceEvents.on((event, data) => {
        if (event === 'project-added') {
          const project = (data as { project?: { id?: unknown; root?: unknown; status?: unknown } }).project;
          if (project && typeof project.id === 'string' && typeof project.root === 'string' && project.status !== 'missing') {
            const { id, root } = project as { id: string; root: string };
            void context.prepareProject(root).then(() => rememberAutomationProject(id, root)).then(() => {
              if (!context.capabilities().automations) return;
              brakeIdleAutomations(id, coordinator.store(id, root));
              return reschedule();
            }).catch(() => undefined);
          }
        } else if (event === 'project-removed') {
          const id = (data as { id?: unknown }).id;
          if (typeof id === 'string') {
            coordinator.remove(id);
            automationProjects.delete(id);
            reschedule();
          }
        }
      });

      void start.projectsReady.then(async (all) => {
        if (!context.capabilities().automations || !start.isListening() || start.stopped()) return;
        await Promise.all(all.map(async (project) => {
          await rememberAutomationProject(project.id, project.root);
          if (!start.isListening() || start.stopped()) return;
          const automationStore = coordinator.store(project.id, project.root);
          const runStore = project.id === context.bootProjectId
            ? context.projects.boot.store
            : context.projects.peek(project.id)?.store;
          if (automationStore && runStore && !runStore.unavailable) reconcileAutomationReceipts(automationStore, runStore);
          brakeIdleAutomations(project.id, automationStore);
        }));
        if (start.isListening() && !start.stopped()) await scheduler.start();
      }).catch(() => undefined);
    },

    onServerStop(): void {
      schedulerArmed = false;
      unsubscribeWorkspaceEvents?.();
      unsubscribeWorkspaceEvents = undefined;
      scheduler.stop();
    },

    runSearchLabels(project: ServerProjectHandle): ReadonlyMap<string, string> | undefined {
      if (!context.capabilities().automations) return undefined;
      return new Map(storeFor(project).list().map((automation) => [automation.id, automation.name] as const));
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

  const requireAutomations = async (c: Context, next: Next) => {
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

  const automationService = createAutomationService({
    home: context.home,
    timeZone: localTimeZone,
    discovery: { models: context.modelCatalog, providers: () => context.providerStatus() },
    scheduleHandle,
    emitChange: emitAutomationChange,
    changed: automationsChanged,
    githubAvailability: async (root) => {
      const forge = await context.resolveProjectForge(root);
      return forge ? forge.detect() : { available: false, reason: 'No GitHub remote is configured' };
    },
    hasGithubRemote: async (root) => Boolean(await context.resolveProjectForge(root)),
  });

  const automationsRoutes = new Hono<ProjectApiEnv>()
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

    .post('/automations/:id/enable', async (c) => {
      const result = await automationService.enable(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({ automation: result.automation });
    })

    .post('/automations/:id/pause', async (c) => {
      const result = await automationService.pause(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({ automation: result.automation });
    })

    .post('/automations/:id/cancel', async (c) => {
      const result = await automationService.cancel(asAutomationProject(c.get('project')), c.req.param('id'));
      if (!result.ok) return c.json({ error: result.error }, result.status);
      return c.json({ automation: result.automation });
    })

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
          const repository = githubRepository(project.root, (await getRepoInfo(project.root))?.remote);
          if (!repository) throw new Error('No GitHub remote is configured');
          const scheduler = new ProjectAutomationScheduler({
            projectId: project.id,
            store,
            timeZone: localTimeZone(),
            github: { ...repository, poller: new GithubPoller() },
            launch: parsed.data.mode === 'execute'
              ? (definition, candidate, receiptId) => launchAutomationRun({ root: project.root, manager: project.manager, store: project.store, definition, candidate, receiptId })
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

  const automationChecksRoutes = new Hono()
    .use('/automation-checks/*', requireAutomations)
    .get('/automation-checks/:checkId', (c) => {
      const check = manualChecks.get(c.req.param('checkId'));
      return check ? c.json(check) : c.json({ error: 'not found' }, 404);
    });

  return { automationsRoutes, automationChecksRoutes, automationService };
}
