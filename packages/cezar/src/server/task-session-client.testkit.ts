import { Hono } from 'hono';
import type { z } from 'zod';
import type {
  ConversationCancelRequest,
  ConversationInspectRequest,
  ConversationInspectResult,
  ConversationSendRequest,
  ConversationSendResult,
  DiscoveredTasks,
  DiscoveryRequest,
  InboxReceiptRequest,
  InboxReceiptResult,
  InboxReserveResult,
  PeerWaitRequest,
  RequestOutcome,
  RequestWaitRequest,
  WorkerAnswerRequest,
  WorkerCancelWaitRequest,
  WorkerDestroyResult,
  WorkerSpawnRequest,
  WorkerSpawnResult,
  WorkerSteerRequest,
  WorkerSummaryRequest,
  WorkerWaitRequest,
} from '@open-mercato/cezar-contract';
import { createRunInputSchema, type ApiRun } from '@open-mercato/cezar-contract/runs';
import {
  delegationCancelWaitResultSchema,
  delegationWaitResultSchema,
  workerCollectedResultSchema,
  workerWaitResultSchema,
} from '@open-mercato/cezar-contract/delegation';
import { usageLimitHoldOf } from '@open-mercato/cezar-contract/usage-limit-hold';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import type { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import { CoreSessionController, type SessionProject, type SessionRunManager } from '../core/session-controller.ts';
import type { Caller } from '../core/session-credentials.ts';
import { registeredSessionRoutes, sessionRoutesSealed, type SessionRouteEnv, type SessionRouteHost } from '../core/session-route-registry.ts';
import { registeredRunnerId } from '../core/runner-registry.ts';
import { authorizeTaskOperation, authorizeTaskSpawnReplay, authorizeTaskWait, denyTaskScope, requireWorkersAllowed } from '../core/task-actor-policy.ts';
import { registeredTaskSpawnWorkspaces, taskSpawnGatesSealed } from '../core/task-spawn-registry.ts';
import { coreWorkerWorkspacePort } from '../workspaces/core-workspace-port.testkit.ts';
import { discoveredRunners, type HostDiscovery } from '../discovery/choices.ts';
import { workerDestroyView, workerObservation } from '../runs/delegation-state.ts';
import { openWaits } from '../workflows/waits.ts';
import { WAIT_KINDS } from '../workflows/run/wait-kinds.ts';
import { familyRecordOf } from '../runs/task-rights.ts';
import type { FakeRunManager } from './fake-run-manager.testkit.ts';
import type { Home } from '../home/home.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { skillTaskSteps } from '../workflows/types.ts';
import { createProjectPluginState } from '../core/server-hook-registry.ts';
import { taskCleanups, type DestroyOptions, type TaskCleanupFactory, type TaskCleanupPort } from '../workspaces/task-cleanup.ts';
import type { ProjectContext } from './project-context.ts';
import { createSessionRunsRouter } from './session-runs-mount.ts';
import {
  acknowledgeTaskActorResult,
  cancelTaskActorRun,
  cancelTaskActorWait,
  destroyWorkerForOperator,
  getTaskActorDiff,
  getTaskActorRun,
  listTaskActorRuns,
  readTaskSummaryPage,
  sendTaskActorMessage,
} from './task-actor-runs.ts';
import { startSupervisedTask } from './task-actor-spawn.ts';

export interface RegisteredTaskProject {
  home: Home;
  id: string;
  root: string;
  store: RunStore;
  manager: RunManager | FakeRunManager;
}

const EMPTY_MODEL_CATALOG: Pick<RunnerModelCatalog, 'get'> = {
  get: async () => ({ runner: 'claude', status: 'unavailable' as const, source: 'cache' as const, stale: false, models: [], updatedAt: new Date(0).toISOString() }),
};

const EMPTY_PROVIDER_STATUS: Parameters<typeof createSessionRunsRouter>[0]['providerStatus'] = async () => ({
  providers: [],
  discoveredAt: new Date(0).toISOString(),
});

/** Start a `CoreSessionController` wired with `/runs*` routes and registered feature session routes. */
export async function startTaskSessionController(options: {
  home?: Home | undefined;
  cleanup?: TaskCleanupFactory | undefined;
  modelCatalog?: Pick<RunnerModelCatalog, 'get'> | undefined;
  providerStatus?: Parameters<typeof createSessionRunsRouter>[0]['providerStatus'] | undefined;
  conversationsAvailable?: boolean | undefined;
} = {}): Promise<CoreSessionController> {
  const home = options.home ?? testHome();
  const cleanup = options.cleanup ?? taskCleanups();
  return CoreSessionController.start({
    cleanup,
    buildTaskRoutes: createSessionRunsRouter({
      home,
      modelCatalog: options.modelCatalog ?? EMPTY_MODEL_CATALOG,
      providerStatus: options.providerStatus ?? EMPTY_PROVIDER_STATUS,
      workerCleanup: cleanup,
      conversationsAvailable: options.conversationsAvailable,
    }),
  });
}

function asProjectContext(entry: RegisteredTaskProject): ProjectContext {
  return {
    home: entry.home,
    id: entry.id,
    root: entry.root,
    dataDir: projectPaths(entry.root).write,
    store: entry.store,
    manager: entry.manager as unknown as RunManager,
    state: createProjectPluginState(),
  };
}

/**
 * In-process test client exercising the real core `/runs*` handlers and registered
 * `SessionRouteDefinition`s (e.g. `/api/v1/conversations/*`) without importing any bundled feature.
 */
export class TaskSessionClient {
  private readonly projects = new Map<string, {
    project: ProjectContext;
    sessionProject: SessionProject;
    cleanup?: TaskCleanupPort | undefined;
  }>();
  private readonly serialQueues = new Map<string, Promise<unknown>>();
  private readonly cleanupFactory?: TaskCleanupFactory | undefined;
  private discovery?: HostDiscovery | undefined;
  private conversationsApp?: Hono<SessionRouteEnv> | undefined;
  private readonly routeErrors = new WeakMap<Request, unknown>();

  constructor(cleanupFactory?: TaskCleanupFactory, discovery?: HostDiscovery) {
    this.cleanupFactory = cleanupFactory;
    this.discovery = discovery;
  }

  setDiscovery(discovery: HostDiscovery): void {
    this.discovery = discovery;
  }

  private serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.serialQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.serialQueues.set(key, next);
    next.finally(() => { if (this.serialQueues.get(key) === next) this.serialQueues.delete(key); }).catch(() => {});
    return next;
  }

  registerProject(entry: RegisteredTaskProject): () => void {
    const project = asProjectContext(entry);
    const sessionProject: SessionProject = {
      home: entry.home,
      id: entry.id,
      root: entry.root,
      dataDir: project.dataDir,
      store: entry.store,
      manager: entry.manager as unknown as SessionRunManager,
    };
    const record: { project: ProjectContext; sessionProject: SessionProject; cleanup?: TaskCleanupPort | undefined } = {
      project,
      sessionProject,
    };
    this.projects.get(entry.id)?.cleanup?.detach();
    entry.manager.setWorkerWorkspaces((taskSpawnGatesSealed() ? registeredTaskSpawnWorkspaces()?.port : undefined) ?? coreWorkerWorkspacePort);
    record.cleanup = this.cleanupFactory?.(
      { home: entry.home, id: entry.id, root: entry.root, store: entry.store, manager: entry.manager as unknown as RunManager },
      () => this.projects.get(entry.id) === record,
      (key, op) => this.serialized(key, op),
    );
    this.projects.set(entry.id, record);
    return () => {
      if (this.projects.get(entry.id) === record) {
        this.projects.delete(entry.id);
      }
      record.cleanup?.detach();
    };
  }

  armDestroyRetries(projectId: string): void {
    this.projects.get(projectId)?.cleanup?.armAfterRecovery();
  }

  /** Active project cleanup instances (for destroy-cadence/holder/recovery tests). */
  cleanups(): TaskCleanupPort[] {
    return [...this.projects.values()].flatMap(entry => (entry.cleanup ? [entry.cleanup] : []));
  }

  private projectFor(projectId: string) {
    const entry = this.projects.get(projectId);
    if (!entry) throw new DelegationPolicyError('denied_scope', 'Delegation request denied');
    return entry;
  }

  private ensureConversationsApp(): Hono<SessionRouteEnv> {
    if (this.conversationsApp) return this.conversationsApp;
    const def = sessionRoutesSealed()
      ? registeredSessionRoutes().find(route => route.prefix === '/api/v1/conversations')
      : undefined;
    if (!def) {
      throw new DelegationPolicyError('denied_scope', 'Conversations feature is not registered');
    }
    const host: SessionRouteHost = {
      projectFor: id => this.projects.get(id)?.sessionProject,
      serialized: (key, work) => {
        const previous = this.serialQueues.get(key) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(work);
        this.serialQueues.set(key, next);
        next.finally(() => { if (this.serialQueues.get(key) === next) this.serialQueues.delete(key); }).catch(() => {});
        return next;
      },
      discovery: () => this.discovery,
    };
    const router = def.createRoutes(host);
    const app = new Hono<SessionRouteEnv>();
    app.onError((error, c) => {
      this.routeErrors.set(c.req.raw, error);
      return c.json({ error: error.message }, 500);
    });
    app.use('*', async (c, next) => {
      const caller = (c.req.raw as Request & { __caller?: Caller }).__caller!;
      c.set('caller', caller);
      const entry = this.projects.get(caller.projectId);
      if (entry) c.set('sessionProject', entry.sessionProject);
      return next();
    });
    app.route('/', router);
    this.conversationsApp = app;
    return app;
  }

  private async postConversation<T>(caller: Caller, path: string, body: unknown): Promise<T> {
    const app = this.ensureConversationsApp();
    const request = new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    (request as Request & { __caller?: Caller }).__caller = caller;
    const response = await app.fetch(request);
    if (this.routeErrors.has(request)) {
      const err = this.routeErrors.get(request);
      this.routeErrors.delete(request);
      throw err;
    }
    return (await response.json()) as T;
  }

  async spawn(caller: Caller, req: WorkerSpawnRequest): Promise<WorkerSpawnResult> {
    const { project } = this.projectFor(caller.projectId);
    const workspace = req.workspace === 'isolated' ? 'owned' : req.workspace;
    const model = req.model?.trim() || undefined;
    const workflow = req.workflow?.trim() || undefined;
    const skill = req.skill?.trim() || undefined;
    const parsed = createRunInputSchema.parse({
      task: req.task,
      ...(workflow ? { workflow } : skill ? { steps: skillTaskSteps(skill) } : { workflow: 'quick-task' }),
      ...(req.backend ? { runner: req.backend } : {}),
      ...(model ? { model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(workspace ? { workspace } : {}),
      ...(req.baseline ? { baseline: req.baseline } : {}),
      ...(req.context ? { context: req.context } : {}),
      clientRequestId: req.requestId,
    });
    const { run } = await startSupervisedTask(project, caller, parsed, this.discovery);
    return {
      workerId: run.id,
      baselineSha: run.delegation?.role === 'worker' ? run.delegation.workspace.baselineSha : (run.baseBranch ?? ''),
    };
  }

  async list(caller: Caller, _filter: Record<string, unknown> = {}) {
    const { project } = this.projectFor(caller.projectId);
    const runs = listTaskActorRuns(project, caller, run => run as unknown as ApiRun);
    return {
      workers: runs.filter(run => run.delegation?.role === 'worker').map(run => {
        const record = project.store.getRun(run.id)!;
        const obs = workerObservation(record, project.store.taskExecutions.readTaskExecution(run.id));
        const hold = usageLimitHoldOf(record);
        return {
          workerId: run.id,
          status: run.status,
          revision: record.delegation?.role === 'worker' ? (record.delegation.executionRevision ?? 0) : 0,
          settled: obs.settled,
          destroyed: run.delegation?.role === 'worker' && run.delegation.destroy?.phase === 'complete',
          ...(hold ? { hold } : {}),
          ...(run.delegation?.role === 'worker' && run.delegation.supervisorRunId ? { supervisorRunId: run.delegation.supervisorRunId } : {}),
          ...(run.delegation?.role === 'worker' ? { workspace: run.delegation.workspace } : {}),
          ...(run.delegation?.role === 'worker' && run.delegation.destroy ? { destroy: run.delegation.destroy } : {}),
        };
      }),
    };
  }

  async inspect(caller: Caller, { workerId }: { workerId: string }) {
    const { project } = this.projectFor(caller.projectId);
    const run = getTaskActorRun(project, caller, workerId, r => r as unknown as ApiRun);
    const record = project.store.getRun(workerId)!;
    const obs = workerObservation(record, project.store.taskExecutions.readTaskExecution(workerId));
    const hold = usageLimitHoldOf(record);
    const openCompletion = openWaits(record).find(entry => entry.via === 'completion');
    const completionWait = openCompletion ? {
      id: openCompletion.id,
      kind: openCompletion.kind,
      workerIds: WAIT_KINDS.task?.is(openCompletion) ? openCompletion.ids : [],
      requestIds: WAIT_KINDS.request?.is(openCompletion) ? openCompletion.requestIds : [],
    } : undefined;
    const d = record.delegation?.role === 'worker' ? record.delegation : undefined;
    const destroy = workerDestroyView(record);
    const inputs = d?.context?.inputs ?? [];
    return {
      workerId: run.id,
      ...run,
      ...(record.runner ? { backend: record.runner } : {}),
      ...(d ? { parentRunId: d.parentRunId, workspace: d.workspace } : {}),
      revision: d?.executionRevision ?? 0,
      settled: obs.settled,
      ...(destroy ? { destroy } : {}),
      ...(inputs.length ? { inputs } : {}),
      ...(hold ? { hold } : {}),
      ...(completionWait ? { completionWait } : {}),
    };
  }

  async collect(caller: Caller, { workerId }: { workerId: string }) {
    const { project } = this.projectFor(caller.projectId);
    const ack = await acknowledgeTaskActorResult(project, caller, workerId);
    const actorRun = project.store.getRun(caller.runId);
    const family = familyRecordOf(actorRun, id => project.store.getRun(id));
    const stored = family ? project.store.workerResults.readWorkerResult(family.id, workerId) : undefined;
    if (stored) return stored;
    return workerCollectedResultSchema.parse({
      ...ack.result,
      workerId: ack.taskId,
      parentRunId: family?.id ?? caller.runId,
      ...(ack.result.runner ? { backend: ack.result.runner } : {}),
    });
  }

  async summary(caller: Caller, { workerId }: { workerId: string }, req: WorkerSummaryRequest = {}) {
    const { project } = this.projectFor(caller.projectId);
    const result = await readTaskSummaryPage(project, workerId, { offset: req.offset ?? 1, limit: req.limit ?? 500 }, caller);
    if (result.status !== 200) throw new DelegationPolicyError('incompatible_state', result.body.error);
    return result.body;
  }

  async diff(caller: Caller, { workerId }: { workerId: string }) {
    const { project } = this.projectFor(caller.projectId);
    const diff = await getTaskActorDiff(project, caller, workerId);
    return { workerId, diff };
  }

  async steer(caller: Caller, { workerId }: { workerId: string }, req: WorkerSteerRequest) {
    const { project } = this.projectFor(caller.projectId);
    const result = sendTaskActorMessage(project, caller, workerId, { text: req.text });
    if (result.status !== 200) throw new DelegationPolicyError('incompatible_state', result.body.error);
    return { workerId, state: 'delivered' in result.body ? 'delivered' as const : 'queued' as const };
  }

  async answer(caller: Caller, { workerId }: { workerId: string }, req: WorkerAnswerRequest & { id?: string }) {
    const { project } = this.projectFor(caller.projectId);
    const result = sendTaskActorMessage(project, caller, workerId, {
      text: req.text,
      askSeq: req.askSeq,
      ...(req.id === undefined ? {} : { answerInputId: req.id }),
    });
    if (result.status !== 200) throw new DelegationPolicyError(result.body.code, result.body.error);
    return { workerId, askSeq: req.askSeq, state: 'delivered' in result.body ? 'delivered' as const : 'deferred' as const };
  }

  async stop(caller: Caller, { workerId }: { workerId: string }) {
    const { project } = this.projectFor(caller.projectId);
    const { state } = cancelTaskActorRun(project, caller, workerId);
    return { workerId, state };
  }

  async destroy(caller: Caller, { workerId }: { workerId: string }, options: DestroyOptions = {}): Promise<WorkerDestroyResult> {
    const { project, cleanup } = this.projectFor(caller.projectId);
    const actorRun = project.store.getRun(caller.runId);
    const target = project.store.getRun(workerId);
    authorizeTaskOperation(caller, actorRun, target, project.id, 'destroy');
    const refusal = project.store.claims.writeRefusal(workerId);
    if (refusal) throw new DelegationPolicyError('incompatible_state', refusal);
    if (!cleanup) throw new DelegationPolicyError('unavailable_transport', 'Worker cleanup is unavailable');
    return cleanup.request(
      workerId,
      () => {
        const currentActor = project.store.getRun(caller.runId);
        const currentTarget = project.store.getRun(workerId);
        authorizeTaskOperation(caller, currentActor, currentTarget, project.id, 'destroy');
        return currentTarget!;
      },
      options,
    );
  }

  async destroyForHuman(projectId: string, workerId: string, options: DestroyOptions = {}): Promise<WorkerDestroyResult> {
    const { project, cleanup } = this.projectFor(projectId);
    return (await destroyWorkerForOperator(project, workerId, options, cleanup)).body;
  }

  async wait(caller: Caller, req: WorkerWaitRequest) {
    const { project } = this.projectFor(caller.projectId);
    const sender = project.store.getRun(caller.runId);
    authorizeTaskWait(caller, sender, project.id, req.workerIds, ['settled'], id => project.store.getRun(id), { expectedRelation: 'supervised' });
    for (const id of req.workerIds) {
      if (!project.store.claims.writeRefusal(id)) project.manager.settleOrphanedWorkerExecution(id);
    }
    return workerWaitResultSchema.parse({
      wait: project.manager.registerWorkerWait(caller.runId, req),
      instruction: 'Wait registered; end your turn now.',
    });
  }

  async cancelWait(caller: Caller, req: WorkerCancelWaitRequest): Promise<z.output<typeof delegationCancelWaitResultSchema>> {
    if (sessionRoutesSealed() && registeredSessionRoutes().some(route => route.prefix === '/api/v1/conversations')) {
      return this.postConversation<z.output<typeof delegationCancelWaitResultSchema>>(caller, '/cancel-wait', req);
    }
    const { project } = this.projectFor(caller.projectId);
    return delegationCancelWaitResultSchema.parse(cancelTaskActorWait(project, caller, req.waitId));
  }

  async discover(caller: Caller, req: DiscoveryRequest) {
    if (req.kind === 'tasks') {
      return this.discoverTasks(caller, {
        ...(req.all === undefined ? {} : { all: req.all }),
        ...(req.offset === undefined ? {} : { offset: req.offset }),
      });
    }
    const { project } = this.projectFor(caller.projectId);
    const actorRun = project.store.getRun(caller.runId);
    authorizeTaskSpawnReplay(caller, actorRun, project.id);
    const family = familyRecordOf(actorRun, id => project.store.getRun(id));
    if (!family) denyTaskScope();
    requireWorkersAllowed(family);
    const discovery: HostDiscovery = this.discovery ?? { models: EMPTY_MODEL_CATALOG, providers: EMPTY_PROVIDER_STATUS };
    if (req.kind === 'models') return discovery.models.get(registeredRunnerId(req.runner));
    return discoveredRunners(await discovery.providers());
  }

  send(caller: Caller, req: ConversationSendRequest): Promise<ConversationSendResult> {
    const path = req.kind === 'follow-up' ? '/follow-up' : req.kind === 'reply' ? '/reply' : '/send';
    return this.postConversation(caller, path, req);
  }

  followUp(caller: Caller, req: ConversationSendRequest): Promise<ConversationSendResult> {
    return this.postConversation(caller, '/follow-up', req);
  }

  reply(caller: Caller, req: ConversationSendRequest): Promise<ConversationSendResult> {
    return this.postConversation(caller, '/reply', req);
  }

  conversation(caller: Caller, req: ConversationInspectRequest): Promise<ConversationInspectResult> {
    return this.postConversation(caller, '/conversation', req);
  }

  inbox(caller: Caller): Promise<InboxReserveResult> {
    return this.postConversation(caller, '/inbox', {});
  }

  ackInbox(caller: Caller, req: InboxReceiptRequest): Promise<InboxReceiptResult> {
    return this.postConversation(caller, '/inbox/ack', req);
  }

  releaseInbox(caller: Caller, req: InboxReceiptRequest): Promise<InboxReceiptResult> {
    return this.postConversation(caller, '/inbox/release', req);
  }

  cancelRequest(caller: Caller, req: ConversationCancelRequest): Promise<RequestOutcome> {
    return this.postConversation(caller, '/cancel-request', req);
  }

  waitRequests(caller: Caller, req: RequestWaitRequest): Promise<z.output<typeof delegationWaitResultSchema>> {
    return this.postConversation<z.output<typeof delegationWaitResultSchema>>(caller, '/wait', req);
  }

  waitPeers(caller: Caller, req: PeerWaitRequest): Promise<z.output<typeof delegationWaitResultSchema>> {
    return this.postConversation<z.output<typeof delegationWaitResultSchema>>(caller, '/wait', req);
  }

  discoverTasks(caller: Caller, options: { all?: boolean; offset?: number } = {}): Promise<DiscoveredTasks> {
    return this.postConversation(caller, '/tasks', { kind: 'tasks', ...options });
  }
}
