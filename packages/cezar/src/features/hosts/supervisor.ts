/**
 * Per-host connection supervisor and server-wide manager (spec § Architecture 2 & § 6,
 * hearsay-tools/squawk#4539).
 *
 * - Zero config: when `<config>/hosts.json` is absent or empty, zero supervisors, zero timers,
 *   and zero SSH processes are created.
 * - Single operation slot per host: serializes automatic `ensure`, connected pause-status polls,
 *   and explicit `stop`/`start`/`update` calls on the main server.
 * - Backoff: 2 s initial, 2x exponential, 60 s cap, +-25% jitter (min 500 ms), reset after 30 s
 *   stable connection.
 * - Paused host: slow check every 300 s and on demand (at most once per 30 s per host); runs
 *   `ensure` and therefore cannot start a server while the pause record exists.
 * - Operator-action states (`needs-node`, `version-mismatch`, `not-hosted`, `identity-changed`,
 *   `several-servers`, `cannot-persist`): retry every 300 s and on demand (at most once per 30 s
 *   per host).
 * - Connected host (open point 6a): polls `hsq host-server status` every 30 s (10 s SSH deadline
 *   -> max 40 s detection bound when the machine answers) so a remote `hsq host stop` pauses the
 *   host even when the SSH tunnel stays open, and a stopped remote server triggers reconnect.
 * - Decision 10: on a normal stop of the main server, local tunnel children end with it; it never
 *   stops a remote Squawk server.
 */
