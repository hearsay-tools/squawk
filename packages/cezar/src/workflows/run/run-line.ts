import { confirmArrival, dispatchPermit, retryMaintenance } from '../../core/maintenance-admission.ts';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';

import { atTaskHead } from './launch-read-resolver.ts';
import type { RunRecord } from '../../runs/store.ts';
import { getRepoInfo } from '../../core/git.ts';
import type { QueueStatus } from '@open-mercato/cezar-contract/workspace';
import type { AccountHolds, PreparedQueue, QueueOffer, QueueReason } from '../../workspace/semaphore.ts';
import { nextLineEntry } from '../line-order.ts';
import { executionBlockedByRootFinish, historyDeletionPending } from './run-guards.ts';
import { type RunModuleContext, type PendingContinuation, type StartRunInput } from './types.ts';
import type { WorkflowDef } from '../types.ts';

import { admissionRefusal } from '../../runs/worker-execution.ts';
import type { RunMemory } from './run-memory.ts';
import { DEFAULT_RUNNER_ID } from '../../core/runner-ids.ts';
import { waitsForUnregisteredRunner } from '../../runs/legacy-run-rows.ts';

export type PendingJob = { workflow: WorkflowDef; input: StartRunInput; startAt?: number | undefined };


/** Shared empty holds for the common "nothing is held" pump — avoids allocating per sweep. */
const NO_HOLDS: AccountHolds = { deadline: new Set(), inFlight: new Set() };

interface RunLineHost {
  activeSize(): number; activeHas(id: string): boolean;
  withExecutionAccount(run: RunRecord): RunRecord;
  maintenance(id: string): boolean; admitted(id: string): boolean | undefined; workerExecutionStopped(id: string): boolean;
  recovering(): boolean | undefined; recoveringRun(run: RunRecord): boolean; reconcileAutoResumes(): void;
  cancel(id: string): boolean;
  beginWorkerExecution(id: string): void;
  admitQueuedWaitWake(id: string): 'none' | 'handled' | 'deferred';
  launchQueuedRun(id: string, job: PendingJob | undefined, continuation: PendingContinuation | undefined): void;
  reviveQueuedRun(run: RunRecord, reason: string): Promise<void>;
}

/** The oldest eligible wake, with account and record reads kept lazy in line order. */
export function oldestEligibleWakeAt(entries: Iterable<string>, reads: {
  wakeJoinedAt(id: string): number | undefined;
  accountHolds(): AccountHolds;
  getRun(id: string): RunRecord | undefined;
  canLeaveLine(id: string, holds: AccountHolds, fallback: string): boolean;
}, configuredDefaultRunner: string | undefined): number | null {
  let oldest: number | null = null;
  let holds: AccountHolds | undefined;
  for (const id of entries) {
    const at = reads.wakeJoinedAt(id);
    if (at === undefined || (oldest !== null && at >= oldest)) continue;
    holds ??= reads.accountHolds();
    // The same blockers `pump()` applies, capacity aside: a wake that cannot leave for any of
    // them must not win the slot for its project's unstarted work. A runnerless record runs on
    // the configured default, which only `pump()` reads (async); until it has, such a wake is
    // not advertised while anything is held.
    const runnerless = holds.deadline.size + holds.inFlight.size > 0 && atTaskHead.runnerless(reads, id);
    if (runnerless && configuredDefaultRunner === undefined) continue;
    if (!reads.canLeaveLine(id, holds, configuredDefaultRunner ?? DEFAULT_RUNNER_ID)) continue;
    oldest = at;
  }
  return oldest;
}

