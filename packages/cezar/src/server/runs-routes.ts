import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { providerForActiveRun } from '@open-mercato/cezar-contract/active-provider';
import { artifactParamsSchema, fileLinkQuerySchema } from '@open-mercato/cezar-contract/artifacts';
import { runRelationshipsSchema, workerDestroyRequestSchema, workerEmptyRequestSchema } from '@open-mercato/cezar-contract/delegation';
import { runHistoryQuerySchema, runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { imageMimeType } from '@open-mercato/cezar-contract/image-path';
import { permissionDecisionSchema } from '@open-mercato/cezar-contract/permissions';
import { fileTextQuerySchema, worktreeFilesQuerySchema } from '@open-mercato/cezar-contract/query-requests';
import { runCommitShaParamsSchema } from '@open-mercato/cezar-contract/repo';
import { gitCommitSchema } from '@open-mercato/cezar-contract/repo-requests';
import { latestSession } from '@open-mercato/cezar-contract/run-predicates';
import {
  archiveSchema,
  continueSchema,
  deleteRunQuerySchema,
  markReadSchema,
  messageInputSchema as messageSchema,
  openInSchema,
  pinRunInputSchema,
  queuedMessagePatchSchema,
  waitRowActionParamsSchema,
  waitRowActionRequestSchema,
} from '@open-mercato/cezar-contract/run-requests';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import {
  archivedRunsQuerySchema,
  attachmentFileParamSchema,
  createRunInputSchema,
  patchRunInputSchema as patchRunSchema,
  runSummariesQuerySchema,
} from '@open-mercato/cezar-contract/runs';
import {
  taskResultParamsSchema,
  taskResultQuerySchema,
  taskSummaryQuerySchema,
} from '@open-mercato/cezar-contract/task-result';
import { TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS, taskWaitHttpRequestSchema } from '@open-mercato/cezar-contract/task-wait';
import { artifactPreview, loadFileLink, rasterMime } from './file-link.ts';
import { listArtifacts, readArtifact, readArtifactMetadata } from '../task-files/artifact-kind.ts';
import { prLifecycle } from '../workflows/run/wait-kind-registry.ts';
import { loadConfig } from '../config.ts';
import type { ContentBlock } from '../core/agent-runner.ts';
import { delegationFailure } from '../core/delegation-error.ts';
import { resumeCommand } from '../core/runner-cli.ts';
import { resolveRunnerId, runnerDefinition } from '../core/runner-registry.ts';
import type { CoreSessionController } from '../core/session-controller.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import { worktreeDiff } from '../git-worktree.ts';
import type { Home } from '../home/home.ts';
import { fallbackProjectWriteError } from '../project-paths.ts';
import { HistoryCursorError } from '../runs/event-history.ts';
import { ownPullRequestNumbers } from '../runs/pull-requests.ts';
import { ARCHIVED_WINDOW } from '../runs/run-index.ts';
import { resolveAttachmentPathAsync } from '../workflows/attachment-path.ts';
import { toPastedContent, type PastedContent } from '../workflows/pasted-content.ts';
import { pendingHumanAskSeq } from '../workflows/run/pending-ask-facts.ts';
import { DEFAULT_AGENT_ACCOUNT_ID } from '../workspace/agent-accounts.ts';
import { FILE_FORMATS, negotiate } from './accept-negotiation.ts';
import { cockpitGitLogin } from './cockpit-git-login.ts';
import { createCardRoutes } from './card-routes.ts';
import { destroyWorkerForOperator } from './delete-worker-family.ts';
import { createDraftPr } from './draft-pr.ts';
import { forgetPullRequestStatuses } from './forge-pr-states.ts';
import { projectForgeWebRoot, liveProjectForgeResolver, type ProjectForgeResolver } from './project-forge.ts';
import { collectChanges, collectCommitChanges, collectRunCommits, commitAll, fileEntryJson, fileReadAnswer, pushCurrentBranch, readCommitFile, readWorktreePath } from './git-changes.ts';
import { agentCliRunner } from './open-in-app.ts';
import { freshCliHandoff, openRunApp, openRunCli, openRunDefaultApp } from './open-in-targets.ts';
import { adoptFallbackControl, protectFallbackRun, runArtifactDirectory } from './project-run-files.ts';
import { preparePublishCheckout, runCheckout } from './run-checkout.ts';
import { createCockpitItemsRoutes } from './cockpit-items-routes.ts';
import { createRunBulkRoutes } from './runs-bulk-routes.ts';
import { runRelationships } from './run-relationships.ts';
import type {
  ProjectApiEnv,
  ProviderStatusBundle,
  ResolvedServerDeps,
  ResolveWorkspaceProfileFn,
  ServerCapabilitiesFn,
} from './server-types.ts';
import { startOperatorRun } from './start-run-options.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';
import { addressedRunId, addressedWait, createSquawkCodeRoutes } from './squawk-codes.ts';
import {
  createCleanupResolver,
  MARKDOWN,
  readReportChangesById,
  readTaskBriefById,
  readTaskHistoryContextForRun,
  readTaskHistoryForRun,
  readTaskResultForRun,
  readTaskSummaryForRun,
} from './task-operations.ts';
import { StaleResultError } from '../runs/observed-result.ts';
import { publicRun, UNREADABLE_RUN_ERROR, withLiveUsageList, withUsage } from './task-projections.ts';
import { holdTaskWait } from './task-wait.ts';
import {
  admitOperatorRemoval,
  checkOperatorContinueGates,
  checkOperatorQueuedMessageBounds,
  deleteOperatorRun,
  FILE_TYPES,
  foldedLength,
  handoffEnv,
  handoffFallbackCommand,
  IMAGE_TYPES,
  listProjectedArchivedRuns,
  MAX_FOLDED_TASK_CHARS,
  MAX_QUEUED_ATTACHMENTS,
  openHandoffCheckout,
  removeOperatorWorkspace,
  requireRunControl,
  questionCardMessageAnswer,
  continueQuestionCardAnswer,
  continuePick,
  liveNativeQuestionMessageRefusal,
  unlessStale,
} from './runs-routes-helpers.ts';

export interface RunsRouteDeps {
  servesCockpitLink?: (path: string) => boolean;
  home: Home;
  /** A project's forge; defaults to the forge registry. */
  projectForge?: ProjectForgeResolver | undefined;
  /** Answers a brief from the forge cache; without it a brief asks `projectForge`. */
  cachedProjectForge?: ProjectForgeResolver | undefined;
  sessionController?: CoreSessionController | undefined;
  workerCleanup?: TaskCleanupFactory | undefined;
  capabilities: ServerCapabilitiesFn;
  providerActionError: ProviderStatusBundle['providerActionError'];
  resolveWorkspaceProfile: ResolveWorkspaceProfileFn;
  openTerminal: ResolvedServerDeps['openTerminal'];
  openFile: ResolvedServerDeps['openFile'];
  openApp: ResolvedServerDeps['openApp'];
}

function missingRunResponse(store: ProjectApiEnv['Variables']['project']['store'], id: string) {
  return store.isUnreadable(id)
    ? { status: 409 as const, body: { error: UNREADABLE_RUN_ERROR } }
    : { status: 404 as const, body: { error: 'not found' } };
}

export function createRunsRoutes(deps: RunsRouteDeps) {
  const {
    home,
    projectForge = liveProjectForgeResolver(home),
    cachedProjectForge = projectForge,
    capabilities,
    providerActionError,
    resolveWorkspaceProfile,
    openTerminal,
    openFile,
    openApp,
  } = deps;

  const resolveCleanup = createCleanupResolver(deps.sessionController, deps.workerCleanup);

  return new Hono<ProjectApiEnv>()
    .post('/runs/wait', jsonZodValidator(taskWaitHttpRequestSchema), async (c) => {
      const project = c.get('project');
      const body = addressedWait(project, c.req.valid('json'));
      if (!body) return c.json({ error: 'ids must be unique' }, 400);
      if (body.for.includes('message')) {
        return c.json({ error: 'for: Invalid option: expected one of "attention"|"settled"' }, 400);
      }
      if (body.timeoutSeconds > TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS) {
        return c.json({ error: `timeoutSeconds: Too big: expected number to be <=${TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS}` }, 400);
      }
      const result = await holdTaskWait(project.store, (id) => project.manager.isActive(id), body, c.req.raw.signal);
      return result.ok ? c.json(result.response, 200) : c.json({ error: result.error }, 503);
    })
    .use('/runs/:id', adoptFallbackControl, requireRunControl)
    .use('/runs/:id/*', adoptFallbackControl, requireRunControl)
    .get('/runs', (c) => {
      const project = c.get('project');
      return c.json(project.store.queries.listAllRunsForLegacyRoute().map(run => withUsage(run, undefined, project.store)));
    })
    .get('/run-summaries', queryZodValidator(runSummariesQuerySchema), (c) => {
      const project = c.get('project');
      const projectInfo = { id: project.id, root: project.root, dataDir: project.dataDir };
      const archivedWindow = c.req.valid('query').archived === 'recent' ? ARCHIVED_WINDOW : undefined;
      return c.json(withLiveUsageList(project.store.queries.listRunSummaries({ archivedWindow }).runs, projectInfo));
    })
    .get('/run-summaries/archived', queryZodValidator(archivedRunsQuerySchema), (c) => {
      const project = c.get('project');
      const page = listProjectedArchivedRuns(project, c.req.valid('query'));
      return 'error' in page ? c.json({ error: page.error }, 400) : c.json(page);
    })
    .route('/', createCockpitItemsRoutes(deps.servesCockpitLink))
    .get('/runs/:id/queue-reason', paramZodValidator(runIdParamSchema), queryZodValidator(workerEmptyRequestSchema), (c) => {
      const { store, manager } = c.get('project');
      const run = store.getRun(c.req.valid('param').id);
      if (!run) return c.json({ error: 'not found' }, 404);
      if (!['running', 'waiting', 'queued'].includes(run.status)) return c.json({ reason: null });
      return c.json(manager.queueStatus(run.id));
    })
    .get('/runs/:id/relationships', paramZodValidator(runIdParamSchema), queryZodValidator(workerEmptyRequestSchema), (c) => {
      const { store } = c.get('project');
      const run = store.getRun(c.req.valid('param').id);
      if (!run) return c.json({ error: 'not found' }, 404);
      return c.json(runRelationshipsSchema.parse(runRelationships(store, run)));
    })
    .post('/runs/:id/worker-destroy', queryZodValidator(workerEmptyRequestSchema, { code: 'invalid_input', message: 'Invalid cleanup query' }), paramZodValidator(runIdParamSchema, { code: 'invalid_input', message: 'Invalid worker ID' }), jsonZodValidator(workerDestroyRequestSchema, { absent: {}, malformed: null, code: 'invalid_input', message: 'Invalid cleanup input' }), async c => {
      const project = c.get('project');
      try {
        const result = await destroyWorkerForOperator(project, c.req.valid('param').id, c.req.valid('json'), resolveCleanup(project));
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 409);
      } catch (error) {
        const failure = delegationFailure(error);
        return c.json(failure.body, failure.status);
      }
    })
    .route('/', createRunBulkRoutes())
    .post('/runs/:id/archive', jsonZodValidator(archiveSchema, { absent: ({}) }), async (c) => {
      const { store } = c.get('project');
      const id = c.req.param('id');
      const { archived, ...seen } = c.req.valid('json');
      const run = unlessStale(() => store.archive.setArchived(id, archived !== false, seen));
      if (run instanceof StaleResultError) return c.json({ code: run.code, error: run.message }, 409);
      return run ? c.json(publicRun(run)) : c.json({ error: 'not found' }, 404);
    })
    .post('/runs/:id/pin', paramZodValidator(runIdParamSchema), jsonZodValidator(pinRunInputSchema, { absent: {}, malformed: null }), (c) => {
      const { store } = c.get('project');
      const run = store.readFlags.setPinned(c.req.valid('param').id, c.req.valid('json').pinned !== false);
      return run ? c.json(publicRun(run)) : c.json({ error: 'not found' }, 404);
    })
    .delete('/runs/:id/auto-resume', (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      manager.cancelAutoResume(id);
      return c.json({ cancelled: true as const });
    })
    .post('/runs/:id/waits/:waitId/actions', paramZodValidator(waitRowActionParamsSchema), jsonZodValidator(waitRowActionRequestSchema), async (c) => {
      const { store, manager } = c.get('project');
      const { id, waitId } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
      const result = await manager.performWaitRowAction(id, waitId, c.req.valid('json'));
      if (!result.ok) return c.json({ code: result.code, error: result.error }, result.status);
      return c.json({ performed: true as const }, 200);
    })
    .post('/runs/:id/read', jsonZodValidator(markReadSchema, { absent: {}, malformed: null }), (c) => {
      const run = unlessStale(() => c.get('project').store.readFlags.setRead(c.req.param('id'), c.req.valid('json').expectedResult));
      if (run instanceof StaleResultError) return c.json({ code: run.code, error: run.message }, 409);
      return run ? c.json(publicRun(run)) : c.json({ error: 'not found' }, 404);
    })
    .post('/runs/:id/unread', (c) => {
      const run = c.get('project').store.readFlags.setUnread(c.req.param('id'));
      return run ? c.json(publicRun(run)) : c.json({ error: 'not found' }, 404);
    })

    .post('/runs', jsonZodValidator(createRunInputSchema, { runners: { ids: ['runner', 'steps.*.runner'] } }), async (c) => {
      const project = c.get('project');
      const parsedBody = c.req.valid('json');
      const started = await startOperatorRun(project, parsedBody, {
        home,
        defaultRunner: async (repoRoot, h) => (await loadConfig(repoRoot, h)).defaultRunner,
        providerActionError,
        resolveWorkspaceProfile,
      });
      if ('error' in started) return c.json({ error: started.error }, started.status);
      return c.json(publicRun(started.run), started.status);
    })

    .route('/', createSquawkCodeRoutes())
    .get('/runs/:id', (c) => {
      const project = c.get('project');
      const id = addressedRunId(project, c.req.param('id'));
      const { store, manager } = project;
      const run = store.getRun(id);
      if (run) return c.json(withUsage(run, manager.finishBlockedReason(run.id) ?? null, store));
      return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
    })

    .get(
      '/runs/:id/history',
      paramZodValidator(runIdParamSchema),
      queryZodValidator(runHistoryQuerySchema),
      async (c) => {
        const { store } = c.get('project');
        const { id } = c.req.valid('param');
        const { cursor } = c.req.valid('query');
        if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
        try {
          return c.json(await readTaskHistoryForRun(store, id, cursor));
        } catch (error) {
          if (error instanceof HistoryCursorError) return c.json({ error: error.message }, error.status);
          throw error;
        }
      },
    )

    .get(
      '/runs/:id/history-context',
      paramZodValidator(runIdParamSchema),
      async (c) => {
        const { store } = c.get('project');
        const { id } = c.req.valid('param');
        const run = store.getRun(id);
        if (!run) return c.json({ error: 'not found' }, 404);
        return c.json(await readTaskHistoryContextForRun(store, run));
      },
    )

    .patch('/runs/:id', jsonZodValidator(patchRunSchema), async (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const parsed = { data: c.req.valid('json') };
      if (parsed.data.wakeLimit !== undefined && store.getRun(id)?.delegation?.role === 'worker') {
        return c.json({ error: 'a worker keeps the default wake-up limit' }, 400);
      }
      if (parsed.data.task !== undefined) {
        const foldedChars = foldedLength(parsed.data.task, store.getRun(id)?.queuedMessages ?? []);
        if (foldedChars > MAX_FOLDED_TASK_CHARS) {
          return c.json(
            {
              error: `prompt too long — ${MAX_FOLDED_TASK_CHARS} character limit across the task and its queued messages (would be ${foldedChars})`,
            },
            400,
          );
        }
        if (!manager.editTask(id, parsed.data.task)) {
          return c.json({ error: 'run already started' }, 409);
        }
      }
      if (parsed.data.title !== undefined) {
        store.updateRun(id, {
          title: parsed.data.title,
          titleSummary: parsed.data.title,
          titleOrigin: 'user',
        });
      }
      const { title: _title, task: _task, ...options } = parsed.data;
      if (Object.values(options).some(value => value !== undefined)) store.updateRun(id, options);
      const run = store.getRun(id);
      return run ? c.json(publicRun(run)) : c.json({ error: 'not found' }, 404);
    })

    .post('/runs/:id/cancel', (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const cancelled = manager.cancel(id) || c.get('stoppedOnAdoption') === true;
      return c.json({ cancelled });
    })

    .post('/runs/:id/permissions', paramZodValidator(runIdParamSchema), jsonZodValidator(permissionDecisionSchema), (c) => {
      const { store, manager } = c.get('project');
      const { id } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const { requestId, optionId } = c.req.valid('json');
      if (!manager.respondPermission(id, requestId, optionId)) {
        return c.json({ error: 'permission request is no longer available or option is invalid' }, 409);
      }
      return c.json({ delivered: true as const });
    })

    .post('/runs/:id/messages', jsonZodValidator(messageSchema), async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const parsed = { data: c.req.valid('json') };
      const { store, manager } = project;
      const run = store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const cardAnswer = questionCardMessageAnswer(manager, run, parsed.data, { resumes: false });
      if (cardAnswer) return cardAnswer.status === 200 ? c.json(cardAnswer.body, 200) : c.json(cardAnswer.body, 409);
      if (parsed.data.askSeq !== undefined && pendingHumanAskSeq(store.transcriptFacts, id) !== parsed.data.askSeq) {
        return c.json({ code: 'stale_question' as const, error: 'Question is no longer open' }, 409);
      }
      if (run.status !== 'queued') {
        const blocked = await providerActionError([resolveRunnerId(providerForActiveRun(run))], { repoRoot: project.root, run, live: true });
        if (blocked) return c.json({ error: blocked }, 409);
      }
      if (parsed.data.askSeq !== undefined && pendingHumanAskSeq(store.transcriptFacts, id) !== parsed.data.askSeq) {
        return c.json({ code: 'stale_question' as const, error: 'Question is no longer open' }, 409);
      }
      const content: PastedContent[] = [
        ...parsed.data.images.map(toPastedContent),
        ...(parsed.data.text.trim() ? [{ type: 'text', text: parsed.data.text } satisfies ContentBlock] : []),
      ];
      if (manager.sendMessage(id, content)) return c.json({ delivered: true });
      const nativeRefusal = liveNativeQuestionMessageRefusal(manager, store.getRun(id));
      if (nativeRefusal) return c.json({ error: nativeRefusal }, 409);
      // An answer bound to an ask is never stacked or deferred behind other input: the client
      // answers through Continue with the same askSeq (hearsay-tools/squawk#4779).
      if (parsed.data.askSeq !== undefined) return c.json({ error: 'session closed' }, 409);
      const boundError = checkOperatorQueuedMessageBounds(store.getRun(id), parsed.data);
      if (boundError) return c.json({ error: boundError }, 400);
      const queued = manager.enqueueMessage(id, content);
      if (queued) return c.json({ queued: true, message: queued });
      if (manager.deferMessage(id, content)) return c.json({ deferred: true });
      return c.json({ error: 'session closed' }, 409);
    })

    .patch('/runs/:id/queued-messages/:msgId', jsonZodValidator(queuedMessagePatchSchema), async (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      const run = store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const parsed = { data: c.req.valid('json') };
      const msgId = c.req.param('msgId');
      const stack = run.queuedMessages ?? [];
      const existing = stack.find((m) => m.id === msgId);
      if (!existing) return c.json({ error: 'not found' }, 404);

      const effectiveText = parsed.data.text ?? existing.text;
      const effectiveImageCount = parsed.data.images?.length ?? existing.images?.length ?? 0;
      if (!effectiveText.trim() && effectiveImageCount === 0) {
        return c.json({ error: 'message needs text or at least one attachment' }, 400);
      }

      const others = stack.filter((m) => m.id !== msgId);
      const stackedImages = others.reduce((n, m) => n + (m.images?.length ?? 0), 0);
      if (stackedImages + effectiveImageCount > MAX_QUEUED_ATTACHMENTS) {
        return c.json({ error: `too many queued attachments — ${MAX_QUEUED_ATTACHMENTS} attachment limit across the stack` }, 400);
      }
      const prospective = foldedLength(run.task, [...others, { text: effectiveText }]);
      if (prospective > MAX_FOLDED_TASK_CHARS) {
        return c.json(
          {
            error: `prompt too long — ${MAX_FOLDED_TASK_CHARS} character limit across the task and its queued messages (would be ${prospective})`,
          },
          400,
        );
      }

      const images: PastedContent[] | undefined = parsed.data.images?.map(toPastedContent);
      const message = manager.editQueuedMessage(id, msgId, {
        ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
        ...(images !== undefined ? { images } : {}),
      });
      if (!message) return c.json({ error: 'run already started' }, 409);
      return c.json({ message });
    })

    .delete('/runs/:id/queued-messages/:msgId', (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      const run = store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const msgId = c.req.param('msgId');
      if (!(run.queuedMessages ?? []).some((m) => m.id === msgId)) {
        return c.json({ error: 'not found' }, 404);
      }
      if (!manager.removeQueuedMessage(id, msgId)) return c.json({ error: 'run already started' }, 409);
      return c.json({ removed: true });
    })

    .post('/runs/:id/finish', (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const finished = manager.finish(id);
      if (!finished) return c.json({ error: manager.finishBlockedReason(id) ?? 'no open session' }, 409);
      return c.json({ finished: true });
    })

    .post('/runs/:id/continue', jsonZodValidator(continueSchema, { absent: ({}), runners: { ids: ['runner'] } }), async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const { manager } = project;
      const run = project.store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const cardAnswer = await continueQuestionCardAnswer(project, run, body, home, providerActionError);
      if (cardAnswer?.status === 409) return c.json(cardAnswer.body, 409);
      if (cardAnswer) return c.json({ continued: true });
      const gate = await checkOperatorContinueGates(project, run, body, home, providerActionError);
      if ('status' in gate) return c.json(gate.body, gate.status);
      const result = manager.continueRun(id, { text: body.text, images: body.images?.map(toPastedContent), ...continuePick(gate, body),
        // An answer is bound to its open question, which the gates checked, not to a result.
        ...(body.askSeq === undefined ? { expectedResult: body.expectedResult } : {}) });
      if (!result.ok) return c.json({ ...(result.code ? { code: result.code } : {}), error: result.error }, 409);
      return c.json({ continued: true });
    })
    .route('/', createCardRoutes({ home, providerActionError, projectForge }))

    .post('/runs/:id/open-in-cli', async (c) => {
      const project = c.get('project');
      const checkout = openHandoffCheckout(c, capabilities, '; resume the session from a machine that has the checkout');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      if (checkout.run.removedRunner !== undefined) return c.json({ error: removedRunnerMessage(checkout.run.removedRunner) }, 409);
      const { sessionId, backend: savedBackend, profileId } = latestSession(checkout.run), backend = resolveRunnerId(savedBackend);
      if (!sessionId) return c.json({ error: 'no agent session to resume' }, 409);
      if (runnerDefinition(backend).cli.interactive === false) return c.json({ error: 'this runner has no interactive CLI' }, 409);
      const resume = checkout.resumeAllowed ? resumeCommand(backend, sessionId) : undefined;
      if (resume === null) return c.json({ error: 'the recorded session id has an unexpected shape' }, 409);
      const blocked = await providerActionError([backend], { repoRoot: project.root, picks: { [backend]: resume ? profileId ?? DEFAULT_AGENT_ACCOUNT_ID : undefined } });
      if (blocked) return c.json({ error: blocked }, 409);
      const cwd = checkout.directory();
      const refusal = fallbackProjectWriteError(cwd);
      if (refusal) return c.json({ error: refusal }, 409);
      const account = resume
        ? { command: resume, ...await handoffEnv(resolveWorkspaceProfile, backend, profileId) }
        : await freshCliHandoff(backend, project.root, home);
      if ('error' in account) return c.json({ error: account.error }, 409);
      const { command } = account;
      const fallback = handoffFallbackCommand(cwd, command, account.env);
      if (fallback === null) {
        return c.json({ error: 'this account\'s folder cannot be used in a terminal command' }, 409);
      }
      const opened = await openTerminal(cwd, command, account.env);
      if (!opened) {
        return c.json({ error: 'no terminal emulator found', command: fallback }, 409);
      }
      return c.json({ opened: true, command });
    })

    .post('/runs/:id/open-in', jsonZodValidator(openInSchema), async (c) => {
      const project = c.get('project');
      const checkout = openHandoffCheckout(c, capabilities);
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { target, path: relPath } = c.req.valid('json');
      const dir = checkout.directory();

      if (target === 'default') {
        const worktree = checkout.defaultWorktree();
        if (typeof worktree !== 'string') return c.json(worktree.body, worktree.status);
        return openRunDefaultApp(c, worktree, relPath, openFile);
      }
      const cliRunner = agentCliRunner(target);
      if (cliRunner) {
        return openRunCli(c, checkout.run, cliRunner, dir, project.root, {
          home,
          providerActionError, resumeCommand, handoffEnv: (p, id) => handoffEnv(resolveWorkspaceProfile, p, id), handoffFallbackCommand, openTerminal,
        }, checkout);
      }
      return openRunApp(c, target, dir, openApp);
    })

    .get('/runs/:id/brief', async (c) => {
      const project = c.get('project');
      const brief = await readTaskBriefById(project, addressedRunId(project, c.req.param('id')), cachedProjectForge);
      return brief.status === 200 ? c.text(brief.markdown, 200, MARKDOWN) : c.json(brief.body, brief.status);
    })

    .get('/runs/:id/report-changes', paramZodValidator(runIdParamSchema), async (c) => {
      const project = c.get('project');
      const answer = await readReportChangesById(project, c.req.valid('param').id, cachedProjectForge);
      return answer.status === 200 ? c.json(answer.body, 200) : c.json(answer.body, answer.status);
    })

    .get('/runs/:id/images/:file', paramZodValidator(attachmentFileParamSchema), async (c) => {
      const { store } = c.get('project');
      const run = store.getRun(c.req.param('id'));
      if (!run) return c.json({ error: 'not found' }, 404);
      const file = c.req.valid('param').file;
      const path = await resolveAttachmentPathAsync(store.claims.sourceDataDir(run.id), run.id, file);
      if (!path) return c.json({ error: 'not found' }, 404);
      const ext = file.split('.').pop() ?? '';
      const image = IMAGE_TYPES[ext];
      const type = image ?? FILE_TYPES[ext] ?? 'application/octet-stream';
      return new Response(await readFile(path), {
        headers: {
          'content-type': type,
          'cache-control': 'private, max-age=31536000, immutable',
          ...(image
            ? {}
            : {
                'x-content-type-options': 'nosniff',
                'content-disposition': `attachment; filename="${file.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
              }),
        },
      });
    })

    .get(
      '/runs/:id/result',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskResultQuerySchema),
      async (c) => {
        const project = c.get('project');
        const { id } = c.req.valid('param');
        const run = project.store.getRun(id);
        if (!run) {
          const missing = missingRunResponse(project.store, id);
          return c.json(missing.body, missing.status);
        }
        return c.json(await readTaskResultForRun(project, run, c.req.valid('query')));
      },
    )

    .get(
      '/runs/:id/summary',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskSummaryQuerySchema),
      async (c) => {
        const { store } = c.get('project');
        const { id } = c.req.valid('param');
        const run = store.getRun(id);
        if (!run) {
          const missing = missingRunResponse(store, id);
          return c.json(missing.body, missing.status);
        }
        const page = await readTaskSummaryForRun(store, run, c.req.valid('query'));
        if (!page) return c.json({ error: 'Task has no final message yet' }, 409);
        return c.json(page, 200);
      },
    )

    .get('/runs/:id/diff', async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const checkout = runCheckout(project, id, 'read', { directory: 'existing-worktree' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      if (!checkout.directory) return c.text('(no worktree — this task ran directly in the repo working tree)');
      const result = await worktreeDiff(checkout.directory, checkout.run.baseBranch ?? 'HEAD', undefined, checkout.beforeLiveIndex);
      if (typeof result !== 'string') return c.json({ error: result.error }, 409);
      return c.text(result);
    })

    .get('/runs/:id/changes', async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const checkout = runCheckout(project, id, 'read', { directory: 'working-directory' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const { run, directory: workingDirectory } = checkout;
      const result = await collectChanges(workingDirectory, run.baseBranch ?? 'HEAD', {
        beforeLiveIndex: checkout.beforeLiveIndex,
        taskBranch: run.branch,
        runStartedAt: run.startedAt,
        intentToAdd: run.worktreePath ? undefined : false,
      });
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json(result.changes);
    })

    .get('/runs/:id/commits', async (c) => {
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'read', { directory: 'working-directory' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const { run, directory: workingDirectory } = checkout;
      const result = await collectRunCommits(workingDirectory, run.baseBranch ?? 'HEAD');
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json({ commits: result.commits });
    })

    .get('/runs/:id/commit/:sha', async (c) => {
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'read', { directory: 'working-directory' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const { directory: workingDirectory } = checkout;
      const result = await collectCommitChanges(workingDirectory, c.req.param('sha'));
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json(result.commit);
    })

    // The file as this commit holds it: the commit diff's expandable context (hearsay-tools/squawk#4378).
    .get('/runs/:id/commit/:sha/file', paramZodValidator(runCommitShaParamsSchema), queryZodValidator(fileTextQuerySchema), async (c) => {
      const checkout = runCheckout(c.get('project'), c.req.valid('param').id, 'read', { directory: 'working-directory' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const answer = fileReadAnswer(await readCommitFile(checkout.directory, c.req.valid('param').sha, c.req.valid('query').path));
      return answer.ok ? c.json(answer.body) : c.json({ error: answer.error }, 409);
    })

    .get('/runs/:id/file-link', paramZodValidator(artifactParamsSchema.omit({ artifactId: true })), queryZodValidator(fileLinkQuerySchema), async (c) => {
      const { root, store } = c.get('project');
      const checkout = runCheckout(c.get('project'), c.req.valid('param').id, 'read', { directory: 'recorded-path-or-root' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const { run, directory: workingDirectory } = checkout;
      const query = c.req.valid('query');
      const loaded = await loadFileLink({ dataDir: store.claims.sourceDataDir(run.id), runId: run.id, projectRoot: root, workingDirectory, path: query.path });
      if (query.raw === '1') {
        if (!loaded.imageBytes || loaded.preview.type !== 'file') return c.json({ error: 'Only bounded raster images can be served inline.' }, 409);
        return c.body(new Uint8Array(loaded.imageBytes).buffer, 200, {
          'content-type': rasterMime(loaded.preview.path)!, 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, no-store',
        });
      }
      return c.json(loaded.preview);
    })
    .get('/runs/:id/artifacts', paramZodValidator(artifactParamsSchema.omit({ artifactId: true })), async (c) => {
      const { store } = c.get('project');
      const id = c.req.valid('param').id;
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      return c.json({ artifacts: await listArtifacts(runArtifactDirectory(store, id), id) });
    })
    .get('/runs/:id/artifacts/:artifactId', paramZodValidator(artifactParamsSchema), async (c) => {
      const { store } = c.get('project');
      const { id, artifactId } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const entry = await readArtifact(runArtifactDirectory(store, id), id, artifactId);
      if (!entry) return c.json({ error: 'Published file is missing or unavailable.' }, 404);
      return c.json(artifactPreview(entry.metadata, entry.bytes));
    })
    .get('/runs/:id/artifacts/:artifactId/metadata', paramZodValidator(artifactParamsSchema), async (c) => {
      const { store } = c.get('project');
      const { id, artifactId } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const artifact = await readArtifactMetadata(runArtifactDirectory(store, id), id, artifactId);
      if (!artifact) return c.json({ error: 'Published file is missing or unavailable.' }, 404);
      return c.json({ artifact });
    })
    .get('/runs/:id/artifacts/:artifactId/download', paramZodValidator(artifactParamsSchema), async (c) => {
      const { store } = c.get('project');
      const { id, artifactId } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const entry = await readArtifact(runArtifactDirectory(store, id), id, artifactId);
      if (!entry) return c.json({ error: 'Published file is missing or unavailable.' }, 404);
      return c.body(new Uint8Array(entry.bytes).buffer, 200, {
        'content-type': 'application/octet-stream', 'x-content-type-options': 'nosniff',
        'content-disposition': `attachment; filename="${entry.metadata.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, no-store',
      });
    })
    .get('/runs/:id/artifacts/:artifactId/image', paramZodValidator(artifactParamsSchema), async (c) => {
      const { store } = c.get('project');
      const { id, artifactId } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const entry = await readArtifact(runArtifactDirectory(store, id), id, artifactId);
      if (!entry) return c.json({ error: 'Published file is missing or unavailable.' }, 404);
      const mime = rasterMime(entry.metadata.name);
      if (!mime) return c.json({ error: 'Only raster images can be served inline.' }, 409);
      return c.body(new Uint8Array(entry.bytes).buffer, 200, {
        'content-type': mime, 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, no-store',
      });
    })

    .get('/runs/:id/files', queryZodValidator(worktreeFilesQuerySchema), async (c) => {
      const query = c.req.valid('query');
      c.header('vary', 'Accept');
      const wantsRaw =
        query.raw !== undefined
          ? query.raw === '1'
          : negotiate(c.req.header('accept'), FILE_FORMATS) === 'image/*';
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'read', { directory: 'working-directory' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      const { directory: workingDirectory } = checkout;
      const result = await readWorktreePath(workingDirectory, query.path ?? '');
      if (result.kind === 'invalid' || result.kind === 'missing') {
        return c.json({ error: result.error }, 409);
      }
      if (result.kind === 'dir') {
        return c.json({
          type: 'dir' as const,
          path: result.path,
          entries: result.entries,
        });
      }
      if (wantsRaw) {
        const mime = imageMimeType(result.path);
        if (mime === null || result.tooLarge) {
          if (query.raw !== undefined) {
            const error =
              mime === null
                ? `raw serving is limited to images: ${result.path}`
                : `file too large to serve raw (${result.size} bytes): ${result.path}`;
            return c.json({ error }, 409);
          }
        } else {
          const bytes = await readFile(join(workingDirectory, result.path));
          return c.body(new Uint8Array(bytes).buffer as ArrayBuffer, 200, {
            'content-type': mime,
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          });
        }
      }
      return c.json(fileEntryJson(result));
    })

    .post('/runs/:id/git/commit', jsonZodValidator(gitCommitSchema), async (c) => {
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'mutate');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const parsed = { data: c.req.valid('json') };
      const result = await commitAll(checkout.directory, parsed.data.message, cockpitGitLogin(c.get('project'), checkout.directory));
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json({ committed: true, sha: result.sha });
    })

    .post('/runs/:id/git/push', async (c) => {
      const { root: repoRoot } = c.get('project');
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'mutate');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { run } = checkout;
      const result = await pushCurrentBranch(checkout.directory, cockpitGitLogin(c.get('project'), checkout.directory));
      if (!result.ok) return c.json({ error: result.error }, 409);
      const forge = await projectForge(repoRoot);
      if (forge) {
        const own = ownPullRequestNumbers(run, projectForgeWebRoot(forge));
        c.get('project').store.stagePrs.pushed(run.id, forge.remote, own);
        forge.client.branchPushed?.(own);
        prLifecycle()?.branchPushed(`${forge.remote.owner}/${forge.remote.repo}`, own);
        forgetPullRequestStatuses(forge, own);
      }
      return c.json({
        pushed: true,
        branch: result.branch,
        remote: result.remote,
        upstreamSet: result.upstreamSet,
      });
    })

    .post('/runs/:id/pr', async (c) => {
      const { root: repoRoot, store } = c.get('project');
      const id = c.req.param('id');
      const checkout = runCheckout(c.get('project'), id, 'publish');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { release } = checkout;
      try {
        // A reclaimed checkout comes back only for a login that can be used. createDraftPr checks the login in the task's checkout.
        const usable = checkout.run.worktreeReclaimedAt ? await cockpitGitLogin(c.get('project'))() : undefined;
        if (usable?.ok === false) return c.json({ error: usable.error }, 409);
        const prepared = await preparePublishCheckout(c.get('project'), id);
        if ('status' in prepared) return c.json(prepared.body, prepared.status);
        const { run } = prepared;
        const forge = await projectForge(repoRoot);
        const outcome = await createDraftPr({
          run, projectForge: forge, project: c.get('project'),
          note: message => store.eventLog.appendEvent(id, { type: 'note', message }),
        });
        if (!outcome.ok) {
          return c.json({ error: outcome.error, manual: `git merge ${run.branch}` }, 409);
        }
        // A new PR changes the branch's cached status, in a dry run too.
        const created = forge?.forge.parsePullRequestUrl(outcome.url)?.number;
        if (forge && created !== undefined) {
          forge.client.branchPushed?.([created]);
          prLifecycle()?.branchPushed(`${forge.remote.owner}/${forge.remote.repo}`, [created]);
          forgetPullRequestStatuses(forge, [created]);
        }
        store.move(id, 'draft-pr', { pullRequestUrl: outcome.url });
        store.eventLog.appendEvent(id, {
          type: 'note',
          message: `draft PR created: ${outcome.url}${outcome.dryRun ? ' (dry run — no real PR)' : ''}`,
        });
        return c.json({ url: outcome.url, dryRun: outcome.dryRun }, 201);
      } finally {
        release();
      }
    })

    .post('/runs/:id/remove-worktree', protectFallbackRun('worktree'), async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const checkout = admitOperatorRemoval(project, id, 'worktree');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { release } = checkout;
      try {
        const outcome = await removeOperatorWorkspace(project, id, home, { captureResult: true, recordSurvives: true });
        if (outcome.state !== 'complete') {
          return c.json({ error: outcome.error ?? 'the worktree directory could not be removed' }, 409);
        }
        return c.json({ removed: true as const });
      } finally { release(); }
    })

    .delete('/runs/:id', queryZodValidator(deleteRunQuerySchema), async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      const rawDiscard = c.req.valid('query').discardWork;
      const discardParam = rawDiscard === undefined ? undefined : rawDiscard === '1' || rawDiscard === 'true';
      const deleted = await deleteOperatorRun(project, id, discardParam ?? true, home, resolveCleanup(project));
      return deleted.status === 200 ? c.json(deleted.body, 200) : c.json(deleted.body, deleted.status);
    });
}