import { randomUUID } from 'node:crypto';
import {
  HOST_NOT_CONNECTED_REASON,
  type HostEntry,
  type HostServerStatusResult,
  type HostState,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { Home } from '../../home/home.ts';
import { readInstallMarker } from '../../home/install-marker.ts';
import type { ServerPluginContext } from '../../core/server-hook-registry.ts';
import {
  bootstrapHost,
  checkRemoteHostStatus,
  formatIdentityChangedReason,
  type BootstrapHostResult,
  type HostBootstrapDeps,
  type RemoteHostProbe,
} from './bootstrap.ts';
import { getHostById, readHostsRegistry } from './registry.ts';
import type { HostTunnel } from './tunnel.ts';

export const SUPERVISOR_INITIAL_BACKOFF_MS = 2_000;
export const SUPERVISOR_MAX_BACKOFF_MS = 60_000;
export const SUPERVISOR_MIN_BACKOFF_MS = 500;
export const SUPERVISOR_BACKOFF_JITTER_RATIO = 0.25;
export const SUPERVISOR_STABLE_RESET_MS = 30_000;
export const SUPERVISOR_PAUSED_CHECK_INTERVAL_MS = 300_000;
export const SUPERVISOR_OPERATOR_ACTION_RETRY_MS = 300_000;
export const SUPERVISOR_ON_DEMAND_COOLDOWN_MS = 30_000;
export const SUPERVISOR_UNREACHABLE_ON_DEMAND_COOLDOWN_MS = 10_000;
export const SUPERVISOR_CONNECTED_PAUSE_CHECK_INTERVAL_MS = 30_000;

const OPERATOR_ACTION_STATES: ReadonlySet<HostState> = new Set([
  'needs-node',
  'version-mismatch',
  'not-hosted',
  'identity-changed',
  'several-servers',
  'cannot-persist',
]);

export interface HostRuntimeSnapshot {
  readonly hostId: string;
  readonly state: HostState;
  /** The last stable state before a retry; present only while connecting after a failed try. */
  readonly previousState?: HostState | undefined;
  readonly reason?: string | undefined;
  readonly connectionId?: string;
  readonly localPort?: number | undefined;
  readonly remotePort?: number | undefined;
  readonly ownership?: 'managed' | 'unmanaged' | undefined;
  readonly managedByStarter?: boolean | undefined;
  readonly remoteVersion?: string | undefined;
  readonly remoteInstallId?: string | undefined;
  readonly updatedAt: string;
}

export interface HostStateChangeEvent {
  readonly hostId: string;
  readonly previousState: HostState | undefined;
  readonly state: HostState;
  readonly reason?: string | undefined;
  readonly localPort?: number | undefined;
  readonly updatedAt: string;
}

export type HostStateChangeListener = (event: HostStateChangeEvent) => void;

export interface HostSupervisorOptions {
  bootstrapDeps?: HostBootstrapDeps | undefined;
  initialBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  minBackoffMs?: number | undefined;
  jitterRatio?: number | undefined;
  stableResetMs?: number | undefined;
  pausedCheckIntervalMs?: number | undefined;
  operatorActionRetryMs?: number | undefined;
  onDemandCooldownMs?: number | undefined;
  unreachableOnDemandCooldownMs?: number | undefined;
  connectedPauseCheckIntervalMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  random?: (() => number) | undefined;
  onStateChange?: HostStateChangeListener | undefined;
  onStale?: (() => void) | undefined;
}

export interface BackoffOptions {
  initialMs?: number | undefined;
  maxMs?: number | undefined;
  minMs?: number | undefined;
  jitterRatio?: number | undefined;
  random?: (() => number) | undefined;
}

/** Unjittered exponential backoff base for `attempt` (`0` -> initial, capped at `maxMs`). */
export function computeBackoffBaseMs(attempt: number, options: Pick<BackoffOptions, 'initialMs' | 'maxMs'> = {}): number {
  const initialMs = options.initialMs ?? SUPERVISOR_INITIAL_BACKOFF_MS;
  const maxMs = options.maxMs ?? SUPERVISOR_MAX_BACKOFF_MS;
  const exponent = Math.max(0, Math.min(20, Math.floor(attempt)));
  return Math.min(maxMs, initialMs * (2 ** exponent));
}

/** Jittered capped exponential backoff (`+-25%`, clamped to `[minMs, maxMs]`). */
export function computeJitteredBackoffMs(attempt: number, options: BackoffOptions = {}): number {
  const maxMs = options.maxMs ?? SUPERVISOR_MAX_BACKOFF_MS;
  const minMs = Math.min(maxMs, options.minMs ?? SUPERVISOR_MIN_BACKOFF_MS);
  const jitterRatio = options.jitterRatio ?? SUPERVISOR_BACKOFF_JITTER_RATIO;
  const random = options.random ?? Math.random;
  const base = computeBackoffBaseMs(attempt, options);
  const factor = 1 + (random() * 2 - 1) * jitterRatio;
  return Math.round(Math.min(maxMs, Math.max(minMs, base * factor)));
}

/** Stable identity fingerprint for a saved host entry (changes when alias, port, or add timestamp changes). */
export function hostEntryFingerprint(entry: HostEntry): string {
  return `${entry.sshAlias}\0${entry.port ?? ''}\0${entry.addedAt}`;
}

interface ResolvedSupervisorOptions {
  readonly bootstrapDeps?: HostBootstrapDeps | undefined;
  readonly onStateChange?: HostStateChangeListener | undefined;
  readonly onStale?: (() => void) | undefined;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly minBackoffMs: number;
  readonly jitterRatio: number;
  readonly stableResetMs: number;
  readonly pausedCheckIntervalMs: number;
  readonly operatorActionRetryMs: number;
  readonly onDemandCooldownMs: number;
  readonly unreachableOnDemandCooldownMs: number;
  readonly connectedPauseCheckIntervalMs: number;
  readonly nowMs: () => number;
  readonly random: () => number;
}

/**
 * Supervises one saved remote host: owns its tunnel child, single operation slot, backoff
 * schedule, rate-limited on-demand checks (paused and operator-action states), and connected
 * status polling.
 */
export class HostSupervisor {
  readonly hostId: string;
  private readonly home: Home;
  private readonly opts: ResolvedSupervisorOptions;
  private readonly trackedAlias: string | undefined;
  private readonly trackedPort: number | undefined;

  private snapshot: HostRuntimeSnapshot;
  private tunnel: HostTunnel | undefined;
  private lastProbe: RemoteHostProbe | undefined;
  private started = false;
  private disposed = false;
  private backoffAttempt = 0;
  private lastRateLimitedCheckAtMs: number | undefined;
  private lastUnreachableOnDemandAtMs: number | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private connectedPauseTimer: ReturnType<typeof setTimeout> | undefined;
  private activeAbort: AbortController | undefined;
  private inFlightEnsure: Promise<HostRuntimeSnapshot> | undefined;
  private opChain: Promise<void> = Promise.resolve();
  private tunnelGeneration = 0;

  constructor(home: Home, hostId: string, options: HostSupervisorOptions = {}, initialEntry?: HostEntry) {
    this.home = home;
    this.hostId = hostId;
    const entry = initialEntry ?? getHostById(home, hostId).host;
    this.trackedAlias = entry?.sshAlias;
    this.trackedPort = entry?.port;
    this.opts = {
      bootstrapDeps: options.bootstrapDeps,
      onStateChange: options.onStateChange,
      onStale: options.onStale,
      initialBackoffMs: options.initialBackoffMs ?? SUPERVISOR_INITIAL_BACKOFF_MS,
      maxBackoffMs: options.maxBackoffMs ?? SUPERVISOR_MAX_BACKOFF_MS,
      minBackoffMs: options.minBackoffMs ?? SUPERVISOR_MIN_BACKOFF_MS,
      jitterRatio: options.jitterRatio ?? SUPERVISOR_BACKOFF_JITTER_RATIO,
      stableResetMs: options.stableResetMs ?? SUPERVISOR_STABLE_RESET_MS,
      pausedCheckIntervalMs: options.pausedCheckIntervalMs ?? SUPERVISOR_PAUSED_CHECK_INTERVAL_MS,
      operatorActionRetryMs: options.operatorActionRetryMs ?? SUPERVISOR_OPERATOR_ACTION_RETRY_MS,
      onDemandCooldownMs: options.onDemandCooldownMs ?? SUPERVISOR_ON_DEMAND_COOLDOWN_MS,
      unreachableOnDemandCooldownMs: options.unreachableOnDemandCooldownMs ?? SUPERVISOR_UNREACHABLE_ON_DEMAND_COOLDOWN_MS,
      connectedPauseCheckIntervalMs: options.connectedPauseCheckIntervalMs ?? SUPERVISOR_CONNECTED_PAUSE_CHECK_INTERVAL_MS,
      nowMs: options.nowMs ?? Date.now,
      random: options.random ?? Math.random,
    };
    this.snapshot = {
      hostId,
      state: 'unreachable',
      reason: HOST_NOT_CONNECTED_REASON,
      updatedAt: new Date(this.opts.nowMs()).toISOString(),
    };
  }

  getSnapshot(): HostRuntimeSnapshot {
    return this.snapshot;
  }

  /** Current loopback tunnel port when connected with a live tunnel, else `undefined`. */
  getTunnelPort(): number | undefined {
    if (this.disposed || this.snapshot.state !== 'connected' || this.tunnel === undefined) {
      return undefined;
    }
    return this.tunnel.localPort;
  }

  start(prefetchedEntry?: HostEntry): void {
    if (this.disposed || this.started) return;
    this.started = true;
    void this.triggerEnsure(prefetchedEntry).catch(() => undefined);
  }

  /**
   * Gateway / on-demand entry point (spec § Architecture 2, S4):
   * - Connected with live tunnel: returns immediately.
   * - Paused or any operator-action state: starts SSH at most once per `onDemandCooldownMs`
   *   (default 30 s) per host; calls inside the window get the current state immediately.
   * - Unreachable or connecting: awaits any in-flight attempt, or starts an on-demand attempt
   *   at most once per `unreachableOnDemandCooldownMs` (default 10 s) per host without resetting
   *   the backoff timer for rate-limited calls.
   */
  async ensureConnected(entry?: HostEntry): Promise<HostRuntimeSnapshot> {
    if (this.disposed) return this.snapshot;
    if (this.snapshot.state === 'connected' && this.tunnel !== undefined) {
      return this.snapshot;
    }
    if (this.inFlightEnsure) {
      return this.inFlightEnsure;
    }
    if (this.isOnDemandRateLimited()) {
      return this.snapshot;
    }
    if (this.snapshot.state === 'unreachable' || this.snapshot.state === 'connecting') {
      this.lastUnreachableOnDemandAtMs = this.opts.nowMs();
    }
    this.clearRetryTimer();
    const result = await this.triggerEnsure(entry);
    if (result.state === 'unreachable' || result.state === 'connecting') {
      this.lastUnreachableOnDemandAtMs = this.opts.nowMs();
    }
    return result;
  }

  /** Stop timers, abort in-flight SSH commands, and close the local tunnel child (never stops remote server). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.clearTimers();
    this.activeAbort?.abort();
    await this.closeActiveTunnel();
    await this.opChain.catch(() => undefined);
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(work, work);
    this.opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private beginOperationAbort(): AbortController {
    const abort = new AbortController();
    this.activeAbort = abort;
    return abort;
  }

  private endOperationAbort(abort: AbortController): void {
    if (this.activeAbort === abort) this.activeAbort = undefined;
  }

  private isOnDemandRateLimited(): boolean {
    const state = this.snapshot.state;
    if (state === 'paused' || OPERATOR_ACTION_STATES.has(state)) {
      if (this.lastRateLimitedCheckAtMs === undefined) return false;
      return this.opts.nowMs() - this.lastRateLimitedCheckAtMs < this.opts.onDemandCooldownMs;
    }
    if (state === 'unreachable' || state === 'connecting') {
      if (this.lastUnreachableOnDemandAtMs === undefined) return false;
      return this.opts.nowMs() - this.lastUnreachableOnDemandAtMs < this.opts.unreachableOnDemandCooldownMs;
    }
    return false;
  }

  /**
   * Verify `<config>/hosts.json` entry freshness (spec § Architecture 1), reusing a caller-loaded
   * `entry` when supplied by the gateway so one request reads `hosts.json` once:
   * - Missing entry: close tunnel, stop timers, notify manager to remove this supervisor.
   * - Changed alias or port: close old tunnel immediately, notify manager to reconcile and reconnect.
   */
  private async checkEntryFreshness(prefetchedEntry?: HostEntry): Promise<HostEntry | undefined> {
    const entry = prefetchedEntry ?? getHostById(this.home, this.hostId).host;
    if (!entry) {
      await this.closeActiveTunnel();
      this.clearTimers();
      this.transition({ state: 'unreachable', reason: `Host "${this.hostId}" was removed.` });
      this.opts.onStale?.();
      return undefined;
    }
    if (
      this.trackedAlias !== undefined
      && (entry.sshAlias !== this.trackedAlias || entry.port !== this.trackedPort)
    ) {
      await this.closeActiveTunnel();
      this.clearTimers();
      this.opts.onStale?.();
      return undefined;
    }
    return entry;
  }

  private triggerEnsure(prefetchedEntry?: HostEntry): Promise<HostRuntimeSnapshot> {
    if (this.inFlightEnsure) return this.inFlightEnsure;
    const promise = this.enqueue(() => this.runAutomaticEnsure(prefetchedEntry));
    this.inFlightEnsure = promise;
    const clearInFlight = () => {
      if (this.inFlightEnsure === promise) this.inFlightEnsure = undefined;
    };
    void promise.then(clearInFlight, clearInFlight);
    return promise;
  }

  private async runAutomaticEnsure(prefetchedEntry?: HostEntry): Promise<HostRuntimeSnapshot> {
    if (this.disposed) return this.snapshot;
    if (this.snapshot.state === 'connected' && this.tunnel !== undefined) {
      return this.snapshot;
    }
    const freshEntry = await this.checkEntryFreshness(prefetchedEntry);
    if (!freshEntry || this.disposed) return this.snapshot;

    this.clearTimers();
    const prevState = this.snapshot.state;
    // Preserve `paused` while polling so a concurrent gateway request still answers `409 host-paused`.
    if (prevState !== 'paused') {
      const previousState = prevState === 'connecting'
        ? this.snapshot.previousState
        : this.snapshot.reason === HOST_NOT_CONNECTED_REASON
          ? undefined
          : prevState;
      this.transition({
        state: 'connecting',
        reason: undefined,
        ...(previousState !== undefined ? { previousState } : {}),
      });
    }

    const abort = this.beginOperationAbort();
    try {
      const result = await bootstrapHost(this.home, this.hostId, this.opts.bootstrapDeps, {
        signal: abort.signal,
        prefetchedEntry: freshEntry,
      });
      if (this.disposed) {
        await result.tunnel?.close();
        return this.snapshot;
      }
      await this.applyBootstrapResult(result, prevState);
      return this.snapshot;
    } catch (error) {
      if (this.disposed) return this.snapshot;
      const reason = error instanceof Error ? error.message : String(error);
      const delayMs = this.nextBackoffDelayMs(true);
      if (prevState === 'paused' || OPERATOR_ACTION_STATES.has(prevState)) {
        this.lastRateLimitedCheckAtMs = this.opts.nowMs();
      }
      this.transition({ state: 'unreachable', reason });
      this.scheduleRetry(delayMs);
      return this.snapshot;
    } finally {
      this.endOperationAbort(abort);
    }
  }

  private async applyBootstrapResult(result: BootstrapHostResult, prevState: HostState): Promise<void> {
    if (result.probe) this.lastProbe = result.probe;
    if (result.state === 'connected' && result.tunnel) {
      this.lastRateLimitedCheckAtMs = undefined;
      this.lastUnreachableOnDemandAtMs = undefined;
      await this.adoptConnectedTunnel(result);
      return;
    }
    await result.tunnel?.close();
    if (result.state === 'paused') {
      this.lastRateLimitedCheckAtMs = this.opts.nowMs();
      this.backoffAttempt = 0;
      this.transition({ state: 'paused', reason: result.reason });
      this.scheduleRetry(this.opts.pausedCheckIntervalMs);
      return;
    }
    if (OPERATOR_ACTION_STATES.has(result.state)) {
      this.lastRateLimitedCheckAtMs = this.opts.nowMs();
      this.backoffAttempt = 0;
      this.transition({
        state: result.state,
        reason: result.reason,
        remotePort: result.remotePort,
        ownership: result.ownership,
        managedByStarter: result.managedByStarter,
        remoteVersion: result.remoteVersion,
        remoteInstallId: result.remoteInstallId,
      });
      this.scheduleRetry(this.opts.operatorActionRetryMs);
      return;
    }
    const delayMs = this.nextBackoffDelayMs(true);
    if (prevState === 'paused' || OPERATOR_ACTION_STATES.has(prevState)) {
      this.lastRateLimitedCheckAtMs = this.opts.nowMs();
    }
    this.transition({ state: 'unreachable', reason: result.reason });
    this.scheduleRetry(delayMs);
  }

  private async adoptConnectedTunnel(result: BootstrapHostResult): Promise<void> {
    await this.closeActiveTunnel();
    const tunnel = result.tunnel!;
    const generation = ++this.tunnelGeneration;
    this.tunnel = tunnel;
    this.transition({
      state: 'connected',
      reason: undefined,
      connectionId: randomUUID(),
      localPort: tunnel.localPort,
      remotePort: result.remotePort,
      ownership: result.ownership,
      managedByStarter: result.managedByStarter,
      remoteVersion: result.remoteVersion,
      remoteInstallId: result.remoteInstallId,
    });

    this.stableTimer = setTimeout(() => {
      if (!this.disposed && this.tunnelGeneration === generation && this.snapshot.state === 'connected') {
        this.backoffAttempt = 0;
      }
    }, this.opts.stableResetMs);
    this.stableTimer.unref();

    this.scheduleConnectedPauseCheck(generation);

    void tunnel.exited.then((exitInfo) => {
      if (this.disposed || this.tunnelGeneration !== generation) return;
      this.tunnel = undefined;
      this.clearStableAndPauseTimers();
      const delayMs = this.nextBackoffDelayMs(true);
      this.transition({ state: 'unreachable', reason: exitInfo.reason });
      this.scheduleRetry(delayMs);
    }).catch(() => undefined);
  }

  private nextBackoffDelayMs(increment: boolean): number {
    const delayMs = computeJitteredBackoffMs(this.backoffAttempt, {
      initialMs: this.opts.initialBackoffMs,
      maxMs: this.opts.maxBackoffMs,
      minMs: this.opts.minBackoffMs,
      jitterRatio: this.opts.jitterRatio,
      random: this.opts.random,
    });
    if (increment) this.backoffAttempt++;
    return delayMs;
  }

  private scheduleConnectedPauseCheck(generation: number): void {
    this.clearConnectedPauseTimer();
    if (this.disposed || this.tunnelGeneration !== generation) return;
    this.connectedPauseTimer = setTimeout(() => {
      if (this.disposed || this.tunnelGeneration !== generation) return;
      void this.enqueue(() => this.runConnectedPauseCheck(generation)).catch(() => undefined);
    }, this.opts.connectedPauseCheckIntervalMs);
    this.connectedPauseTimer.unref();
  }

  /**
   * Open point 6a: poll `hsq host-server status --starter-id <mainInstallId> --json` while
   * connected so a remote `hsq host stop` pauses even an unmanaged server within the stated bound,
   * and a crashed/stopped remote server triggers reconnect even if SSH `-N -L` stays open.
   */
  private async runConnectedPauseCheck(generation: number): Promise<void> {
    if (this.disposed || this.tunnelGeneration !== generation || this.snapshot.state !== 'connected') return;
    const freshEntry = await this.checkEntryFreshness();
    if (!freshEntry || this.disposed || this.tunnelGeneration !== generation) return;
    const probe = this.lastProbe;
    const mainInstallId = readInstallMarker(this.home.root)?.installId;
    if (!probe || !mainInstallId) {
      this.scheduleConnectedPauseCheck(generation);
      return;
    }

    const abort = this.beginOperationAbort();
    try {
      const checked = await checkRemoteHostStatus(
        freshEntry.sshAlias,
        probe,
        mainInstallId,
        freshEntry.port,
        this.opts.bootstrapDeps,
        abort.signal,
      );
      if (this.disposed || this.tunnelGeneration !== generation) return;
      if (!checked.ok) {
        // Keep the live tunnel on transient SSH status errors; tunnel keep-alives detect real drops.
        this.scheduleConnectedPauseCheck(generation);
        return;
      }
      await this.handleConnectedStatus(freshEntry, checked.status, generation);
    } catch {
      if (!this.disposed && this.tunnelGeneration === generation) {
        this.scheduleConnectedPauseCheck(generation);
      }
    } finally {
      this.endOperationAbort(abort);
    }
  }

  private async handleConnectedStatus(
    host: HostEntry,
    status: HostServerStatusResult,
    generation: number,
  ): Promise<void> {
    if (host.installId !== undefined && status.installId !== host.installId) {
      await this.enterClosedOperatorState(
        'identity-changed',
        formatIdentityChangedReason(host, host.installId, status.installId),
      );
      return;
    }
    if (status.paused) {
      await this.enterClosedPausedState('Host is paused by hsq host stop.');
      return;
    }
    if (status.state === 'several-servers') {
      await this.enterClosedOperatorState(
        'several-servers',
        `Multiple unmanaged servers are running on ${host.sshAlias}; pin one with --port.`,
      );
      return;
    }
    const remotePort = this.snapshot.remotePort;
    const serverStillAlive = status.state === 'ready' && (
      host.port !== undefined
      || remotePort === undefined
      || status.claim?.port === remotePort
      || status.leases.some((lease) => lease.port === remotePort)
    );
    if (!serverStillAlive) {
      await this.closeActiveTunnel();
      this.transition({
        state: 'unreachable',
        reason: `Remote server on ${host.sshAlias} is ${status.state}; reconnecting.`,
      });
      this.scheduleRetry(0);
      return;
    }
    this.scheduleConnectedPauseCheck(generation);
  }

  private async enterClosedOperatorState(state: HostState, reason: string): Promise<void> {
    await this.closeActiveTunnel();
    this.lastRateLimitedCheckAtMs = this.opts.nowMs();
    this.backoffAttempt = 0;
    this.transition({ state, reason });
    this.scheduleRetry(this.opts.operatorActionRetryMs);
  }

  private async enterClosedPausedState(reason: string): Promise<void> {
    await this.closeActiveTunnel();
    this.lastRateLimitedCheckAtMs = this.opts.nowMs();
    this.backoffAttempt = 0;
    this.transition({ state: 'paused', reason });
    this.scheduleRetry(this.opts.pausedCheckIntervalMs);
  }

  private async closeActiveTunnel(): Promise<void> {
    this.tunnelGeneration++;
    this.clearStableAndPauseTimers();
    const active = this.tunnel;
    this.tunnel = undefined;
    if (active) await active.close();
  }

  private scheduleRetry(delayMs: number): void {
    this.clearRetryTimer();
    if (this.disposed || !this.started) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.disposed && this.started) void this.triggerEnsure().catch(() => undefined);
    }, delayMs);
    this.retryTimer.unref();
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private clearConnectedPauseTimer(): void {
    if (this.connectedPauseTimer) {
      clearTimeout(this.connectedPauseTimer);
      this.connectedPauseTimer = undefined;
    }
  }

  private clearStableAndPauseTimers(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = undefined;
    }
    this.clearConnectedPauseTimer();
  }

  private clearTimers(): void {
    this.clearRetryTimer();
    this.clearStableAndPauseTimers();
  }

  private transition(next: Omit<HostRuntimeSnapshot, 'hostId' | 'updatedAt'>): void {
    const prev = this.snapshot;
    const changed = prev.state !== next.state
      || prev.reason !== next.reason
      || prev.localPort !== next.localPort
      || prev.previousState !== next.previousState;
    const updatedAt = new Date(this.opts.nowMs()).toISOString();
    this.snapshot = { hostId: this.hostId, ...next, updatedAt };
    if (changed) {
      this.opts.onStateChange?.({
        hostId: this.hostId,
        previousState: prev.state,
        state: this.snapshot.state,
        reason: this.snapshot.reason,
        localPort: this.snapshot.localPort,
        updatedAt,
      });
    }
  }
}

