import { Hono, type Context } from 'hono';
import {
  dismissCardRequestSchema,
  submitCardRequestSchema,
} from '@open-mercato/cezar-contract/cards';
import { workerCancelWaitRequestSchema } from '@open-mercato/cezar-contract/delegation';
import { hostDiscoveryRequestSchema } from '@open-mercato/cezar-contract/discovery';
import { runHistoryQuerySchema, runIdParamSchema } from '@open-mercato/cezar-contract/events';
import {
  continueSchema,
  deleteRunQuerySchema,
  messageInputSchema as messageSchema,
  squawkResolveQuerySchema,
} from '@open-mercato/cezar-contract/run-requests';
import { createRunInputSchema, runSummariesQuerySchema } from '@open-mercato/cezar-contract/runs';
import { taskHistoryReadQuerySchema, taskHistorySearchQuerySchema } from '@open-mercato/cezar-contract/task-history';
import {
  taskResultParamsSchema,
  taskResultQuerySchema,
  taskSummaryQuerySchema,
} from '@open-mercato/cezar-contract/task-result';
import { taskWaitHttpRequestSchema } from '@open-mercato/cezar-contract/task-wait';
import { capabilitiesSealed, registeredCapabilities } from '../core/capability-registry.ts';
import { delegationFailure } from '../core/delegation-error.ts';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import type { Caller } from '../core/session-credentials.ts';
import type {
  CoreSessionController,
  SessionProject,
  TaskActorRouteEnv,
} from '../core/session-controller.ts';
import type { Home } from '../home/home.ts';
import { HistoryCursorError } from '../runs/event-history.ts';
import { CardActionError } from '../workflows/run/card-controller.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import type { ProjectContext } from './project-context.ts';
import { liveProjectForgeResolver, type ProjectForgeResolver } from './project-forge.ts';
import type { ProviderStatusBundle } from './server-types.ts';
import { addressedRunId, addressedWait } from './squawk-codes.ts';
import {
  acknowledgeTaskActorResult,
  cancelTaskActorRun,
  cancelTaskActorWait,
  compactTaskActorRun,
  continueTaskActorRun,
  discoverForTaskActor,
  dismissTaskActorCard,
  getTaskActorBrief,
  getTaskActorChanges,
  getTaskActorDiff,
  getTaskActorHistory,
  getTaskActorHistoryContext,
  getTaskActorResult,
  getTaskActorRun,
  getTaskActorSummary,
  listTaskActorRuns,
  listTaskActorSummaries,
  readTaskActorConversation,
  removeTaskActorRun,
  resolveTaskActorRunAddress,
  searchTaskActorConversation,
  sendTaskActorMessage,
  submitTaskActorCard,
  waitTaskActorRuns,
} from './task-actor-runs.ts';
import { startSupervisedTask } from './task-actor-spawn.ts';
import { createCleanupResolver, MARKDOWN } from './task-operations.ts';
import { publicRun, withLiveUsageList, withUsage } from './task-projections.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';

// Compile-time guard: `ProjectContext` must remain structurally assignable to `SessionProject` with zero casts.
type _ProjectContextIsSessionProject = ProjectContext extends SessionProject ? true : never;
const _assertProjectContextIsSessionProject: _ProjectContextIsSessionProject = true;
void _assertProjectContextIsSessionProject;

export interface SessionRunsMountDeps {
  home: Home;
  modelCatalog: Pick<RunnerModelCatalog, 'get'>;
  providerStatus: ProviderStatusBundle['providerStatus'];
  workerCleanup?: TaskCleanupFactory | undefined;
  conversationsAvailable?: boolean | undefined;
  projectForge?: ProjectForgeResolver | undefined;
  /** Answers a brief from the forge cache; without it a brief asks `projectForge`. */
  cachedProjectForge?: ProjectForgeResolver | undefined;
}

function taskActorErrorResponse(c: Context<TaskActorRouteEnv>, error: unknown) {
  if (error instanceof CardActionError) {
    return c.json({ code: error.code, error: error.message }, error.status);
  }
  if (error instanceof HistoryCursorError) {
    return c.json({ error: error.message }, error.status);
  }
  const failure = delegationFailure(error);
  return c.json(failure.body, failure.status);
}

async function answerConversation<Request, Answer extends object>(
  c: Context<TaskActorRouteEnv>,
  address: string,
  request: Request,
  read: (project: SessionProject, caller: Caller, id: string, request: Request, signal: AbortSignal) => Promise<Answer>,
) {
  const project = c.get('sessionProject');
  try {
    return c.json(await read(project, c.get('caller'), addressedRunId(project, address), request, c.req.raw.signal));
  } catch (error) {
    return taskActorErrorResponse(c, error);
  }
}

