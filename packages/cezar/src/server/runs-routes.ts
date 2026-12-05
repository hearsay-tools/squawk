import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { ArchivedRunsResponse, TaskRemoveResult } from '@open-mercato/cezar-contract';
import { providerForActiveRun } from '@open-mercato/cezar-contract/active-provider';
import { artifactParamsSchema, fileLinkQuerySchema } from '@open-mercato/cezar-contract/artifacts';
import { runRelationshipsSchema, workerDestroyRequestSchema, workerEmptyRequestSchema } from '@open-mercato/cezar-contract/delegation';
import { runHistoryQuerySchema, runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { imageMimeType } from '@open-mercato/cezar-contract/image-path';
import { permissionDecisionSchema } from '@open-mercato/cezar-contract/permissions';
import { fileTextQuerySchema, worktreeFilesQuerySchema } from '@open-mercato/cezar-contract/query-requests';
import { runCommitShaParamsSchema } from '@open-mercato/cezar-contract/repo';
import { gitCommitSchema } from '@open-mercato/cezar-contract/repo-requests';
import { ARCHIVED_RUNS_PAGE_DEFAULT } from '@open-mercato/cezar-contract/run-limits';
import { latestSession } from '@open-mercato/cezar-contract/run-predicates';
import { archiveSchema, continueSchema, openInSchema, queuedMessagePatchSchema } from '@open-mercato/cezar-contract/run-requests';
import { removedRunnerMessage } from '@open-mercato/cezar-contract/runner';
import {
  archiveFinishedRequestSchema,
  archivedRunsQuerySchema,
  attachmentFileParamSchema,
  createRunInputSchema,
  deleteRunQuerySchema,
  markAllReadRequestSchema,
  messageInputSchema as messageSchema,
  notifyRunInputSchema,
  patchRunInputSchema as patchRunSchema,
  pinRunInputSchema,
  runSummariesQuerySchema,
} from '@open-mercato/cezar-contract/runs';
import {
  TASK_RESULT_DIFF_DEFAULT_MAX_CHARS,
  taskResultParamsSchema,
  taskResultQuerySchema,
  taskResultSchema,
  taskSummaryQuerySchema,
} from '@open-mercato/cezar-contract/task-result';
import { TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS, taskWaitHttpRequestSchema } from '@open-mercato/cezar-contract/task-wait';
import { artifactPreview, loadFileLink, rasterMime } from './file-link.ts';
import { listArtifacts, readArtifact, readArtifactMetadata } from '../task-files/artifact-kind.ts';
import { loadConfig } from '../config.ts';
import type { ContentBlock } from '../core/agent-runner.ts';
import { resumeCommand } from '../core/runner-cli.ts';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import { registeredRunnerId, resolveRunnerId, runnerDefinition } from '../core/runner-registry.ts';
import type { DelegationController } from '../delegation/provision.ts';
import type { CoreSessionController } from '../core/session-controller.ts';
import { isTaskActor, isTaskActorRouteAllowed } from '../core/task-actor-policy.ts';
import type { TaskCleanupFactory } from '../workspaces/task-cleanup.ts';
import { worktreeDiff } from '../git-worktree.ts';
import { readHandoff, renderHandoffRecords } from '../handoff.ts';
import type { Home } from '../home/home.ts';
import type { PreviewHost } from '../preview/host.ts';
import { fallbackProjectWriteError } from '../project-paths.ts';
import { deriveRunContextEvents, HistoryCursorError, readRunHistoryPage } from '../runs/event-history.ts';
import { ownPullRequestNumbers } from '../runs/pull-requests.ts';
import { ARCHIVED_WINDOW } from '../runs/run-index.ts';
import { readPublicTaskResult } from '../runs/task-result-builder.ts';
import { deletePlainWorkspaceReceipts } from '../workspaces/workspace.ts';
import { resolveAttachmentPathAsync } from '../workflows/attachment-path.ts';
import { toPastedContent, type PastedContent } from '../workflows/pasted-content.ts';
import { pendingHumanAskSeq } from '../workflows/run/pending-ask-facts.ts';
import { supervisorIdOf } from '../runs/task-rights.ts';
import { DEFAULT_AGENT_ACCOUNT_ID } from '../workspace/agent-accounts.ts';
import { FILE_FORMATS, negotiate } from './accept-negotiation.ts';
import { createDraftPr } from './draft-pr.ts';
import { forgetPullRequestStatuses } from './forge-pr-states.ts';
import { projectForgeWebRoot, resolveProjectForge, type ProjectForgeResolver } from './project-forge.ts';
import { collectChanges, collectCommitChanges, collectRunCommits, commitAll, fileEntryJson, fileReadAnswer, pushCurrentBranch, readCommitFile, readWorktreePath } from './git-changes.ts';
import { agentCliRunner } from './open-in-app.ts';
import { freshCliHandoff, openRunApp, openRunCli, openRunDefaultApp } from './open-in-targets.ts';
import type { ProjectContext } from './project-context.ts';
import { protectFallbackRun, runArtifactDirectory } from './project-run-files.ts';
import { preparePublishCheckout, runCheckout } from './run-checkout.ts';
import { runRelationships } from './run-relationships.ts';
import type {
  ProjectApiEnv,
  ProviderStatusBundle,
  ResolvedServerDeps,
  ResolveWorkspaceProfileFn,
  ServerCapabilitiesFn,
} from './server-types.ts';
import {
  agentProfileRefusal,
  clientRequestOf,
  launchRun,
  modelLockRefusal,
  normalizeOperatorStartOptions,
  notifyRefusal,
  providerGateRefusal,
  replayedRun,
  resolveStartWorkflow,
  startRunInput,
} from './start-run-options.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';
import { holdTaskWait } from './task-wait.ts';
import { startSupervisedTask } from './task-actor-spawn.ts';
import {
  acknowledgeTaskActorResult,
  cancelTaskActorRun,
  continueTaskActorRun,
  destroyWorkerForOperator,
  getTaskActorDiff,
  getTaskActorHistoryContext,
  getTaskActorResult,
  getTaskActorRun,
  listTaskActorRuns,
  listTaskActorSummaries,
  readTaskSummaryPage,
  removeTaskActorRun,
  sendTaskActorMessage,
  waitTaskActorRuns,
} from './task-actor-runs.ts';
import {
  admitOperatorRemoval,
  checkOperatorContinueGates,
  checkOperatorQueuedMessageBounds,
  createCleanupResolver,
  FILE_TYPES,
  foldedLength,
  handoffEnv,
  handoffFallbackCommand,
  IMAGE_TYPES,
  MAX_FOLDED_TASK_CHARS,
  MAX_QUEUED_ATTACHMENTS,
  openHandoffCheckout,
  removeOperatorWorkspace,
  requireRunControl,
  skipFallbackAdoptForTask,
  taskFailure,
  UNREADABLE_RUN_ERROR,
  withLiveUsage,
  withUsage,
} from './runs-routes-helpers.ts';
import type { WorkspaceProjects } from './workspace-projects.ts';

export { withLiveUsage } from './runs-routes-helpers.ts';

export interface RunsRouteDeps {
  home: Home;
  /** A project's forge; defaults to the forge registry. */
  projectForge?: ProjectForgeResolver | undefined;
  delegation?: DelegationController | undefined;
  sessionController?: CoreSessionController | undefined;
  workerCleanup?: TaskCleanupFactory | undefined;
  conversationsAvailable?: boolean | undefined;
  previewHost?: PreviewHost | undefined;
  capabilities: ServerCapabilitiesFn;
  modelCatalog: Pick<RunnerModelCatalog, 'get'>;
  providerStatus: ProviderStatusBundle['providerStatus'];
  providerActionError: ProviderStatusBundle['providerActionError'];
  resolveWorkspaceProfile: ResolveWorkspaceProfileFn;
  projectRegistryEntry: WorkspaceProjects['registryEntry'];
  openTerminal: ResolvedServerDeps['openTerminal'];
  openFile: ResolvedServerDeps['openFile'];
  openApp: ResolvedServerDeps['openApp'];
  /** Plugin-supplied id → display label map merged into archived-run search matching. */
  runSearchLabels: (project: ProjectContext) => ReadonlyMap<string, string>;
}

export function createRunsRoutes(deps: RunsRouteDeps) {
  const {
    home,
    projectForge = resolveProjectForge,
    previewHost,
    capabilities,
    modelCatalog,
    providerStatus,
    providerActionError,
    resolveWorkspaceProfile,
    projectRegistryEntry,
    openTerminal,
    openFile,
    openApp,
    runSearchLabels,
  } = deps;

  deps.delegation?.service?.setDiscovery?.({ models: modelCatalog, providers: providerStatus });
  const resolveCleanup = createCleanupResolver(deps.sessionController, deps.workerCleanup);

  return new Hono<ProjectApiEnv>()
    .use('*', async (c, next) => {
      if (isTaskActor(c.get('actor')) && !isTaskActorRouteAllowed(c.req.method, c.req.path)) {
        return c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403);
      }
      return next();
    })
    .post('/runs/wait', jsonZodValidator(taskWaitHttpRequestSchema), async (c) => {
      const project = c.get('project');
      const body = c.req.valid('json');
      if (isTaskActor(c.get('actor'))) {
        try {
          let raw: Record<string, unknown> = {};
          try { raw = JSON.parse(await c.req.text()) as Record<string, unknown>; } catch { /* validated already */ }
          const explicitFor = Object.prototype.hasOwnProperty.call(raw, 'for');
          const timeoutSeconds = Object.prototype.hasOwnProperty.call(raw, 'timeoutSeconds') ? body.timeoutSeconds : 600;
          const result = await waitTaskActorRuns(
            project,
            c.get('caller')!,
            { ...body, timeoutSeconds },
            explicitFor,
            c.req.raw.signal,
            deps.conversationsAvailable ?? true,
          );
          return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 503);
        } catch (error) { return taskFailure(c, error); }
      }
      if (body.for.includes('message')) {
        return c.json({ error: 'for: Invalid option: expected one of "attention"|"settled"' }, 400);
      }
      if (body.timeoutSeconds > TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS) {
        return c.json({ error: `timeoutSeconds: Too big: expected number to be <=${TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS}` }, 400);
      }
      const result = await holdTaskWait(project.store, (id) => project.manager.isActive(id), body, c.req.raw.signal);
      return result.ok ? c.json(result.response, 200) : c.json({ error: result.error }, 503);
    })
    .use('/runs/:id', skipFallbackAdoptForTask, requireRunControl)
    .use('/runs/:id/*', skipFallbackAdoptForTask, requireRunControl)
    .get('/runs', (c) => {
      const project = c.get('project');
      if (isTaskActor(c.get('actor'))) {
        try { return c.json(listTaskActorRuns(project, c.get('caller')!, run => withUsage(run))); }
        catch (error) { return taskFailure(c, error); }
      }
      return c.json(project.store.queries.listAllRunsForLegacyRoute().map(run => withUsage(run)));
    })
    .get('/run-summaries', queryZodValidator(runSummariesQuerySchema), (c) => {
      const project = c.get('project');
      if (isTaskActor(c.get('actor'))) {
        try { return c.json(listTaskActorSummaries(project, c.get('caller')!, withLiveUsage)); }
        catch (error) { return taskFailure(c, error); }
      }
      const archivedWindow = c.req.valid('query').archived === 'recent' ? ARCHIVED_WINDOW : undefined;
      return c.json(project.store.queries.listRunSummaries({ archivedWindow }).runs.map(withLiveUsage));
    })
    .get('/run-summaries/archived', queryZodValidator(archivedRunsQuerySchema), (c) => {
      const { before, limit, q } = c.req.valid('query');
      const project = c.get('project');
      const automationNames = runSearchLabels(project);
      const page = project.store.queries.listArchivedRuns({
        limit: limit ?? ARCHIVED_RUNS_PAGE_DEFAULT,
        automationNames,
        ...(before !== undefined ? { before } : {}),
        ...(q !== undefined ? { q } : {}),
      });
      if ('error' in page) return c.json({ error: page.error }, 400);
      const body: ArchivedRunsResponse = { ...page, runs: page.runs.map(withLiveUsage) };
      return c.json(body);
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
        const result = await destroyWorkerForOperator(project, c.req.valid('param').id, c.req.valid('json'), resolveCleanup(c, project));
        return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, 409);
      } catch (error) { return taskFailure(c, error); }
    })
    .post('/runs/archive-finished', jsonZodValidator(archiveFinishedRequestSchema, { absent: {}, malformed: null }), (c) =>
      c.json(c.get('project').store.archive.archiveFinished(c.req.valid('json').scope, c.req.valid('json').automation)))
    .post('/runs/read-all', jsonZodValidator(markAllReadRequestSchema, { absent: {}, malformed: null }), (c) =>
      c.json({ read: c.get('project').store.readFlags.markAllRead(c.req.valid('json').automation) }))
    .post('/runs/:id/archive', jsonZodValidator(archiveSchema, { absent: ({}) }), async (c) => {
      const { store } = c.get('project');
      const id = c.req.param('id');
      const parsed = { data: c.req.valid('json') };
      const run = store.archive.setArchived(id, parsed.data.archived !== false);
      return run ? c.json(run) : c.json({ error: 'not found' }, 404);
    })
    .post('/runs/:id/pin', paramZodValidator(runIdParamSchema), jsonZodValidator(pinRunInputSchema, { absent: {}, malformed: null }), (c) => {
      const { store } = c.get('project');
      const run = store.readFlags.setPinned(c.req.valid('param').id, c.req.valid('json').pinned !== false);
      return run ? c.json(run) : c.json({ error: 'not found' }, 404);
    })
    .post('/runs/:id/notify', paramZodValidator(runIdParamSchema), jsonZodValidator(notifyRunInputSchema), async (c) => {
      const project = c.get('project');
      const { id } = c.req.valid('param');
      const { notify, message } = c.req.valid('json');
      if (!project.store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const refusal = await notifyRefusal(notify, project.id, projectRegistryEntry, capabilities);
      if (refusal) return c.json({ error: refusal.error }, refusal.status);
      const run = project.store.updateRun(id, { notify: notify ? true : undefined });
      if (!run) return c.json({ error: 'not found' }, 404);
      project.store.eventLog.appendEvent(id, {
        type: 'handoff',
        notify,
        ...(message === undefined ? {} : { message }),
      });
      return c.json(run);
    })
    .delete('/runs/:id/auto-resume', (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      manager.cancelAutoResume(id);
      return c.json({ cancelled: true as const });
    })
    .post('/runs/:id/read', (c) => {
      const run = c.get('project').store.readFlags.setRead(c.req.param('id'));
      return run ? c.json(run) : c.json({ error: 'not found' }, 404);
    })
    .post('/runs/:id/unread', (c) => {
      const run = c.get('project').store.readFlags.setUnread(c.req.param('id'));
      return run ? c.json(run) : c.json({ error: 'not found' }, 404);
    })

    .post('/runs', jsonZodValidator(createRunInputSchema, { runners: { ids: ['runner', 'steps.*.runner'] } }), async (c) => {
      const project = c.get('project');
      const parsedBody = c.req.valid('json');
      if (isTaskActor(c.get('actor'))) {
        try {
          const started = await startSupervisedTask(project, c.get('caller')!, parsedBody, { models: modelCatalog, providers: providerStatus }, await c.req.text());
          return started.status === 200 ? c.json(started.run, 200) : c.json(started.run, 201);
        } catch (error) { return taskFailure(c, error); }
      }
      const normalized = normalizeOperatorStartOptions(parsedBody);
      if ('error' in normalized) return c.json({ error: normalized.error }, normalized.status);
      const body = normalized.body;
      const { id: projectId, root: repoRoot, manager, store } = project;
      const clientRequest = clientRequestOf(body);
      if (clientRequest) {
        const replay = replayedRun(store.queries, clientRequest);
        if (replay && 'error' in replay) return c.json({ error: replay.error }, replay.status);
        if (replay) return c.json(replay.run, 200 as const);
      }
      const locked = modelLockRefusal(repoRoot, body, home);
      if (locked) return c.json({ error: locked.error }, locked.status);
      const resolved = await resolveStartWorkflow(repoRoot, body);
      if ('error' in resolved) return c.json({ error: resolved.error }, resolved.status);
      const { workflow } = resolved;
      const runner = body.runner === undefined ? (await loadConfig(repoRoot, home)).defaultRunner : registeredRunnerId(body.runner);
      const blocked = await providerGateRefusal(providerActionError, workflow, runner, { repoRoot, picks: { [runner]: body.agentProfile } });
      if (blocked) return c.json({ error: blocked.error }, blocked.status);
      const badProfile = await agentProfileRefusal(resolveWorkspaceProfile, runner, body.agentProfile);
      if (badProfile) return c.json({ error: badProfile.error }, badProfile.status);
      const noWebhook = await notifyRefusal(body.notify, projectId, projectRegistryEntry, capabilities);
      if (noWebhook) return c.json({ error: noWebhook.error }, noWebhook.status);
      const started = launchRun(manager, workflow, startRunInput(body), clientRequest);
      if ('error' in started) return c.json({ error: started.error }, started.status);
      return c.json(started.run, started.status);
    })

    .get('/runs/:id', (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      if (isTaskActor(c.get('actor'))) {
        try { return c.json(getTaskActorRun(project, c.get('caller')!, id, withUsage)); }
        catch (error) { return taskFailure(c, error); }
      }
      const { store, manager } = project;
      const run = store.getRun(id);
      if (run) return c.json(withUsage(run, manager.finishBlockedReason(run.id) ?? null));
      return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
    })

    .get(
      '/runs/:id/history',
      paramZodValidator(runIdParamSchema),
      queryZodValidator(runHistoryQuerySchema),
      async (c) => {
        const { store } = c.get('project');
        const { id } = c.req.valid('param');
        if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
        try {
          return c.json(
            await readRunHistoryPage(store.claims.sourceDataDir(id), id, c.req.valid('query').cursor),
          );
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
        const project = c.get('project');
        const { id } = c.req.valid('param');
        if (isTaskActor(c.get('actor'))) {
          try { return c.json(await getTaskActorHistoryContext(project, c.get('caller')!, id)); }
          catch (error) { return taskFailure(c, error); }
        }
        const { store } = project;
        if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
        return c.json(await deriveRunContextEvents(store.claims.sourceDataDir(id), id));
      },
    )

    .patch('/runs/:id', jsonZodValidator(patchRunSchema), async (c) => {
      const { store, manager } = c.get('project');
      const id = c.req.param('id');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      const parsed = { data: c.req.valid('json') };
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
      return c.json(store.getRun(id));
    })

    .post('/runs/:id/cancel', (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      if (isTaskActor(c.get('actor'))) {
        try { return c.json(cancelTaskActorRun(project, c.get('caller')!, id)); }
        catch (error) { return taskFailure(c, error); }
      }
      const { store, manager } = project;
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
      if (isTaskActor(c.get('actor'))) {
        try {
          const sent = sendTaskActorMessage(project, c.get('caller')!, id, parsed.data);
          return sent.status === 200 ? c.json(sent.body, 200) : c.json(sent.body, 409);
        } catch (error) { return taskFailure(c, error); }
      }
      const { store, manager } = project;
      const run = store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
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
      if (isTaskActor(c.get('actor'))) {
        try { return c.json(continueTaskActorRun(project, c.get('caller')!, id, body, home)); }
        catch (error) { return taskFailure(c, error); }
      }
      const { store, manager } = project;
      const run = store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const gate = await checkOperatorContinueGates(project, run, body, home, providerActionError);
      if ('status' in gate) return c.json(gate.body, gate.status);
      const result = manager.continueRun(id, {
        text: body.text,
        images: body.images?.map(toPastedContent),
        runner: gate.untouched || body.runner !== undefined ? gate.target : undefined,
        ...(gate.untouched ? { originalRunner: gate.original } : {}),
        model: body.model,
        effort: body.effort,
      });
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json({ continued: true });
    })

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

    .get('/runs/:id/handoff', (c) => {
      const { store } = c.get('project');
      const run = store.getRun(c.req.param('id'));
      if (!run) return c.json({ error: 'not found' }, 404);
      return c.text(renderHandoffRecords(readHandoff(store.claims.sourceDataDir(run.id), run.id), run.handoffRecords), 200, {
        'content-type': 'text/markdown; charset=utf-8',
      });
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
        const query = c.req.valid('query');
        if (isTaskActor(c.get('actor'))) {
          try { return c.json(await getTaskActorResult(project, c.get('caller')!, id, query)); }
          catch (error) { return taskFailure(c, error); }
        }
        const { root: repoRoot, store, manager } = project;
        const run = store.getRun(id);
        if (!run) {
          return store.isUnreadable(id)
            ? c.json({ error: UNREADABLE_RUN_ERROR }, 409)
            : c.json({ error: 'not found' }, 404);
        }
        const includeDiff = query.includeDiff === '1';
        const result = await readPublicTaskResult(repoRoot, store, run, {
          isActive: manager.isActive(id) || store.claims.runOwnership(id) === 'foreign',
          includeDiff,
          ...(includeDiff ? { maxChars: query.maxChars ?? TASK_RESULT_DIFF_DEFAULT_MAX_CHARS } : {}),
        });
        return c.json(taskResultSchema.parse(result));
      },
    )

    .post('/runs/:id/result/acknowledge', paramZodValidator(taskResultParamsSchema), async (c) => {
      if (!isTaskActor(c.get('actor'))) {
        return c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403);
      }
      try {
        return c.json(await acknowledgeTaskActorResult(c.get('project'), c.get('caller')!, c.req.valid('param').id), 200);
      } catch (error) { return taskFailure(c, error); }
    })

    .get(
      '/runs/:id/summary',
      paramZodValidator(taskResultParamsSchema),
      queryZodValidator(taskSummaryQuerySchema),
      async (c) => {
        const project = c.get('project');
        const { id } = c.req.valid('param');
        const query = c.req.valid('query');
        try {
          const result = await readTaskSummaryPage(project, id, query, isTaskActor(c.get('actor')) ? c.get('caller') : undefined);
          return result.status === 200 ? c.json(result.body, 200) : c.json(result.body, result.status);
        } catch (error) { return taskFailure(c, error); }
      },
    )

    .get('/runs/:id/diff', async (c) => {
      const project = c.get('project');
      const id = c.req.param('id');
      if (isTaskActor(c.get('actor'))) {
        try { return c.text(await getTaskActorDiff(project, c.get('caller')!, id)); }
        catch (error) { return taskFailure(c, error); }
      }
      const checkout = runCheckout(project, id, 'read', { directory: 'existing-worktree' });
      if ('body' in checkout) return c.json(checkout.body, checkout.status);
      if (!checkout.directory) return c.text('(no worktree — this task ran directly in the repo working tree)');
      const result = await worktreeDiff(checkout.directory, checkout.run.baseBranch ?? 'HEAD', undefined, checkout.beforeLiveIndex);
      if (typeof result !== 'string') return c.json({ error: result.error }, 409);
      return c.text(result);
    })

    .get('/runs/:id/changes', async (c) => {
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'read', { directory: 'working-directory' });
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
      const result = await commitAll(checkout.directory, parsed.data.message);
      if (!result.ok) return c.json({ error: result.error }, 409);
      return c.json({ committed: true, sha: result.sha });
    })

    .post('/runs/:id/git/push', async (c) => {
      const { root: repoRoot } = c.get('project');
      const checkout = runCheckout(c.get('project'), c.req.param('id'), 'mutate');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { run } = checkout;
      const result = await pushCurrentBranch(checkout.directory);
      if (!result.ok) return c.json({ error: result.error }, 409);
      const forge = await projectForge(repoRoot);
      if (forge) {
        const own = ownPullRequestNumbers(run, projectForgeWebRoot(forge));
        forge.client.branchPushed?.(own);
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
        const prepared = await preparePublishCheckout(c.get('project'), id);
        if ('status' in prepared) return c.json(prepared.body, prepared.status);
        const { run } = prepared;
        const forge = await projectForge(repoRoot);
        const outcome = await createDraftPr({ run, handoffText: readHandoff(store.claims.sourceDataDir(id), id), projectForge: forge });
        if (!outcome.ok) {
          return c.json({ error: outcome.error, manual: `git merge ${run.branch}` }, 409);
        }
        // A new PR changes the branch's cached status, in a dry run too.
        const created = forge?.forge.parsePullRequestUrl(outcome.url)?.number;
        if (forge && created !== undefined) {
          forge.client.branchPushed?.([created]);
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
        const outcome = await removeOperatorWorkspace(project, id, home, previewHost, { captureResult: true, recordSurvives: true });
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
      if (isTaskActor(c.get('actor'))) {
        try {
          const removed = await removeTaskActorRun(project, c.get('caller')!, id, discardParam ?? false, resolveCleanup(c, project));
          return removed.status === 200 ? c.json(removed.body, 200) : c.json(removed.body, 409);
        } catch (error) { return taskFailure(c, error); }
      }
      const fallbackError = project.store.retention.fallbackDeleteError(id, 'record');
      if (fallbackError) return c.json({ error: fallbackError }, 409);
      const checkout = admitOperatorRemoval(project, id, 'record');
      if ('status' in checkout) return c.json(checkout.body, checkout.status);
      const { run, release } = checkout;
      try {
        let teardownWarning: string | undefined;
        let removedWorktree = false;
        if (run.delegation?.role !== 'worker') {
          const outcome = await removeOperatorWorkspace(project, id, home, previewHost, {
            captureResult: false, recordSurvives: false, skipRecordUpdate: true, discardWork: discardParam ?? true,
          });
          if (outcome.state !== 'complete') {
            return c.json({ error: outcome.error ?? 'worktree cleanup incomplete — retry deletion' }, 409);
          }
          teardownWarning = outcome.teardownWarning;
          removedWorktree = Boolean(run.worktreePath) || run.workspace?.kind === 'owned';
        }
        if (supervisorIdOf(run) !== undefined) project.manager.retirePendingQuestionNotice?.(id);
        if (!project.store.retention.deleteRun(id)) {
          return c.json({ error: 'history cleanup incomplete — retry deletion' }, 409);
        }
        await deletePlainWorkspaceReceipts(project.root, run);
        const body: TaskRemoveResult = {
          id,
          state: 'complete',
          removedWorktree,
          removedHistory: true,
          ...(teardownWarning ? { teardownWarning } : {}),
        };
        return c.json(body, 200);
      } finally { release(); }
    });
}
