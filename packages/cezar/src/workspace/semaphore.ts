import { currentHostResources, HOST_STALE_AFTER_MS, onHostResources, type HostResourcesSnapshot } from '../core/host-resources.ts';
import type { QueueReason, WorkspaceResourceStatus } from '@open-mercato/cezar-contract/workspace';
import { LoadPolicy, freshPair, criticalMemory, type HostReason, type Watermarks } from './load-policy.ts';
import { MANAGED_WORKTREE } from '../project-paths.ts';
import type { Home } from '../home/home.ts';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_MONITORING_WAKE_MINUTES, loadWorkspaceConfigSync } from './config.ts';

/**
 * Shared host resource limits and cached workspace settings for every RunManager. Managers own
 * slot accounting; refresh reloads limits and pumps all managers. Per-project ceilings are
 * additional limits.
 */

/** The cached `resources` slice run enforcement consults. */
export interface WorkspaceResourceLimits {
  /** Workspace-wide cap on concurrently *running* agent runs. */
  maxParallel: number;
  loadAware?: boolean;
  cpuWatermarks?: Watermarks;
  memoryWatermarks?: Watermarks;
  /** Durable monitoring sessions that do not consume active-task capacity. */
  maxMonitoringSessions?: number;
  /** Automatic monitoring re-check cadence in minutes. Default ON at
   *  `DEFAULT_MONITORING_WAKE_MINUTES`; explicit `null` means stay parked; absent means
   *  "this loader predates the key" and reads as the default. */
  monitoringWakeIntervalMinutes?: number | null | undefined;
  /** Resume a run stopped by a provider usage limit when that limit resets. Default ON. */
  autoResumeOnUsageLimit?: boolean;
  /** Per-task process-tree memory ceiling in MiB; null = no limit. */
  memoryLimitMb: number | null;
  /**
   * Per-project concurrency ceilings, keyed by realpath-normalized project
   * root (the registry stores normalized `root`). A root absent from the map
   * inherits the workspace `maxParallel`. Optional so older `load` stubs that
   * only return the resource slice keep working — an absent map means "no
   * project has an override", i.e. every project inherits.
   */
  projectLimits?: ReadonlyMap<string, number>;
}

/** Realpath-normalize a root the same way the registry does
 *  (`workspace/projects.ts` `normalizeRoot`), but synchronously — this answers
 *  a manager's hot-path lookup and must not `await`. A path that cannot be
 *  realpath'd degrades to `resolve()`, matching the registry's own fallback. */
function normalizeRootSync(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return resolve(root);
  }
}

/** A cockpit booted from one of Squawk's own task worktrees still belongs to
 *  the registry project that owns `.ai/cezar/worktrees/`. Auto-registration
 *  intentionally suppresses those worktrees, so the owner root is the only
 *  registry key their manager can inherit a project ceiling from. */
function taskWorktreeOwnerRoot(root: string): string | undefined {
  const markerAt = `${root.replaceAll('\\', '/')}/`.search(MANAGED_WORKTREE);
  return markerAt === -1 ? undefined : root.slice(0, markerAt);
}

/**
 * The two kinds of usage-limit hold an account can be under, kept apart because they bind
 * different work (spec 2026-08-03-auto-resume-after-usage-limit):
 *
 *  - `deadline` — a run is parked on a reset instant that has not arrived. The window is known to
 *    be shut, so this blocks EVERYTHING on that account, resumes included.
 *  - `inFlight` — a resume is running right now, re-testing the window. Nothing is proven yet, so
 *    this blocks fresh work but NOT other resumes: a resume blocked by a resume is the deadlock
 *    that stopped a live workspace dead.
 */
export interface AccountHolds {
  deadline: ReadonlySet<string>;
  inFlight: ReadonlySet<string>;
}

export type { QueueReason };
type Admission = {
  mode: 'disabled' | 'count-only' | 'load-aware-normal' | 'load-aware-held';
  reason?: HostReason;
  cpu?: number;
  memory?: number;
};

/** A prepared manager offers its next eligible entry. Claim synchronously, then compare again. */
export type QueueOffer = { wake: boolean; at: number; order: number; claim(): void };
export type PreparedQueue = () => QueueOffer | undefined;

