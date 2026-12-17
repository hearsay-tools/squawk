import './boot.testkit.ts';
import '../../built-in-launch-parts.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
// Its fixtures delete, reclaim or archive runs, or start worker executions: the shipped removal slots.
import '../../built-in-run-slots.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import type { Caller } from '../../core/session-credentials.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { openTestRunStore } from '../../runs/run-store-open.testkit.ts';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { createFixtureManager, fixtureWork, managerDisposed } from '../../workflows/fixture-manager.testkit.ts';
import { type WorkerSpawnRequest } from '@open-mercato/cezar-contract/delegation';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { onTestFinished, afterEach, beforeEach, expect, vi } from 'vitest';
import type { AgentRunResult, AgentRunSpec, AgentSession, AgentEvent } from '../../core/agent-runner.ts';
import * as runners from '../../core/runner-registry.ts';
import { CLAUDE_SPEC_SUPPORT } from '../../runners/claude/spec-support.ts';
import { RunStore } from '../../runs/store.ts';
import { join } from 'node:path';
import { fixture, waitForOwnedWork } from './service-engine.testkit.ts';
import type { CoreSessionController, SessionRunManager } from '../../core/session-controller.ts';
import { projectPaths } from '../../project-paths.ts';
import { startTaskSessionController, TaskSessionClient } from '../../server/task-session-client.testkit.ts';
import { QUICK_TASK_WORKFLOW } from '../../workflows/types.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mergeWriteAgentAccounts } from '../../workspace/agent-accounts.ts';
import type { RunManager } from '../../workflows/run.ts';
export { PROVISION_ROWS } from './provision-rows.testkit.ts';

export function delegationToken(spec: AgentRunSpec): string {
  const token = spec.env?.HSQ_DELEGATION_TOKEN;
  expect(token).toBeDefined();
  return token!;
}

export const until = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 15000, interval: 10 });

type AcceptedIdentityWorker = {
  home: string;
  parent: ReturnType<RunManager['startRun']>;
  caller: Caller;
  request: WorkerSpawnRequest;
  child: Awaited<ReturnType<TaskSessionClient['spawn']>>;
};

type ProvisionController = Omit<CoreSessionController, 'attachProject'> & {
  service: TaskSessionClient;
  attachProject: (project: { home: import('../../home/home.ts').Home; id: string; root: string; store: RunStore; manager: RunManager | import('../../server/project-context.ts').ProjectRunManager }) => () => void;
};

