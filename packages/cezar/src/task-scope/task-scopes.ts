/** The one place lifecycle code reaches a worker's scope: spawn sites wrap their command through
 * `spawnScope`, Continue after a crash calls `kill`, destroy calls `stop`. The host's backend is
 * picked once per controller and never changes inside it; a backend error fails the operation
 * that met it, never falls back to another mechanism (ADR 0032). */
import { pidExists, type RecordedProcess, type WorkerProcessRecord } from '../core/process-stat.ts';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { cgroupCommand, cgroupPopulated, ensureCgroup, killCgroup, probeCgroups, realCgroupFs, removeCgroup, removeEmptyCgroup, workerCgroupPath, type CgroupFs } from './cgroup.ts';
import { groupEntry, groupsStillStopping, killGroups, liveGroups } from './groups.ts';
import { jobCommand, jobEmpty, probeJobs, realJobHelper, terminateJob, workerJobName, type JobHelper } from './job.ts';
import type { ChildProcess } from 'node:child_process';
import { GUARANTEE, SCOPE_CGROUP_CAP, SCOPE_GROUP_CAP, type ScopeBackend, type ScopeGuarantee, type ScopeRecord } from './scope.ts';
import { type SpawnScope } from '../core/spawn-scope.ts';

export type HostScope = { backend: 'cgroup'; base: string } | { backend: 'job' } | { backend: 'groups'; reason: string };

let host: HostScope | undefined;

/** This controller's backend: `cgroup` where a real probe proves delegation, else `groups`. */
export function hostScope(): HostScope {
  if (host) return host;
  host = detectHost();
  console.info(`[hsq] worker scope: ${host.backend === 'cgroup' ? `cgroup (contained) under ${host.base}`
    : host.backend === 'job' ? 'Windows Job Object (contained)'
    : `process groups (scoped: a detached descendant can outlive destroy) — ${host.reason}`}`);
  return host;
}

function detectHost(): HostScope {
  if (process.platform === 'win32') {
    const probe = probeJobs();
    return 'ok' in probe ? { backend: 'job' } : { backend: 'groups', reason: probe.reason };
  }
  const probe = process.platform === 'linux' ? probeCgroups() : { reason: `${process.platform} has no cgroups` };
  return 'base' in probe ? { backend: 'cgroup', base: probe.base } : { backend: 'groups', reason: probe.reason };
}

/** Tests pin the backend; `undefined` re-probes on next use. */
export function setHostScope(value: HostScope | undefined): void { host = value; }

/** The store operations a scope needs. */
export interface ScopeStore {
  readWorkerScope(id: string): ScopeRecord | 'absent' | 'unknown';
  writeWorkerScope(id: string, record: ScopeRecord): void;
  getRun(id: string): RunRecord | undefined;
  readWorkerExecution(id: string): { generation: string } | undefined | 'unknown';
  readWorkerProcesses(id: string, generation: string): WorkerProcessRecord | 'absent' | 'unknown';
}

export class TaskScopeUnreadable extends Error {
  constructor() { super("the worker's scope record is unreadable; its processes cannot be found"); }
}

const key = (entry: RecordedProcess) => `${entry.pid}:${entry.startToken}`;
const capacityError = (workerId: string) => new Error(`worker ${workerId} already owns ${SCOPE_GROUP_CAP} live process groups`);

export type ScopeStop = { stopped: true } | { stopped: false; error: string };
/** How long a spawn's wrapper may still be opening the job its command prepared: the wrapper waits
 * 30 s for the job (`windows-worker-job.ps1 run`) after PowerShell starts. Until then an empty job
 * may still gain that wrapper, so its keeper stays (CodeRabbit 4794215002). */
export const JOB_JOIN_GRACE_MS = 60_000;
const STOP_POLL_MS = 10;
const KEEPER_EXIT_MS = 5_000;

export class TaskScopes {
  /** This controller's job keepers, by worker: each holds its worker's job open while it runs. */
  private readonly keepers = new Map<string, ChildProcess>();
  /** When each worker's last spawn prepared its job, and the one settlement recheck waiting for its join window. */
  private readonly jobPrepared = new Map<string, number>();
  private readonly releaseRechecks = new Map<string, NodeJS.Timeout>();
  /** Keepers whose stdin this controller closed but which have not exited: their job still exists. */
  private readonly releasing = new Map<string, ChildProcess>();
  constructor(private readonly store: ScopeStore, private readonly hostOf: () => HostScope = hostScope,
    private readonly jobs: JobHelper = realJobHelper, private readonly cgroupFs: CgroupFs = realCgroupFs) {}