function precedes(a: QueueOffer, b: QueueOffer): boolean {
  if (a.wake !== b.wake) return a.wake;
  return a.at === b.at ? a.order < b.order : a.at < b.at;
}

/** One manager's seam into the shared counter. */
export interface SemaphoreParticipant {
  /** Slots this manager currently holds. The #347 exemption lives in the
   *  participant's own accounting: `waiting` runs are already subtracted. */
  busySlots(): number;
  /** Kick the manager's queue — capacity may have appeared. Awaited by
   *  `release()` so the manager taking a freed slot has registered it before
   *  the next participant evaluates capacity. */
  pump(): void | Promise<void | PreparedQueue>;
  /** Epoch ms of this manager's oldest queued run, or null when its queue is
   *  empty — `release()`'s ordering key, so a freed slot goes to the
   *  workspace's longest-waiting run instead of whichever manager happens to
   *  have registered first. */
  oldestQueuedAt(): number | null;
  /** Epoch ms of the oldest wake of a started run in this manager's queue, or null for none
   *  (hearsay-tools/cezarion#1236). A manager holding a wake is pumped before any manager whose
   *  queue holds only unstarted runs. Optional so a stub participant sorts as before. */
  oldestWakeAt?(): number | null;
  /** Includes new workers even though they have wake priority. */
  hasQueuedStart?(): boolean;
  /**
   * Agent accounts this participant is holding, by KIND (spec
   * 2026-08-03-auto-resume-after-usage-limit, `RunManager.accountHolds`).
   *
   * Workspace-scoped for the same reason the parallel cap is: a limit closes an ACCOUNT, and one
   * account can be driving tasks in several projects at once. Optional so a stub participant —
   * and any caller that predates the hold — keeps working; absent simply holds nothing.
   */
  accountHolds?(): AccountHolds;
}

const DEFAULT_LIMITS: WorkspaceResourceLimits = {
  maxParallel: 2,
  maxMonitoringSessions: 2,
  monitoringWakeIntervalMinutes: DEFAULT_MONITORING_WAKE_MINUTES,
  autoResumeOnUsageLimit: true,
  memoryLimitMb: null,
};

/** Production loader: the `resources` slice of `~/.cezar/config.json`
 *  (schema-defaulted, so a missing/corrupt file yields the zero-config
 *  2 parallel / 2 monitoring / 5-minute wake / no memory cap),
 *  plus the per-project `maxParallel` overrides built into a root→limit map.
 *  The registry `root` is already realpath-normalized (`registerProject`), so
 *  the keys match `normalizeRootSync`'s output at lookup time. */
async function loadResourceLimits(home: Home): Promise<WorkspaceResourceLimits> {
  const recovery: { unavailable?: boolean } = {};
  const { resources, projects } = loadWorkspaceConfigSync(home.workspaceConfig, recovery);
  if (recovery.unavailable) throw new Error('workspace settings unavailable');
  const projectLimits = new Map<string, number>();
  for (const project of projects) {
    if (typeof project.maxParallel === 'number') projectLimits.set(project.root, project.maxParallel);
  }
  return {
    maxParallel: resources.maxParallel,
    loadAware: resources.loadAware,
    cpuWatermarks: resources.cpuWatermarks,
    memoryWatermarks: resources.memoryWatermarks,
    maxMonitoringSessions: resources.maxMonitoringSessions,
    monitoringWakeIntervalMinutes: resources.monitoringWakeIntervalMinutes,
    autoResumeOnUsageLimit: resources.autoResumeOnUsageLimit,
    memoryLimitMb: resources.memoryLimitMb,
    projectLimits,
  };
}

export interface WorkspaceSemaphoreOptions {
  home: Home;
  host?: { now?: () => number; current: typeof currentHostResources; subscribe: typeof onHostResources };
  /** Snapshot source for `refresh()` — tests inject a stub; production keeps
   *  the `~/.cezar/config.json` reader. */
  load?: () => Promise<WorkspaceResourceLimits>;
  /** Starting cache, before any `refresh()` — defaults to the workspace
   *  schema's own defaults (`maxParallel: 2`, no memory limit), so a manager
   *  constructed without boot wiring behaves like a fresh workspace. */
  initial?: Partial<WorkspaceResourceLimits>;
}

