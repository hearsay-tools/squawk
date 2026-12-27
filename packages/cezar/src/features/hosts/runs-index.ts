/**
 * In-memory multi-host task index manager (`packages/cezar/src/features/hosts/runs-index.ts`,
 * spec § Architecture 5, hearsay-tools/squawk#4541).
 *
 * - Zero config: when `<config>/hosts.json` is empty or absent, creates zero readers, zero
 *   timers, zero network calls, and zero workspace events.
 * - Reaches each connected host strictly through the gateway's `forwardToConnectedHost` helper
 *   (fixed header allowlist, no Cookie/Authorization/Origin, redirect refusal, streaming abort),
 *   gating every connect, retry, and refresh on the shared `verifySavedHostConnected` check.
 * - Opens `GET /api/v1/workspace/events?runs=summary`, waits for `ready`, then fetches
 *   `GET /api/v1/workspace/runs-index`, validates rows in bounded slices to keep event-loop
 *   blocks short, and reconciles any frames that arrived in between.
 * - Streams applied single-row updates (`host-run-summary`, `host-run-deleted` with a dedicated
 *   monotonic `seq`) and live usage ticks (`host-usage`, unnumbered) to `?runs=summary` clients
 *   only via `ServerWorkspaceSummaryFeedPort`, leaving local `workspaceRunFeed` `seq` untouched.
 * - Emits `hosts-changed` on `workspaceEvents` only for host state, `stale`/`loaded`, registry
 *   membership, project changes, or full host row replacement (snapshot install / remote project removal).
 * - Runs a bounded periodic backstop reconciliation (`HOST_INDEX_BACKSTOP_MS`, 60 s) while
 *   connected so foreign-process writes and warmed reference statuses converge; a no-op backstop
 *   emits no event.
 * - Keeps last rows and marks `stale: true` on disconnect; offline hosts have zero rows after
 *   main-server restart; removing a host drops rows and aborts its reader immediately; `stop()`
 *   synchronously clears every reader, socket, and timer.
 */