/** Owns the scheduler's line and its in-memory admission state. */
export class RunLine {
  private readonly context: RunModuleContext;
  private readonly host: RunLineHost;
  private readonly memory: RunMemory;
  constructor(memory: RunMemory, context?: RunModuleContext, host?: RunLineHost) {
    this.memory = memory; this.context = context!; this.host = host!;
  }
  /** The configured default runner as `pump()` last read it, so the sync `oldestWakeAt()` resolves
   *  a runnerless record's account the same way (hearsay-tools/cezarion#1236). */
  private configuredDefaultRunner: string | undefined;
  private readonly arrivals = new Map<string, number>();
  private readonly continuationArrival = new Map<string, number>();
  private readonly rootWaiters = new Set<string>();
  /** The scheduler only needs repo presence. Cache the promise (including null) so every sweep
   * doesn't spawn Git (hearsay-tools/cezarion#364); only `rediscoverRepo()` drops a null result.
   * execute() still reads fresh branch/remote metadata for each run. */
  private pumpRepoInfo?: ReturnType<typeof getRepoInfo> | undefined;
  /** The cached probe found no usable repository: the one-task fallback applies. */
  private repoMissing = false;
  // The scheduler indexes below stay in RunLine, not in `RunMemory`: `busySlots` and `pump` order
  // and count them, and `dropActive` releases a run from them through `forget` (ADR 0064).
  // `dispose` keeps `monitoring`, `waitWakeQueuedAt` and `waitWakeAdmitted`: a disposed manager
  // pumps nothing, and a later manager rebuilds them from the records.
  readonly queue: string[] = [];
  readonly pendingJobs = new Map<string, PendingJob>();
  /** Interrupted agent turns recovered after a process restart. Unlike an
   *  explicit user Continue, these are bulk scheduler work and must re-enter
   *  through `pump()` so both workspace and per-project caps are honored. */
  readonly pendingContinuations = new Map<string, PendingContinuation>();
  // Queue + `starting` set (spec 006, janitor's pump() pattern): `starting`
  // covers the window between shifting a run off the queue and the run
  // registering in `active`, so parallel-slot counting is never racy.
  readonly starting = new Set<string>();
  // Runs parked at `waiting` (open session, ball in the user's court). They
  // don't consume a `maxParallel` slot (open-mercato/cezar#347) — an idle claude process costs
  // memory but no tokens, queued work progressing matters more, and the idle
  // timeout already bounds how long a session can sit open. Invariant:
  // `waiting ⊆ active` — always cleared together via dropActive().
  readonly waiting = new Set<string>();
  /** Durable monitoring subset. Only the configured number receives the waiting-slot exemption. */
  readonly monitoring = new Set<string>();
  /** A run whose resolved waits wait for a wake (hearsay-tools/cezarion#1233). Separate from
   *  human waiting: these resumes MUST reacquire scheduler capacity. Keyed by run id. */
  readonly waitWakeQueuedAt = new Map<string, number>();
  readonly waitWakeAdmitted = new Set<string>();
  /** The watchdog ignores the usage hold for one pump sweep. */
  private forceNextPump = false;
  /** Forced starts keep bypassing the spawn-time gate until dropActive: `RunMemory`'s
   *  `forceStarted`. */

  /** A monitoring-pool member's wake waiting in the line: it already holds its slot, so it needs
   *  no regular one to leave (hearsay-tools/cezarion#1236). */
  private poolWakeQueued(runId: string): boolean {
    return this.inPool(runId) && this.hasWake(runId) && this.host.activeHas(runId);
  }

  /**
   * Slots this manager holds against the workspace-wide cap. `waiting` runs
   * don't hold a slot (#347): an idle claude process costs memory but no
   * tokens, queued work progressing matters more, and the idle timeout already
   * bounds how long a session can sit open. Because the exemption lives HERE —
   * in the count, not in any acquire path — a message into a `waiting` run
   * (sendMessage) resumes it immediately even when that momentarily exceeds
   * `maxParallel`, including when other projects saturate the cap.
   */
  busySlots(): number {
    // A CI or timer park keeps its slot (hearsay-tools/cezarion#1233): up to
    // `maxMonitoringSessions` of them hold a monitoring slot instead of a regular one, and the
    // rest keep their regular slot. Every other park holds none: a park whose top wait is human
    // or workers (hearsay-tools/cezarion#1235) is in `waiting` and outside the pool.
    const parkedWithoutSlot = [...this.parked()].filter(id => !this.inPool(id)).length;
    const pool = Math.min(this.poolSize(), this.context.semaphore.maxMonitoringSessions());
    return this.host.activeSize() + this.startingCount() - parkedWithoutSlot - pool;
  }

