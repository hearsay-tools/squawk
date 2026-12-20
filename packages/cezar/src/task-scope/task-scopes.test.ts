import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pidExists, processStartToken, type RecordedProcess } from '../core/process-stat.ts';
import { sessionContainment } from '../core/session-containment.ts';
import { spawnSessionLeader } from '../core/session-process.ts';
import { ignoreTermSource } from '../stubborn-child.testkit.ts';
import { probeCgroups, type CgroupFs } from './cgroup.ts';
import { SCOPE_CGROUP_CAP, SCOPE_GROUP_CAP, scopeRecordSchema, type ScopeRecord } from './scope.ts';
import * as groupsModule from './groups.ts';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { TaskScopes, type HostScope, type ScopeStore } from './task-scopes.ts';

/** bound: a SIGKILLed process is reaped by its parent within milliseconds; this only ends a hang. */
const HANG_GUARD_MS = 10_000;
const posix = process.platform !== 'win32';
const cgroupHost = process.platform === 'linux' ? probeCgroups() : { reason: 'not linux' };

function memoryStore(init: Partial<{ record: ScopeRecord | 'unknown'; legacy: RecordedProcess[]; destroying: boolean }> = {}) {
  const state = { record: init.record as ScopeRecord | 'unknown' | undefined, legacy: init.legacy ?? [], destroying: init.destroying ?? false };
  const store: ScopeStore = {
    readWorkerScope: () => state.record ?? 'absent',
    writeWorkerScope: (_id, record) => { state.record = record; },
    getRun: id => ({ id, delegation: { role: 'worker', ...(state.destroying ? { destroy: {} } : {}) } }) as unknown as RunRecord,
    readWorkerExecution: () => ({ generation: 'g' }),
    readWorkerProcesses: () => ({ generation: 'g', controller: { pid: 1 }, processes: state.legacy }),
  };
  return { store, state };
}

const started: number[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const pid of started.splice(0)) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
});

/** Runs `script` through the scope as a detached group leader; returns the leader, the pid it
 * printed, and `exited`, which resolves once this process has reaped the leader. */
async function launch(scopes: TaskScopes, workerId: string, script: string): Promise<{ leader: number; printed: number; exited: Promise<void> }> {
  const scope = scopes.spawnScope(workerId);
  const [file, args] = scope.command('/bin/sh', ['-c', script]);
  const child = spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
  scope.started(child.pid!);
  started.push(child.pid!);
  const printed = await new Promise<number>((resolve, reject) => {
    child.stdout!.once('data', chunk => resolve(Number(String(chunk).trim())));
    child.once('error', reject);
  });
  started.push(printed);
  return { leader: child.pid!, printed, exited };
}