import type {
  HostEntry,
  HostRunIndexEntry,
  HostRunsIndexState,
  HostSignalsEntry,
  HostState,
  HostsRunsIndexResponse,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { ProcessUsage } from '@hearsay-tools/squawk/plugin/contract/runs';
import type {
  ServerPluginContext,
  ServerWorkspaceEventsPort,
  ServerWorkspaceSummaryFeedPort,
} from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import {
  readResponseTextBounded,
  resolveConnectedHostTunnel,
  verifySavedHostConnected,
  type HostAdmissionSupervisor,
} from './admission.ts';
import {
  forwardToConnectedHost,
  type ConnectedHostRequestOptions,
} from './gateway.ts';
import { getHostById, readHostsRegistry } from './registry.ts';
import { HostIndexEventPublisher } from './runs-index-events.ts';
import {
  HostIndexStore,
  HostStreamOverlay,
  SseEventParser,
  clearTimer,
  createTimedAbort,
  mergeSortedHostStores,
  parseHostSnapshotInSlices,
  parseWorkspaceSseEvent,
  type HostIndexChange,
  type ParsedSseEvent,
  type PreparedHostSnapshot,
} from './runs-index-patch.ts';
import {
  getHostSupervisorManager,
  hostEntryFingerprint,
  type HostStateChangeEvent,
  type HostStateChangeListener,
} from './supervisor.ts';

/** Non-restarting coalescing window for bursts of full-host index replacement events. */
export const HOST_INDEX_EVENT_COALESCE_MS = 250;
export const HOST_INDEX_RETRY_INITIAL_MS = 1_000;
export const HOST_INDEX_RETRY_MAX_MS = 30_000;
/** How long a connected reader must stay fresh before its retry backoff resets to initial. */
export const HOST_INDEX_STABLE_RESET_MS = 30_000;
/** Bounded periodic reconciliation while connected (matches local `RUNS_INDEX_BACKSTOP_MS`). */
export const HOST_INDEX_BACKSTOP_MS = 60_000;
/** Number of snapshot rows validated per event-loop turn before yielding via `setImmediate`. */
export const HOST_INDEX_SNAPSHOT_SLICE_SIZE = 500;
export const HOST_INDEX_SNAPSHOT_TIMEOUT_MS = 30_000;
export const HOST_INDEX_STREAM_READY_TIMEOUT_MS = 15_000;
export const HOST_INDEX_STREAM_IDLE_TIMEOUT_MS = 45_000;
export const HOST_INDEX_MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;

export interface HostIndexSupervisor extends HostAdmissionSupervisor {
  onStateChange(listener: HostStateChangeListener): () => void;
  getTunnelPort(hostId: string): number | undefined;
}

export type HostIndexFetcher = (
  localPort: number,
  upstreamPath: string,
  options: ConnectedHostRequestOptions,
) => Promise<Response>;

export interface HostRunsIndexOptions {
  coalesceMs?: number | undefined;
  retryInitialMs?: number | undefined;
  retryMaxMs?: number | undefined;
  stableResetMs?: number | undefined;
  backstopMs?: number | undefined;
  snapshotSliceSize?: number | undefined;
  snapshotTimeoutMs?: number | undefined;
  streamReadyTimeoutMs?: number | undefined;
  streamIdleTimeoutMs?: number | undefined;
  maxSnapshotBytes?: number | undefined;
  fetchHost?: HostIndexFetcher | undefined;
  summaryFeed?: ServerWorkspaceSummaryFeedPort | undefined;
  supervisor?: HostIndexSupervisor | undefined;
}

interface ResolvedIndexOptions {
  readonly coalesceMs: number;
  readonly retryInitialMs: number;
  readonly retryMaxMs: number;
  readonly stableResetMs: number;
  readonly backstopMs: number;
  readonly snapshotSliceSize: number;
  readonly snapshotTimeoutMs: number;
  readonly streamReadyTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxSnapshotBytes: number;
  readonly fetchHost: HostIndexFetcher;
}

interface ActiveHostReader {
  readonly token: number;
  readonly localPort: number;
  readonly abort: AbortController;
  readonly overlay: HostStreamOverlay;
  readyTimer: ReturnType<typeof setTimeout> | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  stableTimer: ReturnType<typeof setTimeout> | undefined;
  backstopTimer: ReturnType<typeof setTimeout> | undefined;
  refreshAbort: AbortController | undefined;
  refreshInFlight: boolean;
  refreshTrailing: boolean;
  snapshotTag: string | undefined;
  streamRevision: number;
  consecutiveMissedFloor: number;
  pendingUsage: Map<string, Readonly<Record<string, ProcessUsage>>>;
  removedProjectsDuringFetch: Set<string>;
}

interface TrackedHostIndex {
  readonly id: string;
  label: string;
  fingerprint: string;
  state: HostState;
  loaded: boolean;
  stale: boolean;
  readonly store: HostIndexStore;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Tracks each saved remote host's task index in memory, streams delta events to `?runs=summary`
 * subscribers, and emits `hosts-changed` events for host state or full-replacement transitions.
 */
export class HostRunsIndexManager {
  private readonly home: Home;
  private readonly supervisor: HostIndexSupervisor;
  private readonly events: HostIndexEventPublisher;
  private readonly opts: ResolvedIndexOptions;

  private readonly hosts = new Map<string, TrackedHostIndex>();
  private readonly readers = new Map<string, ActiveHostReader>();
  private offStateChange: (() => void) | undefined;
  private running = false;
  private nextReaderToken = 0;

  private dataVersion = 0;
  private cachedMergedVersion = -1;
  private cachedMergedHostKey = '';
  private cachedMergedRuns: HostRunIndexEntry[] = [];

  constructor(
    home: Home,
    supervisor: HostIndexSupervisor,
    workspaceEvents: ServerWorkspaceEventsPort,
    options: HostRunsIndexOptions = {},
  ) {
    this.home = home;
    this.supervisor = supervisor;
    this.opts = {
      coalesceMs: options.coalesceMs ?? HOST_INDEX_EVENT_COALESCE_MS,
      retryInitialMs: options.retryInitialMs ?? HOST_INDEX_RETRY_INITIAL_MS,
      retryMaxMs: options.retryMaxMs ?? HOST_INDEX_RETRY_MAX_MS,
      stableResetMs: options.stableResetMs ?? HOST_INDEX_STABLE_RESET_MS,
      backstopMs: options.backstopMs ?? HOST_INDEX_BACKSTOP_MS,
      snapshotSliceSize: Math.max(1, options.snapshotSliceSize ?? HOST_INDEX_SNAPSHOT_SLICE_SIZE),
      snapshotTimeoutMs: options.snapshotTimeoutMs ?? HOST_INDEX_SNAPSHOT_TIMEOUT_MS,
      streamReadyTimeoutMs: options.streamReadyTimeoutMs ?? HOST_INDEX_STREAM_READY_TIMEOUT_MS,
      streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? HOST_INDEX_STREAM_IDLE_TIMEOUT_MS,
      maxSnapshotBytes: options.maxSnapshotBytes ?? HOST_INDEX_MAX_SNAPSHOT_BYTES,
      fetchHost: options.fetchHost ?? forwardToConnectedHost,
    };
    this.events = new HostIndexEventPublisher(workspaceEvents, this.opts.coalesceMs, options.summaryFeed);
  }

  isRunning(): boolean {
    return this.running;
  }

  activeReaderCount(): number {
    return this.readers.size;
  }

  /** Number of buffered overlay frames held for `hostId` (0 when loaded with no refresh in flight). */
  pendingOverlayCount(hostId: string): number {
    return this.readers.get(hostId)?.overlay.pendingChangeCount ?? 0;
  }

  /** Current monotonic sequence number of host row delta events (`host-run-summary`/`host-run-deleted`). */
  currentEventSeq(): number {
    return this.events.currentEventSeq();
  }

  /** Start following host state changes and reading any already-connected saved hosts. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.offStateChange = this.supervisor.onStateChange((event) => {
      this.handleStateChange(event);
    });
    this.reconcile({ emitEvents: false });
  }

  /**
   * Synchronously stop every reader, abort every in-flight HTTP/SSE request, clear every timer,
   * and release subscriptions so `server.close()` leaves zero live handles.
   */
  stop(): void {
    this.running = false;
    this.offStateChange?.();
    this.offStateChange = undefined;
    this.events.stop();
    for (const hostId of [...this.readers.keys()]) {
      this.stopReader(hostId);
    }
    for (const tracked of this.hosts.values()) {
      tracked.retryTimer = clearTimer(tracked.retryTimer);
    }
    this.hosts.clear();
    this.bumpVersion();
  }

  /**
   * Synchronize tracked host entries with `<config>/hosts.json` (starts added, drops removed or
   * replaced, updates labels, and starts readers for connected hosts). Never prunes when the
   * registry read carries a warning so a transient corrupt/unreadable file keeps live caches.
   */
  reconcile(options: { emitEvents?: boolean } = {}): void {
    const emit = options.emitEvents ?? true;
    const loaded = readHostsRegistry(this.home);
    if (loaded.httpWarning !== undefined) return;
    const desired = new Map(loaded.hosts.map((entry) => [entry.id, entry]));

    for (const [id, tracked] of [...this.hosts.entries()]) {
      this.reconcileExistingHost(id, tracked, desired.get(id), emit);
    }

    for (const entry of loaded.hosts) {
      this.reconcileDesiredHost(entry, emit);
    }
  }

  private reconcileExistingHost(
    id: string,
    tracked: TrackedHostIndex,
    entry: HostEntry | undefined,
    emit: boolean,
  ): void {
    if (!entry) {
      this.dropHost(id);
      if (emit) this.emitImmediately(id, true, true);
      return;
    }
    const fp = hostEntryFingerprint(entry);
    if (fp !== tracked.fingerprint) {
      this.dropHost(id);
      this.hosts.set(id, this.createTracked(entry));
      this.bumpVersion();
      if (emit) this.emitImmediately(id, true, true);
    } else if (tracked.label !== entry.label) {
      tracked.label = entry.label;
      if (emit) this.emitImmediately(id, true, true);
    }
  }

  private reconcileDesiredHost(entry: HostEntry, emit: boolean): void {
    let tracked = this.hosts.get(entry.id);
    if (!tracked) {
      tracked = this.createTracked(entry);
      this.hosts.set(entry.id, tracked);
      if (emit) this.emitImmediately(entry.id, true, true);
    }
    if (!this.running) return;
    const admitted = resolveConnectedHostTunnel(entry, this.supervisor);
    if (admitted.ok) {
      tracked.state = 'connected';
      const existing = this.readers.get(entry.id);
      if (!existing || existing.localPort !== admitted.localPort) {
        this.stopReader(entry.id);
        tracked.stale = true;
        this.startReader(tracked, admitted.localPort);
      }
      return;
    }
    tracked.state = admitted.state;
    this.stopReader(entry.id);
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    tracked.stale = true;
  }

  /**
   * Build `GET /api/v1/hosts/runs-index[?hostId=<id>]` purely from memory without mutating state
   * or waiting for any host. Reads `generation` and `eventSeq` in the same synchronous step as
   * `runs` and `hosts` so no delta event can fall between the rows and the fence number.
   */
  getSnapshot(options: { hostId?: string | undefined } = {}): HostsRunsIndexResponse {
    const loaded = readHostsRegistry(this.home);
    const generation = this.events.generation;
    const eventSeq = this.events.currentEventSeq();
    const entries = options.hostId !== undefined
      ? loaded.hosts.filter((entry) => entry.id === options.hostId)
      : loaded.hosts;

    const hostStates: HostRunsIndexState[] = [];
    const activeEntries: TrackedHostIndex[] = [];
    const hostKeyParts: string[] = [];

    for (const entry of entries) {
      const candidate = this.hosts.get(entry.id);
      const tracked = candidate && candidate.fingerprint === hostEntryFingerprint(entry)
        ? candidate
        : undefined;
      hostStates.push(this.toHostIndexState(entry, tracked));
      if (tracked && tracked.store.size > 0) {
        activeEntries.push(tracked);
        hostKeyParts.push(entry.id);
      }
    }

    const runs = options.hostId !== undefined
      ? (activeEntries[0] ? [...activeEntries[0].store.getSortedRuns()] : [])
      : this.getMergedRuns(activeEntries, hostKeyParts.join('\0'));

    return {
      runs,
      hosts: hostStates,
      generation,
      eventSeq,
      ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
    };
  }

  /**
   * Build the remote-hosts slice of `GET /api/v1/hosts/signals` strictly from memory.
   * Only connected, loaded, non-stale hosts report `known: true` and their non-zero project counts.
   */
  getSignalsSnapshot(): { hosts: HostSignalsEntry[]; warning?: string | undefined } {
    const loaded = readHostsRegistry(this.home);
    const hosts: HostSignalsEntry[] = [];
    for (const entry of loaded.hosts) {
      const candidate = this.hosts.get(entry.id);
      const tracked = candidate && candidate.fingerprint === hostEntryFingerprint(entry)
        ? candidate
        : undefined;
      const admitted = resolveConnectedHostTunnel(entry, this.supervisor);
      const state: HostState = admitted.ok ? 'connected' : admitted.state;
      const known = state === 'connected' && Boolean(tracked?.loaded) && !(tracked?.stale ?? true);
      hosts.push({
        id: entry.id,
        state,
        known,
        ...(known && tracked ? { inFlight: tracked.store.inFlight } : {}),
        signals: known && tracked ? tracked.store.getProjectSignals() : {},
      });
    }
    return {
      hosts,
      ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
    };
  }

  private toHostIndexState(entry: HostEntry, tracked: TrackedHostIndex | undefined): HostRunsIndexState {
    const admitted = resolveConnectedHostTunnel(entry, this.supervisor);
    const state: HostState = admitted.ok ? 'connected' : admitted.state;
    const isLoaded = tracked?.loaded ?? false;
    const stale = state !== 'connected' ? true : (tracked?.stale ?? true);
    const perProjectLimit = tracked?.store.perProjectLimit;
    return {
      id: entry.id,
      label: entry.label,
      state,
      stale,
      loaded: isLoaded,
      truncated: tracked ? tracked.store.truncated : [],
      referenceStatuses: tracked ? tracked.store.referenceStatuses : {},
      ...(perProjectLimit !== undefined ? { perProjectLimit } : {}),
    };
  }

  private getMergedRuns(activeEntries: readonly TrackedHostIndex[], hostKey: string): HostRunIndexEntry[] {
    if (this.cachedMergedVersion === this.dataVersion && this.cachedMergedHostKey === hostKey) {
      return this.cachedMergedRuns;
    }
    const runs = mergeSortedHostStores(activeEntries.map((entry) => entry.store));
    this.cachedMergedRuns = runs;
    this.cachedMergedVersion = this.dataVersion;
    this.cachedMergedHostKey = hostKey;
    return runs;
  }

  private createTracked(entry: HostEntry): TrackedHostIndex {
    const admitted = resolveConnectedHostTunnel(entry, this.supervisor);
    const state: HostState = admitted.ok ? 'connected' : admitted.state;
    return {
      id: entry.id,
      label: entry.label,
      fingerprint: hostEntryFingerprint(entry),
      state,
      loaded: false,
      stale: true,
      store: new HostIndexStore(entry.id),
      retryAttempt: 0,
      retryTimer: undefined,
    };
  }

  private dropHost(hostId: string): void {
    this.stopReader(hostId);
    const tracked = this.hosts.get(hostId);
    if (tracked) {
      tracked.retryTimer = clearTimer(tracked.retryTimer);
      tracked.store.clear();
      this.hosts.delete(hostId);
      this.bumpVersion();
    }
  }

  private handleStateChange(event: HostStateChangeEvent): void {
    if (!this.running) return;
    const loaded = getHostById(this.home, event.hostId);
    if (loaded.httpWarning !== undefined) {
      this.handleStateChangeDuringRegistryWarning(event);
      return;
    }
    const entry = loaded.host;
    if (!entry) {
      const hadHost = this.hosts.has(event.hostId);
      this.dropHost(event.hostId);
      if (hadHost) this.emitImmediately(event.hostId, true, true);
      return;
    }

    const tracked = this.ensureTrackedForStateEvent(entry);
    const prevState = event.previousState ?? tracked.state;
    const prevStale = tracked.stale;
    tracked.state = event.state;

    if (event.state === 'connected' && event.localPort !== undefined) {
      const admitted = resolveConnectedHostTunnel(entry, this.supervisor);
      if (admitted.ok) {
        const existing = this.readers.get(event.hostId);
        if (!existing || existing.localPort !== admitted.localPort) {
          this.stopReader(event.hostId);
          tracked.retryTimer = clearTimer(tracked.retryTimer);
          tracked.stale = true;
          this.startReader(tracked, admitted.localPort);
        }
        this.emitImmediately(event.hostId, true, prevState !== event.state || prevStale !== tracked.stale);
        return;
      }
      tracked.state = admitted.state;
    }

    this.markDisconnected(tracked, prevState, prevStale);
  }

  private handleStateChangeDuringRegistryWarning(event: HostStateChangeEvent): void {
    const tracked = this.hosts.get(event.hostId);
    if (!tracked) return;
    const prevState = event.previousState ?? tracked.state;
    const prevStale = tracked.stale;
    tracked.state = event.state;
    if (event.state === 'connected' && event.localPort !== undefined) {
      tracked.stale = true;
      if (!this.readers.has(event.hostId)) this.scheduleRetry(tracked);
      this.emitImmediately(event.hostId, true, prevState !== event.state || !prevStale);
      return;
    }
    this.markDisconnected(tracked, prevState, prevStale);
  }

  private markDisconnected(tracked: TrackedHostIndex, prevState: HostState, prevStale: boolean): void {
    // Host is not connected: abort reader, clear retry timer, keep last rows and mark stale.
    this.stopReader(tracked.id);
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    tracked.retryAttempt = 0;
    tracked.stale = true;
    this.emitImmediately(tracked.id, true, !prevStale || prevState !== tracked.state);
  }

  private ensureTrackedForStateEvent(entry: HostEntry): TrackedHostIndex {
    const existing = this.hosts.get(entry.id);
    const fp = hostEntryFingerprint(entry);
    if (!existing || existing.fingerprint !== fp) {
      this.dropHost(entry.id);
      const fresh = this.createTracked(entry);
      this.hosts.set(entry.id, fresh);
      return fresh;
    }
    existing.label = entry.label;
    return existing;
  }

  private isCurrentReader(hostId: string, token: number): boolean {
    return this.running && this.readers.get(hostId)?.token === token;
  }

  private clearReaderResources(reader: ActiveHostReader): void {
    reader.readyTimer = clearTimer(reader.readyTimer);
    reader.idleTimer = clearTimer(reader.idleTimer);
    reader.stableTimer = clearTimer(reader.stableTimer);
    reader.backstopTimer = clearTimer(reader.backstopTimer);
    reader.refreshAbort?.abort();
    reader.refreshAbort = undefined;
  }

  private stopReader(hostId: string): void {
    const reader = this.readers.get(hostId);
    if (!reader) return;
    this.readers.delete(hostId);
    this.clearReaderResources(reader);
    reader.abort.abort();
  }

  private startReader(tracked: TrackedHostIndex, localPort: number): void {
    if (!this.running) return;
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    const token = ++this.nextReaderToken;
    const reader: ActiveHostReader = {
      token,
      localPort,
      abort: new AbortController(),
      overlay: new HostStreamOverlay(),
      readyTimer: undefined,
      idleTimer: undefined,
      stableTimer: undefined,
      backstopTimer: undefined,
      refreshAbort: undefined,
      refreshInFlight: false,
      refreshTrailing: false,
      snapshotTag: undefined,
      streamRevision: 0,
      consecutiveMissedFloor: 0,
      pendingUsage: new Map(),
      removedProjectsDuringFetch: new Set(),
    };
    this.readers.set(tracked.id, reader);
    void this.runReaderLoop(tracked, reader).catch(() => undefined);
  }

  private verifyAdmissionOrDrop(
    tracked: TrackedHostIndex,
  ): { status: 'ok'; localPort: number } | { status: 'dropped' | 'registry-warning' | 'not-connected' } {
    const verified = verifySavedHostConnected(this.home, tracked.id, tracked.fingerprint, this.supervisor);
    if (verified.ok) return { status: 'ok', localPort: verified.localPort };
    if (verified.reason === 'missing' || verified.reason === 'fingerprint-mismatch') {
      this.dropHost(tracked.id);
      this.emitImmediately(tracked.id, true, true);
      return { status: 'dropped' };
    }
    return { status: verified.reason };
  }

  private checkAdmissionForRequest(tracked: TrackedHostIndex, expectedPort?: number): number | undefined {
    const checked = this.verifyAdmissionOrDrop(tracked);
    if (checked.status !== 'ok') return undefined;
    if (expectedPort !== undefined && checked.localPort !== expectedPort) return undefined;
    return checked.localPort;
  }

  private async runReaderLoop(tracked: TrackedHostIndex, reader: ActiveHostReader): Promise<void> {
    let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const resetIdleTimer = () => {
      reader.idleTimer = clearTimer(reader.idleTimer);
      if (this.opts.streamIdleTimeoutMs <= 0 || reader.abort.signal.aborted) return;
      reader.idleTimer = setTimeout(() => {
        if (!this.isCurrentReader(tracked.id, reader.token)) return;
        reader.abort.abort(new DOMException('Host workspace stream idle timeout.', 'TimeoutError'));
      }, this.opts.streamIdleTimeoutMs);
      reader.idleTimer.unref();
    };

    try {
      const admittedPort = this.checkAdmissionForRequest(tracked, reader.localPort);
      if (admittedPort === undefined) return;

      if (this.opts.streamReadyTimeoutMs > 0) {
        reader.readyTimer = setTimeout(() => {
          if (!this.isCurrentReader(tracked.id, reader.token)) return;
          reader.abort.abort(new DOMException('Host workspace stream ready timeout.', 'TimeoutError'));
        }, this.opts.streamReadyTimeoutMs);
        reader.readyTimer.unref();
      }

      const res = await this.opts.fetchHost(
        admittedPort,
        '/api/v1/workspace/events?runs=summary',
        {
          signal: reader.abort.signal,
          headers: { accept: 'text/event-stream' },
          readHeadersTimeoutMs: this.opts.streamReadyTimeoutMs > 0 ? this.opts.streamReadyTimeoutMs : undefined,
        },
      );
      if (!this.isCurrentReader(tracked.id, reader.token)) {
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Host workspace stream returned HTTP ${res.status}`);
      }

      const parser = new SseEventParser();
      bodyReader = res.body.getReader();
      resetIdleTimer();

      for (;;) {
        const next = await bodyReader.read();
        if (next.done) break;
        if (!this.isCurrentReader(tracked.id, reader.token)) break;
        resetIdleTimer();
        const events = parser.push(next.value);
        for (const sse of events) {
          if (!this.isCurrentReader(tracked.id, reader.token)) break;
          this.handleSseEvent(tracked, reader, sse);
        }
      }
    } catch {
      // Stream failure or abort; recovery handled in `finally`.
    } finally {
      this.clearReaderResources(reader);
      if (bodyReader) {
        await bodyReader.cancel().catch(() => undefined);
        try { bodyReader.releaseLock(); } catch { /* already released */ }
      }
      if (this.isCurrentReader(tracked.id, reader.token)) {
        this.readers.delete(tracked.id);
        this.onReaderEndedWhileConnected(tracked);
      }
    }
  }

  private onReaderEndedWhileConnected(tracked: TrackedHostIndex): void {
    if (!this.running || this.hosts.get(tracked.id) !== tracked) return;
    const checked = this.verifyAdmissionOrDrop(tracked);
    if (checked.status === 'dropped') return;
    const wasFresh = !tracked.stale;
    tracked.stale = true;
    if (wasFresh) this.emitImmediately(tracked.id, false, true);
    if (checked.status === 'ok' || checked.status === 'registry-warning') {
      this.scheduleRetry(tracked);
    }
  }

  private scheduleRetry(tracked: TrackedHostIndex): void {
    const delayMs = Math.min(
      this.opts.retryMaxMs,
      this.opts.retryInitialMs * (2 ** Math.min(10, tracked.retryAttempt)),
    );
    tracked.retryAttempt += 1;
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    tracked.retryTimer = setTimeout(() => {
      tracked.retryTimer = undefined;
      if (!this.running || this.hosts.get(tracked.id) !== tracked) return;
      const checked = this.verifyAdmissionOrDrop(tracked);
      if (checked.status === 'ok') {
        this.startReader(tracked, checked.localPort);
      } else if (checked.status === 'registry-warning') {
        this.scheduleRetry(tracked);
      }
    }, delayMs);
    tracked.retryTimer.unref();
  }

  private armStableResetTimer(tracked: TrackedHostIndex, reader: ActiveHostReader): void {
    if (reader.stableTimer !== undefined || !this.isCurrentReader(tracked.id, reader.token)) return;
    if (this.opts.stableResetMs <= 0) {
      tracked.retryAttempt = 0;
      return;
    }
    reader.stableTimer = setTimeout(() => {
      reader.stableTimer = undefined;
      if (this.isCurrentReader(tracked.id, reader.token) && !tracked.stale) {
        tracked.retryAttempt = 0;
      }
    }, this.opts.stableResetMs);
    reader.stableTimer.unref();
  }

  private scheduleBackstopTimer(tracked: TrackedHostIndex, reader: ActiveHostReader): void {
    reader.backstopTimer = clearTimer(reader.backstopTimer);
    if (this.opts.backstopMs <= 0 || !this.isCurrentReader(tracked.id, reader.token) || reader.abort.signal.aborted) {
      return;
    }
    reader.backstopTimer = setTimeout(() => {
      reader.backstopTimer = undefined;
      if (!this.isCurrentReader(tracked.id, reader.token) || reader.abort.signal.aborted) return;
      if (!reader.refreshInFlight) {
        this.triggerSnapshotRefresh(tracked, reader);
      }
    }, this.opts.backstopMs);
    reader.backstopTimer.unref();
  }

  private handleSseEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, sse: ParsedSseEvent): void {
    const parsed = parseWorkspaceSseEvent(sse);
    // The validator describes the installed snapshot, not rows patched by the stream.
    if (parsed.type !== 'ignore') {
      reader.snapshotTag = undefined;
      reader.streamRevision += 1;
    }
    if (reader.overlay.recordProjectEvent(parsed)) this.events.scheduleProjectsChanged(tracked.id);
    switch (parsed.type) {
      case 'invalid-ready':
        reader.readyTimer = clearTimer(reader.readyTimer);
        reader.abort.abort();
        return;
      case 'ready':
        this.handleReadyEvent(tracked, reader, parsed.generation, parsed.seq);
        return;
      case 'change':
        this.applyStreamChange(tracked, reader, parsed.change);
        return;
      case 'usage':
        this.handleUsageEvent(tracked, reader, parsed.project, parsed.usage);
        return;
      case 'project-updated':
        return;
      case 'project-removed':
        this.handleProjectRemovedEvent(tracked, reader, parsed.projectId);
        return;
      case 'project-added':
      case 'project-refresh':
        this.triggerSnapshotRefresh(tracked, reader);
        return;
      case 'ignore':
        return;
    }
  }

  private handleReadyEvent(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
    generation: string,
    seq: number,
  ): void {
    reader.readyTimer = clearTimer(reader.readyTimer);
    const firstReady = reader.overlay.generation === undefined;
    const { generationChanged, missedFrames } = reader.overlay.onReady(generation, seq);
    const snapshotDiffers = tracked.store.generation !== undefined
      && tracked.store.generation !== generation;
    if (firstReady || generationChanged || missedFrames || snapshotDiffers || !tracked.loaded) {
      this.triggerSnapshotRefresh(tracked, reader);
    } else if (tracked.stale) {
      tracked.stale = false;
      this.armStableResetTimer(tracked, reader);
      this.scheduleBackstopTimer(tracked, reader);
      this.emitImmediately(tracked.id, false, true);
    }
  }

  private handleUsageEvent(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
    project: string,
    usage: Readonly<Record<string, ProcessUsage>>,
  ): void {
    const loadedSameGen = tracked.loaded && tracked.store.generation === reader.overlay.generation;
    if (!loadedSameGen || reader.refreshInFlight) {
      reader.pendingUsage.set(project, usage);
    }
    if (loadedSameGen && tracked.store.applyUsage(project, usage)) {
      this.bumpVersion();
      this.events.publishUsageDelta(tracked.id, project, usage);
    }
  }

  private handleProjectRemovedEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, projectId: string): void {
    reader.overlay.dropProject(projectId);
    reader.pendingUsage.delete(projectId);
    if (reader.refreshInFlight) reader.removedProjectsDuringFetch.add(projectId);
    if (tracked.loaded && tracked.store.dropProject(projectId)) {
      this.bumpVersion();
      this.events.scheduleCoalescedIndexEvent(tracked.id);
    }
  }

  private applyStreamChange(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
    change: HostIndexChange,
  ): void {
    const loadedSameGen = tracked.loaded && tracked.store.generation === reader.overlay.generation;
    const retain = !loadedSameGen || reader.refreshInFlight;
    const { accepted, gap } = reader.overlay.record(change, { retain });
    if (!accepted) return;

    if (!loadedSameGen) {
      if (gap) this.triggerSnapshotRefresh(tracked, reader);
      return;
    }

    // Gate against the loaded snapshot's eventSeq so an older SSE frame cannot overwrite newer data.
    if (change.seq <= tracked.store.eventSeq) {
      if (!reader.refreshInFlight && !gap) reader.overlay.forget(change);
      if (gap) this.triggerSnapshotRefresh(tracked, reader);
      return;
    }

    const applied = tracked.store.applyChange(change);
    if (applied.changed) {
      this.bumpVersion();
      this.events.publishRowDelta(tracked.id, change);
    }

    if (gap || applied.reconcile) {
      this.triggerSnapshotRefresh(tracked, reader);
    } else if (!reader.refreshInFlight) {
      reader.overlay.forget(change);
    }
  }

  private triggerSnapshotRefresh(tracked: TrackedHostIndex, reader: ActiveHostReader): void {
    if (!this.isCurrentReader(tracked.id, reader.token) || reader.abort.signal.aborted) return;
    if (reader.refreshInFlight) {
      reader.refreshTrailing = true;
      return;
    }
    reader.refreshInFlight = true;
    void this.runSnapshotRefreshLoop(tracked, reader).catch(() => undefined);
  }

  private async runSnapshotRefreshLoop(tracked: TrackedHostIndex, reader: ActiveHostReader): Promise<void> {
    try {
      for (;;) {
        reader.refreshTrailing = false;
        reader.removedProjectsDuringFetch.clear();
        const projectsChanged = reader.overlay.beginProjectSnapshot();
        const revision = reader.streamRevision;
        const result = await this.fetchHostSnapshot(tracked, reader);
        if (!this.isCurrentReader(tracked.id, reader.token) || reader.abort.signal.aborted) return;
        if (!result) {
          this.failReaderRefresh(tracked, reader);
          return;
        }
        if (result === 'unchanged') {
          // A stream frame raced the 304. Fetch a full snapshot for the usual overlay replay.
          if (revision !== reader.streamRevision) continue;
          this.completeFreshSnapshot(tracked, reader, false);
          return;
        }
        const { snapshot, tag } = result;
        const untouched = revision === reader.streamRevision && reader.pendingUsage.size === 0
          && reader.overlay.pendingChangeCount === 0;
        const reconciled = reader.overlay.reconcileSnapshot(tracked.store, snapshot);
        if (reconciled.generationMismatch) {
          this.failReaderRefresh(tracked, reader);
          return;
        }
        if (projectsChanged(snapshot.projectsDigest)) this.events.scheduleProjectsChanged(tracked.id);
        const postChanged = this.applyPendingPostSnapshot(tracked, reader);
        if (reconciled.needsRefresh) {
          tracked.loaded = true;
          this.bumpVersion();
          reader.consecutiveMissedFloor += 1;
          if (reader.consecutiveMissedFloor > 2) {
            reader.abort.abort();
            return;
          }
          reader.refreshTrailing = true;
        } else {
          if (untouched) reader.snapshotTag = tag;
          this.completeFreshSnapshot(tracked, reader, reconciled.changed || postChanged);
        }
        if (!reader.refreshTrailing) return;
      }
    } finally {
      reader.refreshInFlight = false;
    }
  }

  private failReaderRefresh(tracked: TrackedHostIndex, reader: ActiveHostReader): void {
    const wasFresh = !tracked.stale;
    tracked.stale = true;
    if (wasFresh) this.emitImmediately(tracked.id, false, true);
    reader.abort.abort();
  }

  private applyPendingPostSnapshot(tracked: TrackedHostIndex, reader: ActiveHostReader): boolean {
    let changed = false;
    for (const removedProject of reader.removedProjectsDuringFetch) {
      if (tracked.store.dropProject(removedProject)) {
        changed = true;
        // A project removed and re-registered with the same slug during an in-flight snapshot
        // fetch must not lose its new rows; one follow-up fetch restores them cleanly.
        reader.refreshTrailing = true;
      }
    }
    reader.removedProjectsDuringFetch.clear();
    for (const [project, usage] of reader.pendingUsage) {
      if (tracked.store.applyUsage(project, usage)) changed = true;
    }
    reader.pendingUsage.clear();
    return changed;
  }

  private completeFreshSnapshot(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
    contentChanged: boolean,
  ): void {
    reader.consecutiveMissedFloor = 0;
    const becameLoadedOrFresh = !tracked.loaded || tracked.stale;
    tracked.loaded = true;
    tracked.stale = false;
    this.armStableResetTimer(tracked, reader);
    this.scheduleBackstopTimer(tracked, reader);
    if (!becameLoadedOrFresh && !contentChanged) return;
    this.bumpVersion();
    if (becameLoadedOrFresh) {
      this.events.emitImmediately(tracked.id, false, true);
    } else {
      this.events.scheduleCoalescedIndexEvent(tracked.id);
    }
  }

  private async fetchHostSnapshot(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
  ): Promise<{ snapshot: PreparedHostSnapshot; tag: string | undefined } | 'unchanged' | undefined> {
    const admittedPort = this.checkAdmissionForRequest(tracked, reader.localPort);
    if (admittedPort === undefined) return undefined;

    const timed = createTimedAbort(reader.abort.signal, this.opts.snapshotTimeoutMs);
    reader.refreshAbort = timed.controller;
    try {
      const validator = reader.snapshotTag;
      const res = await this.opts.fetchHost(
        admittedPort,
        '/api/v1/workspace/runs-index',
        {
          signal: timed.controller.signal,
          headers: { accept: 'application/json', ...(validator && { 'if-none-match': validator }) },
          readHeadersTimeoutMs: this.opts.snapshotTimeoutMs,
        },
      );
      if (!this.isCurrentReader(tracked.id, reader.token) || timed.controller.signal.aborted) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (res.status === 304 && validator && res.headers.get('etag') === validator) return 'unchanged';
      reader.snapshotTag = undefined;
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const text = await readResponseTextBounded(res, this.opts.maxSnapshotBytes);
      if (text === undefined) return undefined;
      const snapshot = await parseHostSnapshotInSlices(
        tracked.id,
        text,
        this.opts.snapshotSliceSize,
        () => !this.isCurrentReader(tracked.id, reader.token) || timed.controller.signal.aborted,
      );
      const rawTag = res.headers.get('etag');
      const tag = rawTag && /^(?:W\/)?"[a-zA-Z0-9._-]{1,128}"$/.test(rawTag) ? rawTag : undefined;
      return snapshot && { snapshot, tag };
    } catch {
      return undefined;
    } finally {
      if (reader.refreshAbort === timed.controller) reader.refreshAbort = undefined;
      timed.cleanup();
    }
  }

  private bumpVersion(): void {
    this.dataVersion += 1;
    this.cachedMergedRuns = [];
    this.cachedMergedVersion = -1;
    this.cachedMergedHostKey = '';
  }

  private emitImmediately(hostId: string, stateChanged: boolean, indexChanged: boolean): void {
    this.events.emitImmediately(hostId, stateChanged, indexChanged);
  }
}

const indexManagersByServer = new WeakMap<ServerPluginContext, HostRunsIndexManager>();

/** Return the single `HostRunsIndexManager` owned by a `ServerPluginContext`. */
export function getHostRunsIndexManager(
  context: ServerPluginContext,
  options?: HostRunsIndexOptions,
): HostRunsIndexManager {
  let manager = indexManagersByServer.get(context);
  if (!manager) {
    manager = new HostRunsIndexManager(
      context.home,
      options?.supervisor ?? getHostSupervisorManager(context),
      context.workspaceEvents,
      { summaryFeed: context.workspaceSummaryFeed, ...options },
    );
    indexManagersByServer.set(context, manager);
  }
  return manager;
}
