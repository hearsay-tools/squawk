import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pidExists, processStartToken } from '../core/process-stat.ts';
import { setHostScope } from '../task-scope/task-scopes.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';
import { recordedHolders, taskResourceAuthorized } from './task-resource-holders.ts';
import { admissibleExecution, controllerRefusal, holderRefusal, workerExecutionSchema, workerIdentityFileState, type WorkerExecution } from './worker-execution.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, realpathSync: vi.fn(fs.realpathSync) };
});

// Core taskExecutions needs no worker-executions factory registered.
sealTestRunSlots();

function baseRun(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    title: 'task',
    workflow: 'quick-task',
    task: 'do work',
    status: RUN_STATUS.done,
    createdAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...patch,
  };
}

describe('workerExecutionSchema.scratchCleanup optional resourceId', () => {
  const generation = randomUUID();
  const resourceId = randomUUID();

  it('decodes existing sidecars with resourceId and new sidecars without resourceId', () => {
    expect(workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId, path: '/tmp/worktree' },
    })).toEqual({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId, path: '/tmp/worktree' },
    });

    expect(workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { path: '/tmp/project' },
    })).toEqual({
      generation,
      phase: 'complete',
      scratchCleanup: { path: '/tmp/project' },
    });
  });

  it('rejects malformed resourceId, non-absolute path, or non-complete phase', () => {
    expect(() => workerExecutionSchema.parse({
      generation,
      phase: 'complete',
      scratchCleanup: { resourceId: 'not-a-uuid', path: '/tmp/worktree' },
    })).toThrow();
    expect(() => workerExecutionSchema.parse({
      generation,
      phase: 'starting',
      scratchCleanup: { path: '/tmp/project' },
    })).toThrow();
  });
});

describe('taskResourceAuthorized', () => {
  const id = randomUUID();
  const generation = randomUUID();
  const resourceId = randomUUID();
  const complete: WorkerExecution = { generation, phase: 'complete' };
  const queued: WorkerExecution = { generation, phase: 'queued' };
  const starting: WorkerExecution = { generation, phase: 'starting' };

  it('authorizes workers only when ownerRunId and resourceId match', () => {
    const worker = baseRun(id, {
      delegation: {
        role: 'worker',
        parentRunId: randomUUID(),
        permissions: [],
        workspace: {
          ownerRunId: id,
          resourceId,
          kind: 'owned-isolated',
          path: '/tmp/w',
          branch: 'cez/w',
          baselineSha: 'a'.repeat(40),
        },
      },
    });
    expect(taskResourceAuthorized(worker, complete, id, generation, resourceId)).toBe(true);
    expect(taskResourceAuthorized(worker, queued, id, generation, resourceId, true)).toBe(true);
    expect(taskResourceAuthorized(worker, queued, id, generation, resourceId, false)).toBe(false);
    expect(taskResourceAuthorized(worker, starting, id, generation, resourceId, true)).toBe(false);
    expect(taskResourceAuthorized(worker, complete, id, generation, undefined)).toBe(false);
    expect(taskResourceAuthorized(worker, complete, id, generation, randomUUID())).toBe(false);
  });

  it('authorizes receipted owned/shared tasks with matching resourceId and project/legacy tasks without one', () => {
    const owned = baseRun(id, {
      workspace: { kind: 'owned', resourceId, path: '/tmp/owned', branch: 'cez/o' },
    });
    expect(taskResourceAuthorized(owned, complete, id, generation, resourceId)).toBe(true);
    expect(taskResourceAuthorized(owned, complete, id, generation, undefined)).toBe(false);
    expect(taskResourceAuthorized(owned, complete, id, generation, randomUUID())).toBe(false);

    const project = baseRun(id, { workspace: { kind: 'project', path: '/tmp/repo' } });
    expect(taskResourceAuthorized(project, complete, id, generation, undefined)).toBe(true);
    expect(taskResourceAuthorized(project, complete, id, generation, resourceId)).toBe(false);

    const legacyOwned = baseRun(id, { worktreePath: '/tmp/legacy', branch: 'cez/legacy' });
    expect(taskResourceAuthorized(legacyOwned, complete, id, generation, undefined)).toBe(true);
    expect(taskResourceAuthorized(legacyOwned, complete, id, generation, resourceId)).toBe(false);

    const invalid = baseRun(id, { delegation: { role: 'invalid' } });
    expect(taskResourceAuthorized(invalid, complete, id, generation, undefined)).toBe(false);
  });
});

