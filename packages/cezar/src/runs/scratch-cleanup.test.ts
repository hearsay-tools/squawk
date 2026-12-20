import '../features/jobs/jobs.testkit.ts';
import { NOW, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentTmpDir, agentTmpDirMayExist, agentTmpEnv, removeAgentTmpDir } from './agent-tmpdir.ts';
import { store, root, worker, reopenStore, useScratchCleanupFixture } from './scratch-cleanup.testkit.ts';
import { groupHolder, readableHolder } from '../task-scope/non-dumpable.testkit.ts';
import { setHostScope } from '../task-scope/task-scopes.ts';
import { TaskScratchCleanup } from './scratch-cleanup.ts';
import { claimJob, jobPaths } from '../features/jobs/job.ts';
import { processStartToken } from '../detached-process.ts';
import { setRunStatus, readPersistedRuns, seedRuns } from './run-store.testkit.ts';
// Its runs are deleted, reclaimed or archived, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';

// os.tmpdir reads Node's original environment even after the workflow fixture replaces process.env.
const nativeEnvironment = process.env;
function setTmpRoot(value: string | undefined) {
  for (const env of [nativeEnvironment, process.env]) {
    if (value === undefined) delete env.TMPDIR; else env.TMPDIR = value;
  }
}

/** Records `pid`'s group in the worker's scope, as a spawn site does. The host backend is pinned to
 * process groups, so the same test holds on every host. */
const own = (runId: string, pid: number) => store.taskExecutions.scopes.spawnScope(runId).started(pid);

