import '../conversations/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { SpawnGrant } from '@open-mercato/cezar-contract/delegation';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { AgentRunResult, AgentRunSpec } from '../../core/agent-runner.ts';
import type { LaunchRunSnapshot } from '../../core/launch-registry.ts';
import * as runners from '../../core/runner-registry.ts';
import '../../core/created-runners.testkit.ts';
import type { Caller } from '../../core/session-credentials.ts';
import { attachLaunchSession } from '../../core/session-controller.ts';
import { NO_SPAWN_GRANT } from '../../core/task-actor-policy.ts';
import { CLAUDE_SPEC_SUPPORT } from '../../runners/claude/spec-support.ts';
import { hostsLiveSharedWorker } from '../../runs/shared-hosts.ts';
import { descendantWorkers } from '../../runs/supervised.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { ConversationsService } from '../conversations/service.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { QUICK_TASK_WORKFLOW, type WorkflowDef } from '../../workflows/types.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { workersInstructions } from './launch-part.ts';
import { fixture } from './service-engine.testkit.ts';

sealTestRunners(claudeRunner);

let f: ReturnType<typeof fixture>;
const sessions: Array<{ spec: AgentRunSpec; finish(): void; fail(): void }> = [];
const until = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 15_000, interval: 10 });
const run = (id: string) => f.store.getRun(id)!;
const callerOf = (runId: string): Caller => f.credentials.authenticate(f.credentials.issue('project', runId, randomUUID()))!;

function writeSquawkConfig(data: Record<string, unknown>): void {
  const dir = join(f.root, '.ai', 'squawk');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(data), 'utf8');
}

beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_AUTONAME', '0');
  onTestFinished(scopeFixtureProcesses());
  sessions.length = 0;
  f = fixture(workerCleanups());
  attachLaunchSession({ id: 'project', root: f.root, store: f.store, manager: f.manager }, 'http://127.0.0.1:4321/api/v1', f.credentials);
  vi.spyOn(runners, 'createRunner').mockImplementation(async backend => ({
    backend: backend ?? 'claude',
    specSupport: CLAUDE_SPEC_SUPPORT,
    systemPromptOnResume: 'resent',
    interrupt: async () => {},
    run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
    startSession: spec => {
      let open = true;
      let resolve!: (result: AgentRunResult) => void;
      let reject!: (error: Error) => void;
      const result = new Promise<AgentRunResult>((done, failed) => { resolve = done; reject = failed; });
      const finish = () => { open = false; resolve({ text: '', toolCalls: [], tokensUsed: 0 }); };
      sessions.push({ spec, finish, fail: () => { open = false; reject(new Error('worker boom')); } });
      return {
        result,
        get open() { return open; },
        sendMessage: () => open,
        sendAgentMessage: () => open ? Promise.resolve() : false,
        discardQueuedMessages: () => {},
        holdsHumanInput: () => false,
        interrupt: finish,
        end: finish,
      };
    },
  }));
});