describe('RunStore.taskExecutions core topic', () => {
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-task-executions-'));
    store = RunStore.open(dataDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setHostScope(undefined);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('checks each source directory once per scan and retains starting and unsafe proofs', () => {
    const topic = store.taskExecutions;
    const complete = randomUUID(), starting = randomUUID(), linked = randomUUID(), legacy = randomUUID();
    const malformed = randomUUID(), oversized = randomUUID(), exposed = randomUUID();
    const proof = { generation: randomUUID(), phase: 'complete' } as const;
    topic.writeTaskExecution(complete, proof);
    topic.writeTaskExecution(starting, { ...proof, phase: 'starting' });
    symlinkSync(topic.executionPath(complete), topic.executionPath(linked));
    writeFileSync(topic.executionPath(malformed), '{}', { mode: 0o600 });
    writeFileSync(topic.executionPath(oversized), JSON.stringify(proof) + ' '.repeat(16384), { mode: 0o600 });
    topic.writeTaskExecution(exposed, proof);
    chmodSync(topic.executionPath(exposed), 0o644);
    const other = join(dataDir, 'legacy');
    mkdirSync(join(other, 'runs'), { recursive: true });
    vi.spyOn(store.claims, 'sourceDataDir').mockImplementation(id => id === legacy ? other : dataDir);
    writeFileSync(topic.executionPath(legacy), 'not JSON', { mode: 0o600 });
    const pending = [starting, linked, malformed, oversized, exposed, legacy];
    const reads = vi.spyOn(topic, 'readTaskExecutionState');
    vi.mocked(realpathSync).mockClear();
    expect(topic.undecidedExecutionIds(new Set([complete, randomUUID(), '../bad', ...pending]))).toEqual(pending);
    expect(reads).toHaveBeenCalledTimes(pending.length + 2);
    expect(vi.mocked(realpathSync).mock.calls).toEqual([[join(dataDir, 'runs')], [join(other, 'runs')]]);
    expect(() => topic.executionPath('../bad')).toThrow();
  });

  it('rechecks runs on the next scan and refuses a symlink even to valid proofs', () => {
    const topic = store.taskExecutions;
    const id = randomUUID(), ids = new Set([id, randomUUID()]);
    topic.writeTaskExecution(id, { generation: randomUUID(), phase: 'complete' });
    expect(topic.undecidedExecutionIds(ids)).toEqual([]);
    const runs = join(dataDir, 'runs'), moved = join(dataDir, 'moved');
    renameSync(runs, moved);
    symlinkSync(moved, runs, 'dir');
    expect(topic.undecidedExecutionIds(ids)).toEqual([...ids]);
    expect(topic.readTaskExecutionState(id)).toBe('unknown');
  });

  it('reads tri-state execution records and returns spawnScope for plain, project, shared, and worker tasks', () => {
    const owned = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'work', steps: [] });
    const project = store.createRun({ title: 'project', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    expect(store.taskExecutions.spawnScope(owned.id)).toBeDefined();
    expect(store.taskExecutions.spawnScope(project.id)).toBeDefined();
    expect(store.taskExecutions.spawnScope('not-a-uuid')).toBeUndefined();
    expect(store.taskExecutions.spawnScope(randomUUID())).toBeUndefined();
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toBe('absent');

    const generation = randomUUID();
    store.taskExecutions.writeTaskExecution(owned.id, { generation, phase: 'complete' }, true);
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toEqual({ generation, phase: 'complete' });
    expect(store.taskExecutions.listExecutionRunIds()).toEqual([owned.id]);

    const path = store.taskExecutions.executionPath(owned.id);
    chmodSync(path, 0o644);
    expect(store.taskExecutions.readTaskExecutionState(owned.id)).toBe('unknown');
    expect(store.taskExecutions.readTaskExecution(owned.id)).toBeUndefined();
  });

  it('reads scope records with both worker and task Windows job names', () => {
    const id = randomUUID();
    mkdirSync(join(dataDir, 'runs'), { recursive: true });
    const path = join(dataDir, 'runs', `${id}.scope.json`);
    const taskRecord = { workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-task-${id}`] };
    writeFileSync(path, JSON.stringify(taskRecord), { mode: 0o600 });
    expect(store.taskExecutions.readTaskScope(id)).toEqual(taskRecord);

    const workerRecord = { workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-worker-${id}`] };
    store.taskExecutions.writeTaskScope(id, workerRecord);
    expect(store.taskExecutions.readTaskScope(id)).toEqual(workerRecord);
  });

  it.runIf(process.platform !== 'win32')('recovers first-start and later-start torn .processes.json on admission and DELETE, while refusing live holders (E4 B1)', async () => {
    const dead = async () => {
      const proc = spawn(process.execPath, ['-e', '']);
      await new Promise<void>(resolve => proc.once('exit', () => resolve()));
      return proc.pid!;
    };
    const runsDir = join(dataDir, 'runs');
    mkdirSync(runsDir, { recursive: true });

    // 1. First-start tear: .processes.json written with dead controller + dead child, no .execution.json.
    const firstTear = store.createRun({ title: 'first tear', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const tornGen1 = randomUUID();
    writeFileSync(join(runsDir, `${firstTear.id}.processes.json`), JSON.stringify({
      generation: tornGen1,
      controller: { pid: await dead(), startToken: 'dead:1' },
      processes: [{ pid: await dead(), startToken: 'dead:2' }],
    }), { mode: 0o600 });
    expect(store.retention.canDeleteRun(firstTear.id)).toBe(true);
    const admitted1 = store.taskExecutions.commitTaskExecutionStart(firstTear.id);
    expect(admitted1).not.toBe(tornGen1);
    setRunStatus(store, firstTear.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(firstTear.id, admitted1)).toBe(true);
    expect(store.retention.deleteRun(firstTear.id)).toBe(true);

    // 2. Later-start tear: .execution.json is complete at g0, .processes.json was overwritten by crashed g1.
    const laterTear = store.createRun({ title: 'later tear', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const g0 = store.taskExecutions.commitTaskExecutionStart(laterTear.id);
    setRunStatus(store, laterTear.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(laterTear.id, g0)).toBe(true);
    const tornGen2 = randomUUID();
    writeFileSync(join(runsDir, `${laterTear.id}.processes.json`), JSON.stringify({
      generation: tornGen2,
      controller: { pid: await dead(), startToken: 'dead:3' },
      processes: [],
    }), { mode: 0o600 });
    expect(store.retention.canDeleteRun(laterTear.id)).toBe(true);
    const admitted2 = store.taskExecutions.commitTaskExecutionStart(laterTear.id);
    expect(admitted2).not.toBe(tornGen2);
    expect(store.taskExecutions.commitTaskExecutionComplete(laterTear.id, admitted2)).toBe(true);
    expect(store.retention.deleteRun(laterTear.id)).toBe(true);

    // 3. Torn record with a live process (or missing startToken) still fails closed.
    const liveTear = store.createRun({ title: 'live tear', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const liveToken = processStartToken(process.pid);
    writeFileSync(join(runsDir, `${liveTear.id}.processes.json`), JSON.stringify({
      generation: randomUUID(),
      controller: { pid: await dead(), startToken: 'dead:4' },
      processes: [{ pid: process.pid, ...(liveToken ? { startToken: liveToken } : {}) }],
    }), { mode: 0o600 });
    expect(store.retention.canDeleteRun(liveTear.id)).toBe(false);
    expect(() => store.taskExecutions.commitTaskExecutionStart(liveTear.id)).toThrow(/task's previous session/);
    rmSync(join(runsDir, `${liveTear.id}.processes.json`), { force: true });
    expect(existsSync(join(runsDir, `${liveTear.id}.processes.json`))).toBe(false);
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('checks per-run identity file directly and distinguishes absent, present, and transient error (E4 B2)', () => {
    const run = store.createRun({ title: 'id check', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const runsDir = join(dataDir, 'runs');
    mkdirSync(runsDir, { recursive: true });
    expect(workerIdentityFileState(dataDir, run.id)).toBe('absent');

    const identityFile = join(runsDir, `${run.id}.identity.json`);
    writeFileSync(identityFile, '{}', { mode: 0o600 });
    expect(workerIdentityFileState(dataDir, run.id)).toBe('present');
    expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow(/orphaned worker identity/);
    rmSync(identityFile);

    chmodSync(runsDir, 0);
    try {
      expect(workerIdentityFileState(dataDir, run.id)).toBe('unknown');
      expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow(/cannot verify task identity/);
    } finally {
      chmodSync(runsDir, 0o700);
    }
    expect(workerIdentityFileState(dataDir, run.id)).toBe('absent');
  });

  it.runIf(process.platform !== 'win32')('records spawnScope.started PIDs into .processes.json and marks cap overflow as unsafe (E4 B4)', async () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const run = store.createRun({ title: 'cap overflow', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id);

    // spawnScope.started records check/worktreeSetup/preview PIDs into .processes.json while starting.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      store.taskExecutions.spawnScope(run.id)!.started(child.pid!);
      const afterSpawn = store.taskExecutions.readTaskProcesses(run.id, generation);
      expect(typeof afterSpawn === 'object' && afterSpawn.processes.some(p => p.pid === child.pid)).toBe(true);

      // Seed 32 non-prunable entries referencing the controlled live child (no dependence on host PIDs):
      // on a contained host, which keeps the unrecorded child, hitting WORKER_PROCESS_CAP sets
      // overflow: true without dropping entries.
      const procPath = store.taskExecutions.processesPath(run.id);
      const raw = JSON.parse(readFileSync(procPath, 'utf8')) as { generation: string; controller: { pid: number; startToken?: string }; processes: unknown[] };
      writeFileSync(procPath, JSON.stringify({
        ...raw,
        processes: Array.from({ length: 32 }, () => ({ pid: child.pid! })),
      }), { mode: 0o600 });

      const contained = vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
      expect(store.taskExecutions.appendTaskProcess(run.id, generation, process.pid)).toBe(false);
      contained.mockRestore();
      const overflowedLive = store.taskExecutions.readTaskProcesses(run.id, generation);
      expect(typeof overflowedLive).toBe('object');
      if (typeof overflowedLive === 'object') {
        expect(overflowedLive.processes).toHaveLength(32);
        expect(overflowedLive.overflow).toBe(true);
        expect(recordedHolders(overflowedLive)).toContain(child.pid!);
      }
    } finally {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
      await new Promise<void>(resolve => child.once('exit', () => resolve()));
    }

    // Even after every recorded entry exits, overflow still refuses with empty live holders until
    // a contained scope proves omitted children exited too.
    const overflowedDead = store.taskExecutions.readTaskProcesses(run.id, generation);
    expect(typeof overflowedDead).toBe('object');
    if (typeof overflowedDead === 'object') {
      expect(overflowedDead.overflow).toBe(true);
      expect(recordedHolders(overflowedDead)).toEqual([]);
    }
    // On a non-contained (groups) host, normal completion retains overflow: true (CodeRabbit 4793717957).
    setRunStatus(store, run.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(run.id, generation)).toBe(true);
    const afterNonContained = store.taskExecutions.readTaskProcesses(run.id, generation);
    expect(typeof afterNonContained === 'object' && afterNonContained.overflow).toBe(true);
    expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow();
  });

  it('uses task wording for plain-task admission refusals while keeping worker wording exact (E4 E1)', () => {
    expect(() => admissibleExecution({ generation: randomUUID(), phase: 'complete', abandoned: true }, 'task'))
      .toThrow('the task execution was abandoned');
    expect(() => admissibleExecution({ generation: randomUUID(), phase: 'complete', abandoned: true }, 'worker'))
      .toThrow('the worker execution was abandoned');
    try {
      admissibleExecution({ generation: randomUUID(), phase: 'starting' }, 'task');
      expect.unreachable();
    } catch (err) {
      expect((err as { next?: string }).next).toContain('Continue after it settles');
      expect((err as { next?: string }).next).toContain('start a new task');
    }
    expect(holderRefusal([], 'unknown', 'task').message).toContain("task's previous session");
    expect(holderRefusal([], 'unknown', 'worker').message).toContain("worker's previous session");
    expect(controllerRefusal(42, 'task').message).toContain("task's execution");
    expect(controllerRefusal(42, 'worker').message).toContain("worker's execution");
    expect(() => store.taskExecutions.commitTaskExecutionStart(randomUUID())).toThrow('the task is unavailable');
    expect(() => store.taskExecutions.commitTaskExecutionStart(randomUUID(), { subject: 'worker' })).toThrow('the worker is being destroyed');
  });

  it.runIf(process.platform !== 'win32')('keeps preview PIDs out of .processes.json so a live preview never blocks Continue (reviewer B1)', () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const run = store.createRun({ title: 'preview continue', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const g1 = store.taskExecutions.commitTaskExecutionStart(run.id);
    const preview = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      store.taskExecutions.spawnScope(run.id, { recordExecutionProcess: false })!.started(preview.pid!);
      const procs = store.taskExecutions.readTaskProcesses(run.id, g1);
      expect(typeof procs === 'object' && procs.processes.some(p => p.pid === preview.pid)).toBe(false);
      expect(store.taskExecutions.scopes.empty(run.id)).toBe(false);

      setRunStatus(store, run.id, RUN_STATUS.done);
      expect(store.taskExecutions.commitTaskExecutionComplete(run.id, g1)).toBe(true);
      // Continue starts a new generation even while the preview server remains alive in the task scope.
      const g2 = store.taskExecutions.commitTaskExecutionStart(run.id);
      expect(g2).not.toBe(g1);
    } finally {
      try { process.kill(-preview.pid!, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it.runIf(process.platform !== 'win32')('prunes provably-dead entries past 32 sequential spawns and unblocks contained overflow once empty (reviewer B2)', async () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const run = store.createRun({ title: 'long workflow', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const g1 = store.taskExecutions.commitTaskExecutionStart(run.id);
    const procPath = store.taskExecutions.processesPath(run.id);

    // Seed 32 provably-dead entries with startToken (modeling 32 completed sequential checks).
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise<void>(resolve => dead.once('exit', () => resolve()));
    const raw = JSON.parse(readFileSync(procPath, 'utf8')) as { generation: string; controller: { pid: number; startToken?: string }; processes: unknown[] };
    writeFileSync(procPath, JSON.stringify({
      ...raw,
      processes: Array.from({ length: 32 }, (_, idx) => ({ pid: dead.pid! + idx + 1000, startToken: `dead:${idx}` })),
    }), { mode: 0o600 });

    // 33rd sequential spawn prunes the dead entries and records without setting overflow.
    expect(store.taskExecutions.appendTaskProcess(run.id, g1, process.pid)).toBe(true);
    const after33 = store.taskExecutions.readTaskProcesses(run.id, g1);
    expect(typeof after33).toBe('object');
    if (typeof after33 === 'object') {
      expect(after33.overflow).toBeUndefined();
      expect(after33.processes).toHaveLength(1);
      expect(after33.processes[0]!.pid).toBe(process.pid);
    }

    // Even when overflow IS set (e.g. >32 concurrent processes), a contained empty scope unblocks Continue and DELETE.
    const run2 = store.createRun({ title: 'contained overflow', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const g2 = store.taskExecutions.commitTaskExecutionStart(run2.id);
    setRunStatus(store, run2.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(run2.id, g2, { interrupted: true })).toBe(true);
    const procPath2 = store.taskExecutions.processesPath(run2.id);
    const raw2 = JSON.parse(readFileSync(procPath2, 'utf8')) as Record<string, unknown>;
    writeFileSync(procPath2, JSON.stringify({ ...raw2, overflow: true }), { mode: 0o600 });
    vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
    let empty = false;
    vi.spyOn(store.taskExecutions.scopes, 'empty').mockImplementation(() => empty);
    expect(store.retention.canDeleteRun(run2.id)).toBe(false);
    expect(() => store.taskExecutions.commitTaskExecutionStart(run2.id)).toThrow();
    empty = true;
    expect(store.retention.canDeleteRun(run2.id)).toBe(true);
    expect(store.taskExecutions.commitTaskExecutionStart(run2.id)).not.toBe(g2);
  });

  it.runIf(process.platform !== 'win32')('retires tokenless entries only on ESRCH and never wedges a scoped host with overflow (CodeRabbit 4794214986)', async () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const run = store.createRun({ title: 'tokenless', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id);
    const procPath = store.taskExecutions.processesPath(run.id);
    const raw = JSON.parse(readFileSync(procPath, 'utf8')) as Record<string, unknown>;
    const dead = spawn(process.execPath, ['-e', '']);
    await new Promise<void>(resolve => dead.once('exit', () => resolve()));
    // The Windows groups fallback records no start token: dead entries retire, live ones stay.
    writeFileSync(procPath, JSON.stringify({ ...raw, processes: Array.from({ length: 32 }, () => ({ pid: dead.pid! })) }), { mode: 0o600 });
    expect(store.taskExecutions.appendTaskProcess(run.id, generation, process.pid)).toBe(true);
    expect(store.taskExecutions.readTaskProcesses(run.id, generation)).toMatchObject({ processes: [{ pid: process.pid }] });
    // A scoped host stops the child it cannot record, so a full record of live entries refuses without `overflow`.
    writeFileSync(procPath, JSON.stringify({ ...raw, processes: Array.from({ length: 32 }, () => ({ pid: process.pid })) }), { mode: 0o600 });
    expect(store.taskExecutions.appendTaskProcess(run.id, generation, dead.pid!)).toBe(false);
    expect(store.taskExecutions.readTaskProcesses(run.id, generation)).not.toHaveProperty('overflow');
  });

  it('rolls back empty .processes.json when writeTaskExecution throws so retry succeeds in the same process (Codex 4793666041)', () => {
    const run = store.createRun({ title: 'failed start', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const writeSpy = vi.spyOn(store.taskExecutions, 'writeTaskExecution');

    // First-start transient failure: .processes.json is rolled back cleanly and the next start succeeds.
    writeSpy.mockImplementationOnce(() => { throw new Error('EIO writing .execution.json'); });
    expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow('EIO writing .execution.json');
    expect(existsSync(store.taskExecutions.processesPath(run.id))).toBe(false);
    const g1 = store.taskExecutions.commitTaskExecutionStart(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(run.id, g1)).toBe(true);

    // Later-start transient failure: restores prior completed generation's .processes.json so retry succeeds.
    writeSpy.mockImplementationOnce(() => { throw new Error('EIO on second start'); });
    expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow('EIO on second start');
    expect(store.taskExecutions.readTaskProcesses(run.id, g1)).toMatchObject({ generation: g1 });
    const g2 = store.taskExecutions.commitTaskExecutionStart(run.id);
    expect(g2).not.toBe(g1);
  });

  it('keeps the new .processes.json when the start checkpoint committed but reads back unreadable (Codex 4793666041)', () => {
    const run = store.createRun({ title: 'committed start', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    const write = store.taskExecutions.writeTaskExecution.bind(store.taskExecutions);
    // The checkpoint reaches disk, then the write reports a failure and the check read fails once.
    vi.spyOn(store.taskExecutions, 'writeTaskExecution').mockImplementationOnce((id, proof) => {
      write(id, proof);
      vi.spyOn(store.taskExecutions, 'readTaskExecutionState').mockReturnValueOnce('unknown');
      throw new Error('EIO after commit');
    });
    expect(() => store.taskExecutions.commitTaskExecutionStart(run.id)).toThrow('EIO after commit');
    const committed = store.taskExecutions.readTaskExecution(run.id)!;
    expect(committed).toMatchObject({ phase: 'starting' });
    expect(store.taskExecutions.readTaskProcesses(run.id, committed.generation)).toMatchObject({ generation: committed.generation });
  });

  it.runIf(process.platform !== 'win32')('fails closed at spawn on groups hosts when appendTaskProcess fails (tasks & workers) and keeps warning on contained hosts (CodeRabbit 4793717954)', async () => {
    setHostScope({ backend: 'groups', reason: 'test' });
    const run = store.createRun({ title: 'append fail task', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
    store.taskExecutions.commitTaskExecutionStart(run.id);

    // An unrelated preview in the task scope must survive when a new execution-bound spawn fails recording.
    const preview = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    const workerChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    const containedChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
    try {
      store.taskExecutions.spawnScope(run.id, { recordExecutionProcess: false })!.started(preview.pid!);

      // (a1) Plain task on groups backend: appendTaskProcess throws -> child is stopped, error thrown, preview survives.
      const appendSpy = vi.spyOn(store.taskExecutions, 'appendTaskProcess').mockImplementationOnce(() => {
        throw new Error('EIO');
      });
      expect(() => store.taskExecutions.spawnScope(run.id)!.started(child.pid!))
        .toThrow(`task ${run.id} process record write failed; stopped spawned process ${child.pid}`);
      // bound: hang guard while SIGKILL terminates the unrecorded child.
      await vi.waitFor(() => expect(pidExists(child.pid!)).toBe(false), { timeout: 5_000, interval: 15 });
      expect(pidExists(preview.pid!)).toBe(true);

      // (a2) Worker on groups backend: appendTaskProcess returns false -> stops child and throws with worker wording.
      const worker = store.createRun({ title: 'append fail worker', workflow: 'quick-task', task: 'work', worktree: false, steps: [] });
      store.updateRun(worker.id, {
        delegation: {
          role: 'worker',
          parentRunId: run.id,
          rootRunId: run.id,
          requestId: randomUUID(),
          baseline: 'parent-head',
          workspace: { ownerRunId: worker.id, kind: 'shared', resourceId: randomUUID(), path: dataDir },
        } as never,
      });
      store.taskExecutions.writeTaskExecution(worker.id, { generation: randomUUID(), phase: 'queued' });
      store.taskExecutions.commitTaskExecutionStart(worker.id, { subject: 'worker' });
      appendSpy.mockReturnValueOnce(false);
      expect(() => store.workerExecutions.spawnScope(worker.id)!.started(workerChild.pid!))
        .toThrow(`worker ${worker.id} process record unavailable; stopped spawned process ${workerChild.pid}`);
      // bound: hang guard while SIGKILL terminates the unrecorded worker child.
      await vi.waitFor(() => expect(pidExists(workerChild.pid!)).toBe(false), { timeout: 5_000, interval: 15 });

      // (c) Contained host keeps warning path without killing the child or throwing.
      vi.spyOn(store.taskExecutions.scopes, 'describe').mockReturnValue({ backend: 'cgroup', guarantee: 'contained' });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      appendSpy.mockImplementationOnce(() => { throw new Error('EIO contained'); });
      expect(() => store.taskExecutions.spawnScope(run.id)!.started(containedChild.pid!)).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(`[hsq] task ${run.id} process record write failed; its scope still holds the process`);
      expect(pidExists(containedChild.pid!)).toBe(true);
    } finally {
      for (const proc of [preview, child, workerChild, containedChild]) {
        try { process.kill(-proc.pid!, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });
});
