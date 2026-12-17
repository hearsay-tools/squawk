// real-clock: tests drive real child processes and controller-crash recovery without calendar math.
import '../../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import '../../core/created-runners.testkit.ts';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { acquireInertCiResources } from '../../ci-wait/inert-ci-resources.testkit.ts';
import { createRunner } from '../../core/runner-registry.ts';
import * as runners from '../../core/runner-registry.ts';
import { processStartToken } from '../../core/process-stat.ts';
import { ORPHAN_BACKOFF } from '../../core/retry-backoff.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { CLAUDE_SPEC_SUPPORT } from '../../runners/claude/spec-support.ts';
import type { RunLifecycleEvents } from '../../runs/lifecycle.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { runGroupedCommand } from '../grouped-command.ts';
import { RunStore } from '../../runs/store.ts';
import { ignoreTermSource } from '../../stubborn-child.testkit.ts';
import { setHostScope } from '../../task-scope/task-scopes.ts';
import { RunManager } from '../run.ts';
import type { WorkflowDef } from '../types.ts';
import { isTaskExecutionEnded } from './task-execution-ended.ts';

sealTestRunners(claudeRunner);

const WORKFLOW: WorkflowDef = {
  name: 'plain-orphan-recovery',
  source: 'built-in',
  steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }],
};

const TERM_IGNORING = `${ignoreTermSource()} console.log('ready'); setInterval(() => {}, 30000);`;

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function deadPid(): Promise<number> {
  const proc = spawn(process.execPath, ['-e', '']);
  await new Promise<void>(resolve => proc.once('exit', () => resolve()));
  return proc.pid!;
}

