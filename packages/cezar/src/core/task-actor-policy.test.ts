// real-clock: exercises real loopback HTTP fetch, git worktrees, and holdTaskWait timers
import '../features/workers/boot.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { ownedWorkspace } from '@open-mercato/cezar-contract/delegation';
import { runHistoryPageSchema } from '@open-mercato/cezar-contract/events';
import { changesPayloadSchema } from '@open-mercato/cezar-contract/repo';
import { taskRemoveResultSchema } from '@open-mercato/cezar-contract/run-requests';
import {
  taskResultAcknowledgeResponseSchema,
  taskResultSchema,
  taskSummaryPageSchema,
} from '@open-mercato/cezar-contract/task-result';
import { sealTestRunners } from './runner-registry.testkit.ts';
import { CoreSessionController } from './session-controller.ts';
import type { Caller } from './session-credentials.ts';
import {
  isTaskActor,
  isTaskActorRouteAllowed,
  OPERATOR_ACTOR,
  TASK_ACTOR_ALLOWED_ROUTES,
  taskActorFromCaller,
} from './task-actor-policy.ts';
import { FRESH_SESSION_NOTICE } from '../runs/delegation-state.ts';
import { workspaceKinds } from '../features/workers/workspace-kinds.ts';
import { scopeFixtureProcesses } from '../task-scope/process-scope.testkit.ts';
import { copyServiceRepository } from '../features/workers/service.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { openTestRunStore } from '../runs/run-store-open.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { resolveCapabilities } from '../server/capabilities.ts';
import { fakeRunManager, type FakeRunManager } from '../server/fake-run-manager.testkit.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { createRunsRoutes } from '../server/runs-routes.ts';
import { createApp } from '../server/server.ts';
import { createSessionRunsRouter } from '../server/session-runs-mount.ts';
import { startServer } from '../server/start-server.ts';
import { createTaskActorRoutes } from '../server/task-actor-routes.ts';
import { ContinuationChecks } from '../workflows/continuation-admission.ts';
import { taskCleanups } from '../workspaces/task-cleanup.ts';

sealTestRunners();

const FIXED_TIME = '2026-12-05T00:00:00.000Z';
const WAIT_DEADLINE = '2026-12-05T00:30:00.000Z';

const emptyDiscovery = {
  modelCatalog: {
    get: async () => ({ runner: 'claude', models: [], source: 'unavailable' as const, stale: true }),
  },
  providerStatus: async () => ({ providers: [] }),
};

interface SessionHarness {
  root: string;
  sha: string;
  home: ReturnType<typeof testHome>;
  store: RunStore;
  manager: FakeRunManager;
  controller: CoreSessionController;
  parent: RunRecord;
  token: string;
  request(method: string, path: string, options?: { body?: unknown; token?: string | null; headers?: Record<string, string> }): Promise<Response>;
  spawnChild(overrides?: Record<string, unknown>): Promise<RunRecord>;
  materializeChild(childId: string): Promise<{ path: string; branch: string }>;
  settleChild(childId: string): void;
  patchParentDelegation(patch: { finishRequestedAt?: string | undefined; historyDeletion?: 'pending' | undefined }): void;
  close(): Promise<void>;
}