  describe(): { backend: ScopeBackend; guarantee: ScopeGuarantee } {
    const { backend } = this.hostOf();
    return { backend, guarantee: GUARANTEE[backend] };
  }

  /** The scope every process of `workerId` starts in. The record names a cgroup before the cgroup
   * exists and before anything enters it, so a crash at any point leaves nothing unrecorded.
   * `teardown` admits the `worktreeTeardown` commands, which run between the removal's intent and
   * its `stop`. */
  spawnScope(workerId: string, { teardown = false }: { teardown?: boolean } = {}): SpawnScope {
    const assertNotDestroying = (): void => {
      if (teardown) return;
      const run = this.store.getRun(workerId);
      if (run?.delegation?.role === 'worker' && run.delegation.destroy) throw new Error('Worker destruction has begun; nothing new starts in its scope');
      if (run?.workspaceRemoval) throw new Error(`Task workspace ${run.workspaceRemoval.mode} has begun; nothing new starts in its scope`);
    };
    const prepareCgroup = (base: string): string => {
      const path = workerCgroupPath(base, workerId);
      this.update(workerId, record => {
        const kept = record.cgroups.filter(existing => {
          if (existing === path) return true;
          try {
            if (cgroupPopulated(existing, this.cgroupFs)) return true;
            return !removeEmptyCgroup(existing, this.cgroupFs);
          } catch {
            return true;
          }
        });
        if (kept.includes(path)) return kept.length === record.cgroups.length ? record : { ...record, cgroups: kept };
        if (kept.length >= SCOPE_CGROUP_CAP) throw new Error(`worker ${workerId} already spans ${SCOPE_CGROUP_CAP} cgroups`);
        return { ...record, cgroups: [...kept, path] };
      });
      return ensureCgroup(base, workerId, this.cgroupFs);
    };
    const prepareJob = (): string => {
      const job = workerJobName(workerId);
      this.update(workerId, record => record.jobs.includes(job) ? record : { ...record, jobs: [job] });
      this.jobPrepared.set(workerId, Date.now());
      clearTimeout(this.releaseRechecks.get(workerId));
      this.releaseRechecks.delete(workerId);
      this.keeper(workerId, job);
      return job;
    };
    return {
      cgroupDir: () => {
        assertNotDestroying();
        const host = this.hostOf();
        return host.backend === 'cgroup' ? prepareCgroup(host.base) : undefined;
      },
      jobName: () => {
        assertNotDestroying();
        const host = this.hostOf();
        return host.backend === 'job' ? prepareJob() : undefined;
      },
      command: (file, args) => {
        assertNotDestroying();
        const host = this.hostOf();
        // Refused before anything runs: a full group record never has to end a started process.
        if (host.backend === 'groups' && liveGroups(this.read(workerId).groups).length >= SCOPE_GROUP_CAP) throw capacityError(workerId);
        if (host.backend === 'job') return jobCommand(prepareJob(), file, args);
        if (host.backend !== 'cgroup') return [file, [...args]];
        return cgroupCommand(prepareCgroup(host.base), file, args);
      },
      started: pid => {
        if (this.hostOf().backend !== 'groups' || process.platform === 'win32') return;
        this.update(workerId, record => {
          const live = liveGroups(record.groups);
          // Never forget a live group to make room: refuse the start instead (the caller ends it).
          if (live.length >= SCOPE_GROUP_CAP) throw capacityError(workerId);
          const entry = groupEntry(pid);
          // Without a start token the group can never be proven ours, so it could never be stopped:
          // refuse it, and the spawn site ends the group now.
          if (entry.startToken === undefined) throw new Error(`process ${pid} exited before its identity could be recorded`);
          return { ...record, groups: [...live, entry] };
        });
      },
    };
  }

  /** Whether no process the worker owns still runs: its cgroups are unpopulated and none of its
   * recorded groups has a member. An unreadable scope or execution record is not empty. */
  empty(workerId: string): boolean {
    return this.holdsNothing(workerId, liveGroups);
  }

  /** After `kill`: whether nothing the worker owned still runs. A cgroup drops a task when it exits,
   * zombie or not; a group counts while its recorded leader runs (see `groupsStillStopping`). */
  stopped(workerId: string): boolean {
    return this.holdsNothing(workerId, groupsStillStopping);
  }

