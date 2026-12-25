import { resetTestProvider, TEST_PROVIDER, testProvider } from '../core/execution-policy.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { fakeRunnerFactory } from '../core/fake-runner-factory.testkit.ts';
import { useRunners } from '../core/runners-under-test.testkit.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { AgentRunSpec } from '../core/agent-runner.ts';
import type { ExecutionPrepareContext, ExecutionWrapContext } from '../core/execution-policy-registry.ts';
import { copyGitTemplate } from '../git-fixture.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { createFixtureManager, drainFixtureManagers, waitForProduct } from './fixture-manager.testkit.ts';
import type { RunManager } from './run.ts';
import type { WorkflowDef } from './types.ts';

const specs: AgentRunSpec[] = [];
useRunners(fakeRunnerFactory((backend: string) => ({
  backend,
  systemPromptOnResume: 'resent' as const,
  run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
  startSession: (spec: AgentRunSpec) => {
    specs.push(spec);
    // What a runner's `spawnSessionLeader` does with the scope.
    spec.scope?.wrap?.('agent-cli', ['--go'], { cwd: spec.cwd, env: spec.env ?? {}, purpose: 'agent-session' });
    return {
      result: Promise.resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 }),
      sendMessage: () => false, discardQueuedMessages: () => {}, holdsHumanInput: () => false,
      end: () => {}, interrupt: () => {}, open: false,
    };
  },
  interrupt: async () => {},
})));
sealTestRunners();

const AGENT: WorkflowDef = { name: 'policy-agent', source: 'built-in', steps: [{ id: 'work', prompt: '{{task}}' }] };
const CHECKED: WorkflowDef = { name: 'policy-check', source: 'built-in', steps: [{ id: 'verify', command: 'echo checked' }, ...AGENT.steps] };
const policy = { provider: TEST_PROVIDER, config: { level: 'strict' } };