async function createSessionHarness(options: {
  conversationsAvailable?: boolean;
  executionPolicy?: RunRecord['executionPolicy'];
  modelCatalog?: Pick<import('./runner-model-catalog.ts').RunnerModelCatalog, 'get'>;
  providerStatus?: import('../server/server-types.ts').ProviderStatusBundle['providerStatus'];
} = {}): Promise<SessionHarness> {
  const root = mkdtempSync(join(tmpdir(), 'cez-task-actor-'));
  const sha = copyServiceRepository(root);
  const home = testHome();
  const dataDir = projectPaths(root).write;
  const store = openTestRunStore(dataDir, { keepLive: true });
  const manager = fakeRunManager(store, root, home);
  vi.spyOn(manager, 'delegationExecutionSettings').mockReturnValue({
    cwd: root,
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    agentProfile: 'default',
    accountBinding: { provider: 'claude', profileId: 'default', homePath: root, claudeLayout: { kind: 'relocated' } },
  });
  const parent = store.createRun({
    title: 'parent',
    task: 'parent task',
    workflow: 'quick-task',
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    executionPolicy: options.executionPolicy,
    steps: [],
  });
  setRunStatus(store, parent.id, RUN_STATUS.running, {
    worktreePath: root,
    delegation: {
      role: 'root',
      permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
      receipts: [],
    },
  });
  const controller = await CoreSessionController.start({
    cleanup: taskCleanups(),
    buildTaskRoutes: createSessionRunsRouter({
      home,
      modelCatalog: options.modelCatalog ?? emptyDiscovery.modelCatalog,
      providerStatus: options.providerStatus ?? emptyDiscovery.providerStatus,
      workerCleanup: taskCleanups(),
      conversationsAvailable: options.conversationsAvailable ?? true,
    }),
  });
  controller.attachProject({ home, id: 'project', root, dataDir, store, manager });
  const token = controller.credentials.issue('project', parent.id, randomUUID());
  store.redaction.registerSessionSecret(token);

  const request = (
    method: string,
    path: string,
    reqOpts: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
  ) => {
    const authToken = reqOpts.token === undefined ? token : reqOpts.token;
    const headers: Record<string, string> = {
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...(reqOpts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...reqOpts.headers,
    };
    return fetch(`${controller.origin}${path}`, {
      method,
      headers,
      ...(reqOpts.body !== undefined ? { body: typeof reqOpts.body === 'string' ? reqOpts.body : JSON.stringify(reqOpts.body) } : {}),
    });
  };

  const spawnChild = async (overrides: Record<string, unknown> = {}): Promise<RunRecord> => {
    const res = await request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'child work', clientRequestId: randomUUID(), baseline: 'HEAD', ...overrides },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as RunRecord;
  };

  const materializeChild = async (childId: string): Promise<{ path: string; branch: string }> => {
    const record = store.getRun(childId)!;
    if (record.delegation?.role !== 'worker') throw new Error('expected worker delegation');
    const ws = ownedWorkspace(record.delegation.workspace);
    await workspaceKinds['owned-isolated'].openForLaunch({ repoRoot: root, dataDir, run: record, parentCwd: root, firstLaunch: true });
    store.updateRun(childId, { worktreePath: ws.path, branch: ws.branch });
    return { path: ws.path, branch: ws.branch };
  };

  const settleChild = (childId: string): void => {
    const existing = store.taskExecutions.readTaskExecution(childId);
    const generation = !existing || existing.phase === 'queued'
      ? store.taskExecutions.commitTaskExecutionStart(childId, { subject: 'worker' })
      : existing.generation;
    setRunStatus(store, childId, RUN_STATUS.done);
    if (existing?.phase !== 'complete') {
      expect(store.taskExecutions.commitTaskExecutionComplete(childId, generation)).toBe(true);
    }
  };

  const patchParentDelegation = (patch: { finishRequestedAt?: string | undefined; historyDeletion?: 'pending' | undefined }) => {
    const current = store.getRun(parent.id)!.delegation;
    if (current?.role !== 'root') throw new Error('expected root delegation');
    const next = { ...current };
    if ('finishRequestedAt' in patch) {
      if (patch.finishRequestedAt === undefined) delete next.finishRequestedAt;
      else next.finishRequestedAt = patch.finishRequestedAt;
    }
    if ('historyDeletion' in patch) {
      if (patch.historyDeletion === undefined) delete next.historyDeletion;
      else next.historyDeletion = patch.historyDeletion;
    }
    store.commitDelegation([{ id: parent.id, delegation: next }]);
  };

  const close = async () => {
    await controller.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return { root, sha, home, store, manager, controller, parent, token, request, spawnChild, materializeChild, settleChild, patchParentDelegation, close };
}

describe('task actor policy and CoreSessionController /runs* surface', () => {
  let harness: SessionHarness;
  let extraClosers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    extraClosers = [];
    scopeFixtureProcesses();
    harness = await createSessionHarness();
  });

  afterEach(async () => {
    for (const close of extraClosers) await close();
    await harness.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('distinguishes operator and WeakSet-branded task actors and serves headless /runs* without cockpit or DelegationController', async () => {
    expect(isTaskActor(OPERATOR_ACTOR)).toBe(false);
    const caller = harness.controller.credentials.authenticate(harness.token)!;
    const actor = taskActorFromCaller(caller);
    expect(isTaskActor(actor)).toBe(true);
    expect(actor).toMatchObject({ projectId: 'project', runId: harness.parent.id });
    expect(() => taskActorFromCaller({ projectId: 'project', runId: harness.parent.id, generation: 'forged' } as unknown as Caller)).toThrow();

    // Real loopback HTTP requests succeed on both unscoped and scoped prefixes with no createApp.
    expect((await harness.request('GET', '/api/v1/runs')).status).toBe(200);
    expect((await harness.request('GET', '/api/v1/p/project/runs')).status).toBe(200);
    expect((await harness.request('GET', '/api/v1/p/other-project/runs')).status).toBe(403);
  });

  it('enforces bearer authentication and loopback Host/Origin/Sec-Fetch-Site checks', async () => {
    expect((await harness.request('GET', '/api/v1/runs', { token: null })).status).toBe(401);
    expect((await harness.request('GET', '/api/v1/runs', { token: 'invalid-token' })).status).toBe(401);

    const revoked = harness.controller.credentials.issue('project', harness.parent.id, 'gen-revoke');
    harness.controller.credentials.revoke(harness.parent.id, 'gen-revoke');
    expect((await harness.request('GET', '/api/v1/runs', { token: revoked })).status).toBe(401);

    // Cross-origin and cross-site browser probes fail closed with 403 denied_scope.
    const crossOrigin = await harness.request('GET', '/api/v1/runs', { headers: { origin: 'http://evil.example' } });
    expect(crossOrigin.status).toBe(403);
    expect(await crossOrigin.json()).toMatchObject({ code: 'denied_scope' });

    const crossSite = await harness.request('GET', '/api/v1/runs', { headers: { 'sec-fetch-site': 'cross-site' } });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: 'denied_scope' });

    const badHost = await harness.controller.fetch(new Request('http://evil.example/api/v1/runs', {
      headers: { host: 'evil.example', authorization: `Bearer ${harness.token}` },
    }));
    expect(badHost.status).toBe(403);
    expect(await badHost.json()).toMatchObject({ code: 'denied_scope' });
  });

  it('gives a worker the execution policy of its supervisor, and refuses a task actor that names one', async () => {
    const policy = { provider: 'any-provider', config: { network: 'off' } };
    const bound = await createSessionHarness({ executionPolicy: policy });
    extraClosers.push(bound.close);
    const child = await bound.spawnChild();
    expect(child.executionPolicy).toEqual(policy);
    expect(bound.store.getRun(child.id)?.executionPolicy).toEqual(policy);
    for (const executionPolicy of [policy, { provider: 'other' }]) {
      const res = await bound.request('POST', '/api/v1/runs', {
        body: { workflow: 'quick-task', task: 'child work', clientRequestId: randomUUID(), baseline: 'HEAD', executionPolicy },
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Task actors cannot set the execution policy' });
    }
    expect(bound.store.queries.listRuns()).toHaveLength(2);
    expect(await harness.spawnChild()).not.toHaveProperty('executionPolicy');
  });

  it('denies every non-allowlisted /runs* and /run-summaries* route with uniform 403 denied_scope', async () => {
    const child = await harness.spawnChild();
    const disallowed: Array<[string, string]> = [
      ['POST', `/api/v1/runs/${child.id}/finish`],
      ['POST', `/api/v1/runs/${child.id}/archive`],
      ['POST', '/api/v1/runs/archive-finished'],
      ['POST', `/api/v1/runs/${child.id}/notify`],
      ['POST', `/api/v1/runs/${child.id}/pr`],
      ['POST', `/api/v1/runs/${child.id}/git/commit`],
      ['POST', `/api/v1/runs/${child.id}/git/push`],
      ['POST', `/api/v1/runs/${child.id}/open-in`],
      ['POST', `/api/v1/runs/${child.id}/open-in-cli`],
      ['PATCH', `/api/v1/runs/${child.id}`],
      ['POST', '/api/v1/runs/read-all'],
      ['POST', `/api/v1/runs/${child.id}/read`],
      ['POST', `/api/v1/runs/${child.id}/unread`],
      ['POST', `/api/v1/runs/${child.id}/pin`],
      ['DELETE', `/api/v1/runs/${child.id}/auto-resume`],
      ['POST', `/api/v1/runs/${child.id}/permissions`],
      ['PATCH', `/api/v1/runs/${child.id}/queued-messages/m1`],
      ['DELETE', `/api/v1/runs/${child.id}/queued-messages/m1`],
      ['POST', `/api/v1/runs/${child.id}/remove-worktree`],
      ['POST', `/api/v1/runs/${child.id}/worker-destroy`],
      ['GET', '/api/v1/run-summaries/archived'],
      ['GET', `/api/v1/runs/${child.id}/images/a.png`],
      ['GET', `/api/v1/runs/${child.id}/commits`],
      ['GET', `/api/v1/runs/${child.id}/commit/abc1234`],
      ['GET', `/api/v1/runs/${child.id}/file-link`],
      ['GET', `/api/v1/runs/${child.id}/artifacts`],
      ['GET', `/api/v1/runs/${child.id}/artifacts/a`],
      ['GET', `/api/v1/runs/${child.id}/files`],
      ['GET', `/api/v1/runs/${child.id}/relationships`],
    ];
    for (const [method, path] of disallowed) {
      expect(isTaskActorRouteAllowed(method, path)).toBe(false);
      const res = await harness.request(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ code: 'denied_scope' });
    }
  });

  it('starts supervised tasks on POST /runs, enforces forged-field rejection, replay, switches, workspace, secrets, and actor state gates', async () => {
    const reqId = randomUUID();
    const created = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'first child', clientRequestId: reqId, baseline: 'HEAD' },
    });
    expect(created.status).toBe(201);
    const child = (await created.json()) as RunRecord;
    expect(child.supervisorRunId).toBe(harness.parent.id);
    expect(child.delegation).toMatchObject({ role: 'worker', parentRunId: harness.parent.id });
    expect(harness.store.getRun(harness.parent.id)?.delegation).toMatchObject({
      role: 'root',
      receipts: [expect.objectContaining({ workerId: child.id })],
    });

    // Forged ownership fields and image attachments are rejected with 400 invalid_input.
    for (const forged of ['supervisorRunId', 'parentRunId', 'delegation']) {
      const res = await harness.request('POST', '/api/v1/runs', {
        body: { workflow: 'quick-task', task: 'forged', [forged]: randomUUID() },
      });
      expect(res.status, forged).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_input' });
    }
    const attachedStart = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'with file', images: [{ mediaType: 'text/plain', data: 'aGk=' }] },
    });
    expect(attachedStart.status).toBe(400);
    expect(await attachedStart.json()).toMatchObject({ code: 'invalid_input' });

    // Secret in task text is rejected with 400.
    const leaked = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: `leak ${harness.token}` },
    });
    expect(leaked.status).toBe(400);

    // Workspace 'project' is refused; 'shared' rejects explicit baseline but succeeds without one.
    const projectWs = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'bad ws', workspace: 'project' },
    });
    expect(projectWs.status).toBe(400);
    const sharedBadBase = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'bad base', workspace: 'shared', baseline: 'HEAD' },
    });
    expect(sharedBadBase.status).toBe(400);
    const sharedOk = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'shared child', workspace: 'shared' },
    });
    expect(sharedOk.status).toBe(201);

    // Payload mismatch on same clientRequestId returns 409 conflict (including autonomous mode changes).
    const mismatch = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'different task', clientRequestId: reqId, baseline: 'HEAD' },
    });
    expect(mismatch.status).toBe(409);

    const autoReqId = randomUUID();
    const autoCreated = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'auto child', clientRequestId: autoReqId, baseline: 'HEAD', autonomous: true },
    });
    expect(autoCreated.status).toBe(201);
    const autoReplay = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'auto child', clientRequestId: autoReqId, baseline: 'HEAD', autonomous: true },
    });
    expect(autoReplay.status).toBe(200);
    const autoConflict = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'auto child', clientRequestId: autoReqId, baseline: 'HEAD', autonomous: false },
    });
    expect(autoConflict.status).toBe(409);

    // With allowWorkers turned off, exact replay still succeeds (200), while a new spawn is refused (409).
    harness.store.updateRun(harness.parent.id, { allowWorkers: false });
    const replayed = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'first child', clientRequestId: reqId, baseline: 'HEAD' },
    });
    expect(replayed.status).toBe(200);
    expect((await replayed.json() as RunRecord).id).toBe(child.id);

    const refusedOff = await harness.request('POST', '/api/v1/runs', {
      body: { workflow: 'quick-task', task: 'blocked child', baseline: 'HEAD' },
    });
    expect(refusedOff.status).toBe(409);
    expect(await refusedOff.json()).toMatchObject({ code: 'incompatible_state' });

    // Finish pending, history deletion pending, and inactive actor refuse new spawns (409).
    harness.store.updateRun(harness.parent.id, { allowWorkers: true });
    harness.patchParentDelegation({ finishRequestedAt: FIXED_TIME });
    expect((await harness.request('POST', '/api/v1/runs', { body: { workflow: 'quick-task', task: 'finishing', baseline: 'HEAD' } })).status).toBe(409);

    harness.patchParentDelegation({ finishRequestedAt: undefined, historyDeletion: 'pending' });
    expect((await harness.request('POST', '/api/v1/runs', { body: { workflow: 'quick-task', task: 'deleting', baseline: 'HEAD' } })).status).toBe(409);

    harness.patchParentDelegation({ historyDeletion: undefined });
    setRunStatus(harness.store, harness.parent.id, RUN_STATUS.review);
    expect((await harness.request('POST', '/api/v1/runs', { body: { workflow: 'quick-task', task: 'inactive', baseline: 'HEAD' } })).status).toBe(409);
  });

  it('scopes reads uniformly, keeps GET /result read-only, gates POST /result/acknowledge, and serves retained deleted results', async () => {
    const child = await harness.spawnChild();
    await harness.materializeChild(child.id);

    const unrelated = harness.store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
    setRunStatus(harness.store, unrelated.id, RUN_STATUS.running);

    // List and summaries only return caller's supervised children, never unrelated roots.
    const listRes = await harness.request('GET', '/api/v1/runs');
    expect(listRes.status).toBe(200);
    expect((await listRes.json() as RunRecord[]).map(r => r.id)).toEqual([child.id]);

    const summariesRes = await harness.request('GET', '/api/v1/run-summaries');
    expect(summariesRes.status).toBe(200);
    expect((await summariesRes.json() as Array<{ id: string }>).map(r => r.id)).toEqual([child.id]);

    // Unrelated and absent targets uniformly answer 403 denied_scope across all read endpoints.
    for (const target of [unrelated.id, randomUUID()]) {
      for (const suffix of ['', '/history', '/history-context', '/result', '/summary', '/diff', '/changes', '/conversation', '/conversation/search?query=a']) {
        const res = await harness.request('GET', `/api/v1/runs/${target}${suffix}`);
        expect(res.status, `GET /runs/${target}${suffix}`).toBe(403);
        expect(await res.json()).toMatchObject({ code: 'denied_scope' });
      }
    }

    // Own child reads succeed and never trigger orphaned execution settlement; active child acknowledge does.
    const ws = ownedWorkspace(child.delegation!.role === 'worker' ? child.delegation!.workspace : (() => { throw new Error('worker'); })());
    const diffSecret = 'sqk_secret_ack_diff_token_1234567890abcdef1234';
    harness.store.redaction.registerSessionSecret(diffSecret);
    writeFileSync(join(ws.path, 'diff-check.txt'), `hello\n${diffSecret}\n`);
    harness.store.eventLog.appendEvent(child.id, { type: 'text', text: 'first assistant update' });
    harness.store.eventLog.appendEvent(child.id, { type: 'tool-call', tool: 'Bash', input: { command: 'ls' } });
    harness.store.eventLog.appendEvent(child.id, { type: 'tool-result', result: 'diff-check.txt' });
    const settleSpy = vi.spyOn(harness.manager, 'settleOrphanedWorkerExecution');
    expect((await harness.request('GET', `/api/v1/runs/${child.id}`)).status).toBe(200);
    const note = { type: 'cockpit.note', text: 'Public note', tone: 'dim' };
    const { seq, ts } = harness.store.eventLog.appendEvent(child.id, { ...note, evidence: { payload: 'PRIVATE' } });
    const historyRes = await harness.request('GET', `/api/v1/runs/${child.id}/history`);
    expect(historyRes.status).toBe(200);
    const historyText = await historyRes.text();
    expect(historyText).not.toContain('PRIVATE');
    const historyPage = runHistoryPageSchema.parse(JSON.parse(historyText));
    expect(historyPage.events.filter(event => event.type === note.type)).toEqual([{ ...note, seq, ts }]);
    expect(historyPage.events.map(e => e.type)).toEqual(expect.arrayContaining(['text', 'tool-call', 'tool-result']));
    const selfHistory = await harness.request('GET', `/api/v1/runs/${harness.parent.id}/history`);
    expect(selfHistory.status).toBe(403);
    expect(await selfHistory.json()).toMatchObject({ code: 'denied_scope' });
    for (const suffix of ['/conversation', '/conversation/search?query=a']) {
      expect((await harness.request('GET', `/api/v1/runs/${child.id}${suffix}`)).status).toBe(200);
      expect((await harness.request('GET', `/api/v1/runs/${harness.parent.id}${suffix}`)).status).toBe(403);
    }
    const context = await harness.request('GET', `/api/v1/runs/${child.id}/history-context`);
    expect(context.status).toBe(200);
    expect(await context.text()).not.toContain('PRIVATE');
    expect((await harness.request('GET', `/api/v1/runs/${child.id}/diff`)).status).toBe(200);
    // Structured /changes ignores external diff helpers configured in the repo.
    execFileSync('git', ['-C', harness.root, 'config', 'diff.external', 'false']);
    try {
      const changesRes = await harness.request('GET', `/api/v1/runs/${child.id}/changes`);
      expect(changesRes.status).toBe(200);
      expect(changesPayloadSchema.parse(await changesRes.json())).toMatchObject({
        files: [expect.objectContaining({ path: 'diff-check.txt', status: 'added', adds: 2, dels: 0 })],
      });
    } finally {
      execFileSync('git', ['-C', harness.root, 'config', '--unset', 'diff.external']);
    }
    // Self-target and caller without the 'diff' or 'inspect' right are denied 403 denied_scope.
    const selfChanges = await harness.request('GET', `/api/v1/runs/${harness.parent.id}/changes`);
    expect(selfChanges.status).toBe(403);
    expect(await selfChanges.json()).toMatchObject({ code: 'denied_scope' });
    const sharedChild = await harness.spawnChild({ workspace: 'shared', baseline: 'parent-head' });
    const sharedChanges = await harness.request('GET', `/api/v1/runs/${sharedChild.id}/changes`);
    expect(sharedChanges.status).toBe(409);
    expect(await sharedChanges.json()).toMatchObject({ code: 'unavailable_diff' });
    const savedParentDelegation = harness.store.getRun(harness.parent.id)!.delegation!;
    if (savedParentDelegation.role === 'root') {
      harness.store.updateRun(harness.parent.id, {
        delegation: { ...savedParentDelegation, permissions: savedParentDelegation.permissions.filter(p => p !== 'diff' && p !== 'inspect') },
      });
      try {
        const noDiffRight = await harness.request('GET', `/api/v1/runs/${child.id}/changes`);
        expect(noDiffRight.status).toBe(403);
        expect(await noDiffRight.json()).toMatchObject({ code: 'denied_scope' });
        const noInspectRight = await harness.request('GET', `/api/v1/runs/${child.id}/history`);
        expect(noInspectRight.status).toBe(403);
        expect(await noInspectRight.json()).toMatchObject({ code: 'denied_scope' });
      } finally {
        harness.store.updateRun(harness.parent.id, { delegation: savedParentDelegation });
      }
    }
    expect((await harness.request('GET', `/api/v1/runs/${child.id}/result`)).status).toBe(200);
    expect(settleSpy).not.toHaveBeenCalled();
    const activeAck = await harness.request('POST', `/api/v1/runs/${child.id}/result/acknowledge`);
    expect(activeAck.status).toBe(200);
    expect(settleSpy).toHaveBeenCalledWith(child.id);
    expect(taskResultAcknowledgeResponseSchema.parse(await activeAck.json())).toMatchObject({ acknowledged: false, result: { settled: false } });
    settleSpy.mockClear();

    // Settle child with a final text event: GET /result stays strictly read-only.
    harness.store.eventLog.appendEvent(child.id, { type: 'text', text: 'line1\nline2\nline3' });
    // If execution proof completes mid-collection, POST /result/acknowledge refuses stale commit (409).
    const preGen = harness.store.taskExecutions.commitTaskExecutionStart(child.id, { subject: 'worker' });
    setRunStatus(harness.store, child.id, RUN_STATUS.done);
    const activeRaceSpy = vi.spyOn(harness.manager, 'isActive').mockReturnValue(true);
    const origReadEvents = harness.store.eventLog.readEventsAsync.bind(harness.store.eventLog);
    const raceSpy = vi.spyOn(harness.store.eventLog, 'readEventsAsync').mockImplementationOnce(async (runId) => {
      expect(harness.store.taskExecutions.commitTaskExecutionComplete(child.id, preGen)).toBe(true);
      return origReadEvents(runId);
    });
    try {
      const racedAck = await harness.request('POST', `/api/v1/runs/${child.id}/result/acknowledge`);
      expect(racedAck.status).toBe(409);
      expect(await racedAck.json()).toMatchObject({ code: 'incompatible_state' });
      expect(harness.store.getRun(harness.parent.id)?.workerAcknowledgements).toBeUndefined();
    } finally {
      raceSpy.mockRestore();
      activeRaceSpy.mockRestore();
      settleSpy.mockClear();
    }
    harness.settleChild(child.id);

    const summaryRes = await harness.request('GET', `/api/v1/runs/${child.id}/summary?offset=1&limit=2`);
    expect(summaryRes.status).toBe(200);
    expect(taskSummaryPageSchema.parse(await summaryRes.json())).toMatchObject({ text: 'line1\nline2', nextOffset: 3 });

    const finalPageRes = await harness.request('GET', `/api/v1/runs/${child.id}/summary?offset=3&limit=2`);
    expect(finalPageRes.status).toBe(200);
    expect(taskSummaryPageSchema.parse(await finalPageRes.json())).toMatchObject({ text: 'line3', nextOffset: null });

    const singlePageRes = await harness.request('GET', `/api/v1/runs/${child.id}/summary?offset=1&limit=10`);
    expect(singlePageRes.status).toBe(200);
    expect(taskSummaryPageSchema.parse(await singlePageRes.json())).toMatchObject({ text: 'line1\nline2\nline3', nextOffset: null });

    const readRes = await harness.request('GET', `/api/v1/runs/${child.id}/result`);
    expect(readRes.status).toBe(200);
    expect(taskResultSchema.parse(await readRes.json())).toMatchObject({ taskId: child.id, settled: true });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(harness.store.getRun(harness.parent.id)?.workerAcknowledgements).toBeUndefined();

    // Direct supervisor POST /result/acknowledge commits acknowledgement (idempotent on repeat).
    const ack1 = await harness.request('POST', `/api/v1/runs/${child.id}/result/acknowledge`);
    expect(ack1.status).toBe(200);
    expect(taskResultAcknowledgeResponseSchema.parse(await ack1.json())).toMatchObject({ acknowledged: true, result: { settled: true } });
    expect(harness.store.getRun(harness.parent.id)?.workerAcknowledgements?.some(a => a.workerId === child.id)).toBe(true);

    const ack2 = await harness.request('POST', `/api/v1/runs/${child.id}/result/acknowledge?includeDiff=1&maxChars=500`);
    expect(ack2.status).toBe(200);
    const ack2Body = taskResultAcknowledgeResponseSchema.parse(await ack2.json());
    expect(ack2Body).toMatchObject({
      acknowledged: true,
      result: { settled: true, diff: { state: 'available', patch: expect.stringContaining('diff-check.txt') } },
    });
    const ack2Patch = ack2Body.result.diff.state === 'available' ? ack2Body.result.diff.patch : undefined;
    expect(ack2Patch).toBeDefined();
    expect(ack2Patch).not.toContain(diffSecret);
    expect(ack2Patch).toBe(harness.store.taskResults.read(child.id, { parentId: harness.parent.id })?.diffSnapshot);

    // Operator caller on cockpit app does not expose task-actor-only POST /result/acknowledge (404).
    const cockpit = createApp({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
    });
    const opAck = await cockpit.request(`http://127.0.0.1/api/v1/runs/${child.id}/result/acknowledge`, {
      method: 'POST',
      headers: { host: '127.0.0.1' },
    });
    expect(opAck.status).toBe(404);

    // Retained deleted result: destroy worktree, delete child row, parent still reads stored result via GET /result while GET /runs/:id returns 403.
    expect((await harness.request('DELETE', `/api/v1/runs/${child.id}?discardWork=1`)).status).toBe(200);
    expect(harness.store.retention.deleteRun(child.id)).toBe(true);
    expect((await harness.request('GET', `/api/v1/runs/${child.id}`)).status).toBe(403);
    const retainedRes = await harness.request('GET', `/api/v1/runs/${child.id}/result`);
    expect(retainedRes.status).toBe(200);
    expect(taskResultSchema.parse(await retainedRes.json())).toMatchObject({ taskId: child.id, source: 'stored', settled: true });
    const retainedAckDiff = await harness.request('POST', `/api/v1/runs/${child.id}/result/acknowledge?includeDiff=1&maxChars=200`);
    expect(retainedAckDiff.status).toBe(200);
    expect(taskResultAcknowledgeResponseSchema.parse(await retainedAckDiff.json())).toMatchObject({
      acknowledged: true,
      result: { taskId: child.id, source: 'stored', settled: true, diff: { state: 'available', patch: expect.stringContaining('diff-check.txt') } },
    });
  });

  it('handles steer, askSeq answer (including during Finish pending), same-runner continue, and cancel', async () => {
    const child = await harness.spawnChild();
    const unrelated = harness.store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
    setRunStatus(harness.store, child.id, RUN_STATUS.running);
    vi.spyOn(harness.manager, 'sendMessage').mockReturnValue(true);

    // Steer running worker succeeds; attachments and secrets are rejected; unrelated is denied.
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: 'check edge cases' } })).status).toBe(200);
    const attachedSteer = await harness.request('POST', `/api/v1/runs/${child.id}/messages`, {
      body: { text: 'with file', images: [{ mediaType: 'text/plain', data: 'aGk=' }] },
    });
    expect(attachedSteer.status).toBe(400);
    expect(await attachedSteer.json()).toMatchObject({ code: 'invalid_input' });
    const attachedAsk = await harness.request('POST', `/api/v1/runs/${child.id}/messages`, {
      body: { text: 'with file', askSeq: 7, images: [{ mediaType: 'text/plain', data: 'aGk=' }] },
    });
    expect(attachedAsk.status).toBe(400);
    expect(await attachedAsk.json()).toMatchObject({ code: 'invalid_input' });
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: harness.token } })).status).toBe(400);
    expect((await harness.request('POST', `/api/v1/runs/${unrelated.id}/messages`, { body: { text: 'nope' } })).status).toBe(403);

    // During parent Finish pending: steer is refused (409), while answering an open pendingAsk stays allowed (200).
    harness.patchParentDelegation({ finishRequestedAt: FIXED_TIME });
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: 'blocked steer' } })).status).toBe(409);

    const askSpy = vi.spyOn(harness.manager, 'answerPendingQuestion')
      .mockReturnValueOnce({ ok: true, askSeq: 7, state: 'delivered' })
      .mockReturnValueOnce({ ok: false, code: 'stale_question', error: 'stale question' });
    const answered = await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: 'Option A', askSeq: 7 } });
    expect(answered.status).toBe(200);
    expect(askSpy).toHaveBeenCalledWith(child.id, { text: 'Option A', source: 'parent', askSeq: 7 });

    const stale = await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: 'Option A', askSeq: 7 } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale_question' });

    // Clear Finish pending, settle child: steer refused (409); continue bumps revision on same runner and rejects runner change.
    harness.patchParentDelegation({ finishRequestedAt: undefined });
    harness.store.updateStep(child.id, child.steps[0]!.id, { status: STEP_STATUS.done, sessionId: 'sess-1' });
    setRunStatus(harness.store, child.id, RUN_STATUS.done);
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/messages`, { body: { text: 'too late' } })).status).toBe(409);

    const badRunner = await harness.request('POST', `/api/v1/runs/${child.id}/continue`, { body: { text: 'next', runner: 'codex' } });
    expect(badRunner.status).toBe(400);

    const continueSpy = vi.spyOn(harness.manager, 'continueRun').mockReturnValue({ ok: true });
    const continued = await harness.request('POST', `/api/v1/runs/${child.id}/continue`, { body: { text: 'do round 2', model: 'sonnet', effort: 'low' } });
    expect(continued.status).toBe(200);
    expect(continueSpy).toHaveBeenCalledWith(child.id, {
      text: 'do round 2',
      images: undefined,
      model: 'sonnet',
      effort: 'low',
    }, true);
    // hearsay-tools/squawk#6369: the worker's transcript keeps the instruction, as it does for a live steer.
    expect(harness.store.eventLog.readEvents(child.id).filter(event => event.type === 'agent-input').at(-1))
      // oxlint-disable-next-line cez/test-enum-literal -- who sent an agent input, not a wait or run value
      .toMatchObject({ input: { source: 'agent', parentRunId: harness.parent.id, text: 'do round 2' } });
    continueSpy.mockReturnValueOnce({ ok: false, error: 'refused' });
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/continue`, { body: { text: 'refused text' } })).status).toBe(409);
    expect(JSON.stringify(harness.store.eventLog.readEvents(child.id))).not.toContain('refused text');

    // Default-account continue validates explicit models against a fresh nonempty host catalog before mutation; named accounts bypass it.
    const catalogHarness = await createSessionHarness({
      modelCatalog: {
        get: async runner => runner === 'claude'
          ? { runner: 'claude', source: 'live', stale: false, models: [{ id: 'sonnet', label: 'Sonnet', description: '' }] }
          : { runner, source: 'unavailable', stale: false, models: [] },
      },
    });
    try {
      const catChild = await catalogHarness.spawnChild();
      catalogHarness.store.updateStep(catChild.id, catChild.steps[0]!.id, { status: STEP_STATUS.done, sessionId: 'sess-c' });
      setRunStatus(catalogHarness.store, catChild.id, RUN_STATUS.done);
      const catSpy = vi.spyOn(catalogHarness.manager, 'continueRun').mockReturnValue({ ok: true });
      const badModel = await catalogHarness.request('POST', `/api/v1/runs/${catChild.id}/continue`, { body: { text: 'switch', model: 'nonexistent-model' } });
      expect(badModel.status).toBe(400);
      expect(await badModel.json()).toMatchObject({ code: 'invalid_input', modelChoices: { runner: 'claude' } });
      expect(catSpy).not.toHaveBeenCalled();
      expect((await catalogHarness.request('POST', `/api/v1/runs/${catChild.id}/continue`, { body: { text: 'switch', model: 'sonnet' } })).status).toBe(200);
      vi.spyOn(catalogHarness.manager, 'delegationExecutionSettings').mockReturnValue({
        cwd: catalogHarness.root, runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'work',
        accountBinding: { provider: 'claude', profileId: 'work', homePath: catalogHarness.root, claudeLayout: { kind: 'relocated' } },
      });
      const namedChild = await catalogHarness.spawnChild();
      setRunStatus(catalogHarness.store, namedChild.id, RUN_STATUS.done);
      await catalogHarness.materializeChild(namedChild.id);
      expect((await catalogHarness.request('POST', `/api/v1/runs/${namedChild.id}/continue`, { body: { text: 'switch', model: 'custom-named-model' } })).status).toBe(200);
    } finally {
      await catalogHarness.close();
    }

    // Stale-auth during async catalog await: flipping allowWorkers off mid-await refuses before continueRun (B2).
    let markCatalogEntered!: () => void;
    const catalogEntered = new Promise<void>(resolve => { markCatalogEntered = resolve; });
    let releaseCatalog!: () => void;
    const gateCatalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
    const staleHarness = await createSessionHarness({
      modelCatalog: {
        get: async runner => {
          markCatalogEntered();
          await gateCatalog;
          return runner === 'claude'
            ? { runner: 'claude', source: 'live', stale: false, models: [{ id: 'sonnet', label: 'Sonnet', description: '' }] }
            : { runner, source: 'unavailable', stale: false, models: [] };
        },
      },
    });
    try {
      const staleChild = await staleHarness.spawnChild();
      staleHarness.store.updateStep(staleChild.id, staleChild.steps[0]!.id, { status: STEP_STATUS.done, sessionId: 'sess-s' });
      setRunStatus(staleHarness.store, staleChild.id, RUN_STATUS.done);
      const staleSpy = vi.spyOn(staleHarness.manager, 'continueRun').mockReturnValue({ ok: true });
      const pending = staleHarness.request('POST', `/api/v1/runs/${staleChild.id}/continue`, { body: { text: 'switch', model: 'sonnet' } });
      await catalogEntered;
      staleHarness.store.updateRun(staleHarness.parent.id, { allowWorkers: false });
      releaseCatalog();
      const staleRes = await pending;
      expect(staleRes.status).toBe(409);
      expect(staleSpy).not.toHaveBeenCalled();
    } finally {
      await staleHarness.close();
    }

    // Failed worker without a recorded session refuses missing workspace before continueRun (B1), then succeeds once materialized.
    const failedChild = await harness.spawnChild();
    setRunStatus(harness.store, failedChild.id, RUN_STATUS.failed);
    const callsBeforeMissing = continueSpy.mock.calls.length;
    const missingWs = await harness.request('POST', `/api/v1/runs/${failedChild.id}/continue`, { body: { text: 'retry failed' } });
    expect(missingWs.status).toBe(409);
    expect(await missingWs.json()).toMatchObject({ code: 'incompatible_state', error: expect.stringMatching(/worktree or branch is gone/) });
    expect(continueSpy.mock.calls.length).toBe(callsBeforeMissing);
    await harness.materializeChild(failedChild.id);
    const freshRes = await harness.request('POST', `/api/v1/runs/${failedChild.id}/continue`, { body: { text: 'retry failed' } });
    expect(freshRes.status).toBe(200);
    const freshCall = continueSpy.mock.calls.at(-1);
    expect(freshCall?.[0]).toBe(failedChild.id);
    expect(freshCall?.[1]).toMatchObject({
      text: `${FRESH_SESSION_NOTICE}\nretry failed`,
      freshSession: true,
    });
    const makeChecks = (opts: NonNullable<typeof freshCall>[1]) => new ContinuationChecks(
      failedChild.id,
      harness.root,
      opts ?? {},
      true,
      undefined,
      {
        active: () => false,
        autosaveBlocker: () => undefined,
        reclaiming: () => false,
        run: () => harness.store.getRun(failedChild.id),
        historyDeletionPending: () => false,
        parentStatus: parentId => harness.store.getRun(parentId)?.status,
        identity: () => undefined,
        identityStepId: () => undefined,
        continuedStep: () => undefined,
        beforeFinalStep: () => false,
        waitingStepIndex: () => -1,
        pendingFallback: () => false,
        pendingAsk: () => false,
        rootFinishing: () => false,
        workerExecution: () => undefined,
        canResumeWorkerWake: () => false,
        ciStepIndex: () => -1,
        untouched: () => false,
        sessionId: step => step?.sessionId,
      },
      harness.home,
    ).prepare();
    expect(makeChecks(freshCall?.[1])).toMatchObject({ ok: true });
    expect(makeChecks({ text: 'retry failed' })).toEqual({ ok: false, error: 'no agent session to resume' });

    // Cancel own child succeeds; cancel unrelated returns 403.
    const cancelSpy = vi.spyOn(harness.manager, 'requestWorkerStop');
    expect((await harness.request('POST', `/api/v1/runs/${child.id}/cancel`)).status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledWith(child.id);
    expect((await harness.request('POST', `/api/v1/runs/${unrelated.id}/cancel`)).status).toBe(403);
  });

  it('handles POST /runs/wait inline match, task-actor parking + deduplication, peer waits, and operator bounds (P2)', async () => {
    const child = await harness.spawnChild();
    const peer = harness.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', steps: [] });
    setRunStatus(harness.store, peer.id, RUN_STATUS.running);

    // Supervised unsettled target parks after short hold and deduplicates on repeat.
    setRunStatus(harness.store, child.id, RUN_STATUS.running);
    vi.spyOn(harness.manager, 'isActive').mockImplementation(id => harness.store.getRun(id)?.status === RUN_STATUS.running);
    const waitId = randomUUID();
    const registerSpy = vi.spyOn(harness.manager, 'registerTaskWait').mockImplementation((parentId) => {
      const entry = {
        kind: WAIT_KIND.task,
        id: waitId,
        source: WAIT_SOURCE.agent,
        via: WAIT_VIA['cez-worker-wait'],
        registeredAt: FIXED_TIME,
        deadline: WAIT_DEADLINE,
        timeoutSeconds: 120,
        phase: WAIT_PHASE.open,
        turnId: 'turn-1',
        mode: 'one' as const,
        ids: [child.id],
        for: ['settled'] as Array<'settled'>,
        relation: 'supervised' as const,
        revisions: [{ taskId: child.id, revision: 0 }],
        outcomes: [],
      };
      harness.store.commitWait(parentId, entry);
      return entry;
    });

    const parked1 = await harness.request('POST', '/api/v1/runs/wait', {
      body: { ids: [child.id], mode: 'one', for: ['settled'], timeoutSeconds: 120, holdSeconds: 1 },
    });
    expect(parked1.status).toBe(200);
    expect(await parked1.json()).toMatchObject({ done: false, parked: true, waitId, deadline: WAIT_DEADLINE });
    expect(registerSpy).toHaveBeenCalledOnce();

    const parked2 = await harness.request('POST', '/api/v1/runs/wait', {
      body: { ids: [child.id], mode: 'one', for: ['settled'], timeoutSeconds: 120, holdSeconds: 1 },
    });
    expect(parked2.status).toBe(200);
    expect(await parked2.json()).toMatchObject({ done: false, parked: true, waitId, deduplicated: true });

    // Revoking and reissuing the caller's credential after holdTaskWait subscribes refuses parking on the replacement session (403).
    // Use a distinct `for` condition so pre-hold deduplication does not short-circuit before `holdTaskWait`.
    const callsBeforeRevoke = registerSpy.mock.calls.length;
    const oldToken = harness.controller.credentials.issue('project', harness.parent.id, randomUUID());
    const origSubscribe = harness.store.lifecycle.subscribe.bind(harness.store.lifecycle);
    vi.spyOn(harness.store.lifecycle, 'subscribe').mockImplementationOnce((handlers) => {
      const unsubscribe = origSubscribe(handlers);
      harness.controller.credentials.issue('project', harness.parent.id, randomUUID());
      return unsubscribe;
    });
    const revokedMidHold = await harness.request('POST', '/api/v1/runs/wait', {
      token: oldToken,
      body: { ids: [child.id], mode: 'one', for: ['attention'], timeoutSeconds: 120, holdSeconds: 1 },
    });
    expect(revokedMidHold.status).toBe(403);
    expect(await revokedMidHold.json()).toMatchObject({ code: 'denied_scope' });
    expect(registerSpy.mock.calls.length).toBe(callsBeforeRevoke);
    // Reissue harness.token? Refresh token via a fresh credential for the remaining assertions on this harness.
    const freshToken = harness.controller.credentials.issue('project', harness.parent.id, randomUUID());
    harness.store.redaction.registerSessionSecret(freshToken);
    const reqWithFresh = (method: string, path: string, body?: unknown) => harness.request(method, path, { token: freshToken, body });

    // Supervised wait rejects 'message' (400) and mixed supervised+peer (403).
    expect((await reqWithFresh('POST', '/api/v1/runs/wait', { ids: [child.id], for: ['message'] })).status).toBe(400);
    expect((await reqWithFresh('POST', '/api/v1/runs/wait', { ids: [child.id, peer.id] })).status).toBe(403);

    // Peer wait refuses when allowMessaging is off (409).
    harness.store.updateRun(harness.parent.id, { allowMessaging: false });
    expect((await reqWithFresh('POST', '/api/v1/runs/wait', { ids: [peer.id], mode: 'one' })).status).toBe(409);
    harness.store.updateRun(harness.parent.id, { allowMessaging: true });

    // Already-settled supervised target returns inline immediately without parking.
    harness.settleChild(child.id);
    const settled = await reqWithFresh('POST', '/api/v1/runs/wait', { ids: [child.id], mode: 'one' });
    expect(settled.status).toBe(200);
    expect(await settled.json()).toMatchObject({
      done: true,
      runs: [expect.objectContaining({ id: child.id, matched: true, reason: 'settled' })],
    });

    // Conversations unavailable denies peer waits (403).
    const noConv = await createSessionHarness({ conversationsAvailable: false });
    extraClosers.push(() => noConv.close());
    const otherPeer = noConv.store.createRun({ title: 'p2', task: 'p2', workflow: 'quick-task', steps: [] });
    setRunStatus(noConv.store, otherPeer.id, RUN_STATUS.running);
    expect((await noConv.request('POST', '/api/v1/runs/wait', { body: { ids: [otherPeer.id], mode: 'one' } })).status).toBe(403);

    // Operator caller rejects 'message' and timeoutSeconds > 1800 with 400.
    const cockpit = createApp({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
    });
    const opMsg = await cockpit.request('http://127.0.0.1/api/v1/runs/wait', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [child.id], for: ['message'] }),
    });
    expect(opMsg.status).toBe(400);
    const opTimeout = await cockpit.request('http://127.0.0.1/api/v1/runs/wait', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [child.id], timeoutSeconds: 1801 }),
    });
    expect(opTimeout.status).toBe(400);
  });

  it('enforces P5 DELETE /runs/:id defaults: task actor guards unlanded work and keeps history; operator deletes history', async () => {
    const child = await harness.spawnChild();
    const ws = await harness.materializeChild(child.id);
    writeFileSync(join(ws.path, 'uncommitted.txt'), 'dirty work');
    harness.settleChild(child.id);

    // Task actor default (discardWork: false) refuses dirty work with 409 + work report and keeps worktree & row.
    const refused = await harness.request('DELETE', `/api/v1/runs/${child.id}`);
    expect(refused.status).toBe(409);
    const refusedBody = taskRemoveResultSchema.parse(await refused.json());
    expect(refusedBody).toMatchObject({
      id: child.id,
      state: 'incomplete',
      removedHistory: false,
      work: expect.objectContaining({ uncommittedFiles: 1 }),
    });
    expect(existsSync(ws.path)).toBe(true);
    expect(harness.store.getRun(child.id)).toBeDefined();

    // Task actor with ?discardWork=1 removes worktree/branch, preserves teardownWarning, keeps row (removedHistory: false), writes workerAcknowledgements.
    writeFileSync(
      join(projectPaths(harness.root).write, 'config.json'),
      JSON.stringify({ worktreeTeardown: { commands: ['node -e "process.exit(7)"'], timeoutSeconds: 10 } }),
    );
    const removed = await harness.request('DELETE', `/api/v1/runs/${child.id}?discardWork=1`);
    expect(removed.status).toBe(200);
    expect(taskRemoveResultSchema.parse(await removed.json())).toMatchObject({
      id: child.id,
      removedWorktree: true,
      removedHistory: false,
      state: 'complete',
      teardownWarning: expect.stringMatching(/exited 7/),
    });
    expect(existsSync(ws.path)).toBe(false);
    expect(harness.store.getRun(child.id)).toBeDefined();
    expect(harness.store.getRun(harness.parent.id)?.workerAcknowledgements?.some(a => a.workerId === child.id)).toBe(true);

    // Operator DELETE /runs/:id removes history (removedHistory: true).
    const cockpit = createApp({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
    });
    const opDeleted = await cockpit.request(`http://127.0.0.1/api/v1/runs/${child.id}`, {
      method: 'DELETE',
      headers: { host: '127.0.0.1' },
    });
    expect(opDeleted.status).toBe(200);
    expect(taskRemoveResultSchema.parse(await opDeleted.json())).toMatchObject({
      id: child.id,
      removedHistory: true,
    });
    expect(harness.store.getRun(child.id)).toBeUndefined();
  });

  it('shares one loopback listener and bearer token between /runs* and registered /conversations/* routes, and retires /delegation/*', async () => {
    const { conversationsSessionRoute } = await import('../features/conversations/routes.ts');
    const shared = await CoreSessionController.start({
      cleanup: taskCleanups(),
      sessionRoutes: [conversationsSessionRoute],
      buildTaskRoutes: createSessionRunsRouter({
        home: harness.home,
        modelCatalog: { get: async () => ({ runner: 'claude', status: 'unavailable', source: 'cache', stale: false, models: [], updatedAt: FIXED_TIME }) },
        providerStatus: () => connectedProviderAuth().status(),
        workerCleanup: taskCleanups(),
        conversationsAvailable: true,
      }),
    });
    extraClosers.push(() => shared.close());
    shared.attachProject({
      id: 'project',
      root: harness.root,
      dataDir: projectPaths(harness.root).write,
      store: harness.store,
      manager: harness.manager,
      home: harness.home,
    });
    const token = shared.credentials.issue('project', harness.parent.id, randomUUID());
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const viaRuns = await fetch(`${shared.origin}/api/v1/runs`, { headers });
    const viaConversations = await fetch(`${shared.origin}/api/v1/conversations/tasks`, {
      method: 'POST', headers, body: JSON.stringify({ kind: 'tasks' }),
    });
    expect(viaRuns.status).toBe(200);
    expect(viaConversations.status).toBe(200);

    // Unmatched paths under /api/v1/conversations/* return 404 (do not fall through to /api/v1's 403).
    const unknownConv = await fetch(`${shared.origin}/api/v1/conversations/does-not-exist`, { headers });
    expect(unknownConv.status).toBe(404);

    // Retired /api/v1/delegation/* is denied on the task-actor listener.
    const retired = await fetch(`${shared.origin}/api/v1/delegation/list`, { headers });
    expect(retired.status).toBe(403);
  });

  it('normalizes operator POST /runs workspace choices into worktree + request hash and rejects task-actor-only fields', async () => {
    const cockpit = createApp({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
      providerAuth: connectedProviderAuth(),
    });
    const postRun = (body: Record<string, unknown>) => cockpit.request('http://127.0.0.1/api/v1/runs', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    const idempotentSpy = vi.spyOn(harness.manager, 'startRunIdempotent');
    const reqId = randomUUID();
    const projectRes = await postRun({ workflow: 'quick-task', task: 'run in tree', workspace: 'project', clientRequestId: reqId });
    expect(projectRes.status).toBe(201);
    expect(idempotentSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ worktree: false }),
      expect.objectContaining({ id: reqId }),
    );
    expect((await postRun({ workflow: 'quick-task', task: 'run in tree', workspace: 'project', clientRequestId: reqId })).status).toBe(200);
    expect((await postRun({ workflow: 'quick-task', task: 'run in tree', workspace: 'owned', clientRequestId: reqId })).status).toBe(409);

    const startSpy = vi.spyOn(harness.manager, 'startRun');
    const ownedRes = await postRun({ workflow: 'quick-task', task: 'run isolated', workspace: 'owned' });
    expect(ownedRes.status).toBe(201);
    expect(startSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ worktree: true }));

    for (const bad of [
      { workflow: 'quick-task', task: 'shared', workspace: 'shared' },
      { workflow: 'quick-task', task: 'conflict', workspace: 'project', worktree: true },
      { workflow: 'quick-task', task: 'conflict2', workspace: 'owned', worktree: false },
      { workflow: 'quick-task', task: 'base', baseline: 'HEAD' },
      { workflow: 'quick-task', task: 'ctx', context: { text: 'extra' } },
    ]) {
      const res = await postRun(bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('closes CoreSessionController on server close even when no DelegationController is supplied', async () => {
    let markClosed!: () => void;
    const closed = new Promise<void>(resolve => { markClosed = resolve; });
    const closeSpy = vi.fn(async () => { markClosed(); });
    const coreOnly = {
      ...harness.controller,
      close: closeSpy,
      attachProject: vi.fn(() => () => {}),
      armDestroyRetries: vi.fn(),
      cleanupFor: vi.fn(() => undefined),
    } as unknown as CoreSessionController;
    const server = startServer({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
      sessionController: coreOnly,
    }, 0);
    await new Promise<void>(resolve => {
      if (server.listening) resolve();
      else server.once('listening', () => resolve());
    });
    await new Promise<void>(resolve => server.close(() => resolve()));
    await closed;
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('settles orphaned worker executions on POST /runs/wait (hearsay-tools/squawk#469 class)', async () => {
    const worker = await harness.spawnChild();
    harness.store.taskExecutions.commitTaskExecutionStart(worker.id, { subject: 'worker' });
    const settleSpy = vi.spyOn(harness.manager, 'settleOrphanedWorkerExecution');
    vi.spyOn(harness.manager, 'registerTaskWait').mockImplementation((parentId) => {
      const entry = {
        kind: WAIT_KIND.task,
        id: randomUUID(),
        source: WAIT_SOURCE.agent,
        via: WAIT_VIA.task_wait,
        registeredAt: FIXED_TIME,
        deadline: WAIT_DEADLINE,
        timeoutSeconds: 60,
        phase: WAIT_PHASE.open,
        turnId: 'turn-1',
        mode: 'one' as const,
        ids: [worker.id],
        for: ['settled'] as Array<'settled'>,
        relation: 'supervised' as const,
        revisions: [{ taskId: worker.id, revision: 0 }],
        outcomes: [],
      };
      harness.store.commitWait(parentId, entry);
      return entry;
    });

    const waited = await harness.request('POST', '/api/v1/runs/wait', {
      body: { ids: [worker.id], mode: 'one', for: ['settled'], timeoutSeconds: 60, holdSeconds: 1 },
    });
    expect(waited.status).toBe(200);
    expect(settleSpy).toHaveBeenCalledWith(worker.id);
  });

  it('serves POST /runs/cancel-wait and POST /discover on CoreSessionController with strict scope and operator isolation', async () => {
    const worker = await harness.spawnChild();
    const waitId = randomUUID();
    const otherWaitId = randomUUID();
    const makeWait = (id: string) => ({
      kind: WAIT_KIND.task,
      id,
      source: WAIT_SOURCE.agent,
      via: WAIT_VIA.task_wait,
      registeredAt: FIXED_TIME,
      deadline: WAIT_DEADLINE,
      timeoutSeconds: 60,
      phase: WAIT_PHASE.open,
      turnId: 'turn-1',
      mode: 'one' as const,
      ids: [worker.id],
      for: ['settled'] as Array<'settled'>,
      relation: 'supervised' as const,
      revisions: [{ taskId: worker.id, revision: 0 }],
      outcomes: [],
    });
    harness.store.commitWait(harness.parent.id, makeWait(waitId));
    harness.store.commitWait(worker.id, makeWait(otherWaitId));
    const cancelSpy = vi.spyOn(harness.manager, 'cancelWorkerWait').mockReturnValue({
      id: waitId,
      mode: 'one',
      workerIds: [worker.id],
      deadline: WAIT_DEADLINE,
      phase: 'wake-pending',
      reason: 'cancelled',
      outcomes: [],
    });

    // Allowed: cancelling a wait registered on the caller's own run.
    const cancelled = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      body: { waitId },
    });
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json() as { wait: { id: string; reason: string } }).wait).toMatchObject({
      id: waitId,
      reason: 'cancelled',
    });

    // Denied: another run's wait id and unknown wait id fail closed with 403 denied_scope.
    cancelSpy.mockClear();
    const otherRunCancel = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      body: { waitId: otherWaitId },
    });
    expect(otherRunCancel.status).toBe(403);
    expect(await otherRunCancel.json()).toMatchObject({ code: 'denied_scope' });
    expect(cancelSpy).not.toHaveBeenCalled();

    const unknownCancel = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      body: { waitId: randomUUID() },
    });
    expect(unknownCancel.status).toBe(403);
    expect(await unknownCancel.json()).toMatchObject({ code: 'denied_scope' });

    // Denied: caller without the wait permission cannot cancel a wait.
    const workerToken = harness.controller.credentials.issue('project', worker.id, randomUUID());
    const workerRecord = harness.store.getRun(worker.id)!;
    const workerDelegation = workerRecord.delegation as Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>;
    setRunStatus(harness.store, worker.id, RUN_STATUS.running, {
      delegation: { ...workerDelegation, permissions: [] },
    });
    const workerCancel = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      token: workerToken,
      body: { waitId: otherWaitId },
    });
    expect(workerCancel.status).toBe(403);
    expect(await workerCancel.json()).toMatchObject({ code: 'denied_scope' });

    // Allowed: a root task without the worker `wait` permission can still cancel its own peer wait,
    // while still denied when attempting to cancel a supervised or unknown wait.
    const peerWaitId = randomUUID();
    const peerId = randomUUID();
    const rootDelegation = harness.store.getRun(harness.parent.id)!.delegation as Extract<NonNullable<RunRecord['delegation']>, { role: 'root' }>;
    setRunStatus(harness.store, harness.parent.id, RUN_STATUS.running, {
      delegation: { ...rootDelegation, permissions: [] },
    });
    harness.store.commitWait(harness.parent.id, {
      ...makeWait(peerWaitId),
      ids: [peerId],
      for: ['message', 'settled'],
      relation: 'peer',
      revisions: [{ taskId: peerId, revision: 0 }],
    });
    const cancelPeerSpy = vi.spyOn(harness.manager, 'cancelPeerWait').mockImplementation((() => ({
      ...makeWait(peerWaitId),
      ids: [peerId],
      for: ['message', 'settled'],
      relation: 'peer',
      revisions: [{ taskId: peerId, revision: 0 }],
      phase: WAIT_PHASE.cancelled,
    })) as unknown as typeof harness.manager.cancelPeerWait);
    const peerCancelled = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      body: { waitId: peerWaitId },
    });
    expect(peerCancelled.status).toBe(200);
    expect(cancelPeerSpy).toHaveBeenCalledWith(harness.parent.id, peerWaitId);
    const supervisedWithoutGrant = await harness.request('POST', '/api/v1/runs/cancel-wait', {
      body: { waitId },
    });
    expect(supervisedWithoutGrant.status).toBe(403);
    expect(await supervisedWithoutGrant.json()).toMatchObject({ code: 'denied_scope' });
    setRunStatus(harness.store, harness.parent.id, RUN_STATUS.running, {
      delegation: rootDelegation,
    });

    // Allowed: read-only host discovery returns no session token, credentials, token paths, or env values.
    const discoverHarness = await createSessionHarness({
      providerStatus: async () => ({
        providers: [{ provider: 'claude', status: 'connected', enabled: true, profileId: 'default' }],
      }),
      modelCatalog: {
        get: async runner => ({
          runner, source: 'live', stale: false,
          models: [{ id: 'sonnet', label: 'Sonnet', description: 'Balanced', effortLevels: ['low', 'high'] }],
        }),
      },
    });
    try {
      const secretKeyRe = /(token|secret|password|passwd|apikey|api_key|credential|private_?key|access_?key|cookie|authorization|homepath|authpath|profileid|^env$)/i;
      const collectKeys = (value: unknown, out: string[] = []): string[] => {
        if (!value || typeof value !== 'object') return out;
        if (Array.isArray(value)) { for (const item of value) collectKeys(item, out); return out; }
        for (const [k, v] of Object.entries(value)) { out.push(k); collectKeys(v, out); }
        return out;
      };
      for (const body of [{ kind: 'runners' }, { kind: 'models', runner: 'claude' }]) {
        const res = await discoverHarness.request('POST', '/api/v1/discover', { body });
        expect(res.status).toBe(200);
        const payload = await res.json();
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain(discoverHarness.token);
        expect(collectKeys(payload).filter(key => secretKeyRe.test(key))).toEqual([]);
      }
    } finally {
      await discoverHarness.close();
    }

    // Denied: caller without spawn grant is refused with 403 denied_scope.
    const workerWithoutGrant = harness.store.getRun(worker.id)!;
    const { spawnGrant: _removed, ...withoutGrant } = workerWithoutGrant.delegation as Record<string, unknown>;
    setRunStatus(harness.store, worker.id, RUN_STATUS.running, { delegation: withoutGrant as RunRecord['delegation'] });
    const workerDiscover = await harness.request('POST', '/api/v1/discover', {
      token: workerToken,
      body: { kind: 'runners' },
    });
    expect(workerDiscover.status).toBe(403);
    expect(await workerDiscover.json()).toMatchObject({ code: 'denied_scope' });

    // Denied: allowWorkers: false refuses discovery with 409 incompatible_state.
    harness.store.updateRun(harness.parent.id, { allowWorkers: false });
    const workersOffDiscover = await harness.request('POST', '/api/v1/discover', {
      body: { kind: 'runners' },
    });
    expect(workersOffDiscover.status).toBe(409);
    expect(await workersOffDiscover.json()).toMatchObject({ code: 'incompatible_state' });
    harness.store.updateRun(harness.parent.id, { allowWorkers: true });

    // Operator behavior unchanged: cockpit does not expose either task-actor route (404).
    const cockpit = createApp({
      home: harness.home,
      repoRoot: harness.root,
      store: harness.store,
      manager: harness.manager,
      version: 'test',
      bootProjectId: 'project',
      providerAuth: connectedProviderAuth(),
    });
    expect((await cockpit.request('http://127.0.0.1/api/v1/runs/cancel-wait', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ waitId }),
    })).status).toBe(404);
    expect((await cockpit.request('http://127.0.0.1/api/v1/discover', {
      method: 'POST',
      headers: { host: '127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'runners' }),
    })).status).toBe(404);

    // Allowlist check: only POST /runs/cancel-wait and POST /discover join the allowlist; other verbs stay denied.
    expect(isTaskActorRouteAllowed('GET', '/api/v1/runs/0814.1/resolve')).toBe(true);
    expect(isTaskActorRouteAllowed('POST', '/api/v1/runs/0814.1/resolve')).toBe(false);
    expect(isTaskActorRouteAllowed('POST', '/api/v1/runs/cancel-wait')).toBe(true);
    expect(isTaskActorRouteAllowed('PUT', '/api/v1/runs/cancel-wait')).toBe(false);
    expect((await harness.request('GET', '/api/v1/runs/cancel-wait')).status).toBe(403);
    expect(isTaskActorRouteAllowed('POST', '/api/v1/discover')).toBe(true);
    expect(isTaskActorRouteAllowed('GET', '/api/v1/discover')).toBe(false);
  });

  describe('GET /runs/:id/brief (hearsay-tools/squawk#5700)', () => {
    const read = async (id: string, token = harness.token) => {
      const res = await harness.request('GET', `/api/v1/runs/${id}/brief`, { token });
      return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
    };
    const DENIED = { status: 403, text: JSON.stringify({ code: 'denied_scope', error: 'Worker scope denied' }) };
    const UNREADABLE = { status: 409, text: expect.stringContaining('"code":"unavailable"') };
    const tokenOf = (id: string) => harness.controller.credentials.issue('project', id, randomUUID());
    /** The store of a project where one record does not decode. */
    const unreadable = (id: string) => {
      const getRun = harness.store.getRun.bind(harness.store);
      vi.spyOn(harness.store, 'getRun').mockImplementation(one => one === id ? undefined : getRun(one));
      vi.spyOn(harness.store, 'isUnreadable').mockImplementation(one => one === id);
    };

    it.each([RUN_STATUS.running, RUN_STATUS.waiting])('gives a %s task its own brief, by id and by code', async (status) => {
      setRunStatus(harness.store, harness.parent.id, status);
      expect(await read(harness.parent.id)).toMatchObject({ status: 200, type: 'text/markdown; charset=utf-8', text: expect.stringContaining('> parent task') });
      const code = harness.store.getRun(harness.parent.id)!.squawkCode!;
      expect(await read(encodeURIComponent(`@${code}`))).toMatchObject({ status: 200, text: expect.stringContaining('> parent task') });
    });

    it('gives a worker its own brief without any grant, and refuses its parent\'s and its sibling\'s', async () => {
      const [child, sibling] = [await harness.spawnChild(), await harness.spawnChild()];
      const delegation = harness.store.getRun(child.id)!.delegation;
      if (delegation?.role !== 'worker') throw new Error('expected worker delegation');
      setRunStatus(harness.store, child.id, RUN_STATUS.running, { delegation: { ...delegation, permissions: [] } });
      const token = tokenOf(child.id);
      expect(await read(child.id, token)).toMatchObject({ status: 200, text: expect.stringContaining('> child work') });
      expect(await read(harness.parent.id, token)).toMatchObject(DENIED);
      expect(await read(sibling.id, token)).toMatchObject(DENIED);
      // The other reads of its own record stay refused.
      expect((await harness.request('GET', `/api/v1/runs/${child.id}`, { token })).status).toBe(403);
    });

    it('gives the direct parent the brief of its worker in every state, and refuses a peer and an unknown task alike', async () => {
      const child = await harness.spawnChild();
      for (const status of [RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting, RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled]) {
        setRunStatus(harness.store, child.id, status);
        expect(await read(child.id), status).toMatchObject({ status: 200, text: expect.stringContaining('> child work') });
      }
      const peer = harness.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', steps: [] });
      expect(await read(peer.id)).toMatchObject(DENIED);
      expect(await read(randomUUID())).toMatchObject(DENIED);
      harness.store.updateRun(peer.id, { delegation: { role: 'root', permissions: ['inspect'], receipts: [] } });
      expect(await read(peer.id)).toMatchObject(DENIED);
    });

    it('needs the inspect grant for a worker, and no messaging or worker switch', async () => {
      const child = await harness.spawnChild();
      harness.store.updateRun(harness.parent.id, { allowMessaging: false, allowWorkers: false });
      expect((await read(child.id)).status).toBe(200);
      expect((await read(harness.parent.id)).status).toBe(200);
      const current = harness.store.getRun(harness.parent.id)!.delegation;
      if (current?.role !== 'root') throw new Error('expected root delegation');
      harness.store.commitDelegation([{ id: harness.parent.id, delegation: { ...current, permissions: ['spawn'] } }]);
      harness.store.updateRun(child.id, { supervisorRunId: harness.parent.id });
      expect(await read(child.id)).toMatchObject(DENIED);
      expect((await read(harness.parent.id)).status).toBe(200);
    });

    it('refuses an actor that is not active, for itself and for its worker', async () => {
      const child = await harness.spawnChild();
      const refused = { status: 409, text: expect.stringContaining('incompatible_state') };
      harness.patchParentDelegation({ historyDeletion: 'pending' });
      expect(await read(harness.parent.id)).toMatchObject(refused);
      expect(await read(child.id)).toMatchObject(refused);
      harness.patchParentDelegation({ historyDeletion: undefined });
      for (const status of [RUN_STATUS.queued, RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled]) {
        setRunStatus(harness.store, harness.parent.id, status);
        expect(await read(harness.parent.id), status).toMatchObject(refused);
        expect(await read(child.id), status).toMatchObject(refused);
      }
    });

    it('answers 404 for its own deleted worker, and 403 to a task that never held its receipt', async () => {
      const child = await harness.spawnChild();
      const other = harness.store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
      setRunStatus(harness.store, other.id, RUN_STATUS.running, { delegation: { role: 'root', permissions: ['inspect'], receipts: [] } });
      const current = harness.store.getRun(harness.parent.id)!.delegation;
      if (current?.role !== 'root') throw new Error('expected root delegation');
      const deletion = { phase: 'pending' as const, revision: 0, resourceId: randomUUID(), generation: randomUUID() };
      harness.store.commitDelegation([{ id: harness.parent.id, delegation: { ...current, receipts: current.receipts.map(receipt => ({ ...receipt, deletion })) } }]);
      expect(await read(child.id)).toMatchObject({ status: 404, text: '{"error":"not found"}' });
      const getRun = harness.store.getRun.bind(harness.store);
      vi.spyOn(harness.store, 'getRun').mockImplementation(id => id === child.id ? undefined : getRun(id));
      expect(await read(child.id)).toMatchObject({ status: 404, text: '{"error":"not found"}' });
      expect(await read(child.id, tokenOf(other.id))).toMatchObject(DENIED);
    });

    it('answers unavailable for a worker record that does not decode, and refuses it to other tasks', async () => {
      const child = await harness.spawnChild();
      const sibling = await harness.spawnChild();
      setRunStatus(harness.store, sibling.id, RUN_STATUS.running);
      unreadable(child.id);
      expect(await read(child.id)).toMatchObject(UNREADABLE);
      expect(await read(child.id, tokenOf(sibling.id))).toMatchObject(DENIED);
    });

    it('answers unavailable to an actor whose own record does not decode', async () => {
      const child = await harness.spawnChild();
      unreadable(harness.parent.id);
      expect(await read(harness.parent.id)).toMatchObject(UNREADABLE);
      expect(await read(child.id)).toMatchObject(UNREADABLE);
    });
  });

  it('enforces exact 24-route bidirectional parity between TASK_ACTOR_ALLOWED_ROUTES, createTaskActorRoutes, and createRunsRoutes', () => {
    const taskRouter = createTaskActorRoutes({
      home: harness.home,
      modelCatalog: emptyDiscovery.modelCatalog,
      providerStatus: emptyDiscovery.providerStatus,
    });

    // 1. No ALL or wildcard (*) routes on the task-actor router.
    expect(taskRouter.routes.some(route => route.method === 'ALL' || route.path.includes('*'))).toBe(false);

    // 2. Deduplicated normalized (method, path) set of mounted routes equals TASK_ACTOR_ALLOWED_ROUTES (24 entries, no duplicates).
    const normalizePath = (path: string) => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path);
    const allowlistKeys = TASK_ACTOR_ALLOWED_ROUTES.map(route => `${route.method} ${normalizePath(route.path)}`);
    const allowlistSet = new Set(allowlistKeys);
    expect(TASK_ACTOR_ALLOWED_ROUTES).toHaveLength(24);
    expect(allowlistSet.size).toBe(24);

    const mountedSet = new Set(taskRouter.routes.map(route => `${route.method} ${normalizePath(route.path)}`));
    expect([...mountedSet].sort()).toEqual([...allowlistSet].sort());

    // 3. Every allowlist entry matches on /api/v1 and /api/v1/p/p1, matches a mounted handler, and agrees with the router on every HTTP verb.
    const allVerbs = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
    for (const { method, path } of TASK_ACTOR_ALLOWED_ROUTES) {
      const sample = path.replace(/:([A-Za-z0-9_]+)/g, 'sample-$1');
      expect(isTaskActorRouteAllowed(method, `/api/v1${sample}`), `${method} /api/v1${sample}`).toBe(true);
      expect(isTaskActorRouteAllowed(method, `/api/v1/p/p1${sample}`), `${method} /api/v1/p/p1${sample}`).toBe(true);
      const [matched] = taskRouter.router.match(method, sample);
      expect(matched.length, `router.match(${method}, ${sample})`).toBeGreaterThan(0);
      for (const verb of allVerbs) {
        const mounted = taskRouter.router.match(verb, sample)[0].length > 0;
        expect(isTaskActorRouteAllowed(verb, `/api/v1${sample}`), `${verb} /api/v1${sample}`).toBe(mounted);
        expect(isTaskActorRouteAllowed(verb, `/api/v1/p/p1${sample}`), `${verb} /api/v1/p/p1${sample}`).toBe(mounted);
      }
    }

    // 4. Cross-router exclusivity between operator and task-actor routers.
    const operatorRouter = createRunsRoutes({
      home: harness.home,
      capabilities: () => resolveCapabilities({ bindHost: '127.0.0.1' }),
      providerActionError: async () => null,
      resolveWorkspaceProfile: async () => ({ error: 'unused' }),
      openTerminal: async () => false,
      openFile: async () => false,
      openApp: async () => false,
    });
    const operatorSet = new Set(
      operatorRouter.routes
        .filter(route => route.method !== 'ALL')
        .map(route => `${route.method} ${normalizePath(route.path)}`),
    );
    for (const taskOnly of [
      'POST /runs/cancel-wait',
      'POST /discover',
      'POST /runs/:id/result/acknowledge',
      'GET /runs/:id/conversation',
      'GET /runs/:id/conversation/search',
    ]) {
      expect(operatorSet.has(taskOnly), `operator router must omit ${taskOnly}`).toBe(false);
      expect(mountedSet.has(taskOnly), `task-actor router must mount ${taskOnly}`).toBe(true);
    }
    for (const operatorOnly of [
      'PATCH /runs/:id',
      'POST /runs/:id/finish',
      'POST /runs/:id/archive',
      'POST /runs/:id/pr',
      'POST /runs/:id/worker-destroy',
      'POST /runs/:id/remove-worktree',
      'GET /run-summaries/archived',
      'POST /runs/:id/squawk',
      'POST /run-summaries/squawk',
    ]) {
      expect(mountedSet.has(operatorOnly), `task-actor router must omit ${operatorOnly}`).toBe(false);
      expect(operatorSet.has(operatorOnly), `operator router must mount ${operatorOnly}`).toBe(true);
    }
  });
});