  /** Epoch ms of this manager's oldest queued run (the semaphore's fairness
   *  key when a freed slot is broadcast), or null when nothing is queued.
   *  `queue` is FIFO — `startRun` pushes and `recover()` re-queues by
   *  `createdAt` — so the head is the oldest. */
  oldestQueuedAt(): number | null {
    const head = this.entries()[0];
    if (!head) return null;
    const wakeQueuedAt = this.wakeJoinedAt(head);
    if (wakeQueuedAt !== undefined) return wakeQueuedAt;
    const createdAt = this.context.store.getRun(head)?.createdAt;
    const ms = createdAt ? Date.parse(createdAt) : Number.NaN;
    return Number.isNaN(ms) ? null : ms;
  }

  /** When a queued entry joined the line as a wake of a run already in progress, or undefined for
   *  a run that has not started (hearsay-tools/cezarion#1236, `nextLineEntry`). */
  private wakeJoinedAt(runId: string): number | undefined {
    const wake = this.wakeAt(runId) ?? this.continuation(runId)?.lineJoinedAt;
    if (wake !== undefined || !this.hasJob(runId)) return wake;
    // An owned worker is its family's work in progress, not a new task: it joins the wakes at its
    // creation, so its parent's later wake (a worker wait that timed out, say) does not take the
    // slot before the worker it waits on has run.
    const run = this.context.store.getRun(runId);
    if (run?.delegation?.role !== 'worker') return undefined;
    const created = Date.parse(run.createdAt);
    return Number.isFinite(created) ? created : undefined;
  }

  /** The oldest wake in this manager's line that an account hold does not keep there, or null:
   *  the semaphore gives a freed slot to the project holding the oldest such wake before any
   *  project's unstarted runs. A held wake is left out, or its project would take the slot and
   *  start a new task ahead of another project's started run (hearsay-tools/cezarion#1236). */
  oldestWakeAt(): number | null {
    return oldestEligibleWakeAt(this.entries(), {
      wakeJoinedAt: id => this.wakeJoinedAt(id),
      accountHolds: () => this.context.semaphore.accountHolds(),
      getRun: id => this.context.store.getRun(id),
      canLeaveLine: (id, holds, fallback) => this.canLeaveLine(id, holds, fallback),
    }, this.configuredDefaultRunner);
  }

  /** Can this queued entry leave the line now, capacity aside? No worktree cleanup, no
   *  autosave cleanup, no pending root finish, no account hold, and not already admitted
   *  elsewhere. `pump()` and `oldestWakeAt()` share it, so the workspace order and the project
   *  order agree (hearsay-tools/cezarion#1236). */
  private canLeaveLine(id: string, holds: AccountHolds, fallbackRunner: string): boolean {
    if (this.host.maintenance(id)) return false;
    const queued = this.context.store.getRun(id);
    if (!queued || historyDeletionPending(this.context.store, id)) return true;
    if (this.host.admitted(id) && !this.host.activeHas(id)) return false;
    if (executionBlockedByRootFinish(this.context.store, queued)) return false;
    return !atTaskHead.heldFor(this.host.withExecutionAccount(queued), holds, fallbackRunner, this.context);
  }

  /**
   * A slot this manager held just came free. Pump the whole WORKSPACE, not
   * just this manager: `maxParallel` is counted across every project, so the
   * run that should take the slot is the workspace's oldest queued one — which
   * usually sits in another project's queue. Pumping only `this` is what left
   * a queued run in project B stuck at `queued` while project A's runs came
   * and went. `release()` pumps this manager too, so it replaces the local
   * `pump()` at every slot-freeing transition.
   */
  releaseSlot(): void {
    void this.context.semaphore.release();
  }

  /** Local arrivals also compete with the other managers; never drain one project first. */
  async pump(): Promise<void> {
    return this.context.work.track('pump', this.context.disposed() ? Promise.resolve() : this.context.semaphore.release());
  }