interface TrackedSupervisor {
  supervisor: HostSupervisor;
  fingerprint: string;
}

/**
 * Owns one `HostSupervisor` per saved host for a running Squawk server.
 * Zero hosts -> zero supervisors, zero timers, zero SSH processes.
 *
 * Exposes `ensureConnected(hostId)` for S4's gateway and `onStateChange(listener)` for S5's
 * workspace event publisher.
 */
export class HostSupervisorManager {
  private readonly home: Home;
  private readonly options: HostSupervisorOptions;
  private readonly supervisors = new Map<string, TrackedSupervisor>();
  private readonly listeners = new Set<HostStateChangeListener>();
  private running = false;

  constructor(home: Home, options: HostSupervisorOptions = {}) {
    this.home = home;
    this.options = options;
    if (options.onStateChange) this.listeners.add(options.onStateChange);
  }

  isRunning(): boolean {
    return this.running;
  }

  supervisorCount(): number {
    return this.supervisors.size;
  }

  /** Subscribe to every host state or reason change (S5 hooks workspace events here). */
  onStateChange(listener: HostStateChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Start supervision for every saved host. Creates nothing when `hosts.json` is empty or absent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.reconcile();
  }

  /** Stop every supervisor and close every local tunnel child. Never stops remote Squawk servers. */
  async stop(): Promise<void> {
    this.running = false;
    const active = [...this.supervisors.values()];
    this.supervisors.clear();
    await Promise.all(active.map((entry) => entry.supervisor.dispose()));
  }