export class WorkspaceSemaphore {
  private readonly host: NonNullable<WorkspaceSemaphoreOptions['host']>;
  private unsubscribe: (() => void) | undefined;
  private policy = new LoadPolicy();
  private pacing = false;
  private nextStart: number | undefined;
  private readonly participants = new Set<SemaphoreParticipant>();
  private readonly load: () => Promise<WorkspaceResourceLimits>;
  private limits: WorkspaceResourceLimits;
  /** A `release()` sweep is in flight — see `pendingRelease`. */
  private broadcasting = false;
  private arrival = 0;

  /** Break equal epoch milliseconds in actual enqueue order across every manager. */
  nextArrival(): number { return ++this.arrival; }
  /** A slot freed DURING a sweep. The in-flight sweep may already have pumped
   *  the manager that should get it, so re-run rather than drop the wakeup. */
  private pendingRelease = false;

  constructor(options: WorkspaceSemaphoreOptions) {
    this.host = options.host ?? { current: currentHostResources, subscribe: onHostResources };
    this.load = options.load ?? (() => loadResourceLimits(options.home));
    this.limits = { ...DEFAULT_LIMITS, ...options.initial };
  }

  /** Join the shared counter. Returns the unregister handle — the manager's
   *  `dispose()` must call it so a torn-down project stops counting. */
  register(participant: SemaphoreParticipant): () => void {
    this.participants.add(participant);
    this.syncSampling();
    return () => {
      if (!this.participants.delete(participant)) return;
      this.syncSampling();
      if (this.participants.size) void this.release();
    };
  }

  private syncSampling(): void {
    if (!this.limits.loadAware || !this.participants.size) {
      this.unsubscribe?.();
      this.unsubscribe = undefined;
      this.policy = new LoadPolicy();
      this.stopPacing();
      return;
    }
    if (this.unsubscribe) return;
    this.unsubscribe = this.host.subscribe(snapshot => this.onSample(snapshot));
    this.policy.observe(this.host.current(), this.limits, this.now());
  }

  private now(): number { return this.host.now?.() ?? performance.now(); }

  private onSample(snapshot: HostResourcesSnapshot): void {
    const held = this.policy.reason;
    const wasBlocked = held || this.startDelayed();
    const now = this.now();
    this.policy.observe(snapshot, this.limits, now);
    if (this.policy.reason || !freshPair(snapshot)) this.stopPacing();
    else if (held) this.pacing = this.hasBacklog();
    else if (this.pacing && !this.hasBacklog()) this.stopPacing();
    if (this.nextStart !== undefined && now >= this.nextStart) this.nextStart = undefined;
    if (wasBlocked && !this.policy.reason && !this.startDelayed()) void this.release();
  }

  private hasBacklog(): boolean {
    for (const participant of this.participants) {
      if (participant.hasQueuedStart?.()) return true;
    }
    return false;
  }

  private stopPacing(): void {
    this.pacing = false;
    this.nextStart = undefined;
  }

  // The host sampler wakes the queue at the first observation after the deadline.
  startDelayed(): boolean { return this.nextStart !== undefined; }

  claimStart(): void {
    if (!this.pacing) return;
    if (this.hasBacklog()) this.nextStart = this.now() + 10_000;
    else this.stopPacing();
  }

  loadQueueStatus(): { reason: HostReason; freshForMs: number } | undefined {
    if (!this.limits.loadAware) return;
    const snapshot = this.host.current();
    if (snapshot.ageMs === null || (!freshPair(snapshot) && !criticalMemory(snapshot))) return;
    const reason = this.loadReason(snapshot);
    if (reason) return { reason, freshForMs: HOST_STALE_AFTER_MS - snapshot.ageMs };
  }