export function provisionWorkflowFixture() {
  let f: ReturnType<typeof fixture>, controller: ProvisionController;
  const toolSessions = new Map<string, { manager: RunManager; generation: string }>();
  function observeTools(manager: RunManager) {
    const handlers = manager.squawkToolHandlers.bind(manager);
    vi.spyOn(manager, 'squawkToolHandlers').mockImplementation((id, generation) => {
      toolSessions.set(id, { manager, generation }); return handlers(id, generation);
    });
  }
  const recoveredManagers: RunManager[] = [];
  const recoveredStores: RunStore[] = [];
  const sessions: Array<{ spec: AgentRunSpec; session: AgentSession; emit(event: AgentEvent): void; finish(text?: string): void }> = [];
  beforeEach(async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1'); vi.stubEnv('HSQ_AUTONAME', '0');
    f = fixture(); await f.releaseAdmission(); vi.restoreAllMocks();
    toolSessions.clear(); observeTools(f.manager);
    onTestFinished(scopeFixtureProcesses());
    const home = join(f.root, 'default-claude'); mkdirSync(home); vi.stubEnv('CLAUDE_CONFIG_DIR', home);
    vi.spyOn(runners, 'createRunner').mockImplementation(async backend => ({ backend: backend ?? 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent', interrupt: async () => {}, run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), startSession: (spec, emit) => {
      let resolve!: (value: AgentRunResult) => void; let open = true;
      const result = new Promise<AgentRunResult>(done => { resolve = done; });
      const finish = (text = '') => { open = false; resolve({ text, toolCalls: [], tokensUsed: 0 }); };
      const session: AgentSession = { result, get open() { return open; }, sendMessage: () => open, sendAgentMessage: () => open ? Promise.resolve() : false, discardQueuedMessages: () => {}, holdsHumanInput: () => false, interrupt: finish, end: finish };
      sessions.push({ spec, session, emit: event => emit?.(event), finish }); return session;
    } }));
    const raw = await startTaskSessionController();
    const attach = raw.attachProject.bind(raw);
    const attachedDetaches: Array<() => void> = [];
    controller = Object.assign(raw, {
      service: f.service,
      attachProject: (project: { home: import('../../home/home.ts').Home; id: string; root: string; store: RunStore; manager: RunManager | import('../../server/project-context.ts').ProjectRunManager }) => {
        const detachSession = attach({ ...project, dataDir: projectPaths(project.root).write, manager: project.manager as unknown as SessionRunManager });
        const detachClient = f.service.registerProject({ ...project, manager: project.manager as unknown as RunManager });
        let detached = false;
        const detach = () => {
          if (detached) return;
          detached = true;
          detachClient();
          detachSession();
        };
        attachedDetaches.push(detach);
        return detach;
      },
      _detachAll: () => {
        while (attachedDetaches.length > 0) attachedDetaches.pop()!();
      },
    });
    controller.attachProject({ home: testHome(), id: 'project', root: f.root, manager: f.manager, store: f.store });
  });
  afterEach(async () => {
    for (const manager of recoveredManagers) {
      for (const run of f.store.queries.listRuns()) manager.cancel(run.id);
    }
    // After a restart the fixture's manager is the dead process: the recovered ones cancel.
    if (!managerDisposed(f.manager)) for (const run of f.store.queries.listRuns()) f.manager.cancel(run.id);
    for (const s of sessions) s.finish();
    for (const manager of recoveredManagers) {
      await waitForOwnedWork(manager, f.store);
      manager.dispose();
    }
    recoveredManagers.length = 0;
    for (const store of recoveredStores) store.persistence.flush(); recoveredStores.length = 0;
    (controller as unknown as { _detachAll?: () => void })._detachAll?.();
    await controller.close(); sessions.length = 0; await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs();
  });
  // Real acceptance/store/manager and account registry; only the external agent wire is fake.
  async function acceptIdentityWorker(settings: { model?: string; effort?: string } = { model: 'haiku', effort: 'high' }, grants?: { allowedTools: string[]; bashAllowlist: string[] }, spawnInputs: Pick<WorkerSpawnRequest, 'context' | 'backend' | 'model' | 'workflow'> = {}, prepare?: (parentId: string) => void): Promise<AcceptedIdentityWorker> {
    const home = join(f.root, 'account-a'); mkdirSync(home);
    await mergeWriteAgentAccounts(store => { store.accounts = [{ id: 'account-a', provider: 'claude', configDir: home, label: 'A', addedAt: '' }]; }, testHome());
    const workflow = grants ? { ...QUICK_TASK_WORKFLOW, steps: [{ ...QUICK_TASK_WORKFLOW.steps[0]!, ...grants }] } : QUICK_TASK_WORKFLOW;
    const parent = f.manager.startRun(workflow, { task: 'parent', runner: 'claude', ...settings, agentProfile: 'account-a', worktree: false });
    await until(() => sessions.length === 1);
    const caller: Caller = controller.credentials.authenticate(delegationToken(sessions[0]!.spec))!;
    await f.holdAdmission();
    prepare?.(parent.id);
    const request = { task: 'child', baseline: 'HEAD', requestId: randomUUID(), ...spawnInputs };
    const child = await f.service.spawn(caller, request);
    await acceptedBeforeLaunch(child.workerId);
    return { home, parent, caller, request, child };
  }
  async function acceptedBeforeLaunch(workerId: string) {
    await Promise.all([...fixtureWork(f.manager).pending].filter(([, label]) => label === 'pump').map(([promise]) => promise));
    expect(f.store.getRun(workerId)?.status).toBe('queued');
    expect(f.store.workerExecutions.readWorkerExecution(workerId)?.phase).toBe('queued');
    expect(sessions.some(entry => entry.spec.env?.HSQ_TASK_ID === workerId)).toBe(false);
  }
  async function launchAccepted(accepted: Awaited<ReturnType<typeof acceptIdentityWorker>>, mode: 'queued' | 'restart' | 'continue') {
    if (mode === 'restart') {
      // A restart: the old store goes too, or it would still own the parent's family.
      f.manager.dispose(); sessions[0]!.finish();
      setRunStatus(f.store, accepted.parent.id, RUN_STATUS.waiting); f.store.close();
      const store = openTestRunStore(join(f.root, '.ai/squawk'), { keepLive: true });
      const manager = createFixtureManager(store, f.root); recoveredManagers.push(manager); recoveredStores.push(store);
      observeTools(manager);
      controller.attachProject({ home: testHome(), id: 'restarted', root: f.root, store, manager });
      await manager.recover(); return { manager, store };
    }
    await acceptedBeforeLaunch(accepted.child.workerId);
    await f.releaseAdmission();
    return { manager: f.manager, store: f.store };
  }
  /** The fake session calls squawk_done, then its turn ends, which completes an earlier workflow step
   *  (hearsay-tools/cezarion#1620, hearsay-tools/cezarion#2397). */
  const doneTurn = (entry: { spec: AgentRunSpec; emit(event: AgentEvent): void }, text: string) => void (async () => {
    const runId = entry.spec.env!.HSQ_TASK_ID!;
    const tools = toolSessions.get(runId);
    if (!tools) throw new Error(`no tool launch for ${runId}`);
    const answer = await tools.manager.squawkToolHandlers(runId, tools.generation).finishTurn({}, new AbortController().signal);
    if (!answer.ok) throw new Error(`squawk_done refused: ${answer.code}`);
    entry.emit({ type: 'text', text });
    entry.emit({ type: 'turn-end' });
  })();

  return { get f() { return f; }, get controller() { return controller; }, sessions, recoveredManagers, recoveredStores, acceptIdentityWorker, acceptedBeforeLaunch, launchAccepted, doneTurn };
}