  /** Synchronize supervisors with `<config>/hosts.json` (starts added, restarts edited, disposes removed). */
  reconcile(): void {
    const loaded = readHostsRegistry(this.home);
    if (loaded.httpWarning !== undefined) return;
    const { hosts } = loaded;
    const desired = new Map(hosts.map((entry) => [entry.id, entry]));

    for (const [id, tracked] of this.supervisors) {
      const entry = desired.get(id);
      if (!entry || hostEntryFingerprint(entry) !== tracked.fingerprint) {
        this.supervisors.delete(id);
        void tracked.supervisor.dispose();
      }
    }

    if (!this.running) return;

    for (const entry of hosts) {
      const existing = this.supervisors.get(entry.id);
      if (existing) {
        existing.supervisor.start();
        continue;
      }
      const supervisor = this.createSupervisor(entry);
      this.supervisors.set(entry.id, { supervisor, fingerprint: hostEntryFingerprint(entry) });
      supervisor.start();
    }
  }

  getState(hostId: string): HostRuntimeSnapshot | undefined {
    return this.supervisors.get(hostId)?.supervisor.getSnapshot();
  }

  /** Fingerprint of the `HostEntry` this supervisor currently tracks, or `undefined` when untracked. */
  getTrackedFingerprint(hostId: string): string | undefined {
    return this.supervisors.get(hostId)?.fingerprint;
  }