  private holdsNothing(workerId: string, running: (groups: RecordedProcess[]) => RecordedProcess[]): boolean {
    let record: ScopeRecord;
    try { record = this.read(workerId); } catch { return false; }
    const groups = this.groups(workerId, record);
    return groups !== 'unknown' && record.jobs.every(job => jobEmpty(job, this.jobs)) &&
      !record.cgroups.some(path => cgroupPopulated(path, this.cgroupFs)) && !running(groups).length;
  }

  /** Called once a task's execution settles: release this controller's Windows Job Object keeper
   *  when the job holds no process, so finished tasks do not each hold a PowerShell process until
   *  DELETE or cockpit exit. Inside a spawn's join window (a preview may still be starting) it checks
   *  once more when the window ends; the next spawn cancels that check. A job that still holds a
   *  process keeps its keeper (D4 KILL_ON_JOB_CLOSE) until the next settlement, DELETE or exit; the
   *  next spawn recreates a released keeper. Never rejects: an unreadable job keeps the keeper (E4 C1). */
  async releaseKeeperIfIdle(workerId: string, timeoutMs = 5_000): Promise<void> {
    if (!this.keepers.has(workerId)) return;
    const joining = (this.jobPrepared.get(workerId) ?? 0) + JOB_JOIN_GRACE_MS - Date.now();
    if (joining > 0) {
      clearTimeout(this.releaseRechecks.get(workerId));
      const recheck = setTimeout(() => { this.releaseRechecks.delete(workerId); void this.releaseKeeperIfIdle(workerId, timeoutMs); }, joining);
      recheck.unref?.();
      this.releaseRechecks.set(workerId, recheck);
      return;
    }
    try {
      if (!this.read(workerId).jobs.every(job => jobEmpty(job, this.jobs))) return;
    } catch { return; }
    await this.release(workerId, Date.now() + timeoutMs);
  }

  /** SIGKILL everything the worker owns, now, without waiting. */
  kill(workerId: string): void {
    const record = this.read(workerId);
    for (const job of record.jobs) terminateJob(job, 0, this.jobs);
    for (const path of record.cgroups) killCgroup(path);
    const groups = this.groups(workerId, record);
    killGroups(groups === 'unknown' ? record.groups : groups);
  }