function createTaskActorReadRoutes(briefForge: ProjectForgeResolver) {
  return new Hono<TaskActorRouteEnv>()
    .get('/runs', (c) => {
      const project = c.get('sessionProject');
      const compact = c.req.query('compact') === '1';
      try {
        return c.json(listTaskActorRuns(project, c.get('caller'), run => (compact ? compactTaskActorRun(run) : withUsage(run))));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .get('/run-summaries', queryZodValidator(runSummariesQuerySchema), (c) => {
      const project = c.get('sessionProject');
      const projectInfo = { id: project.id, root: project.root, dataDir: project.dataDir };
      try {
        return c.json(withLiveUsageList(listTaskActorSummaries(project, c.get('caller'), summary => summary), projectInfo));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .get('/runs/:id', (c) => {
      const project = c.get('sessionProject');
      const id = addressedRunId(project, c.req.param('id'));
      try {
        return c.json(getTaskActorRun(project, c.get('caller'), id, withUsage));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .get(
      '/runs/:id/history',
      paramZodValidator(runIdParamSchema),
      queryZodValidator(runHistoryQuerySchema),
      async (c) => {
        try {
          return c.json(await getTaskActorHistory(c.get('sessionProject'), c.get('caller'), c.req.valid('param').id, c.req.valid('query').cursor));
        } catch (error) {
          return taskActorErrorResponse(c, error);
        }
      },
    )
    .get(
      '/runs/:id/history-context',
      paramZodValidator(runIdParamSchema),
      async (c) => {
        try {
          return c.json(await getTaskActorHistoryContext(c.get('sessionProject'), c.get('caller'), c.req.valid('param').id));
        } catch (error) {
          return taskActorErrorResponse(c, error);
        }
      },
    )
    .get(
      '/runs/:id/result',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskResultQuerySchema),
      async (c) => {
        try {
          return c.json(await getTaskActorResult(c.get('sessionProject'), c.get('caller'), c.req.valid('param').id, c.req.valid('query')));
        } catch (error) {
          return taskActorErrorResponse(c, error);
        }
      },
    )
    .get(
      '/runs/:id/summary',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskSummaryQuerySchema),
      async (c) => {
        try {
          return c.json(await getTaskActorSummary(c.get('sessionProject'), c.get('caller'), c.req.valid('param').id, c.req.valid('query')), 200);
        } catch (error) {
          return taskActorErrorResponse(c, error);
        }
      },
    )
    .get('/runs/:id/brief', async (c) => {
      const project = c.get('sessionProject');
      try {
        const brief = await getTaskActorBrief(project, c.get('caller'), addressedRunId(project, c.req.param('id')), briefForge);
        return brief.status === 200 ? c.text(brief.markdown, 200, MARKDOWN) : c.json(brief.body, brief.status);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .get('/runs/:id/conversation', queryZodValidator(taskHistoryReadQuerySchema), c =>
      answerConversation(c, c.req.param('id'), c.req.valid('query'), readTaskActorConversation))
    .get('/runs/:id/conversation/search', queryZodValidator(taskHistorySearchQuerySchema), c =>
      answerConversation(c, c.req.param('id'), c.req.valid('query'), searchTaskActorConversation))
    .get('/runs/:id/diff', async (c) => {
      try {
        return c.text(await getTaskActorDiff(c.get('sessionProject'), c.get('caller'), c.req.param('id')));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .get('/runs/:id/changes', async (c) => {
      try {
        return c.json(await getTaskActorChanges(c.get('sessionProject'), c.get('caller'), c.req.param('id')));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    });
}

function createTaskActorWriteRoutes(
  deps: SessionRunsMountDeps,
  sessionController?: CoreSessionController,
) {
  const { home, modelCatalog, providerStatus } = deps;
  const conversationsAvailable = deps.conversationsAvailable
    ?? (capabilitiesSealed() && registeredCapabilities().some(cap => cap.name === 'conversations'));
  const resolveCleanup = createCleanupResolver(sessionController, deps.workerCleanup);

  return new Hono<TaskActorRouteEnv>()
    .post('/runs/wait', jsonZodValidator(taskWaitHttpRequestSchema), async (c) => {
      const project = c.get('sessionProject');
      const body = addressedWait(project, c.req.valid('json'));
      if (!body) return c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403);
      try {
        let raw: Record<string, unknown> = {};
        try { raw = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { /* validated already */ }
        const explicitFor = Object.prototype.hasOwnProperty.call(raw, 'for');
        const timeoutSeconds = Object.prototype.hasOwnProperty.call(raw, 'timeoutSeconds') ? body.timeoutSeconds : 600;
        const result = await waitTaskActorRuns(
          project,
          c.get('caller'),
          { ...body, timeoutSeconds },
          explicitFor,
          c.req.raw.signal,
          conversationsAvailable,
        );
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 503);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs/cancel-wait', jsonZodValidator(workerCancelWaitRequestSchema, { code: 'invalid_input', message: 'Invalid cancel-wait input' }), (c) => {
      try {
        return c.json(cancelTaskActorWait(c.get('sessionProject'), c.get('caller'), c.req.valid('json').waitId), 200);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs', jsonZodValidator(createRunInputSchema, { runners: { ids: ['runner', 'steps.*.runner'] } }), async (c) => {
      const parsedBody = c.req.valid('json');
      if (parsedBody.pluginOptions !== undefined) {
        return c.json({ error: 'Task actors cannot set plugin options' }, 400);
      }
      if (parsedBody.executionPolicy !== undefined) {
        return c.json({ error: 'Task actors cannot set the execution policy' }, 400);
      }
      try {
        const started = await startSupervisedTask(
          c.get('sessionProject'),
          c.get('caller'),
          parsedBody,
          { models: modelCatalog, providers: providerStatus },
          await c.req.text(),
        );
        return c.json(publicRun(started.run), started.status);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs/:id/cancel', (c) => {
      try {
        return c.json(cancelTaskActorRun(c.get('sessionProject'), c.get('caller'), c.req.param('id')));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs/:id/messages', jsonZodValidator(messageSchema), (c) => {
      try {
        const sent = sendTaskActorMessage(c.get('sessionProject'), c.get('caller'), c.req.param('id'), c.req.valid('json'));
        return sent.status === 200 ? c.json(sent.body, 200) : c.json(sent.body, 409);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs/:id/continue', jsonZodValidator(continueSchema, { absent: ({}), runners: { ids: ['runner'] } }), async (c) => {
      try {
        return c.json(await continueTaskActorRun(
          c.get('sessionProject'),
          c.get('caller'),
          c.req.param('id'),
          c.req.valid('json'),
          home,
          { models: modelCatalog, providers: providerStatus },
        ));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post(
      '/runs/:id/result/acknowledge',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskResultQuerySchema),
      async (c) => {
        try {
          return c.json(
            await acknowledgeTaskActorResult(
              c.get('sessionProject'),
              c.get('caller'),
              c.req.valid('param').id,
              c.req.valid('query'),
              resolveCleanup(c.get('sessionProject'), c.get('sessionCleanup')),
            ),
            200,
          );
        } catch (error) {
          return taskActorErrorResponse(c, error);
        }
      },
    )
    .delete('/runs/:id', queryZodValidator(deleteRunQuerySchema), async (c) => {
      const project = c.get('sessionProject');
      const rawDiscard = c.req.valid('query').discardWork;
      const discardParam = rawDiscard === undefined ? undefined : rawDiscard === '1' || rawDiscard === 'true';
      try {
        const removed = await removeTaskActorRun(
          project,
          c.get('caller'),
          c.req.param('id'),
          discardParam ?? false,
          resolveCleanup(project, c.get('sessionCleanup')),
        );
        return removed.status === 200 ? c.json(removed.body, 200) : c.json(removed.body, 409);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    });
}

export function createTaskActorCardRoutes(home: Home, projectForge: ProjectForgeResolver) {
  return new Hono<TaskActorRouteEnv>()
    .post('/runs/:id/cards/:cardId/submit', jsonZodValidator(submitCardRequestSchema, { absent: {}, malformed: null }), async (c) => {
      try {
        return c.json(
          await submitTaskActorCard(
            c.get('sessionProject'),
            c.get('caller'),
            c.get('actor'),
            c.req.param('id'),
            c.req.param('cardId'),
            c.req.valid('json'),
            { home, projectForge },
          ),
          200,
        );
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/runs/:id/cards/:cardId/dismiss', jsonZodValidator(dismissCardRequestSchema, { absent: {}, malformed: null }), async (c) => {
      try {
        return c.json(
          await dismissTaskActorCard(
            c.get('sessionProject'),
            c.get('caller'),
            c.get('actor'),
            c.req.param('id'),
            c.req.param('cardId'),
          ),
          200,
        );
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    });
}

function createTaskActorResolveAndDiscoverRoutes(deps: SessionRunsMountDeps) {
  const discovery = { models: deps.modelCatalog, providers: deps.providerStatus };
  return new Hono<TaskActorRouteEnv>()
    .get('/runs/:id/resolve', queryZodValidator(squawkResolveQuerySchema), (c) => {
      try {
        return c.json(resolveTaskActorRunAddress(c.get('sessionProject'), c.get('caller'), c.req.param('id'), c.req.valid('query').operation));
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    })
    .post('/discover', jsonZodValidator(hostDiscoveryRequestSchema, { code: 'invalid_input', message: 'Invalid discovery input', runners: { ids: ['runner'] } }), async (c) => {
      try {
        return c.json(await discoverForTaskActor(c.get('sessionProject'), c.get('caller'), c.req.valid('json'), discovery), 200);
      } catch (error) {
        return taskActorErrorResponse(c, error);
      }
    });
}

export function createTaskActorRoutes(
  deps: SessionRunsMountDeps,
  sessionController?: CoreSessionController,
) {
  const projectForge = deps.projectForge ?? liveProjectForgeResolver(deps.home);
  return new Hono<TaskActorRouteEnv>()
    .route('/', createTaskActorReadRoutes(deps.cachedProjectForge ?? projectForge))
    .route('/', createTaskActorWriteRoutes(deps, sessionController))
    .route('/', createTaskActorCardRoutes(deps.home, projectForge))
    .route('/', createTaskActorResolveAndDiscoverRoutes(deps));
}

export type TaskActorAppType = ReturnType<typeof createTaskActorRoutes>;