  /** Read the sampler cache for UI status. This never starts a sample or changes admission. */
  resourceStatus(): WorkspaceResourceStatus {
    if (!this.limits.loadAware) return { state: 'disabled' };
    const snapshot = this.host.current();
    const pair = freshPair(snapshot);
    if (snapshot.ageMs === null) return { state: 'unavailable' };
    if (!pair) {
      if (!criticalMemory(snapshot) || snapshot.memory.kind !== 'available') return { state: 'unavailable' };
      return { state: 'memory-only', reason: 'host-memory', memoryPct: snapshot.memory.utilization * 100,
        freshForMs: HOST_STALE_AFTER_MS - snapshot.ageMs };
    }
    const readings = { cpuPct: pair.cpu * 100, memoryPct: pair.memory * 100, freshForMs: HOST_STALE_AFTER_MS - snapshot.ageMs };
    const reason = this.loadReason(snapshot);
    return reason ? { state: 'held', reason, ...readings } : { state: 'normal', ...readings };
  }

  private loadReason(snapshot: HostResourcesSnapshot): HostReason | undefined {
    if (this.unsubscribe) return this.policy.reason;
    // Before the first manager registers, show the current reading without retaining it.
    const preview = new LoadPolicy();
    preview.observe(snapshot, this.limits, this.now());
    return preview.reason;
  }

  admission(): Admission {
    if (!this.limits.loadAware) return { mode: 'disabled' };
    const snapshot = this.host.current();
    const pair = freshPair(snapshot);
    if (!pair && !criticalMemory(snapshot)) return { mode: 'count-only' };
    const reason = this.loadReason(snapshot);
    if (!reason) return { mode: 'load-aware-normal', ...pair };
    return { mode: 'load-aware-held', reason, ...pair };
  }

  capacityReason(projectBusy: number, projectMax: number, alreadyCounted = false): QueueReason | undefined {
    return this.countReason(projectBusy, projectMax, alreadyCounted) ?? this.admission().reason;
  }

  countReason(projectBusy: number, projectMax: number, alreadyCounted = false): 'count-cap' | 'project-cap' | undefined {
    const own = alreadyCounted ? 1 : 0;
    if (this.busy() - own >= this.maxParallel()) return 'count-cap';
    if (projectBusy - own >= projectMax) return 'project-cap';
  }

  hasQueuedWake(): boolean {
    for (const participant of this.participants) {
      if (participant.oldestWakeAt?.() != null) return true;
    }
    return false;
  }

  /** Slots held across EVERY registered manager (waiting runs excluded by
   *  each participant — the #347 rule). */
  busy(): number {
    let total = 0;
    for (const participant of this.participants) total += participant.busySlots();
    return total;
  }

  /** Cached workspace-wide parallel cap. */
  maxParallel(): number {
    return this.limits.maxParallel;
  }

  maxMonitoringSessions(): number {
    return this.limits.maxMonitoringSessions ?? 2;
  }

  /** Cadence for automatic monitoring re-checks, or null when the operator chose "park
   *  until resumed". Deliberately NOT `?? DEFAULT`: `null` is a real user choice and
   *  `null ?? 5` would silently override it (#810). Only an ABSENT key — an older `load`
   *  stub, a partial `initial` — falls back to the shipped default. */
  monitoringWakeIntervalMinutes(): number | null {
    const configured = this.limits.monitoringWakeIntervalMinutes;
    return configured === undefined ? DEFAULT_MONITORING_WAKE_MINUTES : configured;
  }

  /** Whether a usage-limit stop schedules its own resume. Absent (an older `load` stub, a config
   *  written before the key existed) reads as ON — the shipped default. */
  autoResumeOnUsageLimit(): boolean {
    return this.limits.autoResumeOnUsageLimit ?? true;
  }

  /** Cached per-task memory ceiling (MiB), or null for no limit. */
  memoryLimitMb(): number | null {
    return this.limits.memoryLimitMb;
  }

  /**
   * Every agent account held across the WHOLE workspace, by kind — the union of what each manager
   * reports (spec 2026-08-03-auto-resume-after-usage-limit). A `pump()` consults this before
   * starting a queued run, so a limit hit in one project also stops the same account being walked
   * into the wall from another.
   *
   * Asked live rather than cached: the underlying answer is derived from run records that change
   * on every schedule, resume and cancel, and a stale snapshot here would either stall a queue
   * whose window has reopened or leak a stampede through one that has not.
   */
  accountHolds(): AccountHolds {
    const deadline = new Set<string>();
    const inFlight = new Set<string>();
    for (const participant of this.participants) {
      const holds = participant.accountHolds?.();
      if (!holds) continue;
      for (const key of holds.deadline) deadline.add(key);
      for (const key of holds.inFlight) inFlight.add(key);
    }
    return { deadline, inFlight };
  }