describe('TaskScopes', () => {
  it('accepts both Local\\squawk-worker-<uuid> and Local\\squawk-task-<uuid> job names on read', () => {
    const id = randomUUID();
    expect(scopeRecordSchema.parse({ workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-worker-${id}`] }).jobs)
      .toEqual([`Local\\squawk-worker-${id}`]);
    expect(scopeRecordSchema.parse({ workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-task-${id}`] }).jobs)
      .toEqual([`Local\\squawk-task-${id}`]);
    expect(() => scopeRecordSchema.parse({ workerId: id, cgroups: [], groups: [], jobs: [`Local\\squawk-other-${id}`] })).toThrow();
  });

  it('starts nothing once destroy has begun, and fails closed on an unreadable record', async () => {
    const groups: HostScope = { backend: 'groups', reason: 'test' };
    expect(() => new TaskScopes(memoryStore({ destroying: true }).store, () => groups).spawnScope('w').command('a', [])).toThrow(/destruction has begun/);
    const unreadable = new TaskScopes(memoryStore({ record: 'unknown' }).store, () => groups);
    expect(() => unreadable.spawnScope('w').started(123)).toThrow(/unreadable/);
    expect(await unreadable.stop('w', 100)).toEqual({ stopped: false, error: expect.stringMatching(/unreadable/) });
  });

  it('describes the host guarantee', () => {
    expect(new TaskScopes(memoryStore().store, () => ({ backend: 'groups', reason: 'x' })).describe()).toEqual({ backend: 'groups', guarantee: 'scoped' });
    expect(new TaskScopes(memoryStore().store, () => ({ backend: 'cgroup', base: '/sys/fs/cgroup/x' })).describe()).toEqual({ backend: 'cgroup', guarantee: 'contained' });
  });

  it.runIf(posix)('groups: records each started group and stop ends its leader and members', async () => {
    const workerId = randomUUID();
    const { store, state } = memoryStore();
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    // The leader prints a background child's pid and stays; the child is in the leader's group.
    const { leader, printed } = await launch(scopes, workerId, 'sleep 30 & echo $!; wait');
    expect(state.record).toMatchObject({ workerId, cgroups: [], jobs: [], groups: [{ pid: leader, pgid: leader }] });
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(false);
    expect(pidExists(leader)).toBe(false);
    expect(state.record).toEqual({ workerId, cgroups: [], jobs: [], groups: [] });
  });

  it.runIf(process.platform === 'linux')('groups: a leaderless group counts only with a token from this boot', async () => {
    const workerId = randomUUID();
    const { store, state } = memoryStore();
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    const { leader, printed, exited } = await launch(scopes, workerId, 'sleep 30 & echo $!');
    await exited;
    expect(pidExists(leader)).toBe(false);
    const record = state.record as ScopeRecord;
    // The same group recorded at another boot proves nothing: never signalled.
    state.record = { ...record, groups: record.groups.map(group => ({ ...group, startToken: `00000000-0000-4000-8000-000000000000:${group.startToken!.split(':')[1]}` })) };
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(true);
    // Recorded at this boot: the member is ended, and stop returns only once it has exited.
    state.record = record;
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(false);
  });

  it.runIf(posix)('groups: stop also ends a group registered while it waited', async () => {
    const workerId = randomUUID();
    const spawnLeader = () => {
      const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
      started.push(child.pid!);
      return { pid: child.pid!, pgid: child.pid!, startToken: processStartToken(child.pid!)! };
    };
    const first = spawnLeader(), late = spawnLeader();
    let reads = 0;
    let record: ScopeRecord = { workerId, cgroups: [], jobs: [], groups: [first] };
    const store: ScopeStore = {
      // The first read is stop's snapshot; by the next, a start admitted earlier has registered.
      readWorkerScope: () => { if (++reads === 2) record = { ...record, groups: [...record.groups, late] }; return record; },
      writeWorkerScope: (_id, next) => { record = next; },
      getRun: id => ({ id, delegation: { role: 'worker' } }) as unknown as RunRecord,
      readWorkerExecution: () => undefined, readWorkerProcesses: () => 'absent',
    };
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(late.pid)).toBe(false);
    expect(record.groups).toEqual([]);
  });

  it('an unreadable execution proof or process record is never empty or stopped, and stop reports it (pre-PR review rounds 9-10, Codex 4793666041 class)', async () => {
    const workerId = randomUUID(), { store } = memoryStore({ record: { workerId, cgroups: [], groups: [], jobs: [] } });
    const processes = store.readWorkerProcesses;
    let unreadable: 'proof' | 'processes' | undefined = 'proof';
    // A worker from before scopes lists its session groups only in its execution and process records.
    store.readWorkerExecution = () => unreadable === 'proof' ? 'unknown' : { generation: 'g' };
    store.readWorkerProcesses = (id, generation) => unreadable === 'processes' ? 'unknown' : processes(id, generation);
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    for (const which of ['proof', 'processes'] as const) {
      unreadable = which;
      expect(scopes.empty(workerId)).toBe(false);
      expect(scopes.stopped(workerId)).toBe(false);
      expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: false, error: expect.stringMatching(/record is unreadable/) });
    }
    unreadable = undefined;
    expect(scopes.empty(workerId)).toBe(true);
  });

  it.runIf(posix)('groups: refuses to record a process whose identity cannot be read', async () => {
    const child = spawn('true', [], { detached: true, stdio: 'ignore' });
    await new Promise(resolve => child.once('exit', resolve));
    const scopes = new TaskScopes(memoryStore().store, () => ({ backend: 'groups', reason: 'test' }));
    expect(() => scopes.spawnScope(randomUUID()).started(child.pid!)).toThrow(/identity could be recorded/);
  });

  it.runIf(posix)('groups: refuses a start past the cap instead of forgetting a live group', async () => {
    const workerId = randomUUID();
    const { store, state } = memoryStore();
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    const live = { pid: process.pid, pgid: process.pid, startToken: 'live' };
    state.record = { workerId, cgroups: [], jobs: [], groups: Array.from({ length: SCOPE_GROUP_CAP }, () => live) };
    vi.spyOn(groupsModule, 'liveGroups').mockImplementation(entries => [...entries]);
    // Refused before the command runs, and again if a start races past that check.
    expect(() => scopes.spawnScope(workerId).command('true', [])).toThrow(/already owns/);
    expect(() => scopes.spawnScope(workerId).started(process.pid)).toThrow(/already owns/);
    expect((state.record as ScopeRecord).groups).toHaveLength(SCOPE_GROUP_CAP);
  });

  it.runIf(posix)('groups: a descendant that left the group survives stop (the documented limit)', async () => {
    const workerId = randomUUID();
    const scopes = new TaskScopes(memoryStore().store, () => ({ backend: 'groups', reason: 'test' }));
    const hasSetsid = spawnSync('sh', ['-c', 'command -v setsid']).status === 0;
    if (!hasSetsid) return;
    // The pid is printed from inside the new session, so stop cannot run before the escape.
    const { printed } = await launch(scopes, workerId, "setsid sh -c 'echo $$; exec sleep 30' &");
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(true);
  });

  it.runIf(posix)('groups: a worker from before scopes is stopped through its execution record', async () => {
    const workerId = randomUUID();
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    started.push(child.pid!);
    const token = processStartToken(child.pid!);
    const legacy = [{ pid: child.pid!, pgid: child.pid!, ...(token ? { startToken: token } : {}) }];
    const scopes = new TaskScopes(memoryStore({ legacy }).store, () => ({ backend: 'groups', reason: 'test' }));
    const exited = new Promise(resolve => child.once('exit', resolve));
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    await exited;
  });

  it.runIf('base' in cgroupHost)('cgroup: stop ends a detached descendant after its leader exited, and removes the cgroup', async () => {
    const base = (cgroupHost as { base: string }).base;
    const workerId = randomUUID();
    const { store, state } = memoryStore();
    const scopes = new TaskScopes(store, () => ({ backend: 'cgroup', base }));
    const { leader, printed, exited } = await launch(scopes, workerId, "setsid sh -c 'echo $$; exec sleep 30' &");
    const path = `${base}/squawk-worker-${workerId}`;
    expect(state.record).toEqual({ workerId, cgroups: [path], jobs: [], groups: [] });
    expect(readFileSync(`/proc/${printed}/cgroup`, 'utf8')).toContain(`/squawk-worker-${workerId}`);
    await exited;
    expect(pidExists(leader)).toBe(false);
    expect(pidExists(printed)).toBe(true);
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(false);
    expect(existsSync(path)).toBe(false);
    expect(state.record).toEqual({ workerId, cgroups: [], jobs: [], groups: [] });
  });

  it.runIf('base' in cgroupHost)('cgroup: a command whose move fails never runs', async () => {
    const base = (cgroupHost as { base: string }).base;
    const workerId = randomUUID();
    const scopes = new TaskScopes(memoryStore().store, () => ({ backend: 'cgroup', base }));
    const marker = join(mkdtempSync(join(tmpdir(), 'cez-scope-')), 'ran');
    const [file, args] = scopes.spawnScope(workerId).command('/bin/sh', ['-c', `touch ${marker}`]);
    // The cgroup vanished between the record and the start (a racing destroy removed it).
    rmdirSync(`${base}/squawk-worker-${workerId}`);
    const result = spawnSync(file, args, { stdio: 'ignore' });
    expect(result.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it.runIf('base' in cgroupHost)('cgroup: kill ends the scope now and leaves it usable for the next start', async () => {
    const base = (cgroupHost as { base: string }).base;
    const workerId = randomUUID();
    const scopes = new TaskScopes(memoryStore().store, () => ({ backend: 'cgroup', base }));
    const first = await launch(scopes, workerId, 'sleep 30 & echo $!');
    scopes.kill(workerId);
    // bound: hang guard only. The killed member is an orphan that init reaps, so no exit event
    // reaches this process; the poll ends within milliseconds of the reap.
    await vi.waitFor(() => expect(pidExists(first.printed)).toBe(false), { timeout: HANG_GUARD_MS });
    const second = await launch(scopes, workerId, 'sleep 30 & echo $!');
    expect(pidExists(second.printed)).toBe(true);
    expect(await scopes.stop(workerId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(second.printed)).toBe(false);
  });

  it.runIf(posix)('plain task (no delegation): scopes spawn, refuse under workspaceRemoval, and stop ends owned groups', async () => {
    const taskId = randomUUID();
    let record: ScopeRecord | 'unknown' | undefined;
    let removing = false;
    const store: ScopeStore = {
      readWorkerScope: () => record ?? 'absent',
      writeWorkerScope: (_id, next) => { record = next; },
      getRun: id => ({
        id,
        workspace: { kind: 'owned', resourceId: randomUUID(), path: '/tmp/ws', branch: 'cez/test' },
        ...(removing ? { workspaceRemoval: { mode: 'remove', requestedAt: new Date().toISOString() } } : {}),
      }) as unknown as RunRecord,
      readWorkerExecution: () => undefined,
      readWorkerProcesses: () => 'absent',
    };
    const scopes = new TaskScopes(store, () => ({ backend: 'groups', reason: 'test' }));
    const { leader, printed } = await launch(scopes, taskId, 'sleep 30 & echo $!; wait');
    expect(record).toMatchObject({ workerId: taskId, cgroups: [], jobs: [], groups: [{ pid: leader, pgid: leader }] });
    expect(scopes.empty(taskId)).toBe(false);
    removing = true;
    expect(() => scopes.spawnScope(taskId).command('true', [])).toThrow(/workspace remove has begun/);
    expect(await scopes.stop(taskId, HANG_GUARD_MS)).toEqual({ stopped: true });
    expect(pidExists(printed)).toBe(false);
    expect(scopes.empty(taskId)).toBe(true);
  });

  it.runIf('base' in cgroupHost && sessionContainment().backend === 'cgroup')('cgroup: plain task nested session evacuates daemon on normal exit and reaps only session on abnormal exit', async () => {
    const base = (cgroupHost as { base: string }).base;
    const taskId = randomUUID();
    let record: ScopeRecord | undefined;
    const store: ScopeStore = {
      readWorkerScope: () => record ?? 'absent',
      writeWorkerScope: (_id, next) => { record = next; },
      getRun: id => ({ id, workspace: { kind: 'project', path: '/tmp/proj' } }) as unknown as RunRecord,
      readWorkerExecution: () => undefined,
      readWorkerProcesses: () => 'absent',
    };
    const scopes = new TaskScopes(store, () => ({ backend: 'cgroup', base }));
    const dir = mkdtempSync(join(tmpdir(), 'cez-plain-scope-'));
    const daemonPidFile = join(dir, 'daemon.pid');
    const s1GoFile = join(dir, 's1.go');
    const badPidFile = join(dir, 'bad.pid');
    try {
      // Session 1 runs inside a nested session cgroup, then exits normally (0): its detached daemon evacuates up into the plain task container.
      const normalScript = `
        const { spawn } = require('child_process');
        const fs = require('fs');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(`${ignoreTermSource()} setInterval(() => {}, 20000);`)}], { detached: true, stdio: 'ignore' });
        child.unref();
        fs.writeFileSync(${JSON.stringify(`${daemonPidFile}.tmp`)}, String(child.pid));
        fs.renameSync(${JSON.stringify(`${daemonPidFile}.tmp`)}, ${JSON.stringify(daemonPidFile)});
        const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(s1GoFile)})) { clearInterval(timer); process.exit(0); }
        }, 15);
      `;
      const s1 = spawnSessionLeader(process.execPath, ['-e', normalScript], {
        cwd: dir, env: process.env, timings: { killGraceMs: 100 }, scope: scopes.spawnScope(taskId),
      });
      // bound: hang guard while session 1 atomically writes its detached child's pid file.
      await vi.waitFor(() => expect(existsSync(daemonPidFile)).toBe(true), { timeout: HANG_GUARD_MS, interval: 25 });
      const daemonPid = Number(readFileSync(daemonPidFile, 'utf8'));
      expect(Number.isInteger(daemonPid) && daemonPid > 0).toBe(true);
      started.push(daemonPid);
      // Assert nested session cgroup is active while Session 1 is running (fails loudly if fallback occurred).
      expect(readFileSync(`/proc/${s1.pid}/cgroup`, 'utf8')).toContain(`/squawk-worker-${taskId}/squawk-session-`);
      expect(readFileSync(`/proc/${daemonPid}/cgroup`, 'utf8')).toContain(`/squawk-worker-${taskId}/squawk-session-`);
      writeFileSync(s1GoFile, '1');
      await once(s1, 'exit');
      expect(pidExists(daemonPid)).toBe(true);
      expect(readFileSync(`/proc/${daemonPid}/cgroup`, 'utf8')).toContain(`/squawk-worker-${taskId}`);
      expect(readFileSync(`/proc/${daemonPid}/cgroup`, 'utf8')).not.toContain('/squawk-session-');

      // Session 2 exits abnormally (SIGKILL): its own detached child dies, while Session 1's daemon survives.
      const crashScript = `
        const { spawn } = require('child_process');
        const fs = require('fs');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(`${ignoreTermSource()} setInterval(() => {}, 20000);`)}], { detached: true, stdio: 'ignore' });
        child.unref();
        fs.writeFileSync(${JSON.stringify(`${badPidFile}.tmp`)}, String(child.pid));
        fs.renameSync(${JSON.stringify(`${badPidFile}.tmp`)}, ${JSON.stringify(badPidFile)});
        setInterval(() => {}, 20000);
      `;
      const s2 = spawnSessionLeader(process.execPath, ['-e', crashScript], {
        cwd: dir, env: process.env, timings: { killGraceMs: 100 }, scope: scopes.spawnScope(taskId),
      });
      // bound: hang guard while session 2 atomically renames its detached child's pid file into place.
      await vi.waitFor(() => expect(existsSync(badPidFile)).toBe(true), { timeout: HANG_GUARD_MS, interval: 25 });
      const badPid = Number(readFileSync(badPidFile, 'utf8'));
      expect(Number.isInteger(badPid) && badPid > 0).toBe(true);
      started.push(badPid);
      // Assert nested session cgroup is active while Session 2 is running before SIGKILL.
      expect(readFileSync(`/proc/${s2.pid}/cgroup`, 'utf8')).toContain(`/squawk-worker-${taskId}/squawk-session-`);
      expect(readFileSync(`/proc/${badPid}/cgroup`, 'utf8')).toContain(`/squawk-worker-${taskId}/squawk-session-`);
      s2.kill('SIGKILL');
      await once(s2, 'exit');
      // bound: hang guard for session container reap after SIGKILL.
      await vi.waitFor(() => expect(pidExists(badPid)).toBe(false), { timeout: HANG_GUARD_MS, interval: 25 });
      expect(pidExists(daemonPid)).toBe(true);

      // scopes.stop ends the evacuated daemon in the outer plain task container.
      expect(await scopes.stop(taskId, HANG_GUARD_MS)).toEqual({ stopped: true });
      expect(pidExists(daemonPid)).toBe(false);
    } finally {
      await scopes.stop(taskId, HANG_GUARD_MS);
    }
  });

  it('cgroup: prunes absent and unpopulated cgroups across >8 restarts while still enforcing the cap on live cgroups (E4 C2)', () => {
    const taskId = randomUUID();
    const { store, state } = memoryStore();
    const dirs = new Set<string>();
    const populated = new Set<string>();
    let failRmdir: string | undefined;
    const fakeFs: CgroupFs = {
      readFile: path => {
        const dir = path.slice(0, -'/cgroup.events'.length);
        if (!dirs.has(dir)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return populated.has(dir) ? 'populated 1\n' : 'populated 0\n';
      },
      writeFile: () => undefined,
      mkdir: path => { dirs.add(path); },
      rmdir: path => {
        if (path === failRmdir) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        dirs.delete(path);
      },
      isDir: path => dirs.has(path),
      children: () => [],
    };
    let base = '/sys/fs/cgroup/restart-0';
    const scopes = new TaskScopes(store, () => ({ backend: 'cgroup', base }), undefined, fakeFs);

    // 10 distinct controller bases where previous cgroups are absent or unpopulated: prunes cleanly without hitting the cap.
    for (let i = 0; i < SCOPE_CGROUP_CAP + 2; i++) {
      base = `/sys/fs/cgroup/restart-${i}`;
      expect(scopes.spawnScope(taskId).cgroupDir?.()).toBe(`${base}/squawk-worker-${taskId}`);
    }
    expect((state.record as ScopeRecord).cgroups).toEqual([`/sys/fs/cgroup/restart-${SCOPE_CGROUP_CAP + 1}/squawk-worker-${taskId}`]);

    // When removing an unpopulated cgroup fails (EBUSY), keep its path recorded so later stop/prune retries it (CodeRabbit 4793717977).
    const stuck = `/sys/fs/cgroup/restart-${SCOPE_CGROUP_CAP + 1}/squawk-worker-${taskId}`;
    failRmdir = stuck;
    base = `/sys/fs/cgroup/restart-${SCOPE_CGROUP_CAP + 2}`;
    expect(scopes.spawnScope(taskId).cgroupDir?.()).toBe(`${base}/squawk-worker-${taskId}`);
    expect((state.record as ScopeRecord).cgroups).toEqual([stuck, `${base}/squawk-worker-${taskId}`]);
    failRmdir = undefined;

    // When SCOPE_CGROUP_CAP distinct cgroups are all genuinely populated, the next distinct base still throws the cap error.
    state.record = undefined;
    dirs.clear();
    populated.clear();
    for (let i = 0; i < SCOPE_CGROUP_CAP; i++) {
      base = `/sys/fs/cgroup/live-${i}`;
      const dir = scopes.spawnScope(taskId).cgroupDir?.();
      expect(dir).toBeDefined();
      populated.add(dir!);
    }
    base = `/sys/fs/cgroup/live-${SCOPE_CGROUP_CAP}`;
    expect(() => scopes.spawnScope(taskId).cgroupDir?.()).toThrow(`already spans ${SCOPE_CGROUP_CAP} cgroups`);
  });
});