afterEach(async () => {
  for (const session of sessions) session.finish();
  try { await f.close(); } finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

describe('per-project task grants', { timeout: 90_000 }, () => {
  it('seeds allowWorkers and allowMessaging from .ai/squawk/config.json while allowing per-task overrides', () => {
    writeSquawkConfig({ allowWorkers: false, allowMessaging: false });
    const inherited = f.manager.startRun(QUICK_TASK_WORKFLOW, { task: 'inherited', worktree: false });
    expect(run(inherited.id)).toMatchObject({ allowWorkers: false, allowMessaging: false });

    const overridden = f.manager.startRun(QUICK_TASK_WORKFLOW, {
      task: 'overridden',
      worktree: false,
      allowWorkers: true,
      allowMessaging: true,
    });
    expect(run(overridden.id)).toMatchObject({ allowWorkers: true, allowMessaging: true });
  });

  it('stamps a 3-hop (4-layer) project spawnGrant on root init, propagates 3 hops, protects chained shared hosts, and cascades subtree stops', async () => {
    const threeHop: SpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 4,
      children: {
        kinds: ['shared'],
        live: 2,
        children: { kinds: ['shared'], live: 1 },
      },
    };
    writeSquawkConfig({ spawnGrant: threeHop });

    // Start a fresh root task so ensureRootDelegation stamps the project's spawnGrant.
    const root = f.manager.startRun(QUICK_TASK_WORKFLOW, { task: 'root task', worktree: false });
    await f.releaseAdmission();
    await until(() => sessions.length >= 1 && run(root.id).delegation?.role === 'root');
    const rootDelegation = run(root.id).delegation;
    expect(rootDelegation?.role === 'root' && rootDelegation.spawnGrant).toEqual(threeHop);
    // Release root's semaphore slot before holding admission for queued worker spawns.
    sessions[0]!.finish();
    expect(await f.manager.awaitRunTermination(root.id, 15_000)).toBe(true);
    await f.holdAdmission();
    setRunStatus(f.store, root.id, RUN_STATUS.running);
    const rootCaller = callerOf(root.id);

    // Hop 1: Root -> W1 (shared, runs in Root's directory)
    const { workerId: w1Id } = await f.service.spawn(rootCaller, { task: 'layer 1', workspace: 'shared', requestId: randomUUID() });
    setRunStatus(f.store, w1Id, RUN_STATUS.running);
    const w1Delegation = run(w1Id).delegation;
    expect(w1Delegation?.role === 'worker' && w1Delegation.spawnGrant).toEqual(threeHop.children);
    expect(w1Delegation?.role === 'worker' && w1Delegation.workspace.kind === 'shared' && w1Delegation.workspace.hostRunId).toBe(root.id);

    // Hop 2: W1 (shared) -> W2 (shared); hostRunId stays pinned to Root (the actual directory owner).
    const { workerId: w2Id } = await f.service.spawn(callerOf(w1Id), { task: 'layer 2', workspace: 'shared', requestId: randomUUID() });
    setRunStatus(f.store, w2Id, RUN_STATUS.running);
    const w2Delegation = run(w2Id).delegation;
    expect(w2Delegation?.role === 'worker' && w2Delegation.spawnGrant).toEqual(threeHop.children?.children);
    expect(w2Delegation?.role === 'worker' && w2Delegation.workspace.kind === 'shared' && w2Delegation.workspace.hostRunId).toBe(root.id);

    // Hop 3: W2 (shared) -> W3 (shared); W3 is Layer 3 (leaf) and gets no spawnGrant.
    const { workerId: w3Id } = await f.service.spawn(callerOf(w2Id), { task: 'layer 3', workspace: 'shared', requestId: randomUUID() });
    setRunStatus(f.store, w3Id, RUN_STATUS.running);
    const w3Delegation = run(w3Id).delegation;
    expect(w3Delegation?.role === 'worker' && w3Delegation.spawnGrant).toBeUndefined();
    expect(w3Delegation?.role === 'worker' && w3Delegation.workspace.kind === 'shared' && w3Delegation.workspace.hostRunId).toBe(root.id);

    // Beyond leaf: W3 holds no spawn grant and is refused.
    await expect(f.service.spawn(callerOf(w3Id), { task: 'too deep', workspace: 'shared', requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'denied_scope', message: NO_SPAWN_GRANT });

    // Chained shared-host protection & transitive descendants.
    expect(hostsLiveSharedWorker(run(root.id), id => f.store.queries.listWorkersOf(id))).toBe(true);
    expect(descendantWorkers(f.store.queries, run(w1Id)).map(w => w.id).sort()).toEqual([w2Id, w3Id].sort());

    // Settling W1 cascades cancellation across the entire subtree (W2 and W3).
    setRunStatus(f.store, w1Id, RUN_STATUS.failed);
    f.manager.reconcileWorkerWaits(root.id);
    await until(() => [w2Id, w3Id].every(id => run(id).status === RUN_STATUS.cancelled));
  });

  it('renders worker and root launch instructions dynamically from spawnGrant', () => {
    const baseRun: LaunchRunSnapshot = {
      id: randomUUID(),
      allowWorkers: true,
      allowMessaging: true,
      hasSupervisedTasks: false,
      delegationRole: 'root',
      hasOpenCompletionRequests: false,
      hasReceipts: false,
      maySpawn: true,
      supervisedByFamilyRecord: false,
    };

    const customRootPrompt = workersInstructions(
      { ...baseRun, spawnGrant: { kinds: ['shared'], live: 4, children: { kinds: ['owned-isolated', 'shared'], live: 2, children: { kinds: ['shared'], live: 1 } } } },
      'claude',
      true,
    );
    expect(customRootPrompt).toContain('At most 4 outstanding workers for this task (32 across the family)');
    expect(customRootPrompt).toContain('This task may only spawn shared-workspace workers.');
    expect(customRootPrompt).toContain('up to 2 isolated-worktree or shared-workspace workers of its own at a time (further nesting is allowed within the family 32-worker cap)');

    expect(workersInstructions({ ...baseRun, spawnGrant: { kinds: ['owned-isolated', 'shared'], live: 8 } }, 'claude', true))
      .toContain('Workers you start cannot spawn sub-workers.');
    expect(workersInstructions({ ...baseRun, spawnGrant: { kinds: [], live: 0 }, maySpawn: false }, 'claude', true))
      .toContain('This task holds no spawn grant under the workflow or project configuration');

    const nestedWorkerPrompt = workersInstructions(
      { ...baseRun, delegationRole: 'worker', supervisorRunId: randomUUID(), spawnGrant: { kinds: ['owned-isolated', 'shared'], live: 3, children: { kinds: ['shared'], live: 1 } } },
      'claude',
      true,
    );
    expect(nestedWorkerPrompt).toContain('up to 3 isolated-worktree or shared-workspace Squawk workers at a time');
    expect(nestedWorkerPrompt).toContain("Omitting --workspace uses isolated-worktree (your grant's first kind): use --workspace isolated (or task_start workspace: \"owned\") for independent edits or branches, and --workspace shared (workspace: \"shared\") for read-only reviews or analysis in your worktree.");
    expect(nestedWorkerPrompt).toContain('Workers you start may also spawn sub-workers.');

    const sharedOnlyWorkerPrompt = workersInstructions(
      { ...baseRun, delegationRole: 'worker', supervisorRunId: randomUUID(), spawnGrant: { kinds: ['shared'], live: 2 } },
      'claude',
      true,
    );
    expect(sharedOnlyWorkerPrompt).toContain('up to 2 shared-workspace Squawk workers at a time');
    expect(sharedOnlyWorkerPrompt).not.toContain('Omitting --workspace uses');
  });

  it('applies workflow allowWorkers/allowMessaging above project config while still honoring explicit per-task overrides', () => {
    writeSquawkConfig({ allowWorkers: false, allowMessaging: false });
    const workflow: WorkflowDef = {
      ...QUICK_TASK_WORKFLOW,
      name: 'campaign-access',
      source: 'file',
      allowWorkers: true,
      allowMessaging: true,
    };

    const fromWorkflow = f.manager.startRun(workflow, { task: 'from workflow', worktree: false });
    expect(run(fromWorkflow.id)).toMatchObject({ allowWorkers: true, allowMessaging: true });

    const explicitOverride = f.manager.startRun(workflow, {
      task: 'explicit override',
      worktree: false,
      allowWorkers: false,
      allowMessaging: false,
    });
    expect(run(explicitOverride.id)).toMatchObject({ allowWorkers: false, allowMessaging: false });
  });

  it('takes the timer wake-up limit from the task, then the workflow, then the project, and stores none without one', () => {
    const workflow: WorkflowDef = { ...QUICK_TASK_WORKFLOW, name: 'polling', source: 'file', wakeLimit: 100 };
    const started = (definition: WorkflowDef, wakeLimit?: number | 'none') => run(f.manager.startRun(definition, { task: 'poll', worktree: false, wakeLimit }).id);
    expect(started(QUICK_TASK_WORKFLOW).wakeLimit).toBeUndefined();
    writeSquawkConfig({ wakeLimit: 500 });
    expect(started(QUICK_TASK_WORKFLOW).wakeLimit).toBe(500);
    expect(started(workflow).wakeLimit).toBe(100);
    expect(started(workflow, 'none').wakeLimit).toBe('none');
  });

  it('uses workflow spawnGrant on turn-1 system prompt and root delegation init even when project config is tighter', async () => {
    writeSquawkConfig({ spawnGrant: { kinds: ['shared'], live: 1 } });
    const threeHop: SpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 6,
      children: {
        kinds: ['shared'],
        live: 2,
        children: { kinds: ['shared'], live: 1 },
      },
    };
    const workflow: WorkflowDef = {
      ...QUICK_TASK_WORKFLOW,
      name: 'epic-campaign-test',
      source: 'file',
      spawnGrant: threeHop,
    };

    const root = f.manager.startRun(workflow, { task: 'campaign root', worktree: false });
    await f.releaseAdmission();
    await until(() => sessions.length >= 1 && run(root.id).delegation?.role === 'root');

    // Turn-1 system prompt already reflects the workflow grant (not the tighter project grant).
    expect(sessions[0]!.spec.systemPrompt).toContain('At most 6 outstanding workers for this task (32 across the family)');
    expect(sessions[0]!.spec.systemPrompt).toContain('further nesting is allowed within the family 32-worker cap');
    const rootDelegation = run(root.id).delegation;
    expect(rootDelegation?.role === 'root' && rootDelegation.spawnGrant).toEqual(threeHop);
  });

  it('honors zero-grant workflow override even when project allows workers', async () => {
    const workflow: WorkflowDef = {
      ...QUICK_TASK_WORKFLOW,
      name: 'no-workers-grant',
      source: 'file',
      spawnGrant: { kinds: [], live: 0 },
    };

    const root = f.manager.startRun(workflow, { task: 'no spawn root', worktree: false });
    await f.releaseAdmission();
    await until(() => sessions.length >= 1 && run(root.id).delegation?.role === 'root');

    expect(sessions[0]!.spec.systemPrompt).toContain('This task holds no spawn grant under the workflow or project configuration');
    sessions[0]!.finish();
    expect(await f.manager.awaitRunTermination(root.id, 15_000)).toBe(true);
    setRunStatus(f.store, root.id, RUN_STATUS.running);
    await expect(f.service.spawn(callerOf(root.id), { task: 'blocked', workspace: 'shared', requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'denied_scope', message: NO_SPAWN_GRANT });
  });

  it('stamps workflow spawnGrant when a peer message provisions an unstarted root task early', async () => {
    writeSquawkConfig({ spawnGrant: { kinds: ['shared'], live: 1 } });
    const workflowGrant: SpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 8,
      children: { kinds: ['owned-isolated', 'shared'], live: 4, children: { kinds: ['shared'], live: 1 } },
    };
    const recipient = f.manager.startRun(
      { ...QUICK_TASK_WORKFLOW, name: 'queued-campaign', source: 'file', spawnGrant: workflowGrant },
      { task: 'queued recipient', worktree: false },
    );
    expect(run(recipient.id).delegation).toBeUndefined();

    const conversations = new ConversationsService();
    conversations.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: f.manager });
    await conversations.send(f.caller, {
      id: randomUUID(),
      recipientRunId: recipient.id,
      kind: 'progress',
      text: 'heads up before first turn',
      timeoutSeconds: 600,
    });

    const delegation = run(recipient.id).delegation;
    expect(delegation?.role === 'root' && delegation.spawnGrant).toEqual(workflowGrant);
  });

  it('prevents a worker from escalating grants via --workflow and strips root delegation keys from worker workflowDef', async () => {
    const dir = join(f.root, '.ai', 'squawk', 'workflows');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'epic-campaign.yaml'), [
      'name: epic-campaign',
      'allowWorkers: true',
      'allowMessaging: true',
      'wakeLimit: none',
      'spawnGrant:',
      '  kinds: [owned-isolated, shared]',
      '  live: 32',
      '  children:',
      '    kinds: [owned-isolated, shared]',
      '    live: 16',
      '    children:',
      '      kinds: [shared]',
      '      live: 1',
      'steps:',
      '  - id: task',
      '    prompt: "{{task}}"',
    ].join('\n'), 'utf8');

    writeSquawkConfig({ wakeLimit: 'none' });
    // f.parent has default root grant (children get { kinds: ['shared'], live: 1 }).
    const { workerId } = await f.service.spawn(f.caller, {
      task: 'spawned with privileged workflow',
      workspace: 'shared',
      workflow: 'epic-campaign',
      requestId: randomUUID(),
    });
    const worker = run(workerId);
    expect(worker.delegation?.role === 'worker' && worker.delegation.spawnGrant).toEqual({ kinds: ['shared'], live: 1 });
    expect(worker.workflowDef?.spawnGrant).toBeUndefined();
    expect(worker.workflowDef?.allowWorkers).toBeUndefined();
    expect(worker.workflowDef?.allowMessaging).toBeUndefined();
    expect(worker.workflowDef?.wakeLimit).toBeUndefined();
    expect(worker.wakeLimit).toBeUndefined();
  });
});