  private projectLimit(): number {
    const cap = this.context.semaphore.projectMaxParallel(this.context.repoRoot);
    return this.repoMissing ? Math.min(1, cap) : cap;
  }

  capacityReason(alreadyCounted = false): QueueReason | undefined {
    return this.context.semaphore.capacityReason(this.busySlots(), this.projectLimit(), alreadyCounted);
  }

  startBlocked(run: RunRecord, runner: string): boolean {
    return !!this.capacityReason(true) || (!this.isForced(run.id) &&
      atTaskHead.heldAccount(run, runner, () => this.context.semaphore.accountHolds(), this.context));
  }

  deferContinuation(run: RunRecord, runner: string): boolean {
    const semaphore = this.context.semaphore;
    return semaphore.admission().mode !== 'disabled' || !!this.capacityReason() || semaphore.hasQueuedWake() ||
      atTaskHead.heldAccount(run, runner, () => semaphore.accountHolds(), this.context);
  }

  queueStatus(id: string): QueueStatus {
    if (this.rootWaiters.has(id)) return { reason: 'root-lease' };
    if (!this.hasQueued(id)) return { reason: null };
    const run = this.context.store.getRun(id);
    if (!run) return { reason: null };
    const holds = this.context.semaphore.accountHolds();
    if (atTaskHead.heldFor(this.host.withExecutionAccount(run), holds, this.configuredDefaultRunner ?? DEFAULT_RUNNER_ID, this.context)) return { reason: 'account-hold' };
    const semaphore = this.context.semaphore;
    const count = this.poolWakeQueued(id) ? undefined : semaphore.countReason(this.busySlots(), this.projectLimit());
    if (count) return { reason: count };
    return semaphore.loadQueueStatus() ?? { reason: null };
  }

  parkRoot(id: string): void { this.rootWaiters.add(id); this.park(id); }
  unparkRoot(id: string): void { this.rootWaiters.delete(id); this.unpark(id); }

  prepare(): Promise<PreparedQueue | undefined> {
    return this.context.work.track('pump', this.prepareWork());
  }

  private async prepareWork(): Promise<PreparedQueue | undefined> {
    if (this.context.disposed() || this.host.recovering()) return;
    this.host.reconcileAutoResumes();
    const repo = await (this.pumpRepoInfo ??= getRepoInfo(this.context.repoRoot).catch(error => {
      this.pumpRepoInfo = undefined;
      throw error;
    }));
    this.repoMissing = repo === null;
    if (this.context.disposed() || !this.entries().length) return;
    const forced = this.forceNextPump;
    const holds = this.context.semaphore.accountHolds();
    if (!forced && (holds.deadline.size || holds.inFlight.size)) {
      this.configuredDefaultRunner = atTaskHead.defaultRunner(await atTaskHead.config(this.context.repoRoot, this.context.home));
    }
    let deferred = false;
    return () => {
      if (deferred || this.context.disposed() || this.host.recovering() || !this.entries().length) return;
      if (forced) this.takeForced();
      return this.offer(forced, () => { deferred = true; });
    };
  }

  // Workers have wake priority but still need their first start.
  private newStart(id: string): boolean {
    return this.hasJob(id) && this.wakeAt(id) === undefined && !this.hasContinuation(id);
  }

  hasQueuedStart(): boolean { return this.queue.some(id => this.newStart(id)); }