describe('durable scratch cleanup evidence', () => {
  useScratchCleanupFixture();
  beforeEach(() => { setHostScope({ backend: 'groups', reason: 'test' }); });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); setHostScope(undefined); });

  async function completed(location = 'local') {
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const run = await worker(parent.id);
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
    setRunStatus(store, run.id, RUN_STATUS.cancelled); store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    const dataDir = join(root, '.ai/squawk'), scratch = location === 'local' ? agentTmpDir(dataDir, run.id) : agentTmpEnv(dataDir, run.id, {}).TMPDIR!;
    if (location === 'fallback') {
      expect(scratch).not.toBe(agentTmpDir(dataDir, run.id));
      expect(existsSync(join(scratch, '.cez-owner'))).toBe(true);
    }
    mkdirSync(scratch, { recursive: true }); writeFileSync(join(scratch, 'keep'), 'durable');
    return { run, generation, dataDir, scratch };
  }

  it('decodes only workers with scratch or pending cleanup during recovery', async () => {
    const { run, dataDir, scratch } = await completed();
    const evidence = '12345678-1234-4234-8234-123456789abc';
    writeFileSync(join(dataDir, 'runs', `${evidence}.execution.json`), '{}');
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    const getRun = vi.spyOn(store, 'getRun');
    try {
      rmSync(scratch, { recursive: true });
      cleanup.recover();
      expect(getRun).not.toHaveBeenCalledWith(run.id);
      expect(getRun).not.toHaveBeenCalledWith(evidence);
      for (const id of [run.id, evidence]) mkdirSync(agentTmpDir(dataDir, id), { recursive: true });
      cleanup.recover();
      expect(getRun).toHaveBeenCalledWith(run.id);
      expect(getRun).toHaveBeenCalledWith(evidence);
      getRun.mockClear();
      rmSync(scratch, { recursive: true });
      cleanup.schedule(run.id, { sweep: true });
      expect(getRun).toHaveBeenCalledExactlyOnceWith(run.id);
    } finally { cleanup.pause(); }
  });

  it('keeps worker scratch while a job recorded in it runs and removes it at the first check after the job ends', async () => {
    const { run, dataDir, scratch } = await completed();
    // A record naming this live process stands for a running supervisor (hearsay-tools/squawk#3138).
    const exitFile = join(scratch, 'bench.1.exit');
    const start = processStartToken(process.pid);
    claimJob(jobPaths(scratch, 'bench'), { name: 'bench', pid: process.pid, ...(start === undefined ? {} : { start }), command: ['x'],
      startedAt: new Date().toISOString(), log: join(scratch, 'bench.1.log'), exitFile });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('durable');
      writeFileSync(exitFile, '0\n');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
    } finally { cleanup.pause(); vi.useRealTimers(); removeAgentTmpDir(dataDir, run.id); }
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('retains an unreadable old fallback owner and its pointer until ownership clears and the worker\'s process exits', async () => {
    const priorTmpdir = process.env.TMPDIR;
    const oldRoot = mkdtempSync('/tmp/cez-old-');
    setTmpRoot(oldRoot);
    const { run, generation, dataDir, scratch } = await completed('fallback');
    expect(dirname(scratch)).toBe(oldRoot);
    const local = agentTmpDir(dataDir, run.id), pointer = join(local, '.cez-fallback'), owner = join(scratch, '.cez-owner');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs'); process.stdout.write('ready');
      process.stdin.on('data', data => { fs.appendFileSync('holder-writes', data); process.stdout.write('written'); });
      process.stdin.on('end', () => process.exit(0));
    `], { cwd: scratch, stdio: ['pipe', 'pipe', 'inherit'], detached: true });
    const exited = once(child, 'exit'); await once(child.stdout, 'data');
    own(run.id, child.pid!);
    const write = async () => { const done = once(child.stdout, 'data'); child.stdin.write('still writable\n'); await done; };
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      expect(readlinkSync(`/proc/${child.pid}/cwd`)).toBe(scratch);
      setTmpRoot('/tmp');
      if (run.delegation?.role !== 'worker') throw Error('missing worker');
      expect(store.taskExecutions.taskScratchResourcesSafe(run.id, generation, run.delegation.workspace.resourceId)).toBe(false);
      chmodSync(owner, 0);
      expect(() => readFileSync(owner)).toThrow(/EACCES/);
      expect(store.taskExecutions.taskScratchResourcesSafe(run.id, generation, run.delegation.workspace.resourceId)).toBe(false);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(pointer, 'utf8')).toBe(scratch);
      expect(existsSync(join(scratch, 'keep'))).toBe(true);
      await write();
      // Restart reconstruction must also retain the only route to this old temp root.
      cleanup.pause(); cleanup.recover(); await vi.advanceTimersByTimeAsync(60_000);
      chmodSync(owner, 0o600);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readFileSync(pointer, 'utf8')).toBe(scratch);
      await write();
      expect(readFileSync(join(scratch, 'holder-writes'), 'utf8')).toBe('still writable\nstill writable\n');
      child.stdin.end(); await exited;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(local)).toBe(false);
    } finally {
      cleanup.pause(); vi.useRealTimers(); child.stdin.end(); await exited;
      if (existsSync(owner)) chmodSync(owner, 0o600);
      rmSync(oldRoot, { recursive: true, force: true });
      setTmpRoot(priorTmpdir);
    }
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('retains the old fallback pointer after partial removal and retries after its parent becomes writable', async () => {
    const priorTmpdir = process.env.TMPDIR;
    const oldRoot = mkdtempSync('/tmp/cez-old-'); setTmpRoot(oldRoot);
    const { run, dataDir, scratch } = await completed('fallback');
    expect(dirname(scratch)).toBe(oldRoot);
    const pointer = join(agentTmpDir(dataDir, run.id), '.cez-fallback');
    setTmpRoot('/tmp');
    let cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      chmodSync(oldRoot, 0o500);
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(scratch)).toBe(true);
      expect(existsSync(pointer)).toBe(true);
      expect(readFileSync(pointer, 'utf8')).toBe(scratch);
      // A new cleanup instance must recover even if recursive rm already removed .cez-owner.
      cleanup.pause(); cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []); cleanup.recover();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(true);
      chmodSync(oldRoot, 0o700);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(agentTmpDir(dataDir, run.id))).toBe(false);
    } finally { cleanup.pause(); chmodSync(oldRoot, 0o700); rmSync(oldRoot, { recursive: true, force: true }); vi.useRealTimers();
      setTmpRoot(priorTmpdir);
    }
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0).each(['missing owner', 'foreign owner'])('a partial-removal receipt cannot delete a replacement fallback with %s', async ownership => {
    const priorTmpdir = process.env.TMPDIR, oldRoot = mkdtempSync('/tmp/cez-old-'); setTmpRoot(oldRoot);
    const { run, dataDir, scratch } = await completed('fallback');
    expect(dirname(scratch)).toBe(oldRoot); setTmpRoot('/tmp');
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    const displaced = `${scratch}.original`, pointer = join(agentTmpDir(dataDir, run.id), '.cez-fallback');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      chmodSync(oldRoot, 0o500); cleanup.recover(); await vi.advanceTimersByTimeAsync(0);
      expect(existsSync(scratch)).toBe(true);
      chmodSync(oldRoot, 0o700); renameSync(scratch, displaced); mkdirSync(scratch);
      writeFileSync(join(scratch, 'foreign'), 'replacement files');
      if (ownership === 'foreign owner') writeFileSync(join(scratch, '.cez-owner'), 'another project');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'foreign'), 'utf8')).toBe('replacement files');
      expect(readFileSync(pointer, 'utf8')).toBe(scratch);
      rmSync(scratch, { recursive: true }); renameSync(displaced, scratch);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(pointer)).toBe(false);
    } finally {
      cleanup.pause(); chmodSync(oldRoot, 0o700); rmSync(oldRoot, { recursive: true, force: true });
      vi.useRealTimers(); setTmpRoot(priorTmpdir);
    }
  });

  it.runIf(process.platform === 'linux').each(['corrupt', 'missing', 'quarantined'].flatMap(mode => ['local', 'fallback'].map(location => ({ mode, location }))))('retains held $location scratch across $mode index recovery and retries after the holder exits', async ({ mode, location }) => {
    const { run, dataDir, scratch } = await completed(location);
    const holder = await groupHolder(scratch);
    own(run.id, holder.pid);
    let cleanup: TaskScratchCleanup | undefined;
    try {
      // A real process in the worker's scope; no liveness read is mocked.
      await holder.write();
      store.close();
      const database = join(dataDir, 'runs.db');
      if (mode === 'corrupt') writeFileSync(database, '{corrupt');
      else if (mode === 'missing') for (const file of [database, `${database}-wal`, `${database}-shm`]) rmSync(file, { force: true });
      else {
        const rows = readPersistedRuns(dataDir);
        delete rows.find((row: { id: string }) => row.id === run.id)!.delegation.workspace.resourceId;
        seedRuns(dataDir, rows);
      }
      reopenStore();
      // An unreadable database is never reset: the store is unavailable, not empty (#779).
      if (mode === 'corrupt') expect(store.unavailable?.kind).toBe('corrupt');
      expect(store.getRun(run.id)?.delegation?.role).not.toBe('worker');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(join(scratch, 'keep'))).toBe(true);
      expect(existsSync(join(dataDir, 'runs', `${run.id}.execution.json`))).toBe(true);
      expect(existsSync(join(dataDir, 'runs', `${run.id}.processes.json`))).toBe(true);
      await holder.write();
      expect(readFileSync(join(scratch, 'holder-writes'), 'utf8')).toBe('still writable\nstill writable\n');
      await holder.close();
      await vi.advanceTimersByTimeAsync(60_000);
      // Without an index nothing is cleaned up, held or not: it waits for the database to be restored.
      expect(existsSync(scratch)).toBe(mode === 'corrupt');
    } finally { cleanup?.pause(); await holder.close(); removeAgentTmpDir(dataDir, run.id); vi.useRealTimers(); }
  });

  it.each(['legacy intent', 'unknown execution', 'unknown processes'].flatMap(condition => ['local', 'fallback'].map(location => ({ condition, location }))))('retains unindexed $location scratch with $condition until its evidence can authorize cleanup', async ({ condition, location }) => {
    const { run, dataDir, scratch } = await completed(location);
    const evidence = join(dataDir, 'runs', `${run.id}.${condition === 'unknown processes' ? 'processes' : 'execution'}.json`);
    const original = readFileSync(evidence);
    if (condition === 'legacy intent') {
      const proof = JSON.parse(original.toString()); delete proof.scratchCleanup;
      writeFileSync(evidence, JSON.stringify(proof));
    } else writeFileSync(evidence, '{corrupt');
    store.close(); seedRuns(dataDir, []);
    reopenStore(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('durable');
      writeFileSync(evidence, original);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(scratch)).toBe(false);
    } finally { cleanup.pause(); removeAgentTmpDir(dataDir, run.id); vi.useRealTimers(); }
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('retries private evidence discovery after directory denial, then clears ordinary orphans too', async () => {
    const { dataDir, scratch } = await completed();
    const files = join(dataDir, 'runs'), orphan = agentTmpDir(dataDir, 'ordinary-orphan');
    mkdirSync(orphan, { recursive: true });
    store.close(); seedRuns(dataDir, []);
    reopenStore(); vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      chmodSync(files, 0);
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(join(scratch, 'keep'))).toBe(true);
      expect(existsSync(orphan)).toBe(true);
      chmodSync(files, 0o700);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(scratch)).toBe(false);
      expect(existsSync(orphan)).toBe(false);
    } finally { cleanup.pause(); chmodSync(files, 0o700); vi.useRealTimers(); }
  });

  it.runIf(process.platform === 'linux')('a process outside the worker\'s scope never refuses admission, even inside its retained scratch (ADR 0032)', async () => {
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const run = await worker(parent.id);
    if (run.delegation?.role !== 'worker') throw Error('missing worker');
    const scratch = agentTmpDir(join(root, '.ai/squawk'), run.id);
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
    setRunStatus(store, run.id, RUN_STATUS.cancelled); store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    mkdirSync(scratch, { recursive: true }); writeFileSync(join(scratch, 'retained'), 'task files');
    const outsider = await readableHolder(scratch);
    try {
      expect(store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' })).not.toBe(generation);
      expect(readFileSync(join(scratch, 'retained'), 'utf8')).toBe('task files');
      await outsider.write();
    } finally { await outsider.close(); }
  });

  it.runIf(process.platform === 'linux')('reclaim needs an empty scope; admission does not (ADR 0032)', async () => {
    const { run, generation, scratch } = await completed();
    if (run.delegation?.role !== 'worker') throw Error('missing worker');
    const service = await groupHolder(scratch);
    own(run.id, service.pid);
    try {
      expect(store.taskExecutions.taskResourcesSafe(run.id, generation, run.delegation.workspace.resourceId)).toBe(false);
      expect(store.taskExecutions.taskResourceHolders(run.id, generation, run.delegation.workspace.resourceId)).toBe('safe');
    } finally { await service.close(); }
    expect(store.taskExecutions.taskResourcesSafe(run.id, generation, run.delegation.workspace.resourceId)).toBe(true);
  });

  it.each(['execution', 'processes'])('reconstructs and keeps retrying while the private %s evidence is unreadable', async sidecar => {
    const { run, dataDir, scratch } = await completed();
    const path = join(dataDir, 'runs', `${run.id}.${sidecar}.json`), evidence = readFileSync(path);
    writeFileSync(path, '{unreadable');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(join(scratch, 'keep'))).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('{unreadable');
      writeFileSync(path, evidence);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(scratch)).toBe(false);
    } finally { writeFileSync(path, evidence); cleanup.pause(); vi.useRealTimers(); }
  });

  it.runIf(process.platform === 'linux' && process.getuid?.() !== 0)('permission denial retains a scratch cleanup intent until its path becomes readable', async () => {
    const { run, dataDir, scratch } = await completed();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      chmodSync(dirname(scratch), 0);
      expect(existsSync(scratch)).toBe(false); // the ambiguous check the old retry path used
      expect(agentTmpDirMayExist(dataDir, run.id)).toBe(true);
      cleanup.recover(); await vi.advanceTimersByTimeAsync(120_000);
      chmodSync(dirname(scratch), 0o700);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('durable');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
    } finally { chmodSync(dirname(scratch), 0o700); cleanup.pause(); vi.useRealTimers(); }
  });
  it('respects injected autosaveCleanupIds: spares listed ids and defers sweep when enumeration fails', async () => {
    const dataDir = join(root, '.ai/squawk');
    const kept = agentTmpDir(dataDir, 'autosave-kept');
    const orphan = agentTmpDir(dataDir, 'ordinary-orphan');
    mkdirSync(kept, { recursive: true });
    mkdirSync(orphan, { recursive: true });
    let autosaves: string[] | undefined = undefined;
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => autosaves);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      cleanup.recover();
      expect(existsSync(kept)).toBe(true);
      expect(existsSync(orphan)).toBe(true);
      autosaves = ['autosave-kept'];
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(kept)).toBe(true);
      expect(existsSync(orphan)).toBe(false);
    } finally { cleanup.pause(); vi.useRealTimers(); }
  });
});

describe('scratch reprobe cadence (hearsay-tools/cezarion#879)', () => {
  useScratchCleanupFixture();
  beforeEach(() => { setHostScope({ backend: 'groups', reason: 'test' }); });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers(); setHostScope(undefined); });

  async function completed() {
    const parent = store.createRun({ title: 'parent', task: 'parent', workflow: 'quick-task', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const run = await worker(parent.id);
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
    setRunStatus(store, run.id, RUN_STATUS.cancelled); store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    const dataDir = join(root, '.ai/squawk'), scratch = agentTmpDir(dataDir, run.id);
    mkdirSync(scratch, { recursive: true }); writeFileSync(join(scratch, 'keep'), 'durable');
    return { run, dataDir, scratch };
  }
  /** One probe is one ownership check of one id. */
  const probes = () => vi.mocked(store.taskExecutions.taskScratchResourcesSafe).mock.calls.length;
  type Due = Map<string, { at: number; attempts: number; generation?: string; sweep?: true }>;
  const dueOf = (cleanup: TaskScratchCleanup) => (cleanup as unknown as { due: Due }).due;

  it.runIf(process.platform === 'linux')('a held dir backs off to hourly and is still removed once its holder exits', async () => {
    const { run, dataDir, scratch } = await completed();
    const holder = await groupHolder(scratch);
    own(run.id, holder.pid);
    vi.spyOn(store.taskExecutions, 'taskScratchResourcesSafe');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      const before = probes();
      cleanup.schedule(run.id);
      // The fast window: a probe at once, then five a minute apart.
      await vi.advanceTimersByTimeAsync(300_000);
      expect(probes() - before).toBe(6);
      // Then two minutes: nothing at 6 or 6:59, a probe by 7:00.
      await vi.advanceTimersByTimeAsync(119_000);
      expect(probes() - before).toBe(6);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(probes() - before).toBe(7);
      await vi.advanceTimersByTimeAsync(4 * 3_600_000);
      expect(dueOf(cleanup).get(run.id)!.at - Date.now()).toBeGreaterThan(3_000_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('durable');
      await holder.close();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(existsSync(scratch)).toBe(false);
      expect(dueOf(cleanup).has(run.id)).toBe(false);
    } finally { cleanup.pause(); vi.useRealTimers(); await holder.close(); }
  });

  it.runIf(process.platform === 'linux')('keeps a pending id in its backoff, and probes a new generation at once', async () => {
    const { run, dataDir, scratch } = await completed();
    const holder = await groupHolder(scratch);
    own(run.id, holder.pid);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.schedule(run.id);
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      const backedOff = dueOf(cleanup).get(run.id)!;
      expect(backedOff.attempts).toBeGreaterThan(5);
      // The same generation asking again (any terminal `run` event) keeps its place.
      cleanup.schedule(run.id);
      expect(dueOf(cleanup).get(run.id)).toEqual(backedOff);
      await holder.close();
      const next = store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
      expect(store.taskExecutions.commitTaskExecutionComplete(run.id, next)).toBe(true);
      cleanup.schedule(run.id);
      expect(dueOf(cleanup).get(run.id)).toMatchObject({ attempts: 0, generation: next });
      await vi.advanceTimersByTimeAsync(0);
      expect(existsSync(scratch)).toBe(false);
    } finally { cleanup.pause(); vi.useRealTimers(); await holder.close(); }
  });

  it('a finish request replaces a pending sweep, and a sweep request keeps a pending finish request (CodeRabbit 4794685607)', async () => {
    const { run, dataDir } = await completed();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.schedule(run.id, { sweep: true });
      expect(dueOf(cleanup).get(run.id)?.sweep).toBe(true);
      cleanup.schedule(run.id);
      expect(dueOf(cleanup).get(run.id)?.sweep).toBeUndefined();
      cleanup.schedule(run.id, { sweep: true });
      expect(dueOf(cleanup).get(run.id)?.sweep).toBeUndefined();
    } finally { cleanup.pause(); vi.useRealTimers(); }
  });
});

describe('universal plain-task scratch cleanup (E4 S5)', () => {
  useScratchCleanupFixture();
  beforeEach(() => { setHostScope({ backend: 'groups', reason: 'test' }); });
  afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers(); setHostScope(undefined); });

  function completedPlain(kind: 'owned' | 'project') {
    const run = store.createRun({
      title: `plain-${kind}`,
      task: `plain-${kind}`,
      workflow: 'quick-task',
      steps: [],
      ...(kind === 'project' ? { worktree: false as const } : {}),
    });
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done);
    expect(store.taskExecutions.commitTaskExecutionComplete(run.id, generation)).toBe(true);
    const dataDir = join(root, '.ai/squawk');
    const scratch = agentTmpDir(dataDir, run.id);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'keep'), 'plain-durable');
    return { run, generation, dataDir, scratch };
  }

  it.runIf(process.platform === 'linux').each(['owned', 'project'] as const)(
    'retains terminal %s plain-task scratch until both scopes.empty and jobsDeletionGate clear',
    async kind => {
      const { run, dataDir, scratch } = completedPlain(kind);
      const holder = await groupHolder(scratch);
      own(run.id, holder.pid);
      const exitFile = join(scratch, 'bg.1.exit');
      const start = processStartToken(process.pid);
      claimJob(jobPaths(scratch, 'bg'), {
        name: 'bg', pid: process.pid, ...(start === undefined ? {} : { start }),
        command: ['x'], startedAt: new Date().toISOString(), log: join(scratch, 'bg.1.log'), exitFile,
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
      try {
        cleanup.recover();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');

        // Scope clears first, but running hsq job still retains scratch.
        await holder.close();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');

        // Job exits: both gates clear and scratch is removed.
        writeFileSync(exitFile, '0\n');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(existsSync(scratch)).toBe(false);
      } finally {
        cleanup.pause();
        await holder.close();
        removeAgentTmpDir(dataDir, run.id);
      }
    },
  );

  it.each(['execution', 'scope'] as const)('retains plain-task scratch while %s sidecar is unreadable', async sidecar => {
    const { run, dataDir, scratch } = completedPlain('owned');
    store.taskExecutions.writeTaskScope(run.id, { workerId: run.id, cgroups: [], jobs: [], groups: [] });
    const file = join(dataDir, 'runs', `${run.id}.${sidecar}.json`);
    const original = readFileSync(file);
    writeFileSync(file, '{corrupt');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.recover();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');
      writeFileSync(file, original);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(existsSync(scratch)).toBe(false);
    } finally {
      writeFileSync(file, original);
      cleanup.pause();
      removeAgentTmpDir(dataDir, run.id);
    }
  });

  it.runIf(process.platform === 'linux')('retains scope-only plain-task scratch while its scope is non-empty and removes it once empty', async () => {
    const run = store.createRun({ title: 'scope-only', task: 'scope-only', workflow: 'quick-task', steps: [], worktree: false });
    setRunStatus(store, run.id, RUN_STATUS.done);
    const dataDir = join(root, '.ai/squawk');
    const scratch = agentTmpDir(dataDir, run.id);
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'keep'), 'scope-only-durable');
    const holder = await groupHolder(scratch);
    own(run.id, holder.pid);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      cleanup.recover();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('scope-only-durable');
      await holder.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(scratch)).toBe(false);
    } finally {
      cleanup.pause();
      await holder.close();
      removeAgentTmpDir(dataDir, run.id);
    }
  });

  it('keeps finished plain-task scratch across end probes after an hsq job exits via .hsq-job-kept, then clears on archive (E4 A1)', async () => {
    const { run, dataDir, scratch } = completedPlain('owned');
    store.updateRun(run.id, { finishedAt: NOW });
    const exitFile = join(scratch, 'build.1.exit');
    const start = processStartToken(process.pid);
    claimJob(jobPaths(scratch, 'build'), {
      name: 'build', pid: process.pid, ...(start === undefined ? {} : { start }),
      command: ['x'], startedAt: new Date().toISOString(), log: join(scratch, 'build.1.log'), exitFile,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      // End reap schedules with task context so jobsDeletionGate writes .hsq-job-kept.
      cleanup.schedule(run.id);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(join(scratch, '.hsq-job-kept'))).toBe(true);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');

      // Job exits: subsequent end-reap probes keep $TMPDIR so its log/exit file stay readable (hearsay-tools/squawk#3138).
      writeFileSync(exitFile, '0\n');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');

      // Archiving the run clears the hold and the re-armed probe removes $TMPDIR.
      store.archive.setArchived(run.id, true);
      cleanup.schedule(run.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(existsSync(scratch)).toBe(false);
    } finally {
      cleanup.pause();
      removeAgentTmpDir(dataDir, run.id);
    }
  });

  it.runIf(process.platform === 'linux')('stamps .hsq-job-kept even while scopes.empty is false (contained job) (reviewer C1/E1)', async () => {
    const { run, dataDir, scratch } = completedPlain('owned');
    store.updateRun(run.id, { finishedAt: NOW });
    const holder = await groupHolder(scratch);
    own(run.id, holder.pid);
    const exitFile = join(scratch, 'contained.1.exit');
    const start = processStartToken(process.pid);
    claimJob(jobPaths(scratch, 'contained'), {
      name: 'contained', pid: process.pid, ...(start === undefined ? {} : { start }),
      command: ['x'], startedAt: new Date().toISOString(), log: join(scratch, 'contained.1.log'), exitFile,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cleanup = new TaskScratchCleanup(store, dataDir, () => false, () => []);
    try {
      // First end probe runs while BOTH scope is populated (safe === false) and job is running:
      // jobsDeletionGate must still run and stamp .hsq-job-kept.
      cleanup.schedule(run.id);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(existsSync(join(scratch, '.hsq-job-kept'))).toBe(true);

      // Now both the scope process and the hsq job exit: .hsq-job-kept still keeps $TMPDIR!
      await holder.close();
      writeFileSync(exitFile, '0\n');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readFileSync(join(scratch, 'keep'), 'utf8')).toBe('plain-durable');
    } finally {
      cleanup.pause();
      await holder.close();
      removeAgentTmpDir(dataDir, run.id);
    }
  });
});