  /** Current loopback tunnel port for a connected host, read fresh on every call. */
  getTunnelPort(hostId: string): number | undefined {
    return this.supervisors.get(hostId)?.supervisor.getTunnelPort();
  }

  /** Reconcile one already-loaded host entry without re-reading `<config>/hosts.json`. */
  syncHostEntry(entry: HostEntry): void {
    const existing = this.supervisors.get(entry.id);
    const fingerprint = hostEntryFingerprint(entry);
    if (existing && existing.fingerprint === fingerprint) return;
    if (existing) {
      this.supervisors.delete(entry.id);
      void existing.supervisor.dispose();
    }
    if (!this.running) return;
    const supervisor = this.createSupervisor(entry);
    this.supervisors.set(entry.id, { supervisor, fingerprint });
    supervisor.start(entry);
  }

  /**
   * Gateway entry point (S4): returns `undefined` for an unknown host, or triggers/awaits an
   * on-demand connect attempt (respecting the 30 s cooldown in paused and operator-action states
   * and the 10 s cooldown in unreachable/connecting). Pass a caller-loaded `entry` to avoid
   * re-reading `<config>/hosts.json`.
   */
  async ensureConnected(hostId: string, entry?: HostEntry): Promise<HostRuntimeSnapshot | undefined> {
    if (entry) {
      this.syncHostEntry(entry);
    } else {
      this.reconcile();
    }
    const tracked = this.ensureTrackedSupervisor(hostId, entry);
    if (!tracked) return undefined;
    return tracked.supervisor.ensureConnected(entry);
  }