  private offer(forced: boolean, defer: () => void): QueueOffer | undefined {
    const semaphore = this.context.semaphore;
    const capacity = !this.capacityReason();
    if (!capacity && !this.poolSize()) return;
    const holds = forced ? NO_HOLDS : semaphore.accountHolds();
    const next = nextLineEntry(this.entries(), id => this.wakeJoinedAt(id), id =>
      (!semaphore.startDelayed() || !this.newStart(id)) &&
      (capacity || (this.poolWakeQueued(id) && !semaphore.admission().reason)) &&
      this.canLeaveLine(id, holds, this.configuredDefaultRunner ?? DEFAULT_RUNNER_ID));
    if (next < 0) return;
    const candidate = this.queue[next]!;
    const wake = this.wakeJoinedAt(candidate);
    const at = wake ?? Date.parse(this.context.store.getRun(candidate)?.createdAt ?? '');
    return {
      wake: wake !== undefined,
      order: this.arrivals.get(candidate)!,
      at: Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER,
      claim: () => {
        if (this.host.workerExecutionStopped(candidate)) { if (!this.host.cancel(candidate)) defer(); return; }
        const permit = this.claimAdmission(candidate);
        if (!permit) { defer(); this.waitForMaintenance(); return; }
        try {
          if (!this.checkpointQueuedWorker(candidate, next)) return;
          const runId = this.queue.splice(next, 1)[0];
          if (!runId) return;
          const result = this.host.admitQueuedWaitWake(runId);
          if (result === 'deferred') defer();
          if (result === 'handled') this.arrivals.delete(runId);
          if (result === 'none') this.launchQueuedRun(runId, forced);
        } finally {
          try { permit.release(); }
          catch { console.warn('[hsq] Cannot release task admission. Maintenance remains blocked.'); }
        }
      },
    };
  }

  /**
   * Probe Git again when queued work waits only behind the one-task fallback, so a project opened
   * before its first commit gets normal scheduling without a restart (hearsay-tools/cezarion#2257).
   * Every other case spawns no Git: a found repository stays cached, as hearsay-tools/cezarion#364 needs.
   */
  rediscoverRepo(): void {
    if (this.context.disposed() || !this.repoMissing || this.entries().length === 0) return;
    const busy = this.busySlots();
    if (busy < 1 || busy >= this.context.semaphore.projectMaxParallel(this.context.repoRoot)) return;
    if (this.context.semaphore.busy() >= this.context.semaphore.maxParallel()) return;
    this.pumpRepoInfo = undefined;
    this.repoMissing = false;
    void this.pump();
  }

  /** Checkpoint before dequeue, while worker cancellation can still find the queued entry. */
  private checkpointQueuedWorker(candidate: string, next: number): boolean {
    if (!this.host.activeHas(candidate) && (this.hasJob(candidate) || this.hasContinuation(candidate))) {
      try { this.host.beginWorkerExecution(candidate); }
      catch (error) {
        this.takeAt(next); this.takePending(candidate);
        const fallback = this.context.store.getRun(candidate)?.delegation?.role === 'worker'
          ? 'worker execution checkpoint unavailable'
          : 'task execution checkpoint unavailable';
        this.context.store.move(candidate, 'fail-start', { error: admissionRefusal(error, fallback).error });
        return false;
      }
    }
    return true;
  }

  private launchQueuedRun(runId: string, forced: boolean): void {
    if (this.newStart(runId)) this.context.semaphore.claimStart();
    if (this.removeWake(runId, false)) this.admitWake(runId);
    // A forced sweep has to reach the spawn: the gate inside `execute` asks the same
    // question and would send this run straight back to the queue.
    if (forced) this.markForced(runId);
    const { job, continuation } = this.takePending(runId);
    if (!job && !continuation) return;
    if (continuation) this.continuationArrival.set(runId, continuation.lineJoinedAt);
    this.markStarting(runId);
    this.host.launchQueuedRun(runId, job, continuation);
  }

  /**
   * Repair queued records missing executable state. Rescue an idle queue only when no running work
   * or future appointment explains it; start through ordinary caps. Public for direct tests.
   */
  async rescueStalledQueue(now = Date.now()): Promise<void> {
    return this.context.work.track('rescueStalledQueue', this.rescueStalledQueueWork(now));
  }

  /** A run that says `queued` while the engine holds no job, continuation, queue entry or start for
   *  it. A run on a runner this process did not register waits, untouched, for one that does. */
  private lostQueuedRun(run: RunRecord): boolean {
    if (run.status !== 'queued' || this.host.recoveringRun(run) || waitsForUnregisteredRunner(run)) return false;
    if (this.host.activeHas(run.id) || this.hasStarting(run.id)) return false;
    return !this.hasJob(run.id) && !this.hasContinuation(run.id) && !this.hasQueued(run.id);
  }