describe('task actor spawn without a registered task-spawn gate', () => {
  it('fails closed with 403 denied_scope when task-spawn registry is sealed with zero gates', async () => {
    vi.resetModules();
    const registry = await import('./task-spawn-registry.ts');
    registry.sealTaskSpawnGates();
    const { authorizeTaskSpawn, authorizeTaskSpawnReplay } = await import('./task-actor-policy.ts');
    const { CredentialRegistry } = await import('./session-credentials.ts');
    const root = mkdtempSync(join(tmpdir(), 'cez-no-gate-'));
    const store = openTestRunStore(projectPaths(root).write, { keepLive: true });
    try {
      const parent = store.createRun({ title: 'p', task: 'p', workflow: 'quick-task', steps: [] });
      setRunStatus(store, parent.id, RUN_STATUS.running, {
        delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
      });
      const creds = new CredentialRegistry();
      const token = creds.issue('project', parent.id, randomUUID());
      const caller = creds.authenticate(token)!;
      expect(() => authorizeTaskSpawn(caller, store.getRun(parent.id)!, 'project', id => store.getRun(id), 'owned-isolated'))
        .toThrow(/Worker scope denied/);
      expect(() => authorizeTaskSpawnReplay(caller, store.getRun(parent.id)!, 'project'))
        .toThrow(/Worker scope denied/);
      creds.close();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
