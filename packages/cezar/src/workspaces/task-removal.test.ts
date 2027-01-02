// real-clock: tests drive real git worktrees and child processes without clock-dependent calendar math.
import { resetTestProvider, TEST_PROVIDER, testProvider } from '../core/execution-policy.testkit.ts';
import { onRemovalRelease } from '../runs/removal-release-probe.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import type { AgentRunSpec, AgentSession, SessionOptions } from '../core/agent-runner.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { onlyRunner, useRunners } from '../core/runners-under-test.testkit.ts';
import { AUTOSAVE_SUBJECT_PREFIX } from '../autosave-commit.ts';
import { FIXTURE_BIN_ENV } from '../runners/fixture/data.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { FixtureAdapter } from '../runners/fixture/fixture-adapter.testkit.ts';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { pidExists, processStartToken } from '../core/process-stat.ts';
import { createWorktree } from '../git-worktree.ts';
import { Home } from '../home/home.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { forgetLegacyRunIds, LEGACY_RUNS_FILE } from '../legacy-runs.ts';
import { projectMovedMarker, projectPaths } from '../project-paths.ts';
import { reclaimWorktree, reclaimWorktrees, rematerializeReclaimedWorktree } from '../runs/retention.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { setHostScope } from '../task-scope/task-scopes.ts';
import { createFixtureManager, drainFixtureManagers, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { openExecutionWorktree } from '../workflows/run/run-workspace.ts';
import type { WorkflowDef } from '../workflows/types.ts';
import {
  foreignControl,
  recoverInterruptedReclaims,
  removeTaskWorkspace,
  serializeTaskRemoval,
  taskRemovalLockKey,
  type TaskRemovalOptions,
} from './task-removal.ts';
import { removeLegacyOwned } from './task-removal-legacy.ts';
import { createOwnedWorkspace, verifyOwnedWorkspace } from './workspace.ts';
import { removeOwnedWorkspace } from './workspace-removal.ts';
import { liveGitDir } from './workspace-git.ts';
import { readIdentityFile, readReceipt, receiptLocation } from './workspace-record.ts';
import { WORKSPACE_TEST_TIMEOUT_MS } from './workspace-fixture.testkit.ts';

/** Each session leaves one line of work in its checkout, so a settled task holds an autosave commit. */
class WorkingFixtureAdapter extends FixtureAdapter {
  override startSession(spec: AgentRunSpec, onEvent?: Parameters<FixtureAdapter['startSession']>[1], opts?: SessionOptions): AgentSession {
    appendFileSync(join(spec.cwd, 'notes.md'), 'session work\n');
    return super.startSession(spec, onEvent, opts);
  }
}
useRunners(onlyRunner(fixtureRunner, () => new WorkingFixtureAdapter()));
sealTestRunners(fixtureRunner);
const FIXTURE_MOCK_BIN = fileURLToPath(new URL('../../scripts/mock-fixture-runner.mjs', import.meta.url));

const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function branchExists(root: string, branch: string): boolean {
  try { execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root }); return true; } catch { return false; }
}

/** The autosave commits of `branch` since `main`, and the session lines its tip holds. */
function autosavedWork(root: string, branch: string): { commits: number; sessions: number } {
  const subjects = git(root, 'log', '--format=%s', `main..${branch}`).split('\n').filter(subject => subject.startsWith(AUTOSAVE_SUBJECT_PREFIX));
  return { commits: subjects.length, sessions: git(root, 'show', `${branch}:notes.md`).split('\n').length };
}

function isPidAlive(pid: number): boolean {
  return pidExists(pid);
}