  private ensureTrackedSupervisor(hostId: string, prefetchedEntry?: HostEntry): TrackedSupervisor | undefined {
    const existing = this.supervisors.get(hostId);
    if (existing) return existing;
    const entry = prefetchedEntry ?? getHostById(this.home, hostId).host;
    if (!entry) return undefined;
    const supervisor = this.createSupervisor(entry);
    const tracked = { supervisor, fingerprint: hostEntryFingerprint(entry) };
    this.supervisors.set(hostId, tracked);
    if (this.running) supervisor.start(entry);
    return tracked;
  }

  private createSupervisor(entry: HostEntry): HostSupervisor {
    return new HostSupervisor(this.home, entry.id, {
      ...this.options,
      onStale: () => {
        this.reconcile();
      },
      onStateChange: (event) => {
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch {
            // Isolate listener errors from supervision.
          }
        }
      },
    }, entry);
  }
}

const managersByServer = new WeakMap<ServerPluginContext, HostSupervisorManager>();

/**
 * Return the single `HostSupervisorManager` owned by a `ServerPluginContext`.
 * S4 (gateway) and S5 (workspace state-change events) obtain the server's host manager here.
 */
export function getHostSupervisorManager(
  context: ServerPluginContext,
  options?: HostSupervisorOptions,
): HostSupervisorManager {
  let manager = managersByServer.get(context);
  if (!manager) {
    manager = new HostSupervisorManager(context.home, options);
    managersByServer.set(context, manager);
  }
  return manager;
}