  private async rescueStalledQueueWork(now = Date.now()): Promise<void> {
    if (this.context.disposed()) return;
    // First, the worst shape: a record that says `queued` while the engine holds no job, no
    // continuation and no queue entry for it. `pump()` cannot see such a run — it iterates the
    // queue, and this one is not in it — so nothing will ever start it. Re-adopt it through the
    // same path boot recovery uses.
    for (const run of this.context.store.queries.listRuns()) {
      if (!this.lostQueuedRun(run)) continue;
      console.warn(`[hsq] queue watchdog: re-adopting queued run ${run.id} the engine had lost`);
      await this.host.reviveQueuedRun(run, 'queue watchdog');
    }
    if (this.entries().length === 0) return;
    if (this.busySlots() > 0 || this.startingCount() > 0) return;
    if (this.context.semaphore.busy() > 0) return;
    // A future deadline is a real reason to sit still: that timer will fire and pump.
    for (const run of this.context.store.queries.listRuns()) {
      if (!isUsageLimitHold(run)) continue;
      const deadline = Date.parse(run.autoResumeAt);
      if (Number.isFinite(deadline) && deadline > now) return;
    }
    if (this.context.semaphore.accountHolds().inFlight.size === 0) {
      // Not the hold, then — some other wakeup went missing. An ordinary pump is the whole fix,
      // and it is idempotent, so this stays quiet.
      void this.pump();
      return;
    }
    console.warn(
      `[hsq] queue watchdog: work is queued, nothing is running, and the usage-limit hold has no`
      + ' deadline behind it — starting the next task anyway',
    );
    this.forceNext();
    void this.pump();
  }

  entries(): readonly string[] { return this.queue; }
  indexOf(id: string): number { return this.queue.indexOf(id); }
  hasQueued(id: string): boolean { return this.queue.includes(id); }
  hasStarting(id: string): boolean { return this.starting.has(id); }
  startingCount(): number { return this.starting.size; }
  parked(): ReadonlySet<string> { return this.waiting; }
  isParked(id: string): boolean { return this.waiting.has(id); }
  inPool(id: string): boolean { return this.monitoring.has(id); }
  poolSize(): number { return this.monitoring.size; }
  wakeAt(id: string): number | undefined { return this.waitWakeQueuedAt.get(id); }
  hasWake(id: string): boolean { return this.waitWakeQueuedAt.has(id); }
  isAdmitted(id: string): boolean { return this.waitWakeAdmitted.has(id); }
  admissions(): ReadonlySet<string> { return this.waitWakeAdmitted; }
  hasJob(id: string): boolean { return this.pendingJobs.has(id); }
  job(id: string): PendingJob | undefined { return this.pendingJobs.get(id); }
  hasContinuation(id: string): boolean { return this.pendingContinuations.has(id); }
  continuation(id: string): PendingContinuation | undefined { return this.pendingContinuations.get(id); }

  /** Put durable boot-recovery entries ahead of arrivals accepted while storage was unavailable. */
  reorderRecoveredQueue(ids: readonly string[]): void {
    const rank = new Map(ids.map((id, index) => [id, index]));
    // Restoration can yield. Stable sort keeps arrivals after the snapshot in their
    // own relative order, behind the earlier entries that restoration just queued.
    const recovered = [...this.queue].sort((a, b) => (rank.get(a) ?? ids.length) - (rank.get(b) ?? ids.length));
    if (recovered.every((id, index) => id === this.queue[index])) return;
    // Reuse this manager's existing workspace arrival slots. Reallocating them would let one
    // project's recovery move its entries around another project's queued work.
    const slots = this.queue.map(id => this.arrivals.get(id)!).sort((a, b) => a - b);
    recovered.forEach((id, index) => {
      this.arrivals.set(id, slots[index]!);
      this.queue[index] = id;
    });
  }

