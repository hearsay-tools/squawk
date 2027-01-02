// real-clock: exercises real loopback HTTP, session IPC, SQLite run store, and parked task wait timers
import '../features/conversations/boot.testkit.ts';
import '../features/workers/task-spawn.testkit.ts';
import '../ci-wait/tools.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../core-registries.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, type ServerType } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { ownedWorkspace } from '@open-mercato/cezar-contract/delegation';
import { taskRemoveResultSchema } from '@open-mercato/cezar-contract/run-requests';
import { taskResultSchema } from '@open-mercato/cezar-contract/task-result';
import { taskWaitHttpResponseSchema } from '@open-mercato/cezar-contract/task-wait';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CiToolController, type SquawkToolHandlers } from '../ci-wait/controller.ts';
import { createCiMcpServer } from '../ci-wait/mcp.ts';
import { agentTool } from '../ci-wait/tool-registry.ts';
import { squawkToolNames } from '../ci-wait/tools.ts';
import type { AgentEvent, AgentRunner, AgentSession } from '../core/agent-runner.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { CoreSessionController } from '../core/session-controller.ts';
import { workspaceKinds } from '../features/workers/workspace-kinds.ts';
import { createOrchestratorMcpServer } from '../features/mcp/tools.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { openTestRunStore } from '../runs/run-store-open.testkit.ts';
import { readPersistedRuns, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { createRunManager } from '../server/engine-run-manager.testkit.ts';
import { connectedProviderAuth } from '../server/provider-auth.testkit.ts';
import { createApp } from '../server/server.ts';
import { createSessionRunsRouter } from '../server/session-runs-mount.ts';
import * as taskWait from '../server/task-wait.ts';
import { registerProject, removeProject } from '../workspace/projects.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { taskCleanups } from '../workspaces/task-cleanup.ts';
import { reconcileTaskWait } from '../workflows/run/task-wait-reconcile.ts';
import type { RunManager } from '../workflows/run.ts';
import { noWaitNudge } from '../workflows/turn-end.ts';
import { QUICK_TASK_WORKFLOW } from '../workflows/types.ts';
import { runTaskCommand, type TaskIo } from './cli.ts';
import { TASK_TOOL_WAIT_TIMEOUT_MS } from './task-tools.ts';

sealTestRunners(claudeRunner);

interface ParsedToolCall {
  isError: boolean;
  text: string;
  json: Record<string, unknown>;
}

const STUB_HANDLERS: SquawkToolHandlers = {
  registerWait: async () => ({ answer: { ok: false, code: 'unavailable', message: 'stub' } }),
  ask: async () => ({ ok: false, code: 'unavailable', message: 'stub' }),
  cancelWait: async () => ({ cancelled: false, code: 'not_found', message: 'stub' }),
  finishTurn: async () => ({ ok: false, code: 'unavailable', message: 'stub' }),
};

function ipcRequest(env: NodeJS.ProcessEnv, path: string, body?: unknown): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath: env.HSQ_TOOL_SOCKET!,
      path,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: `Bearer ${env.HSQ_TOOL_TOKEN!}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

function enqueuePeerMessage(h: DualSurfaceHarness, senderRunId: string, text: string, hashChar: string): void {
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  const existing = h.store.getRun(h.parentId)?.delegation?.role === 'root'
    ? (h.store.getRun(h.parentId)!.delegation as { conversation?: { messages: unknown[]; outcomes: unknown[] } }).conversation
    : undefined;
  h.store.commitConversation(h.parentId, {
    messages: [...(existing?.messages ?? []) as never[], {
      id, senderRunId, recipientRunId: h.parentId, kind: 'progress', text, createdAt, requestHash: hashChar.repeat(64), state: 'accepted',
    }],
    outcomes: [...(existing?.outcomes ?? []) as never[]],
  }, {
    recipientRunId: h.parentId,
    input: {
      id, source: agentInputSchema.shape.source.enum.agent, parentRunId: h.parentId, text, createdAt,
      conversation: { senderRunId, recipientRunId: h.parentId, kind: 'progress', relationship: 'peer' },
    },
  });
}

function parseMcpResult(result: unknown): ParsedToolCall {
  const obj = (result && typeof result === 'object' ? result : {}) as {
    isError?: unknown;
    content?: Array<{ type: string; text?: string }>;
  };
  const text = obj.content?.find((block) => block.type === 'text')?.text ?? '{}';
  const firstLine = text.split('\n')[0] ?? '{}';
  return {
    isError: obj.isError === true,
    text,
    json: JSON.parse(firstLine) as Record<string, unknown>,
  };
}

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: root, stdio: 'ignore' });
}

function readRawWaitsJson(dataDir: string, runId: string): Array<Record<string, unknown>> {
  const persisted = readPersistedRuns(dataDir).find((row: { id?: string }) => row.id === runId) as { waits?: Array<Record<string, unknown>> } | undefined;
  return persisted?.waits ?? [];
}

/** In-memory runner whose sessions stay open until closed or finished, recording every delivered turn. */
function makeControllableRunner() {
  const deliveredPrompts = new Map<string, string[]>();
  const completedTurns = new Map<string, number>();
  let inFlightDeliveries = 0;
  const sessions = new Map<string, {
    emit(event: AgentEvent): void;
    close(): void;
  }>();
  const runner: AgentRunner = {
    backend: 'claude',
    specSupport: claudeRunner.specSupport,
    systemPromptOnResume: claudeRunner.facts.systemPromptOnResume,
    async interrupt() {},
    run: async () => ({ text: 'ok', exitCode: 0, toolCalls: [], tokensUsed: 0 }),
    startSession(spec, onEvent, hooks) {
      const runId = spec.env?.HSQ_TASK_ID ?? 'unknown';
      deliveredPrompts.set(runId, [spec.userPrompt]);
      let open = true;
      let finish!: (value: { text: string; exitCode: number; toolCalls: []; tokensUsed: number }) => void;
      const result = new Promise<{ text: string; exitCode: number; toolCalls: []; tokensUsed: number }>((resolve) => { finish = resolve; });
      const emit = (event: AgentEvent) => onEvent?.(event);
      const close = () => {
        if (!open) return;
        open = false;
        emit({ type: 'done' });
        finish({ text: 'done', exitCode: 0, toolCalls: [], tokensUsed: 0 });
      };
      sessions.set(runId, { emit, close });
      inFlightDeliveries += 1;
      queueMicrotask(() => {
        inFlightDeliveries -= 1;
        if (!open) return;
        emit({ type: 'session', sessionId: `sess-${runId}`, resumed: false });
        emit({ type: 'text', text: 'ready' });
        emit({ type: 'turn-end' });
        hooks?.onAgentInputReady?.();
      });
      const deliver = (parts: ReadonlyArray<{ type: string; text?: string }>) => {
        const text = parts.map((p) => (p.type === 'text' ? (p.text ?? '') : '')).join('\n');
        deliveredPrompts.set(runId, [...(deliveredPrompts.get(runId) ?? []), text]);
        inFlightDeliveries += 1;
        // bound: yields past sendAgentMessage promise settlement before emitting the reply turn-end
        setTimeout(() => {
          inFlightDeliveries -= 1;
          if (!open) return;
          emit({ type: 'text', text: 'ack' });
          emit({ type: 'turn-end' });
          hooks?.onAgentInputReady?.();
          completedTurns.set(runId, (completedTurns.get(runId) ?? 0) + 1);
        }, 10);
      };
      const session: AgentSession = {
        get open() { return open; },
        result,
        sendMessage(parts) {
          if (!open) return false;
          deliver(parts);
          return true;
        },
        sendAgentMessage(parts) {
          if (!open) return false;
          deliver(parts);
          return Promise.resolve();
        },
        discardQueuedMessages() {},
        holdsHumanInput: () => false,
        end: close,
        interrupt: close,
      };
      return session;
    },
  };
  return { runner, deliveredPrompts, completedTurns, inFlight: () => inFlightDeliveries, sessions };
}

// bound: hang guard for real async session turn-end and wait-resolution transitions
async function until(predicate: () => boolean, timeoutMs = 15_000, detail?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    // bound: exits when predicate holds or the 15s deadline expires
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms${detail ? ` (${detail()})` : ''}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

interface DualSurfaceHarness {
  root: string;
  dataDir: string;
  projectId: string;
  store: RunStore;
  manager: ReturnType<typeof createRunManager>;
  parentId: string;
  sessionClient: Client;
  operatorClient: Client;
  sessionController: CoreSessionController;
  sessionCredEnv: Record<string, string>;
  origin: string;
  toolController: CiToolController;
  deliveredPrompts: Map<string, string[]>;
  completedTurns: Map<string, number>;
  isQuiet(): boolean;
  settleChild(childId: string, status?: typeof RUN_STATUS.done | typeof RUN_STATUS.review): Promise<void>;
  materializeChild(childId: string): Promise<{ path: string; branch: string }>;
  close(): Promise<void>;
}

async function createDualSurfaceHarness(): Promise<DualSurfaceHarness> {
  const savedDryRun = process.env.HSQ_DRY_RUN;
  process.env.HSQ_DRY_RUN = '1';
  const root = mkdtempSync(join(tmpdir(), 'hsq-task-tools-'));
  initGitRepo(root);
  const home = testHome();
  const entry = await registerProject(root, 'local', home);
  const dataDir = projectPaths(root).write;
  const store = openTestRunStore(dataDir);
  const controllable = makeControllableRunner();
  const semaphore = new WorkspaceSemaphore({ home, initial: { maxParallel: 4 } });
  const manager = createRunManager(store, root, {
    createRunner: async () => controllable.runner,
    home,
    semaphore,
  });
  vi.spyOn(manager as RunManager, 'delegationExecutionSettings').mockReturnValue({
    cwd: root,
    runner: 'claude',
    model: 'opus',
    effort: 'high',
    agentProfile: 'default',
    accountBinding: { provider: 'claude', profileId: 'default', homePath: root, claudeLayout: { kind: 'relocated' } },
  });

  // Start a real live parent run so task_wait can park and wake on the parent session.
  const parent = manager.startRun(QUICK_TASK_WORKFLOW, {
    task: 'parent coordinator',
    runner: 'claude',
    worktree: false,
  });
  store.updateRun(parent.id, { worktreePath: root });
  store.commitDelegation([{
    id: parent.id,
    delegation: {
      role: 'root',
      permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'],
      receipts: [],
    },
  }]);
  await until(() => store.getRun(parent.id)?.status === RUN_STATUS.waiting && controllable.inFlight() === 0);

  const sessionController = await CoreSessionController.start({
    cleanup: taskCleanups(),
    buildTaskRoutes: createSessionRunsRouter({
      home,
      modelCatalog: {
        get: async () => ({ runner: 'claude', models: [], source: 'unavailable' as const, stale: true }),
      },
      providerStatus: async () => ({ providers: [] }),
      workerCleanup: taskCleanups(),
    }),
  });
  sessionController.attachProject({
    id: entry.id,
    root,
    dataDir,
    home,
    store,
    manager,
  });

  // Outside HTTP cockpit server + outside MCP client (operator actor).
  const app = createApp({
    home,
    repoRoot: root,
    bootProjectId: entry.id,
    store,
    manager,
    version: '0.0.0-test',
    providerAuth: connectedProviderAuth(),
  });
  const server = await new Promise<ServerType>((resolve) => {
    const started = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(started));
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const issued = sessionController.credentials.issue(entry.id, parent.id, 'root');
  const sessionCredEnv: Record<string, string> = {
    HSQ_TASK_ID: parent.id,
    HSQ_PROJECT_ID: entry.id,
    HSQ_COCKPIT_URL: origin,
    HSQ_DELEGATION_URL: sessionController.sessionUrl ?? `${sessionController.origin}/api/v1`,
    HSQ_DELEGATION_TOKEN: issued,
    HSQ_AUTOMATIONS: '0',
  };

  // Session tool controller + session MCP client (task actor).
  const toolController = await CiToolController.start();
  const provisioned = toolController.provision(STUB_HANDLERS, sessionCredEnv);
  const mcpEnv: NodeJS.ProcessEnv = { ...sessionCredEnv, ...provisioned.env };
  const savedEnvSnapshot: Record<string, string | undefined> = {};
  for (const key of ['HSQ_TOOL_SOCKET', 'HSQ_TOOL_TOKEN', 'HSQ_DELEGATION_URL', 'HSQ_DELEGATION_TOKEN']) {
    savedEnvSnapshot[key] = process.env[key];
  }
  process.env.HSQ_TOOL_SOCKET = provisioned.env.HSQ_TOOL_SOCKET;
  process.env.HSQ_TOOL_TOKEN = provisioned.env.HSQ_TOOL_TOKEN;
  process.env.HSQ_TOOL_SOCKET = provisioned.env.HSQ_TOOL_SOCKET;
  process.env.HSQ_TOOL_TOKEN = provisioned.env.HSQ_TOOL_TOKEN;

  const sessionServer = await createCiMcpServer(mcpEnv);
  const [sessionClientTransport, sessionServerTransport] = InMemoryTransport.createLinkedPair();
  const sessionClient = new Client({ name: 'test-session-agent', version: '1.0.0' });
  await Promise.all([sessionServer.connect(sessionServerTransport), sessionClient.connect(sessionClientTransport)]);

  const operatorServer = createOrchestratorMcpServer({
    origin,
    version: '0.0.0-test',
    heartbeatMs: 50,
    holdSeconds: 1,
  });
  const [operatorClientTransport, operatorServerTransport] = InMemoryTransport.createLinkedPair();
  const operatorClient = new Client({ name: 'test-outside-client', version: '1.0.0' });
  await Promise.all([operatorServer.connect(operatorServerTransport), operatorClient.connect(operatorClientTransport)]);

  return {
    root,
    dataDir,
    projectId: entry.id,
    store,
    manager,
    parentId: parent.id,
    sessionClient,
    operatorClient,
    sessionController,
    sessionCredEnv,
    origin,
    toolController,
    deliveredPrompts: controllable.deliveredPrompts,
    completedTurns: controllable.completedTurns,
    isQuiet: () => controllable.inFlight() === 0
      && store.getRun(parent.id)?.status === RUN_STATUS.waiting
      && (store.getRun(parent.id)?.agentInputs ?? []).every((i) => Boolean(i.deliveredAt)),
    async settleChild(childId, status = RUN_STATUS.done) {
      if (manager.isActive(childId)) {
        if (store.getRun(childId)?.status === RUN_STATUS.waiting) {
          manager.finish(childId);
        } else {
          manager.cancel(childId);
        }
        await until(
          () => !manager.isActive(childId),
          15_000,
          () => `id=${childId} status=${store.getRun(childId)?.status} active=${manager.isActive(childId)}`,
        );
      }
      const existing = store.taskExecutions.readTaskExecution(childId);
      const generation = !existing || existing.phase === 'queued'
        ? store.taskExecutions.commitTaskExecutionStart(childId, { subject: 'worker' })
        : existing.generation;
      setRunStatus(store, childId, status, { finishedAt: new Date().toISOString() });
      if (existing?.phase !== 'complete') {
        store.taskExecutions.commitTaskExecutionComplete(childId, generation);
      }
      manager.reconcileWorkerWaits();
    },
    async materializeChild(childId) {
      const record = store.getRun(childId)!;
      if (record.delegation?.role !== 'worker') throw new Error('expected worker delegation');
      const ws = ownedWorkspace(record.delegation.workspace);
      await workspaceKinds['owned-isolated'].openForLaunch({ repoRoot: root, dataDir, run: record, parentCwd: root, firstLaunch: true });
      store.updateRun(childId, { worktreePath: ws.path, branch: ws.branch });
      return { path: ws.path, branch: ws.branch };
    },
    async close() {
      await sessionClient.close().catch(() => {});
      await sessionServer.close().catch(() => {});
      await operatorClient.close().catch(() => {});
      await operatorServer.close().catch(() => {});
      provisioned.revoke();
      await toolController.close().catch(() => {});
      await sessionController.close().catch(() => {});
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      manager.dispose();
      for (const session of controllable.sessions.values()) session.close();
      // bound: teardown drain after manager.dispose() before closing SQLite store
      await until(() => store.queries.listRuns().every((r) => !manager.isActive(r.id)), 5_000).catch(() => {});
      store.close();
      await removeProject(entry.id, home).catch(() => {});
      rmSync(root, { recursive: true, force: true });
      for (const [key, value] of Object.entries(savedEnvSnapshot)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
      else process.env.HSQ_DRY_RUN = savedDryRun;
    },
  };
}

describe('E6 S4 unified task_* MCP surface and task_wait parking (hearsay-tools/squawk#4808)', { timeout: 30_000 }, () => {
  const closers: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of closers.splice(0).reverse()) await close();
  });

  it('matches GET /api/v1/tools with squawkToolNames(env), strips ambient outer credentials, and sets 35s timeout on task_wait', async () => {
    expect(agentTool('task_wait')?.timeoutMs).toBe(TASK_TOOL_WAIT_TIMEOUT_MS);
    expect(TASK_TOOL_WAIT_TIMEOUT_MS).toBe(35_000);

    const savedUrl = process.env.HSQ_DELEGATION_URL;
    const savedTok = process.env.HSQ_DELEGATION_TOKEN;
    const savedAuto = process.env.HSQ_AUTOMATIONS;
    const validToken = 'a'.repeat(43);
    const credEnv: Record<string, string> = {
      HSQ_AUTOMATIONS: '0',
      HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
      HSQ_DELEGATION_TOKEN: validToken,
    };
    process.env.HSQ_DELEGATION_URL = credEnv.HSQ_DELEGATION_URL;
    process.env.HSQ_DELEGATION_TOKEN = validToken;
    process.env.HSQ_AUTOMATIONS = '1';

    const controller = await CiToolController.start();
    closers.push(async () => {
      await controller.close();
      if (savedUrl === undefined) delete process.env.HSQ_DELEGATION_URL;
      else process.env.HSQ_DELEGATION_URL = savedUrl;
      if (savedTok === undefined) delete process.env.HSQ_DELEGATION_TOKEN;
      else process.env.HSQ_DELEGATION_TOKEN = savedTok;
      if (savedAuto === undefined) delete process.env.HSQ_AUTOMATIONS;
      else process.env.HSQ_AUTOMATIONS = savedAuto;
    });

    const withCreds = controller.provision(STUB_HANDLERS, credEnv);
    const withoutCreds = controller.provision(STUB_HANDLERS, { HSQ_AUTOMATIONS: '0' });
    closers.push(() => { withCreds.revoke(); withoutCreds.revoke(); });
    const fetchToolNames = async (env: NodeJS.ProcessEnv) =>
      (JSON.parse((await ipcRequest(env, '/api/v1/tools')).body) as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name);

    expect(await fetchToolNames(withCreds.env)).toEqual(squawkToolNames(credEnv));
    expect(await fetchToolNames(withoutCreds.env)).toEqual(squawkToolNames({ HSQ_AUTOMATIONS: '0' }));
    expect(await fetchToolNames(withoutCreds.env)).not.toContain('task_wait');
    expect(await fetchToolNames(withoutCreds.env)).not.toContain('task_start');
  });

  it('provides contract parity across session and outside MCP for task_start, task_wait, task_result, and task_remove, and rejects park input', async () => {
    const h = await createDualSurfaceHarness();
    closers.push(() => h.close());

    const callSession = async (name: string, args: Record<string, unknown> = {}) =>
      parseMcpResult(await h.sessionClient.callTool({ name, arguments: args }));
    const callOperator = async (name: string, args: Record<string, unknown> = {}) =>
      parseMcpResult(await h.operatorClient.callTool({ name, arguments: args }));

    // 1. task_start parity (outside MCP adds top-level project).
    const sessionReqId = randomUUID();
    const opReqId = randomUUID();
    const sStart = await callSession('task_start', { task: 'child work', requestId: sessionReqId, workspace: 'owned', baseline: 'HEAD' });
    const oStart = await callOperator('task_start', { project: h.projectId, task: 'operator work', requestId: opReqId, worktree: false });
    expect(sStart.isError, sStart.text).toBe(false);
    expect(oStart.isError, oStart.text).toBe(false);
    const childId = sStart.json.id as string;
    const opRunId = oStart.json.id as string;
    expect(sStart.json.project).toBeUndefined();
    expect(oStart.json.project).toBe(h.projectId);
    expect(Object.keys(sStart.json).sort()).toEqual(
      Object.keys(oStart.json).filter((key) => key !== 'project').sort(),
    );
    expect(h.store.getRun(childId)?.supervisorRunId).toBe(h.parentId);

    // Retry safety with the same requestId returns created: false; invalid workspace/requestId rejected at input schema.
    const sRetry = await callSession('task_start', { task: 'child work', requestId: sessionReqId, workspace: 'owned', baseline: 'HEAD' });
    expect(sRetry.isError).toBe(false);
    expect(sRetry.json).toMatchObject({ id: childId, created: false });
    expect(await callSession('task_start', { task: 'bad ws', workspace: 'project' })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });
    expect(await callSession('task_start', { task: 'bad req', requestId: 'not-a-uuid' })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });

    // Only the user sets the timer wake-up limit (hearsay-tools/squawk#188).
    for (const refused of [await callSession('task_start', { task: 'poll', wakeLimit: 'none' }), await callOperator('task_start', { project: h.projectId, task: 'poll', wakeLimit: 'none' })]) {
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('wakeLimit');
    }

    // Session task_list, task_status, task_history_*, task_diff, task_send work without `project`.
    const listed = await callSession('task_list');
    expect(listed.isError).toBe(false);
    expect((listed.json.runs as Array<{ id: string }>).map((r) => r.id)).toContain(childId);

    const childCode = sStart.json.squawkCode as string;
    expect(childCode).toMatch(/^\d{4,}\.\d+$/);
    const status = await callSession('task_status', { id: `@${childCode}` });
    expect(status.isError).toBe(false);
    expect(status.json.id).toBe(childId);
    expect(status.json).not.toHaveProperty('brief');

    // includeBrief adds the brief of a supervised task; a task gets only the brief of itself.
    const withBrief = await callSession('task_status', { id: `@${childCode}`, includeBrief: true });
    expect(withBrief.json).toMatchObject({ id: childId, status: expect.any(String), brief: expect.stringContaining('> child work') });
    const own = await callSession('task_status', { id: h.parentId, includeBrief: true });
    expect(own.isError, own.text).toBe(false);
    expect(own.json).toEqual({ id: h.parentId, brief: expect.stringContaining('No report yet') });
    expect(await callSession('task_status', { id: h.parentId })).toMatchObject({ isError: true, json: { code: 'denied_scope' } });
    expect(await callSession('task_status', { id: opRunId, includeBrief: true })).toMatchObject({ isError: true, json: { code: 'denied_scope' } });
    const operatorBrief = await callOperator('task_status', { project: h.projectId, id: opRunId, includeBrief: true });
    expect(operatorBrief.json).toMatchObject({ id: opRunId, brief: expect.stringContaining('> operator work') });

    // hearsay-tools/squawk#6369: a supervisor searches and reads its worker's conversation, by ID or code.
    const found = await callSession('task_history_search', { id: `@${childCode}`, query: 'CHILD work' });
    expect(found.isError, found.text).toBe(false);
    expect(found.json).toMatchObject({ taskId: childId, matches: [{ number: 0, speaker: 'user' }] });
    const page = await callSession('task_history_read', { id: childId, around: 0, includeTools: true, maxChars: 500 });
    expect(page.isError, page.text).toBe(false);
    expect((page.json.entries as unknown[])[0]).toMatchObject({ number: 0, text: 'child work' });
    for (const id of [opRunId, h.parentId, randomUUID()]) {
      expect(await callSession('task_history_read', { id, around: 0 })).toMatchObject({ isError: true, json: { code: 'denied_scope' } });
      expect(await callSession('task_history_search', { id, query: 'work' })).toMatchObject({ isError: true, json: { code: 'denied_scope' } });
    }
    expect(await callSession('task_history_read', {})).toMatchObject({ isError: true, json: { code: 'invalid_input' } });
    expect(await callSession('task_history_read', { id: childId, around: 1, before: 2 })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });
    expect(await callSession('task_history_search', { id: childId, query: '  ' })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });

    await until(() => h.store.getRun(childId)?.status === RUN_STATUS.waiting);
    const sent = await callSession('task_send', { id: childCode, resume: true, text: 'follow-up without project' });
    expect(sent.isError, sent.text).toBe(false);
    // The worker's conversation holds what its supervisor sent, with the supervisor as its sender.
    const resumed = await callSession('task_history_search', { id: childId, query: 'follow-up without' });
    expect(resumed.json).toMatchObject({ matches: [{ speaker: 'agent', from: h.parentId, excerpt: 'follow-up without project' }] });
    expect(sent.json).toMatchObject({ id: childId, delivery: expect.any(String) });

    // 2. Both surfaces reject `park` input.
    const sPark = await callSession('task_wait', { ids: [childId], park: true });
    const oPark = await callOperator('task_wait', { project: h.projectId, ids: [opRunId], park: true });
    expect(sPark.isError).toBe(true);
    expect(oPark.isError).toBe(true);
    expect(sPark.json.code).toBe('invalid_input');
    expect(oPark.json.code).toBe('invalid_input');

    // 3. Outside MCP task_wait unmatched issues exactly ONE short hold (even with timeoutSeconds: 120) and NEVER parks.
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const oTimedOut = await callOperator('task_wait', { project: h.projectId, ids: [opRunId], for: ['settled'], timeoutSeconds: 120 });
    expect(fetchSpy.mock.calls.filter(([url, init]) => String(url).endsWith('/runs/wait') && init?.method === 'POST')).toHaveLength(1);
    fetchSpy.mockRestore();
    expect(oTimedOut.isError).toBe(false);
    expect(oTimedOut.json).toMatchObject({ project: h.projectId, done: false, timedOut: true, for: ['settled'], mode: 'any' });
    expect(oTimedOut.json.parked).toBeUndefined();
    expect(h.store.getRun(opRunId)?.waits ?? []).toEqual([]);

    // 4. Inline match on BOTH surfaces: session matches AFTER the hold starts (in-hold transition, no parked wait); outside MCP adds project.
    const subscribeSpy = vi.spyOn(h.store.lifecycle, 'subscribe');
    const subsBefore = subscribeSpy.mock.calls.length;
    const sMatchPromise = callSession('task_wait', { ids: [childCode], for: ['settled'], timeoutSeconds: 5 });
    await until(() => subscribeSpy.mock.calls.length > subsBefore);
    subscribeSpy.mockRestore();
    await h.settleChild(childId, RUN_STATUS.done);
    await h.settleChild(opRunId, RUN_STATUS.done);
    const sMatch = await sMatchPromise;
    const oMatch = await callOperator('task_wait', { project: h.projectId, ids: [opRunId], for: ['settled'], timeoutSeconds: 5 });
    expect(sMatch.isError).toBe(false);
    expect(oMatch.isError).toBe(false);
    expect((h.store.getRun(h.parentId)?.waits ?? []).filter((w) => w.kind === WAIT_KIND.task)).toEqual([]);
    const parsedSessionWait = taskWaitHttpResponseSchema.parse(sMatch.json);
    const { project: opWaitProject, ...opWaitBody } = oMatch.json;
    expect(opWaitProject).toBe(h.projectId);
    const parsedOpWait = taskWaitHttpResponseSchema.parse(opWaitBody);
    expect(parsedSessionWait).toMatchObject({ done: true, timedOut: false, for: ['settled'], mode: 'any' });
    expect(parsedOpWait).toMatchObject({ done: true, timedOut: false, for: ['settled'], mode: 'any' });
    expect(parsedSessionWait.runs[0]).toMatchObject({ id: childId, matched: true, reason: 'settled' });
    expect(parsedOpWait.runs[0]).toMatchObject({ id: opRunId, matched: true, reason: 'settled' });

    // 5. task_result parity (outside MCP adds top-level project).
    const sRes = await callSession('task_result', { id: `@${childCode}` });
    const oRes = await callOperator('task_result', { project: h.projectId, id: opRunId });
    expect(sRes.isError).toBe(false);
    expect(oRes.isError).toBe(false);
    expect(taskResultSchema.parse(sRes.json).taskId).toBe(childId);
    const { project: opResProject, ...opResBody } = oRes.json;
    expect(opResProject).toBe(h.projectId);
    expect(taskResultSchema.parse(opResBody).taskId).toBe(opRunId);
    expect(h.store.getRun(h.parentId)?.workerAcknowledgements?.some((a) => a.workerId === childId)).toBe(true);

    // 6. task_diff & task_remove parity + task-actor default discardWork: false guard.
    const ws = await h.materializeChild(childId);
    writeFileSync(join(ws.path, 'dirty.txt'), 'uncommitted');
    const diff = await callSession('task_diff', { id: childId, stat: true });
    expect(diff.isError, diff.text).toBe(false);
    expect(diff.json.id).toBe(childId);
    const sRefused = await callSession('task_remove', { id: childId });
    expect(sRefused.isError, sRefused.text).toBe(false);
    expect(taskRemoveResultSchema.parse(sRefused.json)).toMatchObject({
      id: childId,
      state: 'incomplete',
      removedWorktree: false,
      removedHistory: false,
      work: expect.objectContaining({ uncommittedFiles: 1 }),
    });
    expect(existsSync(ws.path)).toBe(true);

    const sRemoved = await callSession('task_remove', { id: childId, discardWork: true });
    expect(sRemoved.isError).toBe(false);
    expect(taskRemoveResultSchema.parse(sRemoved.json)).toMatchObject({
      id: childId,
      state: 'complete',
      removedWorktree: true,
      removedHistory: false,
    });
    expect(existsSync(ws.path)).toBe(false);
    expect(h.store.getRun(childId)).toBeDefined();

    const oRemoved = await callOperator('task_remove', { project: h.projectId, id: opRunId });
    expect(oRemoved.isError).toBe(false);
    const { project: opRemProject, ...opRemBody } = oRemoved.json;
    expect(opRemProject).toBe(h.projectId);
    expect(taskRemoveResultSchema.parse(opRemBody)).toMatchObject({
      id: opRunId,
      state: 'complete',
      removedHistory: true,
    });
    expect(h.store.getRun(opRunId)).toBeUndefined();

    // 7. task_stop works on a live supervised child without `project`.
    const stopStart = await callSession('task_start', { task: 'cancel me', workspace: 'shared' });
    expect(stopStart.isError).toBe(false);
    const stopChildId = stopStart.json.id as string;
    await until(() => h.store.getRun(stopChildId)?.status === RUN_STATUS.waiting);
    const stopped = await callSession('task_stop', { id: stopChildId });
    expect(stopped.isError, stopped.text).toBe(false);
    expect(stopped.json).toMatchObject({ id: stopChildId, cancelled: true });
  });

  it('parks a task actor on unmatched task_wait, deduplicates repeats, persists via cezar_wait on disk, and wakes on resolution and on deadline', async () => {
    const h = await createDualSurfaceHarness();
    closers.push(() => h.close());

    const callSession = async (name: string, args: Record<string, unknown> = {}) =>
      parseMcpResult(await h.sessionClient.callTool({ name, arguments: args }));

    const started = await callSession('task_start', { task: 'long child', workspace: 'shared' });
    expect(started.isError, started.text).toBe(false);
    const childId = started.json.id as string;
    // Wait until the child is active/waiting and parent has drained any fallback question turn.
    await until(() => h.store.getRun(childId)?.status === RUN_STATUS.waiting && h.isQuiet());

    // 1. Deadline wake + pre-hold deduplication (B1 regression): timeoutSeconds: 2 holds 2 s then parks
    // with a 2 s deadline; an immediate repeat arrives with < 2 s left and must deduplicate BEFORE entering
    // holdTaskWait so it returns the exact open waitId & deadline unconditionally without expiring it.
    const beforePrompts = h.deliveredPrompts.get(h.parentId)?.length ?? 0;
    const hold = vi.spyOn(taskWait, 'holdTaskWait');
    const deadlineWait = await callSession('task_wait', { ids: [childId], for: ['settled'], timeoutSeconds: 2 });
    expect(hold).toHaveBeenCalledOnce();
    expect(deadlineWait.isError).toBe(false);
    const deadlineParsed = taskWaitHttpResponseSchema.parse(deadlineWait.json);
    expect(deadlineParsed).toMatchObject({ done: false, timedOut: false, parked: true, for: ['settled'], mode: 'any' });
    expect(deadlineParsed.waitId).toEqual(expect.any(String));
    expect(deadlineParsed.deadline).toEqual(expect.any(String));
    expect(deadlineWait.text).toContain('End your turn now');

    // In-memory wait has via: 'task_wait'; persisted SQLite row uses S3 codec 'cezar_wait'.
    const inMemWait = h.store.getRun(h.parentId)?.waits?.find((w) => w.id === deadlineParsed.waitId);
    expect(inMemWait).toMatchObject({ kind: WAIT_KIND.task, via: WAIT_VIA.task_wait, phase: WAIT_PHASE.open });
    h.store.persistence.flush();
    expect(readRawWaitsJson(h.dataDir, h.parentId).find((w) => w.id === deadlineParsed.waitId)?.via).toBe('cezar_wait');

    // The repeat must reuse the parked wait without entering another hold.
    hold.mockClear();
    const repeat = await callSession('task_wait', { ids: [childId], for: ['settled'], timeoutSeconds: 2 });
    expect(hold).not.toHaveBeenCalled();
    expect(repeat.isError, repeat.text).toBe(false);
    expect(repeat.json).toMatchObject({ done: false, timedOut: false, parked: true, deduplicated: true, waitId: deadlineParsed.waitId, deadline: deadlineParsed.deadline });
    expect(repeat.text).toContain('Existing wait retained');
    expect((h.store.getRun(h.parentId)?.waits ?? []).filter((w) => w.kind === WAIT_KIND.task && w.phase === WAIT_PHASE.open)).toHaveLength(1);

    // Wait for the 2s parked deadline to fire and wake the parent task.
    await until(() => (h.deliveredPrompts.get(h.parentId)?.length ?? 0) > beforePrompts);
    expect(h.deliveredPrompts.get(h.parentId)!.slice(beforePrompts).join('\n')).toContain('deadline reached');
    await until(() => h.isQuiet());

    // Turn change during hold must not start a second hold or park a wait in the later turn.
    const turnSpy = vi.spyOn(h.manager, 'activeWaitTurnId').mockReturnValueOnce('turn-A').mockReturnValueOnce('turn-B');
    const waitFetchSpy = vi.spyOn(globalThis, 'fetch');
    const staleTurn = await callSession('task_wait', { ids: [childId], for: ['settled'], timeoutSeconds: 1 });
    expect(staleTurn).toMatchObject({ isError: true, json: { code: 'incompatible_state' } });
    expect(waitFetchSpy.mock.calls.filter(([url, init]) => String(url).endsWith('/runs/wait') && init?.method === 'POST')).toHaveLength(1);
    expect((h.store.getRun(h.parentId)?.waits ?? []).filter((w) => w.kind === WAIT_KIND.task && w.phase === WAIT_PHASE.open)).toHaveLength(0);
    turnSpy.mockRestore(); waitFetchSpy.mockRestore();

    // 2. Resolution wake test: park via hsq task wait inside a task, then settle child -> wakes parent!
    const started2 = await callSession('task_start', { task: 'resolve child', workspace: 'shared' });
    const child2Id = started2.json.id as string;
    await until(() => h.store.getRun(child2Id)?.status === RUN_STATUS.waiting && h.isQuiet());
    const stdout: string[] = [];
    const io: TaskIo = { stdout: (line) => { stdout.push(line); } };
    const promptsBeforeResolve = h.deliveredPrompts.get(h.parentId)?.length ?? 0;
    const waitExit = await runTaskCommand(['wait', child2Id, '--for', 'settled', '--timeout-seconds', '2'], h.sessionCredEnv, io);
    expect(waitExit, stdout.join('')).toBe(0);
    const cliOut = JSON.parse(stdout.join('')) as Record<string, unknown>;
    expect(cliOut).toMatchObject({ parked: true, timedOut: false, waitId: expect.any(String), deadline: expect.any(String) });
    const cliWaitId = cliOut.waitId as string;
    expect(h.store.getRun(h.parentId)?.waits?.find((w) => w.id === cliWaitId)).toMatchObject({ kind: WAIT_KIND.task, via: WAIT_VIA.task_wait, phase: WAIT_PHASE.open });
    h.store.persistence.flush();
    expect(readRawWaitsJson(h.dataDir, h.parentId).find((w) => w.id === cliWaitId)?.via).toBe('cezar_wait');

    await h.settleChild(child2Id, RUN_STATUS.done);
    await until(() => (h.deliveredPrompts.get(h.parentId)?.length ?? 0) > promptsBeforeResolve);
    expect(h.deliveredPrompts.get(h.parentId)!.slice(promptsBeforeResolve).join('\n')).toContain('terminal outcome');
  });

  it('supports peer root task waits (inline message match, parked peer message wake, bounds, duplicate-id rejection) and refuses worker peer waits', async () => {
    const h = await createDualSurfaceHarness();
    closers.push(() => h.close());
    const callSession = async (name: string, args: Record<string, unknown> = {}) =>
      parseMcpResult(await h.sessionClient.callTool({ name, arguments: args }));

    const peer1 = h.store.createRun({ title: 'peer-1', task: 'peer 1', workflow: 'quick-task', steps: [] });
    const peer2 = h.store.createRun({ title: 'peer-2', task: 'peer 2', workflow: 'quick-task', steps: [] });
    setRunStatus(h.store, peer1.id, RUN_STATUS.running);
    setRunStatus(h.store, peer2.id, RUN_STATUS.running);

    // 1. Validation bounds: duplicate ids and timeoutSeconds > 7200 rejected with invalid_input.
    expect(await callSession('task_wait', { ids: [peer1.id, peer1.id] })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });
    expect(await callSession('task_wait', { ids: [peer1.id], timeoutSeconds: 7201 })).toMatchObject({ isError: true, json: { code: 'invalid_input' } });

    // 2. Root task waits on peer1 omitting `for` -> defaults to ['message', 'settled'] and parks with relation: 'peer'.
    const promptsBeforePeer = h.deliveredPrompts.get(h.parentId)?.length ?? 0;
    const peerParked = await callSession('task_wait', { ids: [peer1.id], timeoutSeconds: 2 });
    expect(peerParked.isError, peerParked.text).toBe(false);
    expect(peerParked.json).toMatchObject({ done: false, timedOut: false, parked: true, for: ['message', 'settled'], mode: 'any', waitId: expect.any(String), deadline: expect.any(String) });
    const peerWaitId = peerParked.json.waitId as string;
    expect(h.store.getRun(h.parentId)?.waits?.find((w) => w.id === peerWaitId)).toMatchObject({ kind: WAIT_KIND.task, relation: 'peer', via: WAIT_VIA.task_wait, for: ['message', 'settled'], phase: WAIT_PHASE.open });

    const turnsBeforePeer = h.completedTurns.get(h.parentId) ?? 0;
    enqueuePeerMessage(h, peer1.id, 'peer1 update', 'a');
    h.manager.deliverConversationInput(h.parentId);
    // The wake turn ends without a wait or done, so Squawk sends the no-wait nudge as one more turn.
    // Step 3 must start after that turn: its turn end delivers input queued while it runs.
    await until(() => (h.completedTurns.get(h.parentId) ?? 0) >= turnsBeforePeer + 2 && h.isQuiet());
    const wakePrompts = h.deliveredPrompts.get(h.parentId)!.slice(promptsBeforePeer);
    expect(wakePrompts.join('\n')).toContain(`Peer wait ${peerWaitId}`);
    expect(wakePrompts.at(-1)).toBe(noWaitNudge());

    // 3. Undelivered peer message from peer2 already queued -> task_wait returns immediately inline (reason: 'message').
    enqueuePeerMessage(h, peer2.id, 'peer2 inline', 'b');
    const inlinePeer = await callSession('task_wait', { ids: [peer2.id], mode: 'one', timeoutSeconds: 600 });
    expect(inlinePeer.isError, inlinePeer.text).toBe(false);
    expect(inlinePeer.json).toMatchObject({ done: true, timedOut: false, for: ['message', 'settled'], mode: 'one', runs: [expect.objectContaining({ id: peer2.id, matched: true, reason: 'message' })] });

    // 4. A supervised worker cannot wait on a peer root task (403 denied_scope).
    const startedChild = await callSession('task_start', { task: 'worker child', workspace: 'shared' });
    expect(startedChild.isError).toBe(false);
    const workerId = startedChild.json.id as string;
    await until(() => h.store.getRun(workerId)?.status === RUN_STATUS.waiting);
    const workerEnv: Record<string, string> = {
      ...h.sessionCredEnv,
      HSQ_TASK_ID: workerId,
      HSQ_DELEGATION_TOKEN: h.sessionController.credentials.issue(h.projectId, workerId, 'worker-gen'),
    };
    const workerProvisioned = h.toolController.provision(STUB_HANDLERS, workerEnv);
    closers.push(() => { workerProvisioned.revoke(); });
    const workerServer = await createCiMcpServer({ ...workerEnv, ...workerProvisioned.env });
    const [wClientT, wServerT] = InMemoryTransport.createLinkedPair();
    const workerClient = new Client({ name: 'test-worker-agent', version: '1.0.0' });
    await Promise.all([workerServer.connect(wServerT), workerClient.connect(wClientT)]);
    closers.push(() => workerClient.close());
    const workerPeerWait = parseMcpResult(await workerClient.callTool({ name: 'task_wait', arguments: { ids: [peer1.id], timeoutSeconds: 5 } }));
    expect(workerPeerWait).toMatchObject({ isError: true, json: { code: 'denied_scope' } });
  });

  it('rejects kind: task on squawk_wait while saved kind: task waits in runs.db still decode and resolve', async () => {
    const h = await createDualSurfaceHarness();
    closers.push(() => h.close());

    const refused = parseMcpResult(await h.sessionClient.callTool({ name: 'squawk_wait', arguments: { kind: WAIT_KIND.task, ids: [randomUUID()] } }));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('task_wait');

    const dbRoot = mkdtempSync(join(tmpdir(), 'hsq-saved-task-wait-'));
    closers.push(() => { rmSync(dbRoot, { recursive: true, force: true }); });
    const store1 = openTestRunStore(dbRoot);
    const parent = store1.createRun({ title: 'saved-parent', task: 'parent', workflow: 'quick-task', steps: [] });
    const child = store1.createRun({ title: 'saved-child', task: 'child', workflow: 'quick-task', steps: [] });
    setRunStatus(store1, parent.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn', 'wait', 'steer'], receipts: [] } });
    setRunStatus(store1, child.id, RUN_STATUS.done, { supervisorRunId: parent.id, finishedAt: '2026-12-05T12:00:00.000Z' });
    const waitId = randomUUID();
    store1.commitWait(parent.id, {
      id: waitId, kind: WAIT_KIND.task, source: WAIT_SOURCE.agent, via: WAIT_VIA.task_wait,
      registeredAt: '2026-12-05T11:55:00.000Z', deadline: '2026-12-05T12:15:00.000Z', timeoutSeconds: 1200,
      turnId: 'turn-1', phase: WAIT_PHASE.open, ids: [child.id], mode: 'any', for: ['settled'],
      relation: 'supervised', revisions: [{ taskId: child.id, revision: 0 }], outcomes: [],
    });
    store1.persistence.flush();
    expect(readRawWaitsJson(dbRoot, parent.id)[0]?.via).toBe('cezar_wait');
    store1.close();

    const store2 = RunStore.open(dbRoot);
    closers.push(() => { store2.close(); });
    const reopenedParent = store2.getRun(parent.id)!;
    const savedWait = reopenedParent.waits?.find((w) => w.id === waitId);
    expect(savedWait?.kind).toBe(WAIT_KIND.task);
    if (savedWait?.kind !== WAIT_KIND.task) throw new Error('expected task wait');
    const reconciled = reconcileTaskWait(reopenedParent, savedWait, { store: store2, isActive: () => false, now: '2026-12-05T12:01:00.000Z' });
    expect(reconciled.reason).toBe('outcome');
    expect(reconciled.entry.outcomes).toContainEqual(expect.objectContaining({ taskId: child.id, reason: 'settled' }));
  });

  it('omits task_start and refuses calls when the task-spawn gate is absent', async () => {
    vi.resetModules();
    const { registerBuiltInWaitKinds, sealBuiltInWaitKinds } = await import('../built-in-wait-kinds.ts');
    const { registerBuiltInTools, sealBuiltInTools } = await import('../built-in-tools.ts');
    const { sealTaskSpawnGates } = await import('../core/task-spawn-registry.ts');
    const { squawkToolNames: freshToolNames } = await import('../ci-wait/tools.ts');
    const { CiToolController: FreshController } = await import('../ci-wait/controller.ts');
    registerBuiltInWaitKinds(); sealBuiltInWaitKinds();
    registerBuiltInTools(); sealBuiltInTools();
    sealTaskSpawnGates();

    const credEnv: Record<string, string> = { HSQ_AUTOMATIONS: '0', HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation', HSQ_DELEGATION_TOKEN: 'b'.repeat(43) };
    const names = freshToolNames(credEnv);
    expect(names).toContain('task_wait');
    expect(names).toContain('task_list');
    expect(names).not.toContain('task_start');

    const controller = await FreshController.start();
    closers.push(() => controller.close());
    const provisioned = controller.provision(STUB_HANDLERS, credEnv);
    closers.push(() => { provisioned.revoke(); });
    const response = await ipcRequest(provisioned.env, '/api/v1/tools/task_start', { task: 'blocked' });
    expect(response.status).toBe(404);
    expect(JSON.parse(response.body)).toMatchObject({ code: 'unknown_tool' });
  });

  it('documents the retained-wait and Deadline change refused rule on session task_wait', async () => {
    const { createSessionTaskTools } = await import('./task-tools.ts');
    const taskWait = createSessionTaskTools().find((tool) => tool.name === 'task_wait');
    expect(taskWait?.description).toContain('An unchanged repeat names the retained wait.');
    expect(taskWait?.description).toContain('Deadline change refused');
    expect(taskWait?.description).toContain('do not cancel it as a duplicate');
  });
});