describe('plain-task orphan recovery and stopCrashedGeneration (E4 S5)', { timeout: 30_000 }, () => {
  const dirs: string[] = [];
  const killPids: number[] = [];
  const managers: RunManager[] = [];
  const stores: RunStore[] = [];

  beforeEach(() => {
    setHostScope({ backend: 'groups', reason: 'test' });
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
    vi.stubEnv('HSQ_AUTONAME', '0');
  });

  afterEach(() => {
    for (const manager of managers.splice(0)) manager.dispose();
    for (const store of stores.splice(0)) store.close();
    for (const pid of killPids.splice(0)) {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already ended */ }
      try { process.kill(pid, 'SIGKILL'); } catch { /* already ended */ }
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setHostScope(undefined);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function makeRepo(): { root: string; dataDir: string; store: RunStore } {
    const root = mkdtempSync(join(tmpdir(), 'cez-plain-orphan-'));
    dirs.push(root);
    const dataDir = join(root, '.ai/squawk');
    const store = RunStore.open(dataDir, { keepLive: true });
    stores.push(store);
    return { root, dataDir, store };
  }

  function makeManager(store: RunStore, root: string): RunManager {
    const manager = new RunManager(store, root, {
      acquireCiResources: acquireInertCiResources,
      createRunner,
      home: testHome(),
    });
    managers.push(manager);
    return manager;
  }

  async function spawnLiveCli(cwd: string): Promise<{ pid: number; kill: () => void; exited: Promise<void> }> {
    const proc = spawn(process.execPath, ['-e', TERM_IGNORING], { cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    killPids.push(proc.pid!);
    const exited = new Promise<void>(resolve => proc.once('exit', () => resolve()));
    await new Promise<void>(resolve => proc.stdout!.once('data', () => resolve()));
    return {
      pid: proc.pid!,
      kill: () => { try { process.kill(-proc.pid!, 'SIGKILL'); } catch { /* gone */ } try { proc.kill('SIGKILL'); } catch { /* gone */ } },
      exited,
    };
  }

  function writeCrashedPlainSidecars(
    store: RunStore,
    dataDir: string,
    runId: string,
    controller: { pid: number; startToken?: string },
    processes: Array<{ pid: number; startToken?: string; pgid?: number }>,
  ): string {
    const generation = store.taskExecutions.commitTaskExecutionStart(runId);
    const recordPath = join(dataDir, 'runs', `${runId}.processes.json`);
    writeFileSync(recordPath, JSON.stringify({ generation, controller, processes }), { mode: 0o600 });
    return generation;
  }

  it.runIf(process.platform !== 'win32')('discovers terminal plain-task .execution.json on restart, settles dead CLI as interrupted, and publishes run.execution-ended once', async () => {
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'dead plain cli',
      workflow: WORKFLOW.name,
      task: 'dead plain cli',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const crashedController = await deadPid();
    const deadChild = await deadPid();
    const generation = writeCrashedPlainSidecars(
      store,
      dataDir,
      run.id,
      { pid: crashedController, startToken: 'dead:1' },
      [{ pid: deadChild, startToken: 'dead:2', pgid: deadChild }],
    );
    // Mark terminal so listRuns() omits this run on reopen — collectOrphanGenerations must find it via runs/*.execution.json.
    setRunStatus(store, run.id, RUN_STATUS.failed, { error: 'crashed mid-turn' });
    store.persistence.flush();
    store.close();

    const reopened = RunStore.open(dataDir, { keepLive: true });
    stores.push(reopened);
    expect(reopened.queries.listRuns().some(r => r.id === run.id)).toBe(false);
    expect(isTaskExecutionEnded(reopened.getRun(run.id)!, reopened, () => false)).toBe(false);

    const ended: RunLifecycleEvents['run.execution-ended'][] = [];
    reopened.lifecycle.subscribe({
      'run.execution-ended': event => { if (event.runId === run.id) ended.push(event); },
    });

    const recovered = makeManager(reopened, root);
    await recovered.recover();

    expect(reopened.taskExecutions.readTaskExecution(run.id)).toMatchObject({
      generation,
      phase: 'complete',
      interrupted: true,
    });
    expect(reopened.getRun(run.id)?.executionEnded).toEqual({ revision: 0, at: expect.any(String) });
    expect(isTaskExecutionEnded(reopened.getRun(run.id)!, reopened, () => false)).toBe(true);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ runId: run.id, status: RUN_STATUS.failed, settled: true, generation });
  });

  it('reprobes a terminal plain task whose crashed proof is unreadable during restart recovery (Codex 4794665353)', async () => {
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'unreadable at restart', workflow: WORKFLOW.name, task: 'unreadable at restart', runner: 'claude', worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const generation = writeCrashedPlainSidecars(store, dataDir, run.id, { pid: await deadPid(), startToken: 'dead:1' }, []);
    setRunStatus(store, run.id, RUN_STATUS.failed, { error: 'crashed mid-turn' });
    store.persistence.flush();
    store.close();
    const reopened = RunStore.open(dataDir, { keepLive: true });
    stores.push(reopened);
    const ended: string[] = [];
    reopened.lifecycle.subscribe({ 'run.execution-ended': event => { if (event.runId === run.id) ended.push(event.runId); } });
    const real = reopened.taskExecutions.readTaskExecutionState.bind(reopened.taskExecutions);
    let unreadable = true;
    vi.spyOn(reopened.taskExecutions, 'readTaskExecutionState').mockImplementation(id => id === run.id && unreadable ? 'unknown' : real(id));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await makeManager(reopened, root).recover();
      unreadable = false;
      expect(reopened.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'starting' });
      await vi.advanceTimersByTimeAsync(ORPHAN_BACKOFF.fastMs);
      expect(reopened.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'complete', interrupted: true });
      expect(ended).toEqual([run.id]);
    } finally { vi.useRealTimers(); }
  });

  it.runIf(process.platform !== 'win32')('keeps isTaskExecutionEnded false while crashed plain-task CLI lives, arms ORPHAN_BACKOFF, and settles once it exits', async () => {
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'live plain cli',
      workflow: WORKFLOW.name,
      task: 'live plain cli',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const cli = await spawnLiveCli(root);
    const token = processStartToken(cli.pid);
    const generation = writeCrashedPlainSidecars(
      store,
      dataDir,
      run.id,
      { pid: await deadPid(), startToken: 'dead:1' },
      [{ pid: cli.pid, ...(token ? { startToken: token } : {}), pgid: cli.pid }],
    );
    setRunStatus(store, run.id, RUN_STATUS.failed, { error: 'controller crashed' });
    store.persistence.flush();
    store.close();

    const reopened = RunStore.open(dataDir, { keepLive: true });
    stores.push(reopened);
    const ended: RunLifecycleEvents['run.execution-ended'][] = [];
    reopened.lifecycle.subscribe({
      'run.execution-ended': event => { if (event.runId === run.id) ended.push(event); },
    });

    const recovered = makeManager(reopened, root);
    await recovered.recover();

    // CLI is still live: execution-ended waits and does not publish yet.
    expect(reopened.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'starting' });
    expect(isTaskExecutionEnded(reopened.getRun(run.id)!, reopened, () => false)).toBe(false);
    expect(ended).toHaveLength(0);

    // Once the live CLI exits, orphan settlement commits interrupted complete and publishes run.execution-ended.
    cli.kill();
    await cli.exited;
    expect(recovered.settleOrphanedWorkerExecution(run.id, { fresh: true })).toBe(true);
    expect(reopened.taskExecutions.readTaskExecution(run.id)).toMatchObject({
      generation,
      phase: 'complete',
      interrupted: true,
    });
    expect(reopened.getRun(run.id)?.executionEnded).toEqual({ revision: 0, at: expect.any(String) });
    expect(isTaskExecutionEnded(reopened.getRun(run.id)!, reopened, () => false)).toBe(true);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ runId: run.id, status: RUN_STATUS.failed, settled: true, generation });
  });

  it.runIf(process.platform !== 'win32')('Continue and recovery call stopCrashedGeneration before starting a new generation without spurious execution-ended', async () => {
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'resume crashed plain',
      workflow: WORKFLOW.name,
      task: 'resume crashed plain',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { status: STEP_STATUS.running, sessionId: 'prior-sess', backend: 'claude' });
    const cli = await spawnLiveCli(root);
    const token = processStartToken(cli.pid);
    const priorGen = writeCrashedPlainSidecars(
      store,
      dataDir,
      run.id,
      { pid: await deadPid(), startToken: 'dead:1' },
      [{ pid: cli.pid, ...(token ? { startToken: token } : {}), pgid: cli.pid }],
    );
    store.taskExecutions.spawnScope(run.id)!.started(cli.pid);
    setRunStatus(store, run.id, RUN_STATUS.running, { currentStepId: 'work', workflowDef: WORKFLOW });
    store.persistence.flush();
    store.close();

    const reopened = RunStore.open(dataDir, { keepLive: true });
    stores.push(reopened);

    let releaseSession!: () => void;
    const sessionHold = new Promise<void>(resolve => { releaseSession = resolve; });
    const startedNewSession = new Promise<void>(resolve => {
      vi.spyOn(runners, 'createRunner').mockResolvedValue({
        backend: 'claude',
        specSupport: CLAUDE_SPEC_SUPPORT,
        systemPromptOnResume: 'resent',
        interrupt: async () => undefined,
        run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
        startSession: () => {
          resolve();
          return {
            open: true,
            result: sessionHold.then(() => ({ text: 'recovered', toolCalls: [], tokensUsed: 0 })),
            sendMessage: () => true,
            sendAgentMessage: () => false,
            discardQueuedMessages: () => undefined,
            holdsHumanInput: () => false,
            interrupt: () => releaseSession(),
            end: () => releaseSession(),
          };
        },
      });
    });

    const ended: RunLifecycleEvents['run.execution-ended'][] = [];
    reopened.lifecycle.subscribe({
      'run.execution-ended': event => { if (event.runId === run.id) ended.push(event); },
    });

    const recovered = makeManager(reopened, root);
    await recovered.recover();
    await startedNewSession;

    // Crashed CLI was SIGKILLed before the new generation started, and no spurious execution-ended fired.
    await cli.exited;
    expect(isPidAlive(cli.pid)).toBe(false);
    expect(ended).toHaveLength(0);
    const nextProof = reopened.taskExecutions.readTaskExecution(run.id);
    expect(nextProof?.generation).not.toBe(priorGen);
    expect(nextProof?.phase).toBe('starting');

    // Finish the resumed generation and verify execution-ended fires once for the completed generation.
    releaseSession();
    // bound: hang guard while resumed mock session settles and writes execution proof.
    await vi.waitFor(() => {
      expect(reopened.taskExecutions.readTaskExecution(run.id)?.phase).toBe('complete');
      expect(ended).toHaveLength(1);
    }, { timeout: 10_000, interval: 25 });
    expect(ended[0]).toMatchObject({ runId: run.id, settled: true, generation: nextProof?.generation });
  });

  it.runIf(process.platform !== 'win32')('refuses Continue without signalling when a live foreign controller owns the plain task, and fails closed on forged .processes.json', async () => {
    const { root, dataDir, store } = makeRepo();

    // 1. Live foreign controller: Continue refuses and never signals the foreign controller process.
    const foreignRun = store.createRun({
      title: 'foreign plain',
      workflow: WORKFLOW.name,
      task: 'foreign plain',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(foreignRun.id, 'work', { status: STEP_STATUS.done, sessionId: 'sess-f', backend: 'claude' });
    const foreignController = await spawnLiveCli(root);
    const foreignToken = processStartToken(foreignController.pid);
    writeCrashedPlainSidecars(
      store,
      dataDir,
      foreignRun.id,
      { pid: foreignController.pid, ...(foreignToken ? { startToken: foreignToken } : {}) },
      [],
    );
    setRunStatus(store, foreignRun.id, RUN_STATUS.failed, { workflowDef: WORKFLOW });

    const manager = makeManager(store, root);
    const refused = manager.continueRun(foreignRun.id, { text: 'should refuse foreign' });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain(String(foreignController.pid));
    expect(isPidAlive(foreignController.pid)).toBe(true);

    // 2. Forged/world-readable .processes.json: fails closed without signalling or finalizing.
    const forgedRun = store.createRun({
      title: 'forged plain',
      workflow: WORKFLOW.name,
      task: 'forged plain',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(forgedRun.id, 'work', { status: STEP_STATUS.done, sessionId: 'sess-g', backend: 'claude' });
    const gen = writeCrashedPlainSidecars(
      store,
      dataDir,
      forgedRun.id,
      { pid: await deadPid(), startToken: 'dead:1' },
      [],
    );
    const procFile = join(dataDir, 'runs', `${forgedRun.id}.processes.json`);
    chmodSync(procFile, 0o644);
    setRunStatus(store, forgedRun.id, RUN_STATUS.failed, { workflowDef: WORKFLOW });
    expect(manager.settleOrphanedWorkerExecution(forgedRun.id, { fresh: true })).toBe(false);
    expect(store.taskExecutions.readTaskExecution(forgedRun.id)).toMatchObject({ generation: gen, phase: 'starting' });
    expect(manager.continueRun(forgedRun.id, { text: 'should refuse forged' }).ok).toBe(false);
    chmodSync(procFile, 0o600);
    expect(JSON.parse(readFileSync(procFile, 'utf8')).generation).toBe(gen);
  });

  it.runIf(process.platform !== 'win32')('retries transient identity-check error during completion instead of leaving .execution.json stuck, even with an overflowed record and a live task service (E4 B2)', async () => {
    const { root, store } = makeRepo();
    const run = store.createRun({
      title: 'transient id err',
      workflow: WORKFLOW.name,
      task: 'transient id err',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { status: STEP_STATUS.done, sessionId: 'prior-sess', backend: 'claude' });
    setRunStatus(store, run.id, RUN_STATUS.done, { workflowDef: WORKFLOW });

    vi.spyOn(runners, 'createRunner').mockResolvedValue({
      backend: 'claude',
      specSupport: CLAUDE_SPEC_SUPPORT,
      systemPromptOnResume: 'resent',
      interrupt: async () => undefined,
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
      startSession: () => ({
        open: false,
        result: Promise.resolve({ text: 'done', toolCalls: [], tokensUsed: 0 }),
        sendMessage: () => false,
        sendAgentMessage: () => false,
        discardQueuedMessages: () => undefined,
        holdsHumanInput: () => false,
        interrupt: () => undefined,
        end: () => undefined,
      }),
    });

    const realIdState = store.taskExecutions.workerIdentityState.bind(store.taskExecutions);
    let failOnce = true;
    vi.spyOn(store.taskExecutions, 'workerIdentityState').mockImplementation(id => {
      // Allow admission start to succeed, then inject transient 'unknown' once during completion.
      if (id === run.id && failOnce && store.taskExecutions.readTaskExecution(id)?.phase === 'starting') {
        failOnce = false;
        // The record overflowed on a contained host whose task container still runs a service.
        const procPath = store.taskExecutions.processesPath(id);
        writeFileSync(procPath, JSON.stringify({ ...JSON.parse(readFileSync(procPath, 'utf8')), overflow: true }), { mode: 0o600 });
        return 'unknown';
      }
      return realIdState(id);
    });

    const ended: RunLifecycleEvents['run.execution-ended'][] = [];
    store.lifecycle.subscribe({ 'run.execution-ended': event => { if (event.runId === run.id) ended.push(event); } });

    vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
    vi.spyOn(store.taskExecutions.scopes, 'empty').mockReturnValue(false);
    const manager = makeManager(store, root);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(manager.continueRun(run.id, { text: 'run transient' })).toMatchObject({ ok: true });
      // bound: hang guard until the completion write met the injected identity error.
      await vi.waitFor(() => expect(failOnce).toBe(false), { timeout: 10_000, interval: 25 });
      // The orphan reprobe owns the failed completion and settles it on its next tick.
      await vi.advanceTimersByTimeAsync(ORPHAN_BACKOFF.fastMs);
      expect(store.taskExecutions.readTaskExecution(run.id)?.phase).toBe('complete');
      expect(ended).toHaveLength(1);
    } finally { vi.useRealTimers(); }
    expect(store.getRun(run.id)?.executionEnded?.revision).toBe(1);
  });

  it.runIf(process.platform !== 'win32')('treats non-empty contained scope as live on crash recovery and fails closed on overflowed .processes.json (E4 B4)', async () => {
    const { root, dataDir, store } = makeRepo();

    // 1. Contained scope (cgroup/job) non-empty blocks premature orphan settlement even when .processes.json has no live PID.
    const containedRun = store.createRun({
      title: 'contained live check',
      workflow: WORKFLOW.name,
      task: 'contained live check',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const containedGen = writeCrashedPlainSidecars(
      store,
      dataDir,
      containedRun.id,
      { pid: await deadPid(), startToken: 'dead:1' },
      [],
    );
    setRunStatus(store, containedRun.id, RUN_STATUS.failed);
    vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
    let scopeEmpty = false;
    vi.spyOn(store.taskExecutions.scopes, 'empty').mockImplementation(() => scopeEmpty);

    const manager = makeManager(store, root);
    expect(manager.settleOrphanedWorkerExecution(containedRun.id, { fresh: true })).toBe(false);
    expect(store.taskExecutions.readTaskExecution(containedRun.id)).toMatchObject({ generation: containedGen, phase: 'starting' });

    scopeEmpty = true;
    expect(manager.settleOrphanedWorkerExecution(containedRun.id, { fresh: true })).toBe(true);
    expect(store.taskExecutions.readTaskExecution(containedRun.id)).toMatchObject({ generation: containedGen, phase: 'complete', interrupted: true });

    // 2. Overflowed .processes.json fails closed on non-contained (groups) hosts and non-empty contained hosts,
    //    and unblocks on a contained host only once scopes.empty(id) proves every process has exited.
    const overflowRun = store.createRun({
      title: 'overflowed',
      workflow: WORKFLOW.name,
      task: 'overflowed',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const overflowGen = writeCrashedPlainSidecars(
      store,
      dataDir,
      overflowRun.id,
      { pid: await deadPid(), startToken: 'dead:2' },
      [],
    );
    const procPath = join(dataDir, 'runs', `${overflowRun.id}.processes.json`);
    const parsed = JSON.parse(readFileSync(procPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(procPath, JSON.stringify({ ...parsed, overflow: true }), { mode: 0o600 });
    setRunStatus(store, overflowRun.id, RUN_STATUS.failed);

    // Non-empty contained scope: fails closed.
    scopeEmpty = false;
    expect(manager.settleOrphanedWorkerExecution(overflowRun.id, { fresh: true })).toBe(false);
    expect(store.taskExecutions.readTaskExecution(overflowRun.id)).toMatchObject({ generation: overflowGen, phase: 'starting' });

    // Non-contained (groups) host: fails closed even when scope reads empty.
    scopeEmpty = true;
    vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'groups', guarantee: 'scoped' });
    expect(manager.settleOrphanedWorkerExecution(overflowRun.id, { fresh: true })).toBe(false);
    expect(store.taskExecutions.readTaskExecution(overflowRun.id)).toMatchObject({ generation: overflowGen, phase: 'starting' });

    // Contained host once empty: proves all processes exited and settles interrupted.
    vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
    expect(manager.settleOrphanedWorkerExecution(overflowRun.id, { fresh: true })).toBe(true);
    expect(store.taskExecutions.readTaskExecution(overflowRun.id)).toMatchObject({ generation: overflowGen, phase: 'complete', interrupted: true });
  });

  it.runIf(process.platform !== 'win32')('disposed same-process plain generation without processes settles non-interrupted so next Continue preserves scope daemons (E4 D1)', async () => {
    const { root, store } = makeRepo();
    const run = store.createRun({
      title: 'disposed plain',
      workflow: WORKFLOW.name,
      task: 'disposed plain',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { status: STEP_STATUS.done, sessionId: 'sess-d1', backend: 'claude' });
    setRunStatus(store, run.id, RUN_STATUS.done, { workflowDef: WORKFLOW });

    // A background service / hsq job lives in the task's scope across Continues.
    const daemon = await spawnLiveCli(root);
    store.taskExecutions.spawnScope(run.id)!.started(daemon.pid);

    // Queue a deferred Continue on manager1, then dispose manager1 before it runs a turn.
    const manager1 = makeManager(store, root);
    expect(manager1.continueRun(run.id, { text: 'deferred' }, true)).toMatchObject({ ok: true });
    manager1.dispose();

    // Replacement manager in the same process settles the unadmitted generation WITHOUT interrupted: true,
    // so Continue never calls stopCrashedGeneration and the task scope's daemon survives.
    vi.spyOn(runners, 'createRunner').mockResolvedValue({
      backend: 'claude',
      specSupport: CLAUDE_SPEC_SUPPORT,
      systemPromptOnResume: 'resent',
      interrupt: async () => undefined,
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
      startSession: () => ({
        open: false,
        result: Promise.resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 }),
        sendMessage: () => false,
        sendAgentMessage: () => false,
        discardQueuedMessages: () => undefined,
        holdsHumanInput: () => false,
        interrupt: () => undefined,
        end: () => undefined,
      }),
    });
    const manager2 = makeManager(store, root);
    await manager2.recover();
    let settledProof: ReturnType<typeof store.taskExecutions.readTaskExecution>;
    // bound: hang guard while replacement manager runs the recovered deferred Continue.
    await vi.waitFor(() => {
      settledProof = store.taskExecutions.readTaskExecution(run.id);
      expect(settledProof?.phase).toBe('complete');
      expect(manager2.isActive(run.id)).toBe(false);
    }, { timeout: 10_000, interval: 25 });
    expect(settledProof?.interrupted).toBeUndefined();
    expect(isPidAlive(daemon.pid)).toBe(true);
  });

  it('settles a plain generation that a disposed manager still drained when its replacement recovered (CodeRabbit 4794215019)', async () => {
    const { root, store } = makeRepo();
    const run = store.createRun({
      title: 'drain after reattach',
      workflow: WORKFLOW.name,
      task: 'drain after reattach',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { status: STEP_STATUS.done, sessionId: 'sess-drain', backend: 'claude' });
    setRunStatus(store, run.id, RUN_STATUS.done, { workflowDef: WORKFLOW });
    const sessionEnds: Array<() => void> = [];
    vi.spyOn(runners, 'createRunner').mockResolvedValue({
      backend: 'claude',
      specSupport: CLAUDE_SPEC_SUPPORT,
      systemPromptOnResume: 'resent',
      interrupt: async () => undefined,
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
      startSession: () => {
        let end!: () => void;
        const result = new Promise<import('../../core/agent-runner.ts').AgentRunResult>(resolve => {
          end = () => resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 });
        });
        sessionEnds.push(end);
        return {
          open: true, result, sendMessage: () => true, sendAgentMessage: () => false, discardQueuedMessages: () => undefined,
          holdsHumanInput: () => false, interrupt: () => end(), end: () => end(),
        };
      },
    });
    const manager1 = makeManager(store, root);
    expect(manager1.continueRun(run.id, { text: 'drain' })).toEqual({ ok: true });
    let generation = '';
    // bound: hang guard until the session has started and written `.execution.json`.
    await vi.waitFor(() => {
      expect(sessionEnds).toHaveLength(1);
      const proof = store.taskExecutions.readTaskExecution(run.id);
      expect(proof?.phase).toBe('starting');
      generation = proof!.generation;
    }, { timeout: 5_000, interval: 10 });
    // Project detach: the old manager keeps draining its session after dispose.
    manager1.dispose();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const manager2 = makeManager(store, root);
      await manager2.recover();
      expect(store.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'starting' });
      sessionEnds[0]!();
      await vi.advanceTimersByTimeAsync(ORPHAN_BACKOFF.fastMs);
      expect(store.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'complete' });
      expect(store.taskExecutions.readTaskExecution(run.id)?.interrupted).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('recovers plain-task execution left in finalizedWorkers when store closes before manager dispose (R50 / CodeRabbit 4793717989)', async () => {
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'closed store dispose',
      workflow: WORKFLOW.name,
      task: 'closed store dispose',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(run.id, 'work', { status: STEP_STATUS.done, sessionId: 'sess-r50', backend: 'claude' });
    setRunStatus(store, run.id, RUN_STATUS.done, { workflowDef: WORKFLOW });

    let endSession: (() => void) | undefined;
    vi.spyOn(runners, 'createRunner').mockResolvedValue({
      backend: 'claude',
      specSupport: CLAUDE_SPEC_SUPPORT,
      systemPromptOnResume: 'resent',
      interrupt: async () => undefined,
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
      startSession: () => {
        const result = new Promise<import('../../core/agent-runner.ts').AgentRunResult>(resolve => {
          endSession = () => resolve({ text: 'ok', toolCalls: [], tokensUsed: 0 });
        });
        return {
          open: true,
          result,
          sendMessage: () => true,
          sendAgentMessage: () => false,
          discardQueuedMessages: () => undefined,
          holdsHumanInput: () => false,
          interrupt: () => endSession?.(),
          end: () => endSession?.(),
        };
      },
    });

    const manager1 = makeManager(store, root);
    expect(manager1.continueRun(run.id, { text: 'park' })).toEqual({ ok: true });
    let firstGeneration = '';
    // bound: hang guard until the session has started and written `.execution.json`.
    await vi.waitFor(() => {
      expect(endSession).toBeDefined();
      const proof = store.taskExecutions.readTaskExecution(run.id);
      expect(proof?.phase).toBe('starting');
      firstGeneration = proof!.generation;
    }, { timeout: 5_000, interval: 10 });

    // Close store BEFORE disposing manager (the R50 restart teardown ordering): completion fails on
    // the closed store, leaves finalizedWorkers populated, and dispose() must mark it disposed.
    store.persistence.flush();
    store.close();
    const stopFirst = endSession!;
    endSession = undefined;
    stopFirst();
    // bound: hang guard while finishWorkerExecution settles against the closed store.
    await vi.waitFor(() => expect(manager1.isActive(run.id)).toBe(false), { timeout: 5_000, interval: 10 });
    manager1.dispose();

    const rebooted = RunStore.open(dataDir, { keepLive: true });
    stores.push(rebooted);
    const manager2 = makeManager(rebooted, root);
    await manager2.recover();
    // `recover()` settled the disposed first generation and auto-resumed the interrupted `running`
    // task into a fresh generation without refusing on the old `starting` checkpoint.
    // bound: hang guard while the recovered continuation starts its second generation.
    await vi.waitFor(() => {
      expect(endSession).toBeDefined();
      expect(rebooted.taskExecutions.readTaskExecution(run.id)?.generation).not.toBe(firstGeneration);
    }, { timeout: 5_000, interval: 10 });
    endSession!();
    // bound: hang guard while the recovered continuation finishes and commits completion.
    await vi.waitFor(() => {
      expect(manager2.isActive(run.id)).toBe(false);
      expect(rebooted.taskExecutions.readTaskExecution(run.id)?.phase).toBe('complete');
    }, { timeout: 5_000, interval: 10 });
    expect(manager2.continueRun(run.id, { text: 'after restart' }, true)).toMatchObject({ ok: true });
  });

  it('keeps a sessionless Finish publication pending while .execution.json is unreadable, then publishes (CodeRabbit 4793717984, 4794215011)', async () => {
    const { root, store } = makeRepo();
    const [once, stuck] = ['unknown once', 'unknown for long'].map(title => store.createRun({
      title, workflow: WORKFLOW.name, task: title, runner: 'claude', worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    }));
    const manager = makeManager(store, root);
    const events: string[] = [];
    store.lifecycle.subscribe({ 'run.execution-ended': ({ runId }) => { events.push(runId); } });

    const real = store.taskExecutions.readTaskExecutionState.bind(store.taskExecutions);
    let onceLeft = 1, unreadable = true;
    vi.spyOn(store.taskExecutions, 'readTaskExecutionState').mockImplementation(id => {
      if (id === once!.id && onceLeft > 0) { onceLeft--; return 'unknown'; }
      return id === stuck!.id && unreadable ? 'unknown' : real(id);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      setRunStatus(store, once!.id, RUN_STATUS.done, { workflowDef: WORKFLOW });
      setRunStatus(store, stuck!.id, RUN_STATUS.done, { workflowDef: WORKFLOW });
      expect(events).toEqual([]);
      // Unreadable for longer than any short retry budget: nothing publishes and nothing gives up.
      await vi.advanceTimersByTimeAsync(5 * ORPHAN_BACKOFF.fastMs);
      expect(events).toEqual([once!.id]);
      unreadable = false;
      await vi.advanceTimersByTimeAsync(ORPHAN_BACKOFF.fastMs);
      expect(events).toEqual([once!.id, stuck!.id]);
    } finally {
      vi.useRealTimers();
      manager.dispose();
    }
  });

  it.runIf(process.platform !== 'win32')('groups restart recovery never publishes run.execution-ended with an unrecorded live child because failed append stops the spawn (CodeRabbit 4793717954)', async () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const { root, dataDir, store } = makeRepo();
    const run = store.createRun({
      title: 'groups append fail restart',
      workflow: WORKFLOW.name,
      task: 'groups append fail restart',
      runner: 'claude',
      worktree: false,
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id);
    const child = await spawnLiveCli(root);

    // Force appendTaskProcess to fail on the groups backend: both direct spawnScope.started and
    // runGroupedCommand stop the child and fail so no unrecorded child can survive into restart recovery.
    const appendSpy = vi.spyOn(store.taskExecutions, 'appendTaskProcess').mockImplementationOnce(() => {
      throw new Error('EIO appending .processes.json');
    });
    expect(() => store.taskExecutions.spawnScope(run.id)!.started(child.pid))
      .toThrow(`task ${run.id} process record write failed; stopped spawned process ${child.pid}`);
    // bound: hang guard while SIGKILL terminates the unrecorded child before restart.
    await vi.waitFor(() => expect(isPidAlive(child.pid)).toBe(false), { timeout: 5_000, interval: 15 });

    appendSpy.mockImplementationOnce(() => { throw new Error('EIO grouped step'); });
    const stepResult = await runGroupedCommand({
      command: 'sleep 30',
      cwd: root,
      env: process.env,
      setInterrupt: () => undefined,
      timeoutMs: 10_000,
      keep: 'tail',
      cap: 4096,
      scope: store.taskExecutions.spawnScope(run.id),
    });
    expect(stepResult.exitCode).toBeNull();
    expect(stepResult.spawnError).toContain(`task ${run.id} process record write failed`);

    // Simulate controller crash on that starting generation and restart a new RunManager:
    // because the unrecorded child was stopped at spawn, recovery settles accurately with no live child.
    setRunStatus(store, run.id, RUN_STATUS.failed, { workflowDef: WORKFLOW, error: 'process record write failed' });
    const procPath = store.taskExecutions.processesPath(run.id);
    writeFileSync(procPath, JSON.stringify({
      generation,
      controller: { pid: 999_991, startToken: 'dead:999991' },
      processes: [],
    }), { mode: 0o600 });
    store.persistence.flush();
    store.close();

    const rebooted = RunStore.open(dataDir, { keepLive: true });
    stores.push(rebooted);
    const endedEvents: string[] = [];
    rebooted.lifecycle.subscribe({ 'run.execution-ended': ({ runId }) => { endedEvents.push(runId); } });
    const recovered = makeManager(rebooted, root);
    await recovered.recover();
    expect(isPidAlive(child.pid)).toBe(false);
    expect(rebooted.taskExecutions.readTaskExecution(run.id)).toMatchObject({ generation, phase: 'complete', interrupted: true });
    expect(endedEvents).toEqual([run.id]);
  });
});