describe('a task under an execution policy', () => {
  let repoRoot: string;
  let store: RunStore;
  let manager: RunManager;
  let prepared: ExecutionPrepareContext[];
  let wrapped: { file: string; args: readonly string[]; context: ExecutionWrapContext }[];
  let dispose: ReturnType<typeof vi.fn<() => void>>;

  beforeEach(() => {
    specs.length = 0;
    prepared = [];
    wrapped = [];
    dispose = vi.fn();
    testProvider.prepare = context => { prepared.push(context); return { state: `launch-${prepared.length}`, dispose }; };
    testProvider.wrap = (file, args, context) => { wrapped.push({ file, args, context }); return { file, argv: [...args], env: { BOXED: context.purpose } }; };
    repoRoot = mkdtempSync(join(tmpdir(), 'hsq-policy-launch-'));
    copyGitTemplate(repoRoot, { files: { 'a.txt': 'a\n' } });
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    manager = createFixtureManager(store, repoRoot);
  });
  afterEach(async () => {
    await drainFixtureManagers(repoRoot);
    resetTestProvider();
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  const settled = async (id: string): Promise<RunRecord> => {
    await waitForProduct(manager, store, () => !manager.isActive(id));
    return store.getRun(id)!;
  };
  const start = (workflow: WorkflowDef, executionPolicy: RunRecord['executionPolicy'] = policy, extra: { worktree?: boolean } = { worktree: false }) =>
    settled(manager.startRun(workflow, { task: 'work', runner: 'claude', executionPolicy, ...extra }).id);
  const messages = (id: string) => store.eventLog.readEvents(id).map(event => ('message' in event ? event.message : 'text' in event ? event.text : ''));

  it('prepares each agent launch from the environment of the session, and disposes it at the end', async () => {
    const run = await start(AGENT);
    expect(run.executionPolicy).toEqual(policy);
    expect(prepared).toHaveLength(1);
    const { env, signal, ...facts } = prepared[0]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(facts).toEqual({ runId: run.id, repoRoot, runner: 'claude', cwd: repoRoot, additionalDirectories: specs[0]!.additionalDirectories, config: policy.config });
    expect(env).toMatchObject(specs[0]!.env ?? {});
    expect(env).toMatchObject({ HSQ_TASK_DIR: expect.any(String), TMPDIR: expect.any(String) });
    expect(wrapped).toEqual([{ file: 'agent-cli', args: ['--go'], context: expect.objectContaining({
      purpose: 'agent-session', runId: run.id, runner: 'claude', prepared: { state: 'launch-1', dispose }, additionalDirectories: facts.additionalDirectories,
    }) }]);
    expect(dispose).toHaveBeenCalledTimes(1);

    store.updateStep(run.id, 'work', { sessionId: 'sess-1', backend: 'claude' });
    expect(manager.continueRun(run.id, { text: 'more' })).toEqual({ ok: true });
    await settled(run.id);
    expect(prepared).toHaveLength(2);
    expect(wrapped.at(-1)!.context.prepared?.state).toBe('launch-2');
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('wraps check steps and worktree setup, without the state of an agent launch', async () => {
    writeFileSync(join(repoRoot, '.ai/squawk/config.json'), JSON.stringify({ worktreeSetup: { commands: ['echo "setup $BOXED" > setup.txt'] } }));
    const run = await start(CHECKED, policy, {});
    expect(wrapped.map(({ context }) => context.purpose)).toEqual(['worktree-setup', 'workflow-check', 'agent-session']);
    for (const { file, args, context } of wrapped.slice(0, 2)) {
      expect([file, args[0]]).toEqual(['bash', '-lc']);
      expect(context).toMatchObject({ runId: run.id, config: policy.config, cwd: run.worktreePath });
      expect(context).not.toHaveProperty('prepared');
    }
    expect(messages(run.id).join('\n')).toContain('checked');
  });

  it('starts no agent when prepare fails, on start and on Continue', async () => {
    const run = await start(AGENT);
    store.updateStep(run.id, 'work', { sessionId: 'sess-1', backend: 'claude' });
    testProvider.prepare = async () => { throw new Error('no user namespaces'); };
    const refusal = `Execution policy '${TEST_PROVIDER}' refused to start the process: prepare failed: no user namespaces`;

    const refused = await start(AGENT);
    expect(refused).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining(refusal) });
    expect(manager.continueRun(run.id, { text: 'more' })).toEqual({ ok: true });
    await settled(run.id);
    expect(messages(run.id).join('\n')).toContain(refusal);
    expect(specs).toHaveLength(1);
  });

  it('disposes the prepared state when wrap refuses the agent process', async () => {
    testProvider.wrap = () => { throw new Error('bad mount'); };
    const run = await start(AGENT);
    expect(run).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining('wrap failed: bad mount') });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('starts neither a check nor an agent when no plugin registers the provider', async () => {
    const run = await start(CHECKED, { provider: 'gone' });
    expect(run.status).toBe(RUN_STATUS.failed);
    expect(messages(run.id).join('\n')).toContain("Execution policy 'gone' refused to start the process: no loaded plugin registers this execution provider");
    expect(messages(run.id)).not.toContain('checked');
    const agent = await start(AGENT, { provider: 'gone' });
    expect(agent).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining("Execution policy 'gone' refused") });
    expect(specs).toHaveLength(0);
  });

  it('gives prepare the curated host environment so runnerSandboxPaths sees host account settings', async () => {
    const prevClaude = process.env.CLAUDE_CONFIG_DIR;
    const prevXdg = process.env.XDG_DATA_HOME;
    const prevSecret = process.env.UNRELATED_API_SECRET;
    process.env.CLAUDE_CONFIG_DIR = '/host/custom-claude';
    process.env.XDG_DATA_HOME = '/host/custom-xdg-data';
    process.env.UNRELATED_API_SECRET = 'must-not-leak';
    try {
      await start(AGENT);
      expect(prepared).toHaveLength(1);
      expect(prepared[0]!.env).toMatchObject({
        CLAUDE_CONFIG_DIR: '/host/custom-claude',
        XDG_DATA_HOME: '/host/custom-xdg-data',
      });
      expect(prepared[0]!.env.UNRELATED_API_SECRET).toBeUndefined();
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg;
      if (prevSecret === undefined) delete process.env.UNRELATED_API_SECRET; else process.env.UNRELATED_API_SECRET = prevSecret;
    }
  });

  it('cancels an in-flight prepare on Stop, spawns nothing, and disposes a late result once', async () => {
    let started!: () => void;
    const prepareStarted = new Promise<void>(resolve => { started = resolve; });
    let resolvePrepare!: (value: { state: string; dispose: () => void }) => void;
    let seenSignal: AbortSignal | undefined;
    testProvider.prepare = ({ signal }) => {
      seenSignal = signal;
      started();
      return new Promise(resolve => { resolvePrepare = resolve; });
    };
    const startedRun = manager.startRun(AGENT, { task: 'work', runner: 'claude', executionPolicy: policy, worktree: false });
    await prepareStarted;
    expect(manager.cancel(startedRun.id)).toBe(true);
    const run = await settled(startedRun.id);
    expect(run.status).toBe(RUN_STATUS.cancelled);
    expect(seenSignal?.aborted).toBe(true);
    expect(specs).toHaveLength(0);
    resolvePrepare({ state: 'late', dispose });
    await new Promise(resolve => { setImmediate(resolve); });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('calls no provider for a task without a policy', async () => {
    await settled(manager.startRun(CHECKED, { task: 'work', runner: 'claude', worktree: false }).id);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.scope?.wrap).toBeUndefined();
    expect(prepared).toEqual([]);
    expect(wrapped).toEqual([]);
  });
});