  /**
   * Pump all managers after capacity is released, prioritizing wakes then oldest queued work.
   * Await pumps sequentially so each claimed slot is counted before the next check. Ineligible
   * queues do not block other managers.
   */
  async release(): Promise<void> {
    if (this.broadcasting) {
      this.pendingRelease = true;
      return;
    }
    this.broadcasting = true;
    try {
      do {
        this.pendingRelease = false;
        const ordered = [...this.participants]
          .map((participant) => ({
            participant,
            // Wakes of started runs go first, oldest first (hearsay-tools/cezarion#1236).
            wake: participant.oldestWakeAt?.() ?? Number.MAX_SAFE_INTEGER,
            // Empty queues sort last — they have nothing to claim the slot with.
            since: participant.oldestQueuedAt() ?? Number.MAX_SAFE_INTEGER,
          }))
          .sort((a, b) => a.wake - b.wake || a.since - b.since);
        const queues = new Map<SemaphoreParticipant, PreparedQueue>();
        for (const { participant } of ordered) {
          if (!this.participants.has(participant)) continue;
          try {
            const queue = await participant.pump();
            if (queue) queues.set(participant, queue);
          } catch (error) {
            console.warn('[hsq] project queue preparation failed', error);
          }
        }
        this.drain(queues);
      } while (this.pendingRelease);
    } finally {
      this.broadcasting = false;
    }
  }

  private drain(queues: ReadonlyMap<SemaphoreParticipant, PreparedQueue>): void {
    // A manager may have been empty when prepared. Rebuild before claiming anything if a
    // wake arrived during a later await, or synchronously as a consequence of a claim.
    while (!this.pendingRelease) {
      let best: QueueOffer | undefined;
      for (const [participant, peek] of queues) {
        if (!this.participants.has(participant)) continue;
        const offer = peek();
        if (!offer) continue;
        if (!best || precedes(offer, best)) best = offer;
      }
      if (!best) {
        if (this.pacing && !this.hasBacklog()) this.stopPacing();
        return;
      }
      best.claim();
    }
  }

  /**
   * The effective per-project concurrency cap for a manager's repo root: the
   * project's own `maxParallel` if set in the registry, else the workspace cap
   * (`maxParallel()`). Answered from the cached snapshot — the class's
   * no-per-tick-file-read invariant is preserved; the only syscall is a
   * `realpathSync` to key the lookup the same way the registry normalizes
   * `root` (once per `pump()`, alongside the existing `getRepoInfo` stat). A
   * root with no registry entry (an ad-hoc run outside the registry) has no
   * override and inherits the workspace cap.
   */
  projectMaxParallel(repoRoot: string): number {
    const normalized = normalizeRootSync(repoRoot);
    const projectLimits = this.limits.projectLimits;
    const direct = projectLimits?.get(normalized);
    const ownerRoot = direct === undefined ? taskWorktreeOwnerRoot(normalized) : undefined;
    const override = direct ?? (ownerRoot === undefined ? undefined : projectLimits?.get(ownerRoot));
    return override ?? this.maxParallel();
  }

  /**
   * The workspace resource-cache hook: re-read the config and pump every
   * registered manager, so a config change takes effect without a restart.
   * Called at boot and by `PUT /api/workspace/config` (step 2.7). A failed
   * read keeps the last good cache — enforcement never degrades to unlimited
   * because the file was momentarily unreadable.
   */
  async refresh(): Promise<void> {
    try {
      this.limits = await this.load();
    } catch {
      return; // Keep the last good settings and queue unchanged.
    }
    this.syncSampling();
    this.policy.evaluate(this.limits);
    // A raised cap is capacity appearing everywhere at once — same sweep.
    await this.release();
  }
}