  /** End everything the worker owns and remove its cgroups, within `timeoutMs`. What could not be
   * stopped stays recorded, so a retry starts from it. */
  async stop(workerId: string, timeoutMs: number): Promise<ScopeStop> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const round = await this.stopRound(workerId, deadline, timeoutMs);
      // A start admitted before destroy began can register while a round waits: stop it too.
      if (round !== 'late') return round;
      if (Date.now() >= deadline) return { stopped: false, error: `worker processes started while stopping did not stop within ${Math.round(timeoutMs / 1000)}s` };
    }
  }

  /** One kill-and-wait over the record as read now; `late` when the record gained entries meanwhile. */
  private async stopRound(workerId: string, deadline: number, timeoutMs: number): Promise<ScopeStop | 'late'> {
    let record: ScopeRecord;
    try { record = this.read(workerId); } catch (error) { return { stopped: false, error: (error as Error).message }; }
    const listed = this.groups(workerId, record), known = listed === 'unknown' ? record.groups : listed;
    killGroups(known);
    const jobs: string[] = [];
    for (const job of record.jobs) {
      if (terminateJob(job, Math.max(0, deadline - Date.now()), this.jobs)) await this.release(workerId, deadline);
      else jobs.push(job);
    }
    const cgroups: string[] = [];
    for (const path of record.cgroups) if (!await removeCgroup(path, deadline)) cgroups.push(path);
    let groups = groupsStillStopping(known);
    while (groups.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, STOP_POLL_MS));
      groups = groupsStillStopping(groups);
    }
    // Merged into the record as it is now: an entry written while this stop waited is kept, and only
    // what this stop ended leaves it. Groups only the execution record names stay there.
    const removed = new Set(record.cgroups.filter(path => !cgroups.includes(path)));
    const closed = new Set(record.jobs.filter(job => !jobs.includes(job)));
    const ended = new Set(record.groups.filter(group => !groups.some(left => key(left) === key(group))).map(key));
    let late = false;
    if (!removed.size && !closed.size && !ended.size) {
      let current: ScopeRecord;
      try { current = this.read(workerId); } catch (error) { return { stopped: false, error: (error as Error).message }; }
      late = current.cgroups.some(path => !record.cgroups.includes(path)) || current.jobs.some(job => !record.jobs.includes(job)) ||
        current.groups.some(group => !record.groups.some(known => key(known) === key(group)));
    } else {
      this.update(workerId, current => {
        late = current.cgroups.some(path => !record.cgroups.includes(path)) || current.jobs.some(job => !record.jobs.includes(job)) ||
          current.groups.some(group => !record.groups.some(known => key(known) === key(group)));
        return { ...current, cgroups: current.cgroups.filter(path => !removed.has(path)), jobs: current.jobs.filter(job => !closed.has(job)),
          groups: current.groups.filter(group => !ended.has(key(group))) };
      });
    }
    if (late) return 'late';
    if (listed === 'unknown') return { stopped: false, error: "the worker's execution or process record is unreadable; its process groups cannot be found" };
    if (!jobs.length && !cgroups.length && !groups.length) return { stopped: true };
    return { stopped: false, error: `worker processes did not stop within ${Math.round(timeoutMs / 1000)}s: ${
      [...jobs.map(job => `job ${job}`), ...cgroups.map(path => `cgroup ${path}`), ...groups.map(group => `process group ${group.pgid}`)].join(', ')}` };
  }

  /** Starts the keeper that creates and holds the worker's job, unless one of this controller runs.
   * A command's `run` helper waits for the job to appear, so this need not wait for the keeper. A
   * released keeper's job must close first: a command would join it and die with it, and the new
   * keeper cannot create a job that still exists. Spawns are synchronous, so this blocks. */
  private keeper(workerId: string, job: string): void {
    const running = this.keepers.get(workerId);
    if (running && running.exitCode === null && running.signalCode === null) return;
    const closing = this.releasing.get(workerId);
    for (const deadline = Date.now() + KEEPER_EXIT_MS; closing?.pid !== undefined && pidExists(closing.pid);) {
      if (Date.now() >= deadline) throw new Error(`worker ${workerId} job keeper did not exit within ${KEEPER_EXIT_MS / 1000}s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STOP_POLL_MS);
    }
    const keeper = this.jobs.keep(job);
    this.keepers.set(workerId, keeper);
    keeper.once('exit', () => { if (this.keepers.get(workerId) === keeper) this.keepers.delete(workerId); });
  }

  /** Ends this controller's keeper for the worker, and waits (until `deadline`) for it to exit: its
   * job closes with it once no process holds the job. */
  private async release(workerId: string, deadline: number): Promise<void> {
    const keeper = this.keepers.get(workerId);
    this.keepers.delete(workerId);
    if (!keeper) return;
    const exited = new Promise<void>(resolve => {
      if (keeper.exitCode !== null || keeper.signalCode !== null) return resolve();
      this.releasing.set(workerId, keeper);
      keeper.once('exit', () => { if (this.releasing.get(workerId) === keeper) this.releasing.delete(workerId); resolve(); });
    });
    keeper.stdin?.end();
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, Math.max(0, deadline - Date.now())).unref?.())]);
  }

  private read(workerId: string): ScopeRecord {
    const record = this.store.readWorkerScope(workerId);
    if (record === 'unknown') throw new TaskScopeUnreadable();
    return record === 'absent' ? { workerId, cgroups: [], groups: [], jobs: [] } : record;
  }

  /** The record's groups and the current execution's recorded processes, without duplicates. A
   * worker created before scopes has its session groups only in its execution record, so an
   * unreadable execution proof or process record leaves them `unknown`. */
  private groups(workerId: string, record: ScopeRecord): RecordedProcess[] | 'unknown' {
    const proof = this.store.readWorkerExecution(workerId);
    if (proof === 'unknown') return 'unknown';
    const execution = proof ? this.store.readWorkerProcesses(workerId, proof.generation) : 'absent';
    if (execution === 'unknown') return 'unknown';
    const seen = new Set(record.groups.map(key));
    const recorded = execution === 'absent' ? [] : execution.processes;
    return [...record.groups, ...recorded.filter(entry => !seen.has(key(entry)))];
  }

  private update(workerId: string, change: (record: ScopeRecord) => ScopeRecord): void {
    const record = this.read(workerId);
    const next = change(record);
    if (next !== record) this.store.writeWorkerScope(workerId, next);
  }
}