function spawnHoldProcess(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

describe('workspaces/task-removal (E4 S3)', { timeout: WORKSPACE_TEST_TIMEOUT_MS }, () => {
  let root: string;
  let homeDir: string;
  let home: Home;
  let store: RunStore;
  const savedHome = process.env.HSQ_HOME;
  const liveChildren: ChildProcess[] = [];

  beforeEach(() => {
    setHostScope({ backend: 'groups', reason: 'task-removal-test' });
    homeDir = mkdtempSync(join(tmpdir(), 'cez-tr-home-'));
    home = Home.sandbox(homeDir);
    useTestHome(home);
    root = mkdtempSync(join(tmpdir(), 'cez-tr-repo-'));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'gc.auto', '0');
    git(root, 'config', 'maintenance.auto', 'false');
    writeFileSync(join(root, 'base.txt'), 'base\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    mkdirSync(join(root, '.ai', 'squawk'), { recursive: true });
    store = RunStore.open(projectPaths(root).write);
  });

  afterEach(() => {
    for (const child of liveChildren.splice(0)) {
      if (child.pid && isPidAlive(child.pid)) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    vi.restoreAllMocks();
    setHostScope(undefined);
    store.close();
    forgetLegacyRunIds(join(root, '.ai', 'squawk'));
    useTestHome(savedHome ? Home.sandbox(savedHome) : undefined);
    rmSync(root, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  async function seedOwnedTask(extra: Pick<RunRecord, 'delegation' | 'executionPolicy'> = {}) {
    const baseSha = git(root, 'rev-parse', 'HEAD');
    const run = store.createRun({ title: 'owned task', workflow: 'quick-task', task: 'work', steps: [], executionPolicy: extra.executionPolicy });
    const workspace = await createOwnedWorkspace(root, run.id, baseSha);
    setRunStatus(store, run.id, RUN_STATUS.done, {
      finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: workspace.path, branch: workspace.branch, baseBranch: 'main',
      workspace: { kind: 'owned', resourceId: workspace.resourceId, path: workspace.path, branch: workspace.branch, baselineSha: workspace.baselineSha },
      ...(extra.delegation ? { delegation: extra.delegation } : {}),
    });
    return { run: store.getRun(run.id)!, workspace, baseSha };
  }

  async function seedLegacyTask(title = 'legacy', executionPolicy?: RunRecord['executionPolicy']) {
    const rec = store.createRun({ title, workflow: 'quick-task', task: 'work', steps: [], executionPolicy });
    const wt = await createWorktree(root, rec.id, 'main');
    setRunStatus(store, rec.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined });
    return { run: store.getRun(rec.id)!, wt };
  }

  const removeOpts = (extra: Partial<TaskRemovalOptions> = {}): TaskRemovalOptions => ({
    mode: 'remove', home, stopActive: false, stopScope: true, discardWork: true, allowHeadOffTaskBranch: true, removeBranch: true, ...extra,
  });

  function writeTeardownConfig(commands: string[], dataDir = projectPaths(root).write) {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ worktreeTeardown: { commands } }));
  }

  function seedForeignController(runId: string, pid: number) {
    const generation = randomUUID();
    const runsDir = join(projectPaths(root).write, 'runs');
    mkdirSync(runsDir, { recursive: true });
    const token = processStartToken(pid);
    const execFile = join(runsDir, `${runId}.execution.json`);
    const procFile = join(runsDir, `${runId}.processes.json`);
    writeFileSync(execFile, JSON.stringify({ generation, phase: 'complete' }));
    writeFileSync(procFile, JSON.stringify({ generation, controller: { pid, ...(token ? { startToken: token } : {}) }, processes: [] }));
    chmodSync(execFile, 0o600);
    chmodSync(procFile, 0o600);
  }

  function sidecarsFor(dataDir: string, runId: string): string[] {
    const runsDir = join(dataDir, 'runs');
    if (!existsSync(runsDir)) return [];
    return readdirSync(runsDir).filter(name =>
      name === `${runId}.execution.json` ||
      name === `${runId}.processes.json` ||
      name === `${runId}.scope.json`,
    );
  }

  it('serializes concurrent removals on one canonical task-remove:<repoRoot>:<runId> key', async () => {
    const key = taskRemovalLockKey(root, 'run-1');
    expect(key).toBe(taskRemovalLockKey(join(root, '.'), 'run-1'));
    expect(key).toMatch(/^task-remove:.+:run-1$/);
    const order: string[] = [];
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>(resolve => { markStarted = resolve; });
    const first = serializeTaskRemoval(key, async () => {
      order.push('first:start');
      markStarted();
      await firstGate;
      order.push('first:end');
      return 1;
    });
    const second = serializeTaskRemoval(key, async () => {
      order.push('second:start');
      order.push('second:end');
      return 2;
    });
    await firstStarted;
    expect(order).toEqual(['first:start']);
    releaseFirst();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('handles queued owned without baselineSha, shared, and project without Git mutations', async () => {
    const queued = store.createRun({ title: 'queued', workflow: 'quick-task', task: 'q', steps: [] });
    setRunStatus(store, queued.id, RUN_STATUS.cancelled, {
      workspace: { kind: 'owned', resourceId: randomUUID(), path: join(projectPaths(root).write, 'worktrees', queued.id), branch: `cez/${queued.id.slice(0, 8)}` },
    });
    const projectRun = store.createRun({ title: 'project', workflow: 'quick-task', task: 'p', steps: [] });
    setRunStatus(store, projectRun.id, RUN_STATUS.done, { worktree: false, workspace: { kind: 'project' } });
    const sharedRun = store.createRun({ title: 'shared', workflow: 'quick-task', task: 's', steps: [] });
    setRunStatus(store, sharedRun.id, RUN_STATUS.done, {
      workspace: { kind: 'shared', resourceId: randomUUID(), path: root, hostRunId: projectRun.id, baselineSha: git(root, 'rev-parse', 'HEAD') },
    });

    for (const run of [queued, projectRun, sharedRun]) {
      const result = await removeTaskWorkspace(root, store, run.id, removeOpts());
      expect(result).toMatchObject({ runId: run.id, state: 'complete', remaining: [] });
      expect(sidecarsFor(projectPaths(root).write, run.id)).toEqual([]);
    }
    expect(existsSync(join(root, 'base.txt'))).toBe(true);
  });

  it('refuses a live shared host (SHARED_HOST_REFUSAL) and keeps its worktree', async () => {
    const { run: host, workspace } = await seedOwnedTask({
      delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
    });
    const child = store.createRun({ title: 'shared worker', workflow: 'quick-task', task: 'w', steps: [] });
    setRunStatus(store, child.id, RUN_STATUS.running, {
      delegation: {
        role: 'worker',
        parentRunId: host.id,
        permissions: [],
        workspace: { ownerRunId: child.id, resourceId: randomUUID(), kind: 'shared', path: workspace.path, hostRunId: host.id, baselineSha: workspace.baselineSha },
      },
    });
    const result = await removeTaskWorkspace(root, store, host.id, removeOpts());
    expect(result.state).toBe('incomplete');
    expect(result.error).toContain('worker runs in this task');
    expect(existsSync(workspace.path)).toBe(true);

    // When caller supplies beforeTerminate (worker destroy supervising a shared child), phase 1 lets
    // beforeTerminate destroy the child first and then removes the host.
    const destroyed = await removeTaskWorkspace(root, store, host.id, removeOpts({
      beforeTerminate: async () => {
        setRunStatus(store, child.id, RUN_STATUS.done, {
          delegation: {
            ...store.getRun(child.id)!.delegation!,
            destroy: { requestedAt: '2026-12-03T12:00:00.000Z', phase: 'complete', remaining: [] },
          } as never,
        });
        return undefined;
      },
    }));
    expect(destroyed).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('treats an orphaned .processes.json with absent .execution.json (crash window) as absent for removal and reclaim', async () => {
    const { run, workspace } = await seedOwnedTask();
    const runsDir = join(projectPaths(root).write, 'runs');
    mkdirSync(runsDir, { recursive: true });
    const procFile = join(runsDir, `${run.id}.processes.json`);
    const token = processStartToken(process.pid);
    writeFileSync(procFile, JSON.stringify({ generation: randomUUID(), controller: { pid: process.pid, ...(token ? { startToken: token } : {}) }, processes: [] }));
    chmodSync(procFile, 0o600);

    expect(foreignControl(store, run.id)).toBeUndefined();
    const reclaimedAt = await reclaimWorktree(root, store, store.getRun(run.id)!, { home });
    expect(reclaimedAt).toEqual(expect.any(String));
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('reclaimWorktrees does not clear an in-flight reclaim intent on another run (recovery is startup-only)', async () => {
    const inFlight = await seedOwnedTask();
    const intent = { mode: 'reclaim' as const, requestedAt: '2026-12-03T12:00:00.000Z' };
    store.updateRun(inFlight.run.id, { workspaceRemoval: intent });

    await reclaimWorktrees(root, store, 10, { home });
    expect(store.getRun(inFlight.run.id)?.workspaceRemoval).toEqual(intent);
  });

  it('retention reclaims a switched checkout without moving either local branch', async () => {
    const { run, workspace, baseSha } = await seedOwnedTask();
    git(workspace.path, 'switch', '-c', 'topic');
    git(workspace.path, 'commit', '--allow-empty', '-m', 'only on topic');
    const tip = git(workspace.path, 'rev-parse', 'HEAD');
    const newer = await seedOwnedTask();
    store.updateRun(newer.run.id, { finishedAt: '2026-12-02T10:00:00.000Z' });

    expect(await reclaimWorktrees(root, store, 1, { home })).toEqual([run.id]);
    expect(existsSync(newer.workspace.path)).toBe(true);
    expect(existsSync(workspace.path)).toBe(false);
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain(workspace.path);
    expect(git(root, 'rev-parse', workspace.branch)).toBe(baseSha);
    expect(git(root, 'rev-parse', 'topic')).toBe(tip);
    expect(store.getRun(run.id)?.worktreeReclaimedAt).toEqual(expect.any(String));
  });

  it('reclaims a renamed branch only once its checkout is clean', async () => {
    const { run, workspace, baseSha } = await seedOwnedTask();
    git(workspace.path, 'branch', '-m', 'renamed');
    const file = join(workspace.path, 'untracked.txt');
    writeFileSync(file, 'keep me');
    expect(await reclaimWorktree(root, store, run, { home })).toBeNull();
    expect(readFileSync(file, 'utf8')).toBe('keep me');
    rmSync(file);
    expect(await reclaimWorktree(root, store, run, { home })).toEqual(expect.any(String));
    expect(existsSync(workspace.path)).toBe(false);
    expect(git(root, 'rev-parse', 'renamed')).toBe(baseSha);
    expect(branchExists(root, workspace.branch)).toBe(false);
  });

  it.each(['detached', 'unborn', 'teardown'] as const)('keeps a checkout without a verified local branch: %s', async mode => {
    const { run, workspace } = await seedOwnedTask();
    const marker = join(root, 'teardown-ran');
    writeTeardownConfig([`git switch --detach HEAD && echo ran > "${marker}"`]);
    if (mode === 'detached') git(workspace.path, 'switch', '--detach', 'HEAD');
    if (mode === 'unborn') git(workspace.path, 'symbolic-ref', 'HEAD', 'refs/heads/missing');
    expect(await reclaimWorktree(root, store, run, { home })).toBeNull();
    expect(existsSync(marker)).toBe(mode === 'teardown');
    expect(existsSync(workspace.path)).toBe(true);
    expect(store.getRun(run.id)?.worktreeReclaimedAt).toBeUndefined();
  });

  it.each(['detach', 'write'] as const)('protects a switched checkout when release hooks %s', async mode => {
    const { workspace, baseSha } = await seedOwnedTask();
    git(workspace.path, 'switch', '-c', 'topic');
    const lateFile = join(workspace.path, 'late.txt');
    const result = await removeOwnedWorkspace(root, workspace, undefined, async () => {
      if (mode === 'detach') git(workspace.path, 'switch', '--detach', 'HEAD');
      else writeFileSync(lateFile, 'late work');
    }, undefined, { removeBranch: false });
    expect(result.state).toBe('incomplete');
    if (mode === 'detach') expect(result.error).toContain('no verified local branch');
    else {
      expect(result.work?.uncommittedFiles).toBe(1);
      expect(readFileSync(lateFile, 'utf8')).toBe('late work');
    }
    expect(existsSync(workspace.path)).toBe(true);
    expect(git(root, 'rev-parse', 'topic')).toBe(baseSha);
    expect((await readReceipt(await receiptLocation(root, workspace)))?.reclaimedAt).toBeUndefined();
  });

  it('recovers a missing switched checkout only after Git registration is gone and stamps it once', async () => {
    const { workspace, baseSha } = await seedOwnedTask();
    git(workspace.path, 'switch', '-c', 'topic');
    const path = await receiptLocation(root, workspace);
    const retry = (reclaimedAt: string) => removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, { removeBranch: false, reclaimedAt });
    rmSync(workspace.path, { recursive: true });
    const stamp = '2026-12-03T12:00:00.000Z';
    expect((await retry(stamp)).error).toContain('registration or admin directory remains');
    expect((await readReceipt(path))?.reclaimedAt).toBeUndefined();
    git(root, 'worktree', 'prune', '--expire', 'now');
    expect((await retry(stamp)).state).toBe('complete');
    expect((await retry('2026-12-04T12:00:00.000Z')).state).toBe('complete');
    expect((await readReceipt(path))?.reclaimedAt).toBe(stamp);
    expect(git(root, 'rev-parse', 'topic')).toBe(baseSha);
  });

  it('refuses a detached HEAD on no branch during receipted reclaim before running worktreeTeardown', async () => {
    const { run, workspace } = await seedOwnedTask();
    const teardownMarker = join(root, 'detached-teardown.txt');
    writeTeardownConfig([`pwd > '${teardownMarker}'`]);
    git(workspace.path, 'checkout', '-q', '--detach', 'HEAD');
    writeFileSync(join(workspace.path, 'orphan.txt'), 'detached commit\n');
    git(workspace.path, 'add', 'orphan.txt');
    git(workspace.path, 'commit', '-q', '-m', 'detached only');

    expect(await reclaimWorktree(root, store, store.getRun(run.id)!, { home })).toBeNull();
    expect(existsSync(workspace.path)).toBe(true);
    expect(existsSync(teardownMarker)).toBe(false);
  });

  it('stops a live scoped task process before removing the worktree and branch', async () => {
    const { run, workspace } = await seedOwnedTask();
    const child = spawnHoldProcess();
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    liveChildren.push(child);
    store.taskExecutions.scopes.spawnScope(run.id).started(child.pid!);
    expect(store.taskExecutions.scopes.empty(run.id)).toBe(false);

    const result = await removeTaskWorkspace(root, store, run.id, removeOpts());
    expect(result).toMatchObject({ state: 'complete', remaining: [] });
    await exited;
    expect(isPidAlive(child.pid!)).toBe(false);
    expect(existsSync(workspace.path)).toBe(false);
    expect(branchExists(root, workspace.branch)).toBe(false);
  });

  it('fails closed without signalling when a foreign live controller owns the task scope', async () => {
    const { run, workspace } = await seedOwnedTask();
    const foreignController = spawnHoldProcess();
    liveChildren.push(foreignController);
    const teardownMarker = join(root, 'foreign-teardown.txt');
    writeTeardownConfig([`pwd > '${teardownMarker}'`]);
    seedForeignController(run.id, foreignController.pid!);

    const result = await removeTaskWorkspace(root, store, run.id, removeOpts());
    expect(result.state).toBe('incomplete');
    expect(result.error).toContain(String(foreignController.pid));
    expect(isPidAlive(foreignController.pid!)).toBe(true);
    expect(existsSync(teardownMarker)).toBe(false);
    expect(existsSync(workspace.path)).toBe(true);
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('blocks TaskScopes.spawnScope while workspaceRemoval intent is active (Criterion 6)', async () => {
    const { run } = await seedOwnedTask();
    store.updateRun(run.id, { workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:00:00.000Z' } });
    expect(() => store.taskExecutions.scopes.spawnScope(run.id).command('echo', ['hi'])).toThrow(/reclaim has begun/);

    store.updateRun(run.id, { workspaceRemoval: { mode: 'remove', requestedAt: '2026-12-03T12:00:00.000Z' } });
    expect(() => store.taskExecutions.scopes.spawnScope(run.id).command('echo', ['hi'])).toThrow(/remove has begun/);

    store.updateRun(run.id, { workspaceRemoval: undefined });
    expect(store.taskExecutions.scopes.spawnScope(run.id).command('echo', ['hi'])).toEqual(['echo', ['hi']]);
  });

  it('reclaim with unlanded commits on a clean checkout succeeds, keeps the branch, writes no .cleanup.json, and stamps reclaimedAt', async () => {
    const { run, workspace } = await seedOwnedTask();
    writeFileSync(join(workspace.path, 'feature.txt'), 'unlanded commit\n');
    git(workspace.path, 'add', 'feature.txt');
    git(workspace.path, 'commit', '-q', '-m', 'unlanded work');

    const teardownMarker = join(root, 'reclaim-teardown.txt');
    writeTeardownConfig([`pwd > '${teardownMarker}'`]);

    const reclaimedAt = await reclaimWorktree(root, store, store.getRun(run.id)!, { home });
    expect(reclaimedAt).toEqual(expect.any(String));
    expect(existsSync(workspace.path)).toBe(false);
    expect(branchExists(root, workspace.branch)).toBe(true);
    expect(existsSync(teardownMarker)).toBe(true);

    const updated = store.getRun(run.id)!;
    expect(updated.worktreeReclaimedAt).toBe(reclaimedAt);
    expect(updated.workspaceRemoval).toBeUndefined();

    const loc = await receiptLocation(root, workspace);
    expect(existsSync(loc.replace(/\.json$/, '.cleanup.json'))).toBe(false);
    const receipt = await readReceipt(loc);
    expect(receipt?.reclaimedAt).toBe(reclaimedAt);
    expect(receipt?.branchIdentity).toBeTruthy();
  });

  it.each(['remove', 'reclaim'] as const)('%s runs worktreeTeardown in the execution policy of the task, for owned and legacy worktrees', async mode => {
    const executionPolicy = { provider: TEST_PROVIDER };
    const marker = join(root, 'policy-teardown.txt');
    writeTeardownConfig([`echo "$BOX" >> '${marker}'`]);
    const wrap = vi.spyOn(testProvider, 'wrap').mockImplementation((file, args) => ({ file, argv: [...args], env: { BOX: 'boxed' } }));
    const owned = await seedOwnedTask({ executionPolicy });
    const legacy = await seedLegacyTask('legacy', executionPolicy);
    for (const id of [owned.run.id, legacy.run.id]) {
      const outcome = await removeTaskWorkspace(root, store, id, removeOpts(mode === 'reclaim' ? { mode, stopScope: false, removeBranch: false } : {}));
      expect(outcome).toMatchObject({ state: 'complete' });
      expect(outcome).not.toHaveProperty('teardownWarning');
      expect(wrap).toHaveBeenLastCalledWith('bash', ['-lc', expect.any(String)], expect.objectContaining({ purpose: 'worktree-teardown', runId: id }));
    }
    expect(readFileSync(marker, 'utf8')).toBe('boxed\nboxed\n');
    resetTestProvider();
  });

  it('removes the worktree without running worktreeTeardown when the execution policy refuses it', async () => {
    const marker = join(root, 'refused-teardown.txt');
    writeTeardownConfig([`echo ran > '${marker}'`]);
    const { run, workspace } = await seedOwnedTask({ executionPolicy: { provider: 'gone' } });
    expect(await removeTaskWorkspace(root, store, run.id, removeOpts())).toMatchObject({
      state: 'complete', teardownWarning: expect.stringContaining("Execution policy 'gone' refused to start the process"),
    });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('reclaim skips when scopes.empty is false for a plain task (D5) without running worktreeTeardown', async () => {
    const { run, workspace } = await seedOwnedTask();
    const teardownMarker = join(root, 'should-not-run.txt');
    writeTeardownConfig([`pwd > '${teardownMarker}'`]);
    const child = spawnHoldProcess();
    liveChildren.push(child);
    store.taskExecutions.scopes.spawnScope(run.id).started(child.pid!);

    expect(await reclaimWorktree(root, store, store.getRun(run.id)!, { home })).toBeNull();
    expect(existsSync(workspace.path)).toBe(true);
    expect(existsSync(teardownMarker)).toBe(false);
    expect(store.getRun(run.id)?.workspaceRemoval).toBeUndefined();
  });

  it('recovers interrupted reclaims in both directions and refuses rematerialization while intent exists', async () => {
    const first = await seedOwnedTask();
    store.updateRun(first.run.id, { workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:00:00.000Z' } });

    // Direction 1: worktree still present -> recovery clears workspaceRemoval so next reclaim succeeds.
    const recovered1 = await recoverInterruptedReclaims(root, store);
    expect(recovered1).toEqual([{ runId: first.run.id, action: 'cleared' }]);
    expect(store.getRun(first.run.id)?.workspaceRemoval).toBeUndefined();
    expect(store.getRun(first.run.id)?.worktreeReclaimedAt).toBeUndefined();
    expect(await reclaimWorktree(root, store, store.getRun(first.run.id)!, { home })).toEqual(expect.any(String));

    // With checkout absent and worktreeReclaimedAt set on a reclaimed plain task, rematerialization fails while workspaceRemoval exists and succeeds once cleared.
    const { run: plain, wt: plainWt } = await seedLegacyTask('plain reclaim');
    expect(await reclaimWorktree(root, store, plain, { home })).toEqual(expect.any(String));
    expect(existsSync(plainWt.path)).toBe(false);
    expect(store.getRun(plain.id)?.worktreeReclaimedAt).toEqual(expect.any(String));
    store.updateRun(plain.id, { workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:01:00.000Z' } });
    expect(await rematerializeReclaimedWorktree(root, store, plain.id)).toBe(false);
    store.updateRun(plain.id, { workspaceRemoval: undefined });
    expect(await rematerializeReclaimedWorktree(root, store, plain.id)).toBe(true);
    expect(existsSync(plainWt.path)).toBe(true);

    // Direction 2: worktree already removed before crash -> recovery completes phase 7 and reuses any existing receipt timestamp.
    const second = await seedOwnedTask();
    git(root, 'worktree', 'remove', '--force', second.workspace.path);
    const priorStamp = '2026-12-03T12:05:30.000Z';
    const secondReceiptPath = await receiptLocation(root, second.workspace);
    const existingReceipt = await readReceipt(secondReceiptPath);
    writeFileSync(secondReceiptPath, JSON.stringify({ ...existingReceipt, reclaimedAt: priorStamp }));
    store.updateRun(second.run.id, { workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:05:00.000Z' } });
    expect(await recoverInterruptedReclaims(root, store, { now: () => '2026-12-03T12:06:00.000Z' })).toEqual([{ runId: second.run.id, action: 'completed' }]);
    expect(store.getRun(second.run.id)?.workspaceRemoval).toBeUndefined();
    expect(store.getRun(second.run.id)?.worktreeReclaimedAt).toBe(priorStamp);
    expect((await readReceipt(secondReceiptPath))?.reclaimedAt).toBe(priorStamp);

    // Mismatched receipt identity during recovery keeps pending intent and does not mark reclaimed.
    const third = await seedOwnedTask();
    git(root, 'worktree', 'remove', '--force', third.workspace.path);
    const thirdReceiptPath = await receiptLocation(root, third.workspace);
    writeFileSync(thirdReceiptPath, JSON.stringify({ ...(await readReceipt(thirdReceiptPath)), workspace: { ...third.workspace, ownerRunId: randomUUID() } }));
    const mismatchIntent = { mode: 'reclaim' as const, requestedAt: '2026-12-03T12:07:00.000Z' };
    store.updateRun(third.run.id, { workspaceRemoval: mismatchIntent });
    expect(await recoverInterruptedReclaims(root, store)).toEqual([]);
    expect(store.getRun(third.run.id)?.workspaceRemoval).toEqual(mismatchIntent);
    expect(store.getRun(third.run.id)?.worktreeReclaimedAt).toBeUndefined();
  });

  it('refuses legacy removal outside the managed worktrees directory and converts synchronous teardown throws to warnings', async () => {
    const outsideDir = join(root, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keep.txt'), 'important\n');
    const outsideRun = store.createRun({ title: 'outside', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, outsideRun.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: outsideDir, branch: 'main', workspace: undefined });
    const blocked = await removeTaskWorkspace(root, store, outsideRun.id, removeOpts());
    expect(blocked.state).toBe('incomplete');
    expect(blocked.error).toContain('outside the managed worktrees directory');
    expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);

    const { run, workspace } = await seedOwnedTask();
    const res = await removeTaskWorkspace(root, store, run.id, {
      mode: 'reclaim', home, stopActive: false, stopScope: false, discardWork: false, removeBranch: false,
      runTeardown: async () => { throw new Error('sync spawn failure'); },
    });
    expect(res).toMatchObject({ state: 'complete', teardownWarning: 'worktree teardown failed: sync spawn failure', deleted: [{ kind: 'worktree', path: workspace.path }] });
    expect(branchExists(root, workspace.branch)).toBe(true);

    // Locked missing legacy worktree stays incomplete on directory-only reclaim while Git keeps its registration.
    const { run: lockedRun, wt: lockedWt } = await seedLegacyTask('locked-legacy');
    git(root, 'worktree', 'lock', lockedWt.path);
    rmSync(lockedWt.path, { recursive: true, force: true });
    const lockedRes = await removeTaskWorkspace(root, store, lockedRun.id, { mode: 'reclaim', home, stopActive: false, stopScope: false, discardWork: false, removeBranch: false });
    expect(lockedRes).toMatchObject({ state: 'incomplete', remaining: ['worktree'], error: 'the worktree is still registered in Git' });
  });

  it('Class A admission gate refuses before teardown or Git mutation across target kinds', async () => {
    const teardownSpy = vi.fn(async () => undefined);
    // 1. Legacy run pointing at an unregistered directory inside managed worktrees/.
    const unregRun = store.createRun({ title: 'unregistered', workflow: 'quick-task', task: 't', steps: [] });
    const unregDir = join(projectPaths(root).write, 'worktrees', unregRun.id);
    mkdirSync(unregDir, { recursive: true });
    writeFileSync(join(unregDir, 'keep.txt'), 'unregistered\n');
    setRunStatus(store, unregRun.id, RUN_STATUS.done, { worktreePath: unregDir, branch: 'main', workspace: undefined });

    // 1b. Legacy run A pointing at another task B's real registered managed worktree.
    const { wt: otherWt } = await seedLegacyTask('other-managed');
    const crossRun = store.createRun({ title: 'cross-managed', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, crossRun.id, RUN_STATUS.done, { worktreePath: otherWt.path, branch: otherWt.branch, workspace: undefined });

    // 2. Legacy run with a live foreign controller (created before writing corrupt receipt fixture).
    const foreign = spawnHoldProcess();
    liveChildren.push(foreign);
    const { run: foreignRun, wt: foreignWt } = await seedLegacyTask('foreign-legacy');
    seedForeignController(foreignRun.id, foreign.pid!);

    for (const [label, id, expectedError] of [
      ['unregistered legacy', unregRun.id, 'not a registered Git worktree'],
      ['cross-task managed legacy', crossRun.id, 'outside the managed worktrees directory'],
      ['foreign legacy', foreignRun.id, String(foreign.pid)],
    ] as const) {
      const outcome = await removeTaskWorkspace(root, store, id, removeOpts({ runTeardown: teardownSpy }));
      expect(outcome.state, label).toBe('incomplete');
      expect(outcome.error, label).toContain(expectedError);
    }

    // Forced reclaim (discardWork: true) must also refuse an unregistered replaced directory.
    const forcedUnreg = await removeTaskWorkspace(root, store, unregRun.id, {
      mode: 'reclaim', home, stopActive: false, stopScope: false, discardWork: true, removeBranch: false, runTeardown: teardownSpy,
    });
    expect(forcedUnreg.state).toBe('incomplete');
    expect(forcedUnreg.error).toContain('not a registered Git worktree');

    // 3. Queued owned target whose receipt unexpectedly exists, or whose Git/receipt discovery fails closed.
    const queuedRun = store.createRun({ title: 'queued-with-receipt', workflow: 'quick-task', task: 't', steps: [] });
    const queuedResId = randomUUID();
    const receiptDir = join(root, '.git', 'cezar-owned-workspaces');
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, `${queuedResId}.json`), '{}');
    setRunStatus(store, queuedRun.id, RUN_STATUS.cancelled, {
      workspace: { kind: 'owned', resourceId: queuedResId, path: join(projectPaths(root).write, 'worktrees', queuedRun.id), branch: `cez/${queuedRun.id.slice(0, 8)}` },
    });
    const queuedOutcome = await removeTaskWorkspace(root, store, queuedRun.id, removeOpts({ runTeardown: teardownSpy }));
    expect(queuedOutcome.state).toBe('incomplete');
    expect(queuedOutcome.error).toContain(`unexpectedly has receipt ${queuedResId}`);
    const badGitDir = join(homeDir, 'bad-git');
    mkdirSync(badGitDir, { recursive: true });
    writeFileSync(join(badGitDir, '.git'), 'gitdir: /nonexistent\n');
    expect(await removeTaskWorkspace(badGitDir, store, queuedRun.id, removeOpts({ runTeardown: teardownSpy }))).toMatchObject({ state: 'incomplete', error: expect.stringContaining('could not be verified') });
    const badPathRun = store.createRun({ title: 'queued-unreadable-path', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, badPathRun.id, RUN_STATUS.cancelled, { workspace: { kind: 'owned', resourceId: randomUUID(), path: join(root, 'base.txt', 'child'), branch: `cez/${badPathRun.id.slice(0, 8)}` } });
    expect(await removeTaskWorkspace(root, store, badPathRun.id, removeOpts({ runTeardown: teardownSpy }))).toMatchObject({ state: 'incomplete', error: expect.stringContaining('is unreadable') });

    expect(teardownSpy).not.toHaveBeenCalled();
    expect(existsSync(join(unregDir, 'keep.txt'))).toBe(true);
    expect(existsSync(otherWt.path)).toBe(true);
    expect(branchExists(root, otherWt.branch)).toBe(true);
    expect(existsSync(foreignWt.path)).toBe(true);
    expect(branchExists(root, foreignWt.branch)).toBe(true);
  });

  it('legacy reclaim (normal and discardWork) refuses a receipt-protected path and keeps the checkout', async () => {
    const teardownSpy = vi.fn(async () => undefined);
    const rec = store.createRun({ title: 'legacy-over-receipt', workflow: 'quick-task', task: 't', steps: [] });
    const owned = await createOwnedWorkspace(root, rec.id, git(root, 'rev-parse', 'HEAD'));
    setRunStatus(store, rec.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: owned.path, branch: owned.branch, workspace: undefined });
    for (const discardWork of [false, true]) {
      const res = await removeTaskWorkspace(root, store, rec.id, { mode: 'reclaim', home, stopActive: false, stopScope: false, discardWork, removeBranch: false, runTeardown: teardownSpy });
      expect(res).toMatchObject({ state: 'incomplete', error: expect.stringContaining('protected by an owned workspace receipt') });
    }
    expect(teardownSpy).not.toHaveBeenCalled();
    expect(existsSync(owned.path)).toBe(true);
  });

  it('Class B verified results match observed Git state for branch-only legacy removal and blocked branch delete', async () => {
    const rec = store.createRun({ title: 'branch-only', workflow: 'quick-task', task: 't', steps: [] });
    const branch = `cez/${rec.id.slice(0, 8)}`;
    git(root, 'branch', branch, 'main');
    setRunStatus(store, rec.id, RUN_STATUS.done, { branch, workspace: undefined });

    // Check out the branch in another worktree -> must refuse with remaining: ['branch'] and keep branch.
    const otherCheckout = join(root, 'other-checkout');
    git(root, 'worktree', 'add', '-q', otherCheckout, branch);
    const blocked = await removeTaskWorkspace(root, store, rec.id, removeOpts());
    expect(blocked).toMatchObject({ state: 'incomplete', remaining: ['branch'], deleted: [] });
    expect(branchExists(root, branch)).toBe(true);

    // Also reserve the branch via a paused rebase-merge/head-name in a detached worktree (porcelain omits it).
    git(otherCheckout, 'checkout', '-q', '--detach', 'HEAD');
    const otherAdmin = git(otherCheckout, 'rev-parse', '--absolute-git-dir');
    mkdirSync(join(otherAdmin, 'rebase-merge'), { recursive: true });
    writeFileSync(join(otherAdmin, 'rebase-merge', 'head-name'), `refs/heads/${branch}\n`);
    const reserved = await removeTaskWorkspace(root, store, rec.id, removeOpts());
    expect(reserved).toMatchObject({ state: 'incomplete', remaining: ['branch'], deleted: [] });
    expect(reserved.error).toContain('checked out or reserved');
    expect(branchExists(root, branch)).toBe(true);

    // Once unattached and unreserved, CAS-deletes the branch and reports exact verified deletion.
    git(root, 'worktree', 'remove', '--force', otherCheckout);
    const removed = await removeTaskWorkspace(root, store, rec.id, removeOpts());
    expect(removed).toMatchObject({ state: 'complete', remaining: [], deleted: [{ kind: 'branch', ref: `refs/heads/${branch}` }] });
    expect(branchExists(root, branch)).toBe(false);
    // Successful remove-worktree clears workspaceRemoval so later scoped starts stay unblocked.
    expect(store.getRun(rec.id)?.workspaceRemoval).toBeUndefined();

    // Absent legacy path skips global prune when a receipt-owned checkout exists (even if moved) and ignores removal release errors.
    const movedOwned = await seedOwnedTask();
    const ownedGitDir = (await liveGitDir(root, movedOwned.workspace))!;
    rmSync(movedOwned.workspace.path, { recursive: true, force: true });
    const absentRec = store.createRun({ title: 'absent-moved', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, absentRec.id, RUN_STATUS.done, { worktreePath: join('/nonexistent-moved', absentRec.id), workspace: undefined });
    const reset = onRemovalRelease(async () => { throw new Error('release failed'); });
    const absentRes = await removeTaskWorkspace(root, store, absentRec.id, removeOpts()).finally(reset);
    expect(absentRes).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(join(ownedGitDir, 'cezar-owned-resource'))).toBe(true);
  });

  it('fails closed on tampered receipt or symlinked ownership marker and preserves worktree', async () => {
    const tampered = await seedOwnedTask();
    const loc = await receiptLocation(root, tampered.workspace);
    writeFileSync(loc, '{not-valid-json');
    const res1 = await removeTaskWorkspace(root, store, tampered.run.id, removeOpts());
    expect(res1.state).toBe('incomplete');
    expect(existsSync(tampered.workspace.path)).toBe(true);
    expect(branchExists(root, tampered.workspace.branch)).toBe(true);

    const symlinked = await seedOwnedTask();
    const gitDir = await liveGitDir(root, symlinked.workspace);
    expect(gitDir).toBeTruthy();
    const marker = join(gitDir!, 'cezar-owned-resource');
    const decoy = join(root, 'decoy-marker');
    writeFileSync(decoy, symlinked.workspace.resourceId);
    unlinkSync(marker);
    symlinkSync(decoy, marker);
    const res2 = await removeTaskWorkspace(root, store, symlinked.run.id, removeOpts());
    expect(res2.state).toBe('incomplete');
    expect(existsSync(symlinked.workspace.path)).toBe(true);
    expect(branchExists(root, symlinked.workspace.branch)).toBe(true);
  });

  it('discardWork + allowHeadOffTaskBranch deletes off-branch worktree without deleting the other branch, and refuses if task branch is checked out elsewhere', async () => {
    const { run, workspace } = await seedOwnedTask();
    git(workspace.path, 'checkout', '-q', '-b', 'other-branch');
    writeFileSync(join(workspace.path, 'dirty.txt'), 'discard me\n');

    // Also check out task branch in another worktree -> must refuse deleting task branch.
    const secondCheckout = join(root, 'second-checkout');
    git(root, 'worktree', 'add', '-q', secondCheckout, workspace.branch);
    const blocked = await removeTaskWorkspace(root, store, run.id, removeOpts());
    expect(blocked.state).toBe('incomplete');
    expect(blocked.error).toContain('also checked out');
    expect(branchExists(root, workspace.branch)).toBe(true);
    expect(branchExists(root, 'other-branch')).toBe(true);

    // Once the other checkout releases the task branch, removal succeeds and keeps other-branch.
    git(root, 'worktree', 'remove', '--force', secondCheckout);
    const removed = await removeTaskWorkspace(root, store, run.id, removeOpts());
    expect(removed).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(workspace.path)).toBe(false);
    expect(branchExists(root, workspace.branch)).toBe(false);
    expect(branchExists(root, 'other-branch')).toBe(true);
  });

  it('moved-project legacy task (Decision 2): delete, remove-worktree, and reclaim prove legacy ownership and run teardown while un-listed fallback stays refused', async () => {
    const legacyDir = join(root, '.ai', 'cezar');
    const movedDir = join(root, '.ai', 'squawk');
    mkdirSync(join(legacyDir, 'worktrees'), { recursive: true });
    mkdirSync(join(legacyDir, 'runs'), { recursive: true });
    const marker = projectMovedMarker(root)!;
    mkdirSync(dirname(marker.path), { recursive: true });
    writeFileSync(marker.path, JSON.stringify({ root: marker.root }));
    const logFile = join(root, 'legacy-teardown.log');
    writeTeardownConfig([`pwd >> '${logFile}'`], movedDir);

    const makeLegacy = (title: string, listed: boolean) => {
      const rec = store.createRun({ title, workflow: 'quick-task', task: 'legacy', steps: [] });
      const wtPath = join(legacyDir, 'worktrees', rec.id);
      const branch = `cez/${rec.id.slice(0, 8)}`;
      git(root, 'worktree', 'add', '-q', '-b', branch, wtPath, 'main');
      setRunStatus(store, rec.id, RUN_STATUS.done, { finishedAt: '2026-12-01T10:00:00.000Z', worktreePath: wtPath, branch, baseBranch: 'main', workspace: undefined });
      return { rec: store.getRun(rec.id)!, wtPath, branch, listed };
    };

    const forDelete = makeLegacy('legacy-delete', true);
    const forRemove = makeLegacy('legacy-remove', true);
    const forReclaim = makeLegacy('legacy-reclaim', true);
    const unlisted = makeLegacy('legacy-unlisted', false);
    writeFileSync(join(movedDir, LEGACY_RUNS_FILE), JSON.stringify({ version: 1, runs: [forDelete.rec.id, forRemove.rec.id, forReclaim.rec.id] }));
    forgetLegacyRunIds(movedDir);

    // Unlisted fallback path in .ai/cezar/ is refused before teardown.
    const blocked = await removeTaskWorkspace(root, store, unlisted.rec.id, removeOpts());
    expect(blocked.state).toBe('incomplete');
    expect(existsSync(unlisted.wtPath)).toBe(true);

    // 1. Delete-mode removal of listed legacy task.
    const delRes = await removeTaskWorkspace(root, store, forDelete.rec.id, removeOpts({ recordSurvives: false, skipRecordUpdate: true }));
    expect(delRes).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(forDelete.wtPath)).toBe(false);
    expect(branchExists(root, forDelete.branch)).toBe(false);

    // 2. Remove-worktree-mode removal of listed legacy task.
    const rmRes = await removeTaskWorkspace(root, store, forRemove.rec.id, removeOpts({ captureResult: true, recordSurvives: true }));
    expect(rmRes).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(forRemove.wtPath)).toBe(false);
    expect(branchExists(root, forRemove.branch)).toBe(false);

    // 3. Reclaim of listed legacy task (keeps branch).
    const reclaimedAt = await reclaimWorktree(root, store, store.getRun(forReclaim.rec.id)!, { home });
    expect(reclaimedAt).toEqual(expect.any(String));
    expect(existsSync(forReclaim.wtPath)).toBe(false);
    expect(branchExists(root, forReclaim.branch)).toBe(true);

    // Teardown ran for all three listed legacy tasks, in their scopes, and forged no receipt or other sidecar.
    const teardownCwds = execFileSync('cat', [logFile], { encoding: 'utf8' }).trim().split('\n');
    expect(teardownCwds).toHaveLength(3);
    expect(existsSync(join(root, '.git', 'cezar-owned-workspaces'))).toBe(false);
    for (const item of [forDelete, forRemove, forReclaim]) {
      const sidecars = [...sidecarsFor(movedDir, item.rec.id), ...sidecarsFor(legacyDir, item.rec.id)];
      expect(sidecars.filter(name => name !== `${item.rec.id}.scope.json`)).toEqual([]);
    }
  });

  it('real-repo Git-state proofs resist merge=ours, diff.ignoreSubmodules=all, and refs/replace', async () => {
    const safeRemove = removeOpts({ discardWork: false, allowHeadOffTaskBranch: undefined });
    // 1. merge=ours: unlanded work still refused when discardWork is false.
    const ours = await seedOwnedTask();
    git(root, 'config', 'merge.ours.driver', 'true');
    writeFileSync(join(root, '.git', 'info', 'attributes'), '* merge=ours\n');
    writeFileSync(join(ours.workspace.path, 'conflict.txt'), 'task side\n');
    git(ours.workspace.path, 'add', 'conflict.txt');
    git(ours.workspace.path, 'commit', '-q', '-m', 'task change');
    const resOurs = await removeTaskWorkspace(root, store, ours.run.id, safeRemove);
    expect(resOurs.state).toBe('incomplete');
    expect(resOurs.work?.commits).toBeGreaterThan(0);

    // 2. diff.ignoreSubmodules=all: both dirty submodule status (reclaim) and committed submodule pointer move (remove) refuse.
    const sub = await seedOwnedTask();
    const firstSha = git(root, 'rev-parse', 'HEAD');
    git(sub.workspace.path, 'update-index', '--add', '--cacheinfo', `160000,${firstSha},vendored`);
    git(sub.workspace.path, 'commit', '-q', '-m', 'pin submodule');
    git(root, 'config', 'diff.ignoreSubmodules', 'all');
    // Missing submodule mount dir is dirty under --ignore-submodules=none despite diff.ignoreSubmodules=all.
    expect(await reclaimWorktree(root, store, store.getRun(sub.run.id)!, { home })).toBeNull();
    expect(existsSync(sub.workspace.path)).toBe(true);
    // With the mount dir present (clean working tree), the unlanded submodule pointer commit is still refused on remove.
    mkdirSync(join(sub.workspace.path, 'vendored'), { recursive: true });
    const resSub = await removeTaskWorkspace(root, store, sub.run.id, safeRemove);
    expect(resSub.state).toBe('incomplete');
    expect(resSub.work).toMatchObject({ uncommittedFiles: 0 });
    expect(branchExists(root, sub.workspace.branch)).toBe(true);

    // 3. refs/replace: replacing task branch tip with baseline still refuses unlanded commit.
    const rep = await seedOwnedTask();
    writeFileSync(join(rep.workspace.path, 'rep.txt'), 'unlanded\n');
    git(rep.workspace.path, 'add', 'rep.txt');
    git(rep.workspace.path, 'commit', '-q', '-m', 'unlanded rep');
    const tipSha = git(root, 'rev-parse', rep.workspace.branch);
    git(root, 'replace', tipSha, rep.baseSha);
    const resRep = await removeTaskWorkspace(root, store, rep.run.id, safeRemove);
    expect(resRep.state).toBe('incomplete');
    expect(branchExists(root, rep.workspace.branch)).toBe(true);
  });

  it('plain tasks without pre-existing receipts or sidecars write none on legacy remove (Criterion 7)', async () => {
    const { run: rec } = await seedLegacyTask('plain legacy');
    const result = await removeTaskWorkspace(root, store, rec.id, removeOpts());
    expect(result).toMatchObject({ state: 'complete', remaining: [] });
    expect(existsSync(join(root, '.git', 'cezar-owned-workspaces'))).toBe(false);
    expect(sidecarsFor(projectPaths(root).write, rec.id)).toEqual([]);
  });

  describe('plain-task receipts, Continue verification, and project workspaces (E4 S4)', () => {
    const workflow: WorkflowDef = {
      name: 's4-plain',
      source: 'built-in',
      steps: [{ id: 'task', name: 'Task', prompt: '{{task}}' }],
    };
    const extraDirs: string[] = [];

    beforeEach(() => {
      vi.stubEnv('HSQ_DRY_RUN', '1');
      vi.stubEnv('HSQ_AUTONAME', '0');
      vi.stubEnv(FIXTURE_BIN_ENV, FIXTURE_MOCK_BIN);
    });

    afterEach(async () => {
      await drainFixtureManagers(root);
      for (const dir of extraDirs.splice(0)) {
        await drainFixtureManagers(dir);
        rmSync(dir, { recursive: true, force: true });
      }
      vi.unstubAllEnvs();
    });

    const TERMINAL_STATUSES = ['done', 'review', 'failed', 'cancelled'] as const;

    async function waitUntilSettled(
      manager: ReturnType<typeof createFixtureManager>,
      targetStore: RunStore,
      id: string,
      minSteps = 1,
    ): Promise<RunRecord> {
      let latest: RunRecord | undefined;
      // bound: dry-run sessions settle via store lifecycle + fixtureWork; 15s only guards a hang.
      await waitForProduct(manager, targetStore, () => {
        const candidate = targetStore.getRun(id);
        if (!candidate || manager.isActive(id) || candidate.steps.length < minSteps) return false;
        if (!TERMINAL_STATUSES.includes(candidate.status as typeof TERMINAL_STATUSES[number])) return false;
        latest = candidate;
        return true;
      });
      return latest!;
    }

    it('creates plain owned receipt + marker, handles reclaim -> rematerialize -> Continue -> DELETE, remove-worktree, and writes/cleans S5 sidecars', async () => {
      const baseSha = git(root, 'rev-parse', 'HEAD');
      const manager = createFixtureManager(store, root);

      // 1. Create -> reclaim -> Continue (rematerialize) -> DELETE.
      const started = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done plain owned task' });
      expect(started.workspace).toMatchObject({ kind: 'owned', branch: `cez/${started.id.slice(0, 8)}` });
      const run = await waitUntilSettled(manager, store, started.id);
      expect(run.status).toBe('done');
      expect(run.workspace).toEqual({
        kind: 'owned', resourceId: expect.any(String), path: run.worktreePath, branch: run.branch, baselineSha: baseSha,
      });
      const owned = await verifyOwnedWorkspace(root, run);
      const loc = await receiptLocation(root, owned);
      expect((await readReceipt(loc))?.workspace.kind).toBe('owned-isolated');
      expect(await readIdentityFile(join(await liveGitDir(root, owned), 'cezar-owned-resource'), 36, false)).toBe(owned.resourceId);
      // E4 S5: plain tasks write execution, processes, and scope sidecars (and DELETE removes them).
      expect(sidecarsFor(projectPaths(root).write, run.id).sort()).toEqual([
        `${run.id}.execution.json`,
        `${run.id}.processes.json`,
        `${run.id}.scope.json`,
      ]);

      expect(autosavedWork(root, owned.branch)).toEqual({ commits: 1, sessions: 1 });

      // Reclaim directory -> branch & receipt kept, reclaimedAt stamped.
      expect(await reclaimWorktree(root, store, store.getRun(run.id)!, { home })).toEqual(expect.any(String));
      expect(existsSync(owned.path)).toBe(false);
      expect(autosavedWork(root, owned.branch)).toEqual({ commits: 1, sessions: 1 });
      expect((await readReceipt(loc))?.reclaimedAt).toEqual(expect.any(String));

      // Continue rematerializes, writes marker, updates receipt.gitDir atomically, and succeeds.
      expect(manager.continueRun(run.id, { text: 'mock:cezar-done after reclaim' })).toMatchObject({ ok: true });
      const continued = await waitUntilSettled(manager, store, run.id, 2);
      expect(continued.status).toBe('done');
      expect(continued.worktreeReclaimedAt).toBeUndefined();
      expect(existsSync(owned.path)).toBe(true);
      expect(await verifyOwnedWorkspace(root, continued)).toEqual(owned);
      expect((await readReceipt(loc))?.reclaimedAt).toBeUndefined();
      expect(store.taskExecutions.readTaskExecution(run.id)?.phase).toBe('complete');

      // DELETE removes worktree, branch, run, and all S5 sidecars cleanly after rematerialization.
      expect(autosavedWork(root, owned.branch)).toEqual({ commits: 2, sessions: 2 });
      const deleted = await removeTaskWorkspace(root, store, run.id, removeOpts({ recordSurvives: false, skipRecordUpdate: true }));
      expect(deleted).toMatchObject({ state: 'complete', remaining: [] });
      expect(store.retention.deleteRun(run.id)).toBe(true);
      store.persistence.flush();
      expect(existsSync(owned.path)).toBe(false);
      expect(branchExists(root, owned.branch)).toBe(false);
      expect(store.getRun(run.id)).toBeUndefined();
      expect(sidecarsFor(projectPaths(root).write, run.id)).toEqual([]);

      // 2. Create -> remove-worktree removes worktree & branch cleanly while keeping the run record.
      const forRm = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done remove wt' });
      const rmRun = await waitUntilSettled(manager, store, forRm.id);
      const rmPath = rmRun.worktreePath!;
      const rmBranch = rmRun.branch!;
      expect(autosavedWork(root, rmBranch)).toEqual({ commits: 1, sessions: 1 });
      const rmRes = await removeTaskWorkspace(root, store, forRm.id, removeOpts({ captureResult: true, recordSurvives: true }));
      expect(rmRes).toMatchObject({ state: 'complete', remaining: [] });
      expect(existsSync(rmPath)).toBe(false);
      expect(branchExists(root, rmBranch)).toBe(false);
      expect(store.getRun(forRm.id)?.worktreePath).toBeUndefined();
    });

    it('sets project workspace for --no-worktree and non-Git tasks without receipts, writes S5 sidecars, and deletes cleanly', async () => {
      const baseSha = git(root, 'rev-parse', 'HEAD');
      const manager = createFixtureManager(store, root);
      const noWt = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done no worktree', worktree: false });
      expect(noWt.workspace).toEqual({ kind: 'project' });
      const settledNoWt = await waitUntilSettled(manager, store, noWt.id);
      expect(settledNoWt.workspace).toEqual({ kind: 'project', path: realpathSync(root), baselineSha: baseSha });
      expect(existsSync(join(root, '.git', 'cezar-owned-workspaces'))).toBe(false);
      expect(sidecarsFor(projectPaths(root).write, noWt.id).sort()).toEqual([
        `${noWt.id}.execution.json`,
        `${noWt.id}.processes.json`,
        `${noWt.id}.scope.json`,
      ]);
      expect(await removeTaskWorkspace(root, store, noWt.id, removeOpts())).toMatchObject({ state: 'complete', remaining: [] });
      expect(store.retention.deleteRun(noWt.id)).toBe(true);
      store.persistence.flush();
      expect(sidecarsFor(projectPaths(root).write, noWt.id)).toEqual([]);
      expect(existsSync(join(root, 'base.txt'))).toBe(true);

      const nonGit = mkdtempSync(join(tmpdir(), 'cez-s4-nongit-'));
      extraDirs.push(nonGit);
      const nonGitStore = RunStore.open(projectPaths(nonGit).write);
      try {
        const nonGitMgr = createFixtureManager(nonGitStore, nonGit);
        const plain = nonGitMgr.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done non git' });
        expect(plain.workspace?.kind).toBe('owned');
        const settledNonGit = await waitUntilSettled(nonGitMgr, nonGitStore, plain.id);
        expect(settledNonGit.workspace).toEqual({ kind: 'project', path: realpathSync(nonGit) });
        expect(sidecarsFor(projectPaths(nonGit).write, plain.id).sort()).toEqual([
          `${plain.id}.execution.json`,
          `${plain.id}.processes.json`,
          `${plain.id}.scope.json`,
        ]);
        expect(await removeTaskWorkspace(nonGit, nonGitStore, plain.id, removeOpts())).toMatchObject({ state: 'complete', remaining: [] });
        expect(nonGitStore.retention.deleteRun(plain.id)).toBe(true);
        nonGitStore.persistence.flush();
        expect(sidecarsFor(projectPaths(nonGit).write, plain.id)).toEqual([]);
      } finally {
        await drainFixtureManagers(nonGit);
        nonGitStore.close();
      }
    });

    it('fails closed on Continue for tampered/symlinked receipt or marker and keeps pre-E4 Continue receipt-free', async () => {
      const manager = createFixtureManager(store, root);
      const checkTamper = async (mode: 'tamper-receipt' | 'symlink-receipt' | 'symlink-marker') => {
        const started = manager.startRun(workflow, { runner: 'fixture', task: `mock:cezar-done ${mode}` });
        const run = await waitUntilSettled(manager, store, started.id);
        const owned = await verifyOwnedWorkspace(root, run);
        const loc = await receiptLocation(root, owned);
        if (mode === 'tamper-receipt') {
          writeFileSync(loc, '{corrupt');
        } else if (mode === 'symlink-receipt') {
          const decoy = join(root, `decoy-receipt-${run.id}.json`);
          writeFileSync(decoy, readFileSync(loc, 'utf8'));
          unlinkSync(loc);
          symlinkSync(decoy, loc);
        } else {
          const marker = join(await liveGitDir(root, owned), 'cezar-owned-resource');
          const decoy = join(root, `decoy-${run.id}`);
          writeFileSync(decoy, owned.resourceId);
          unlinkSync(marker);
          symlinkSync(decoy, marker);
        }
        expect(manager.continueRun(run.id, { text: 'mock:cezar-done should fail' })).toMatchObject({ ok: true });
        const failed = await waitUntilSettled(manager, store, run.id, 2);
        expect(failed.status).toBe('failed');
        expect(failed.error).toContain('owned workspace unavailable');
        const removal = await removeTaskWorkspace(root, store, run.id, removeOpts());
        expect(removal.state).toBe('incomplete');
        expect(existsSync(owned.path)).toBe(true);
      };
      await checkTamper('symlink-marker');
      await checkTamper('symlink-receipt');
      await checkTamper('tamper-receipt');

      // Pre-E4 plain task (no workspace, no receipt) continues unchanged and never forges a receipt.
      const legacyRepo = mkdtempSync(join(tmpdir(), 'cez-s4-legacy-cont-'));
      extraDirs.push(legacyRepo);
      git(legacyRepo, 'init', '-q', '-b', 'main');
      git(legacyRepo, 'config', 'gc.auto', '0');
      git(legacyRepo, 'config', 'maintenance.auto', 'false');
      writeFileSync(join(legacyRepo, 'base.txt'), 'base\n');
      git(legacyRepo, 'add', '-A');
      git(legacyRepo, 'commit', '-q', '-m', 'base');
      const legacyStore = RunStore.open(projectPaths(legacyRepo).write);
      try {
        const legacyMgr = createFixtureManager(legacyStore, legacyRepo);
        const rec = legacyStore.createRun({ title: 'pre-e4', workflow: 's4-plain', runner: 'fixture', task: 'work', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
        const wt = await createWorktree(legacyRepo, rec.id, 'main');
        legacyStore.updateStep(rec.id, 'task', { status: STEP_STATUS.done, sessionId: 'sess-legacy', backend: 'fixture' });
        setRunStatus(legacyStore, rec.id, RUN_STATUS.done, { worktreePath: wt.path, branch: wt.branch, baseBranch: 'main', workspace: undefined });
        expect(legacyMgr.continueRun(rec.id, { text: 'mock:cezar-done pre-e4 continue' })).toMatchObject({ ok: true });
        const legacyDone = await waitUntilSettled(legacyMgr, legacyStore, rec.id, 2);
        expect(legacyDone.status).toBe('done');
        expect(legacyDone.workspace).toBeUndefined();
        expect(existsSync(join(legacyRepo, '.git', 'cezar-owned-workspaces'))).toBe(false);
      } finally {
        await drainFixtureManagers(legacyRepo);
        legacyStore.close();
      }
    });

    it('fails start without overwriting when a colliding branch or non-empty path already exists', async () => {
      const manager = createFixtureManager(store, root);
      const createSpy = vi.spyOn(store, 'createRun');

      // 1. Pre-existing branch collision: branch tip stays untouched and run fails start.
      const originalCreate = store.createRun.bind(store);
      createSpy.mockImplementationOnce((...args) => {
        const created = originalCreate(...args);
        git(root, 'branch', `cez/${created.id.slice(0, 8)}`, 'main');
        return created;
      });
      const branchCollide = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done branch collision' });
      const failedBranch = await waitUntilSettled(manager, store, branchCollide.id);
      expect(failedBranch.status).toBe('failed');
      expect(failedBranch.error).toContain('worktree creation failed');
      expect(branchExists(root, `cez/${branchCollide.id.slice(0, 8)}`)).toBe(true);

      // 2. Pre-existing non-empty path collision: existing file stays untouched and run fails start.
      let collidingFile = '';
      createSpy.mockImplementationOnce((...args) => {
        const created = originalCreate(...args);
        const dir = created.workspace?.kind === 'owned' ? created.workspace.path : '';
        mkdirSync(dir, { recursive: true });
        collidingFile = join(dir, 'keep.txt');
        writeFileSync(collidingFile, 'preserve me\n');
        return created;
      });
      const pathCollide = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done path collision' });
      const failedPath = await waitUntilSettled(manager, store, pathCollide.id);
      expect(failedPath.status).toBe('failed');
      expect(failedPath.error).toContain('worktree creation failed');
      expect(readFileSync(collidingFile, 'utf8')).toBe('preserve me\n');
    });

    it('degrades plain task to legacy unreceipted worktree when core.logAllRefUpdates=false (A1) and keeps started pre-E4 tasks receipt-free (A4)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        // A1: core.logAllRefUpdates=false degrades cleanly to legacy unreceipted worktree and removes cleanly.
        const noReflogRepo = mkdtempSync(join(tmpdir(), 'cez-s4-noreflog-'));
        extraDirs.push(noReflogRepo);
        git(noReflogRepo, 'init', '-q', '-b', 'main');
        git(noReflogRepo, 'config', 'gc.auto', '0');
        git(noReflogRepo, 'config', 'maintenance.auto', 'false');
        writeFileSync(join(noReflogRepo, 'base.txt'), 'base\n');
        git(noReflogRepo, 'add', '-A');
        git(noReflogRepo, 'commit', '-q', '-m', 'base');
        git(noReflogRepo, 'config', 'core.logAllRefUpdates', 'false');
        const noReflogStore = RunStore.open(projectPaths(noReflogRepo).write);
        try {
          const mgr = createFixtureManager(noReflogStore, noReflogRepo);
          const started = mgr.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done no reflog' });
          const settled = await waitUntilSettled(mgr, noReflogStore, started.id);
          expect(settled.status).toBe('done');
          expect(settled.worktreePath).toBeTruthy();
          expect(settled.workspace).toBeUndefined();
          expect(existsSync(join(noReflogRepo, '.git', 'cezar-owned-workspaces'))).toBe(false);
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('core.logAllRefUpdates is disabled'));
          expect(autosavedWork(noReflogRepo, settled.branch!)).toEqual({ commits: 1, sessions: 1 });
          const removed = await removeTaskWorkspace(noReflogRepo, noReflogStore, settled.id, removeOpts({ recordSurvives: false, skipRecordUpdate: true }));
          expect(removed).toMatchObject({ state: 'complete', remaining: [] });
          expect(existsSync(settled.worktreePath!)).toBe(false);
        } finally {
          await drainFixtureManagers(noReflogRepo);
          noReflogStore.close();
        }

        // A4: started pre-E4 task whose worktree was removed reattaches surviving branch via legacy createWorktree without forging a receipt.
        const preE4Repo = mkdtempSync(join(tmpdir(), 'cez-s4-pree4-resume-'));
        extraDirs.push(preE4Repo);
        git(preE4Repo, 'init', '-q', '-b', 'main');
        git(preE4Repo, 'config', 'gc.auto', '0');
        git(preE4Repo, 'config', 'maintenance.auto', 'false');
        writeFileSync(join(preE4Repo, 'base.txt'), 'base\n');
        git(preE4Repo, 'add', '-A');
        git(preE4Repo, 'commit', '-q', '-m', 'base');
        const preE4Store = RunStore.open(projectPaths(preE4Repo).write);
        try {
          const rec = preE4Store.createRun({ title: 'started pre-e4', workflow: 's4-plain', task: 'work', steps: [] });
          const survivingBranch = `cez/${rec.id.slice(0, 8)}`;
          git(preE4Repo, 'branch', survivingBranch, 'main');
          setRunStatus(preE4Store, rec.id, RUN_STATUS.done, {
            startedAt: '2026-12-01T00:00:00.000Z', worktreePath: undefined, branch: undefined, workspace: undefined,
          });
          const preStart = preE4Store.getRun(rec.id)!;
          const opened = await openExecutionWorktree(
            preE4Store, preE4Repo, projectPaths(preE4Repo).write,
            { runId: rec.id, startAt: 1 } as never,
            { ownedRun: preStart } as never,
            'main', undefined,
          );
          expect(opened.branch).toBe(survivingBranch);
          expect(opened.workspace).toBeUndefined();
          expect(existsSync(opened.path)).toBe(true);
          expect(existsSync(join(preE4Repo, '.git', 'cezar-owned-workspaces'))).toBe(false);
        } finally {
          preE4Store.close();
        }
      } finally {
        warn.mockRestore();
      }
    });

    it('persists workspace intent before materializing (A2), recovers crash-interrupted rematerialize on Continue (B3/B4), and refuses Continue after Remove worktree (C)', async () => {
      const baseSha = git(root, 'rev-parse', 'HEAD');
      const manager = createFixtureManager(store, root);

      // A2: openExecutionWorktree persists baselineSha + resourceId before step-loop writes worktreePath,
      // so a crash between receipt write and step-loop update is removable via DELETE and reopenable via verifyOwnedWorkspace.
      const crashRec = store.createRun({ title: 'a2-crash', workflow: 's4-plain', task: 'work', steps: [] });
      const opened = await openExecutionWorktree(
        store, root, projectPaths(root).write,
        { runId: crashRec.id, startAt: 0 } as never,
        { ownedRun: crashRec } as never,
        'main', undefined,
      );
      const afterOpen = store.getRun(crashRec.id)!;
      expect(afterOpen.worktreePath).toBeUndefined();
      expect(afterOpen.workspace).toEqual({
        kind: 'owned', resourceId: opened.workspace!.resourceId, path: opened.path, branch: opened.branch, baselineSha: baseSha,
      });
      // Reopen recovers via verifyOwnedWorkspace rather than failing with "receipt exists".
      const reopened = await openExecutionWorktree(
        store, root, projectPaths(root).write,
        { runId: crashRec.id, startAt: 0 } as never,
        { ownedRun: afterOpen } as never,
        'main', undefined,
      );
      expect(reopened.path).toBe(opened.path);
      // DELETE resolves it as receipted-owned and removes worktree + branch cleanly.
      const deletedA2 = await removeTaskWorkspace(root, store, crashRec.id, removeOpts({ recordSurvives: false, skipRecordUpdate: true }));
      expect(deletedA2).toMatchObject({ state: 'complete', remaining: [] });
      expect(existsSync(opened.path)).toBe(false);

      // B3 & B4 & C1: Continue refuses a manually recreated checkout on the retained branch (no rematerializing proof),
      // recovers a genuine crash right after rematerializing intent + git worktree add, and clears stale worktreeReclaimedAt.
      const started = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done b3 b4 c' });
      const run = await waitUntilSettled(manager, store, started.id);
      const owned = await verifyOwnedWorkspace(root, run);
      const loc = await receiptLocation(root, owned);
      expect(await reclaimWorktree(root, store, store.getRun(run.id)!, { home })).toEqual(expect.any(String));

      // C1 negative on Continue + DELETE: manually recreated checkout on retained branch without rematerializing proof.
      git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
      writeFileSync(join(owned.path, 'operator.txt'), 'keep private edit\n');
      expect(manager.continueRun(run.id, { text: 'mock:cezar-done should refuse manual checkout' })).toMatchObject({ ok: true });
      const refusedManual = await waitUntilSettled(manager, store, run.id, 2);
      expect(refusedManual.status).toBe('failed');
      expect(refusedManual.error).toContain('owned workspace unavailable');
      const refusedDel = await removeTaskWorkspace(root, store, run.id, removeOpts({ discardWork: true, recordSurvives: false, skipRecordUpdate: true }));
      expect(refusedDel.state).toBe('incomplete');
      expect(readFileSync(join(owned.path, 'operator.txt'), 'utf8')).toBe('keep private edit\n');
      git(root, 'worktree', 'remove', '--force', owned.path);
      store.updateRun(run.id, { workspaceRemoval: undefined });

      // Simulate genuine Squawk crash right after rematerializing intent + git worktree add (B3).
      const reclaimedReceipt = (await readReceipt(loc))!;
      writeFileSync(loc, JSON.stringify({ ...reclaimedReceipt, rematerializing: true }), { mode: 0o600 });
      git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
      expect(manager.continueRun(run.id, { text: 'mock:cezar-done recover b3' })).toMatchObject({ ok: true });
      const afterB3 = await waitUntilSettled(manager, store, run.id, 3);
      expect(afterB3.status).toBe('done');
      expect(afterB3.worktreeReclaimedAt).toBeUndefined();
      expect(await verifyOwnedWorkspace(root, afterB3)).toEqual(owned);

      // Simulate crash after receipt replace cleared reclaimedAt, leaving stale worktreeReclaimedAt on the run (B4).
      store.updateRun(run.id, { worktreeReclaimedAt: '2026-12-03T12:30:00.000Z' });
      expect(manager.continueRun(run.id, { text: 'mock:cezar-done recover b4' })).toMatchObject({ ok: true });
      const afterB4 = await waitUntilSettled(manager, store, run.id, 4);
      expect(afterB4.status).toBe('done');
      expect(afterB4.worktreeReclaimedAt).toBeUndefined();

      // C: Continue after a successful Remove worktree fails closed with the removal-specific message.
      expect(autosavedWork(root, owned.branch)).toEqual({ commits: 3, sessions: 3 });
      const rmRes = await removeTaskWorkspace(root, store, run.id, removeOpts({ captureResult: true, recordSurvives: true }));
      expect(rmRes).toMatchObject({ state: 'complete', remaining: [] });
      expect(manager.continueRun(run.id, { text: 'mock:cezar-done after remove' })).toMatchObject({ ok: true });
      const afterRemove = await waitUntilSettled(manager, store, run.id, 5);
      expect(afterRemove.status).toBe('failed');
      expect(afterRemove.error).toBe("the task's worktree was removed; Continue is not possible");
    });

    it.runIf(process.platform !== 'win32')('plain task with populated scope: retention skips reclaim while non-empty, and DELETE + remove-worktree stop live daemons first (E4 S5)', async () => {
      const manager = createFixtureManager(store, root);
      const trackedRunIds: string[] = [];
      try {
        // 1. Live daemon in plain owned scope: reclaim skips while populated, then remove-worktree stops it.
        const rmTarget = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done plain scope remove' });
        trackedRunIds.push(rmTarget.id);
        const rmRun = await waitUntilSettled(manager, store, rmTarget.id);
        expect(autosavedWork(root, rmRun.branch!)).toEqual({ commits: 1, sessions: 1 });
        const rmDaemon = spawnHoldProcess();
        liveChildren.push(rmDaemon);
        const rmScope = store.taskExecutions.spawnScope(rmRun.id);
        expect(rmScope).toBeDefined();
        rmScope!.started(rmDaemon.pid!);
        expect(store.taskExecutions.scopes.empty(rmRun.id)).toBe(false);

        // Criterion 6: retention skips reclaim when scopes.empty(id) is false.
        expect(await reclaimWorktree(root, store, store.getRun(rmRun.id)!, { home })).toBeNull();
        expect(existsSync(rmRun.worktreePath!)).toBe(true);
        expect(isPidAlive(rmDaemon.pid!)).toBe(true);

        // remove-worktree stops the live daemon via scopes.stop and removes worktree + branch.
        const removed = await removeTaskWorkspace(root, store, rmRun.id, removeOpts({ captureResult: true, recordSurvives: true }));
        expect(removed).toMatchObject({ state: 'complete', remaining: [] });
        expect(isPidAlive(rmDaemon.pid!)).toBe(false);
        expect(existsSync(rmRun.worktreePath!)).toBe(false);
        expect(branchExists(root, rmRun.branch!)).toBe(false);

        // 2. Live daemon in plain owned scope on DELETE: stops daemon, deletes worktree, branch, run, and sidecars.
        const delTarget = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done plain scope delete' });
        trackedRunIds.push(delTarget.id);
        const delRun = await waitUntilSettled(manager, store, delTarget.id);
        expect(autosavedWork(root, delRun.branch!)).toEqual({ commits: 1, sessions: 1 });
        const delDaemon = spawnHoldProcess();
        liveChildren.push(delDaemon);
        store.taskExecutions.spawnScope(delRun.id)!.started(delDaemon.pid!);
        expect(store.taskExecutions.scopes.empty(delRun.id)).toBe(false);

        const deleted = await removeTaskWorkspace(root, store, delRun.id, removeOpts({ recordSurvives: false, skipRecordUpdate: true }));
        expect(deleted).toMatchObject({ state: 'complete', remaining: [] });
        expect(isPidAlive(delDaemon.pid!)).toBe(false);
        expect(store.retention.deleteRun(delRun.id)).toBe(true);
        store.persistence.flush();
        expect(existsSync(delRun.worktreePath!)).toBe(false);
        expect(branchExists(root, delRun.branch!)).toBe(false);
        expect(sidecarsFor(projectPaths(root).write, delRun.id)).toEqual([]);

        // 3. Reclaim succeeds once the plain task's populated scope clears.
        const recTarget = manager.startRun(workflow, { runner: 'fixture', task: 'mock:cezar-done plain scope reclaim' });
        trackedRunIds.push(recTarget.id);
        const recRun = await waitUntilSettled(manager, store, recTarget.id);
        expect(autosavedWork(root, recRun.branch!)).toEqual({ commits: 1, sessions: 1 });
        const recDaemon = spawnHoldProcess();
        liveChildren.push(recDaemon);
        store.taskExecutions.spawnScope(recRun.id)!.started(recDaemon.pid!);
        expect(await reclaimWorktree(root, store, store.getRun(recRun.id)!, { home })).toBeNull();
        expect(await store.taskExecutions.scopes.stop(recRun.id, 5_000)).toEqual({ stopped: true });
        expect(isPidAlive(recDaemon.pid!)).toBe(false);
        expect(await reclaimWorktree(root, store, store.getRun(recRun.id)!, { home })).toEqual(expect.any(String));
        expect(existsSync(recRun.worktreePath!)).toBe(false);
        expect(branchExists(root, recRun.branch!)).toBe(true);
      } finally {
        for (const id of trackedRunIds) await store.taskExecutions.scopes.stop(id, 5_000).catch(() => undefined);
      }
    });

    it('refuses legacy discardWork=false branch deletion atomically if the retaining witness ref moves before update-ref', async () => {
      const branch = 'cez/legacy-witness-race';
      const wt = await createWorktree(root, 'legacy-witness-race', 'main');
      writeFileSync(join(wt.path, 'commit.txt'), 'keep this commit\n');
      git(wt.path, 'add', 'commit.txt');
      git(wt.path, 'commit', '-q', '-m', 'unlanded task commit');
      const commitSha = git(wt.path, 'rev-parse', 'HEAD');
      git(root, 'branch', branch, commitSha);
      git(root, 'branch', 'keep-witness', commitSha);
      git(root, 'worktree', 'remove', '--force', wt.path);
      git(root, 'branch', '-D', wt.branch);

      let assertCalls = 0;
      const result = await removeLegacyOwned(
        root,
        'legacy-witness-race',
        { kind: 'legacy-owned', branch },
        { mode: 'remove', discardWork: false },
        true,
        () => {
          assertCalls += 1;
          // 1st call runs at lock entry before retainingRef; 2nd runs after retainingRef and before update-ref --stdin.
          if (assertCalls === 2) git(root, 'branch', '-D', 'keep-witness');
        },
      );

      expect(assertCalls).toBe(2);
      expect(result).toMatchObject({
        state: 'incomplete',
        remaining: ['branch'],
        error: expect.stringContaining('unlanded commits'),
      });
      expect(git(root, 'rev-parse', '--verify', `refs/heads/${branch}`)).toBe(commitSha);
      git(root, 'branch', 'keep-witness', commitSha);
      expect(await removeLegacyOwned(root, 'legacy-witness-race', { kind: 'legacy-owned', branch }, { mode: 'remove', discardWork: false }, true)).toMatchObject({ state: 'complete', remaining: [] });
      expect(branchExists(root, branch)).toBe(false);
    });
  });
});