  /** A failed late check returns the original entry, not a fresh arrival. */
  private append(id: string): void {
    const order = this.arrivals.get(id);
    if (order === undefined) {
      this.arrivals.set(id, this.context?.semaphore.nextArrival() ?? 0);
      this.queue.push(id);
      return;
    }
    const later = this.queue.findIndex(other => this.arrivals.get(other)! > order);
    this.queue.splice(later < 0 ? this.queue.length : later, 0, id);
  }
  enqueueJob(id: string, job: PendingJob): void { this.pendingJobs.set(id, job); this.append(id); }
  enqueueContinuation(id: string, continuation: PendingContinuation, onlyIfAbsent = false): void {
    const original = this.continuationArrival.get(id);
    if (original !== undefined) continuation.lineJoinedAt = original;
    this.pendingContinuations.set(id, continuation);
    if (!onlyIfAbsent || !this.queue.includes(id)) this.append(id);
  }
  enqueueWake(id: string, at: number, onlyIfAbsent = true): void {
    if (onlyIfAbsent && !this.hasQueued(id)) this.arrivals.delete(id);
    this.waitWakeQueuedAt.set(id, at);
    if (!onlyIfAbsent || !this.queue.includes(id)) this.append(id);
  }
  markWake(id: string, at: number): void { this.waitWakeQueuedAt.set(id, at); }
  removeWake(id: string, removeEntry = true): boolean {
    const removed = this.waitWakeQueuedAt.delete(id);
    if (removed && removeEntry) { const index = this.queue.indexOf(id); if (index >= 0) this.takeAt(index); }
    return removed;
  }
  takeAt(index: number): string | undefined {
    const id = this.queue.splice(index, 1)[0];
    if (id) this.arrivals.delete(id);
    return id;
  }
  takePending(id: string): { job: PendingJob | undefined; continuation: PendingContinuation | undefined } {
    const job = this.pendingJobs.get(id); const continuation = this.pendingContinuations.get(id);
    this.pendingJobs.delete(id); this.pendingContinuations.delete(id);
    return { job, continuation };
  }
  markStarting(id: string): void { this.starting.add(id); }
  unmarkStarting(id: string): void {
    this.starting.delete(id);
    if (!this.host.activeHas(id) && !this.hasQueued(id)) this.arrivals.delete(id);
  }
  park(id: string): void { this.waiting.add(id); }
  unpark(id: string): void { this.waiting.delete(id); }
  joinPool(id: string): void { this.monitoring.add(id); }
  leavePool(id: string): boolean { return this.monitoring.delete(id); }
  admitWake(id: string): void { this.waitWakeAdmitted.add(id); }
  retireAdmission(id: string): boolean { return this.waitWakeAdmitted.delete(id); }
  forceNext(): void { this.forceNextPump = true; }
  takeForced(): boolean { const forced = this.forceNextPump; this.forceNextPump = false; return forced; }
  markForced(id: string): void { this.memory.write(id, 'forceStarted', true); }
  isForced(id: string): boolean { return this.memory.read(id, 'forceStarted') === true; }
  forget(id: string): void {
    if (!this.hasQueued(id)) this.arrivals.delete(id);
    this.continuationArrival.delete(id);
    this.waiting.delete(id); this.monitoring.delete(id); this.waitWakeAdmitted.delete(id); this.removeWake(id);
  }
  private claimAdmission(candidate: string) {
    try {
      confirmArrival(this.context.store, candidate);
      return dispatchPermit(this.context);
    } catch { return undefined; }
  }

  private retry?: (() => void) | undefined;

  // Only blocked lines poll. Reopening may happen in another process; the ordinary pump
  // rechecks cancellation, caps, ordering and the worker claim on every retry.
  private waitForMaintenance(): void {
    this.retry ??= retryMaintenance(() => {
      this.retry = undefined;
      void this.pump();
    });
  }

  dispose(): void {
    this.retry?.();
    this.arrivals.clear();
    this.continuationArrival.clear();
    this.rootWaiters.clear(); this.waiting.clear(); this.starting.clear(); this.queue.length = 0;
    this.pendingJobs.clear(); this.pendingContinuations.clear();
  }
}
