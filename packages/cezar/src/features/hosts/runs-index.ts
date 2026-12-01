/**
 * In-memory multi-host task index manager (`packages/cezar/src/features/hosts/runs-index.ts`,
 * spec § Architecture 5, hearsay-tools/squawk#4541).
 *
 * - Zero config: when `<config>/hosts.json` is empty or absent, creates zero readers, zero
 *   timers, zero network calls, and zero workspace events.
 * - Reaches each connected host strictly through the gateway's `forwardToConnectedHost` helper
 *   (fixed header allowlist, no Cookie/Authorization/Origin, redirect refusal, streaming abort).
 * - Opens `GET /api/v1/workspace/events?runs=summary`, waits for `ready`, then fetches
 *   `GET /api/v1/workspace/runs-index` and reconciles any frames that arrived in between.
 * - On a `seq` gap, a changed `generation`, or a truncated-window boundary move, re-fetches the
 *   host's full index.
 * - When a host leaves `connected` (or its stream drops), keeps its last rows in memory and marks
 *   it `stale: true`. After a main-server restart, offline hosts have `loaded: false`, `stale: true`,
 *   and zero rows.
 * - Removing a host drops its rows and immediately aborts its reader and timers.
 * - Coalesces bursts of row/usage changes into one `hosts-changed` workspace event per non-restarting
 *   `HOST_INDEX_EVENT_COALESCE_MS` (250 ms) window; flushes state/stale/membership changes immediately.
 * - `stop()` synchronously aborts every reader and clears every timer so `server.close()` leaves
 *   zero sockets, timers, or pending requests.
 */
import {
  HOSTS_CHANGED_EVENT,
  type HostEntry,
  type HostRunIndexEntry,
  type HostRunsIndexState,
  type HostState,
  type HostsChangedEvent,
  type HostsRunsIndexResponse,
} from '@open-mercato/cezar-contract/hosts';
import type { ProcessUsage } from '@open-mercato/cezar-contract/runs';
import {
  runsIndexResponseSchema,
  workspaceReadyEventSchema,
  workspaceRunDeletedEventSchema,
  workspaceRunSummaryEventSchema,
  workspaceUsageEventSchema,
  type RunsIndexResponse,
} from '@open-mercato/cezar-contract/workspace-events';
import type { ServerPluginContext, ServerWorkspaceEventsPort } from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import {
  forwardToConnectedHost,
  readResponseTextBounded,
  type ConnectedHostRequestOptions,
} from './gateway.ts';
import { getHostById, readHostsRegistry } from './registry.ts';
import {
  HostIndexStore,
  HostStreamOverlay,
  SseEventParser,
  type HostIndexChange,
  type ParsedSseEvent,
} from './runs-index-patch.ts';
import {
  getHostSupervisorManager,
  type HostRuntimeSnapshot,
  type HostStateChangeEvent,
  type HostStateChangeListener,
} from './supervisor.ts';

/** Non-restarting coalescing window for bursts of remote task row / usage changes. */
export const HOST_INDEX_EVENT_COALESCE_MS = 250;
export const HOST_INDEX_RETRY_INITIAL_MS = 1_000;
export const HOST_INDEX_RETRY_MAX_MS = 30_000;
export const HOST_INDEX_SNAPSHOT_TIMEOUT_MS = 30_000;
export const HOST_INDEX_STREAM_READY_TIMEOUT_MS = 15_000;
export const HOST_INDEX_STREAM_IDLE_TIMEOUT_MS = 45_000;
export const HOST_INDEX_MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;

export interface HostIndexSupervisor {
  onStateChange(listener: HostStateChangeListener): () => void;
  getState(hostId: string): HostRuntimeSnapshot | undefined;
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
  snapshotTimeoutMs?: number | undefined;
  streamReadyTimeoutMs?: number | undefined;
  streamIdleTimeoutMs?: number | undefined;
  maxSnapshotBytes?: number | undefined;
  fetchHost?: HostIndexFetcher | undefined;
}

interface ResolvedIndexOptions {
  readonly coalesceMs: number;
  readonly retryInitialMs: number;
  readonly retryMaxMs: number;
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
  refreshAbort: AbortController | undefined;
  refreshTimer: ReturnType<typeof setTimeout> | undefined;
  refreshInFlight: boolean;
  refreshTrailing: boolean;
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

function hostFingerprint(entry: HostEntry): string {
  return `${entry.sshAlias}\0${entry.port ?? ''}\0${entry.addedAt}`;
}

function createTimedAbort(parent: AbortSignal, timeoutMs: number): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, cleanup: () => undefined };
  }
  parent.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException('Host index request timed out.', 'TimeoutError'));
  }, timeoutMs);
  timer.unref();
  return {
    controller,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

function clearTimer(timer: ReturnType<typeof setTimeout> | undefined): undefined {
  if (timer !== undefined) clearTimeout(timer);
  return undefined;
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseProjectIdField(rawData: string): string | undefined {
  const parsed = parseJsonSafe(rawData) as { id?: unknown } | null | undefined;
  return typeof parsed?.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
}

/**
 * Tracks each saved remote host's task index in memory and emits coalesced `hosts-changed`
 * events on the main server's workspace event bus.
 */
export class HostRunsIndexManager {
  private readonly home: Home;
  private readonly supervisor: HostIndexSupervisor;
  private readonly workspaceEvents: ServerWorkspaceEventsPort;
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

  private pendingEventHostIds = new Set<string>();
  private pendingStateChanged = false;
  private pendingIndexChanged = false;
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    home: Home,
    supervisor: HostIndexSupervisor,
    workspaceEvents: ServerWorkspaceEventsPort,
    options: HostRunsIndexOptions = {},
  ) {
    this.home = home;
    this.supervisor = supervisor;
    this.workspaceEvents = workspaceEvents;
    this.opts = {
      coalesceMs: options.coalesceMs ?? HOST_INDEX_EVENT_COALESCE_MS,
      retryInitialMs: options.retryInitialMs ?? HOST_INDEX_RETRY_INITIAL_MS,
      retryMaxMs: options.retryMaxMs ?? HOST_INDEX_RETRY_MAX_MS,
      snapshotTimeoutMs: options.snapshotTimeoutMs ?? HOST_INDEX_SNAPSHOT_TIMEOUT_MS,
      streamReadyTimeoutMs: options.streamReadyTimeoutMs ?? HOST_INDEX_STREAM_READY_TIMEOUT_MS,
      streamIdleTimeoutMs: options.streamIdleTimeoutMs ?? HOST_INDEX_STREAM_IDLE_TIMEOUT_MS,
      maxSnapshotBytes: options.maxSnapshotBytes ?? HOST_INDEX_MAX_SNAPSHOT_BYTES,
      fetchHost: options.fetchHost ?? forwardToConnectedHost,
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  activeReaderCount(): number {
    return this.readers.size;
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
    this.coalesceTimer = clearTimer(this.coalesceTimer);
    this.pendingEventHostIds.clear();
    this.pendingStateChanged = false;
    this.pendingIndexChanged = false;
    for (const hostId of [...this.readers.keys()]) {
      this.stopReader(hostId);
    }
    for (const tracked of this.hosts.values()) {
      tracked.retryTimer = clearTimer(tracked.retryTimer);
    }
    this.hosts.clear();
    this.bumpVersion();
  }

  /** Synchronize tracked host entries with `<config>/hosts.json` (starts added, drops removed/replaced). */
  reconcile(options: { emitEvents?: boolean } = {}): void {
    const emit = options.emitEvents ?? true;
    const { hosts: saved } = readHostsRegistry(this.home);
    const desired = new Map(saved.map((entry) => [entry.id, entry]));

    for (const [id, tracked] of [...this.hosts.entries()]) {
      const entry = desired.get(id);
      if (!entry) {
        this.dropHost(id);
        if (emit) this.emitImmediately(id, true, true);
        continue;
      }
      const fp = hostFingerprint(entry);
      if (fp !== tracked.fingerprint) {
        this.dropHost(id);
        const replacement = this.createTracked(entry);
        this.hosts.set(id, replacement);
        this.bumpVersion();
        if (emit) this.emitImmediately(id, true, true);
      } else if (tracked.label !== entry.label) {
        tracked.label = entry.label;
        if (emit) this.emitImmediately(id, true, true);
      }
    }

    for (const entry of saved) {
      let tracked = this.hosts.get(entry.id);
      if (!tracked) {
        tracked = this.createTracked(entry);
        this.hosts.set(entry.id, tracked);
        if (emit) this.emitImmediately(entry.id, true, true);
      }
      if (!this.running) continue;
      const runtime = this.supervisor.getState(entry.id);
      const liveState = runtime?.state ?? tracked.state;
      tracked.state = liveState;
      const tunnelPort = this.supervisor.getTunnelPort(entry.id);
      if (liveState === 'connected' && tunnelPort !== undefined) {
        const existing = this.readers.get(entry.id);
        if (!existing || existing.localPort !== tunnelPort) {
          this.stopReader(entry.id);
          tracked.stale = true;
          this.startReader(tracked, tunnelPort);
        }
      } else {
        this.stopReader(entry.id);
        tracked.retryTimer = clearTimer(tracked.retryTimer);
        tracked.stale = true;
      }
    }
  }

  /**
   * Build the `GET /api/v1/hosts/runs-index` response purely from memory without waiting for any
   * host. Reads `<config>/hosts.json` fresh so removed or replaced hosts are never returned.
   */
  getSnapshot(): HostsRunsIndexResponse {
    const loaded = readHostsRegistry(this.home);
    this.pruneRemovedFromDisk(loaded.hosts);

    const hostStates: HostRunsIndexState[] = [];
    const activeEntries: TrackedHostIndex[] = [];
    const hostKeyParts: string[] = [];

    for (const entry of loaded.hosts) {
      const tracked = this.hosts.get(entry.id);
      hostStates.push(this.toHostIndexState(entry, tracked));
      if (tracked && tracked.store.size > 0) {
        activeEntries.push(tracked);
        hostKeyParts.push(entry.id);
      }
    }

    return {
      runs: this.getMergedRuns(activeEntries, hostKeyParts.join('\0')),
      hosts: hostStates,
      ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
    };
  }

  private pruneRemovedFromDisk(saved: readonly HostEntry[]): void {
    const desired = new Map(saved.map((entry) => [entry.id, entry]));
    for (const [id, tracked] of [...this.hosts.entries()]) {
      const entry = desired.get(id);
      if (!entry || hostFingerprint(entry) !== tracked.fingerprint) {
        this.dropHost(id);
      }
    }
  }

  private toHostIndexState(entry: HostEntry, tracked: TrackedHostIndex | undefined): HostRunsIndexState {
    const state = this.supervisor.getState(entry.id)?.state ?? tracked?.state ?? 'unreachable';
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
    const runs = mergeSortedHostRuns(activeEntries);
    this.cachedMergedRuns = runs;
    this.cachedMergedVersion = this.dataVersion;
    this.cachedMergedHostKey = hostKey;
    return runs;
  }

  private createTracked(entry: HostEntry): TrackedHostIndex {
    const state = this.supervisor.getState(entry.id)?.state ?? 'unreachable';
    return {
      id: entry.id,
      label: entry.label,
      fingerprint: hostFingerprint(entry),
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
    const entry = getHostById(this.home, event.hostId).host;
    if (!entry) {
      const hadHost = this.hosts.has(event.hostId);
      this.dropHost(event.hostId);
      if (hadHost) this.emitImmediately(event.hostId, true, true);
      return;
    }

    let tracked = this.hosts.get(event.hostId);
    const fp = hostFingerprint(entry);
    if (!tracked || tracked.fingerprint !== fp) {
      this.dropHost(event.hostId);
      tracked = this.createTracked(entry);
      this.hosts.set(event.hostId, tracked);
    } else {
      tracked.label = entry.label;
    }

    const prevState = event.previousState ?? tracked.state;
    const prevStale = tracked.stale;
    tracked.state = event.state;

    if (event.state === 'connected' && event.localPort !== undefined) {
      const existing = this.readers.get(event.hostId);
      if (!existing || existing.localPort !== event.localPort) {
        this.stopReader(event.hostId);
        tracked.retryTimer = clearTimer(tracked.retryTimer);
        tracked.stale = true;
        this.startReader(tracked, event.localPort);
      }
      this.emitImmediately(event.hostId, true, prevState !== event.state || prevStale !== tracked.stale);
      return;
    }

    // Host is not connected: abort reader, clear retry timer, keep last rows and mark stale.
    this.stopReader(event.hostId);
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    tracked.retryAttempt = 0;
    tracked.stale = true;
    const indexChanged = !prevStale || prevState !== event.state;
    this.emitImmediately(event.hostId, true, indexChanged);
  }

  private isCurrentReader(hostId: string, token: number): boolean {
    return this.running && this.readers.get(hostId)?.token === token;
  }

  private stopReader(hostId: string): void {
    const reader = this.readers.get(hostId);
    if (!reader) return;
    this.readers.delete(hostId);
    reader.readyTimer = clearTimer(reader.readyTimer);
    reader.idleTimer = clearTimer(reader.idleTimer);
    reader.refreshTimer = clearTimer(reader.refreshTimer);
    reader.refreshAbort?.abort();
    reader.refreshAbort = undefined;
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
      refreshAbort: undefined,
      refreshTimer: undefined,
      refreshInFlight: false,
      refreshTrailing: false,
      consecutiveMissedFloor: 0,
      pendingUsage: new Map(),
      removedProjectsDuringFetch: new Set(),
    };
    this.readers.set(tracked.id, reader);
    void this.runReaderLoop(tracked, reader).catch(() => undefined);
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
      if (this.opts.streamReadyTimeoutMs > 0) {
        reader.readyTimer = setTimeout(() => {
          if (!this.isCurrentReader(tracked.id, reader.token)) return;
          reader.abort.abort(new DOMException('Host workspace stream ready timeout.', 'TimeoutError'));
        }, this.opts.streamReadyTimeoutMs);
        reader.readyTimer.unref();
      }

      const res = await this.opts.fetchHost(
        reader.localPort,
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
      reader.readyTimer = clearTimer(reader.readyTimer);
      reader.idleTimer = clearTimer(reader.idleTimer);
      reader.refreshTimer = clearTimer(reader.refreshTimer);
      reader.refreshAbort?.abort();
      reader.refreshAbort = undefined;
      if (bodyReader) {
        await bodyReader.cancel().catch(() => undefined);
        try { bodyReader.releaseLock(); } catch { /* already released */ }
      }
      if (this.isCurrentReader(tracked.id, reader.token)) {
        this.readers.delete(tracked.id);
        this.onReaderEndedWhileConnected(tracked, reader.localPort);
      }
    }
  }

  private onReaderEndedWhileConnected(tracked: TrackedHostIndex, localPort: number): void {
    if (!this.running || this.hosts.get(tracked.id) !== tracked) return;
    const currentState = this.supervisor.getState(tracked.id)?.state ?? tracked.state;
    const currentPort = this.supervisor.getTunnelPort(tracked.id);
    if (currentState !== 'connected' || currentPort === undefined) {
      const wasFresh = !tracked.stale;
      tracked.stale = true;
      if (wasFresh) this.emitImmediately(tracked.id, false, true);
      return;
    }
    const wasFresh = !tracked.stale;
    tracked.stale = true;
    if (wasFresh) this.emitImmediately(tracked.id, false, true);

    const delayMs = Math.min(
      this.opts.retryMaxMs,
      this.opts.retryInitialMs * (2 ** Math.min(10, tracked.retryAttempt)),
    );
    tracked.retryAttempt += 1;
    tracked.retryTimer = clearTimer(tracked.retryTimer);
    tracked.retryTimer = setTimeout(() => {
      tracked.retryTimer = undefined;
      if (!this.running || this.hosts.get(tracked.id) !== tracked) return;
      const latestState = this.supervisor.getState(tracked.id)?.state ?? tracked.state;
      const latestPort = this.supervisor.getTunnelPort(tracked.id);
      if (latestState === 'connected' && latestPort !== undefined) {
        this.startReader(tracked, latestPort);
      } else if (latestState === 'connected' && currentPort === localPort) {
        this.startReader(tracked, localPort);
      }
    }, delayMs);
    tracked.retryTimer.unref();
  }

  private handleSseEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, sse: ParsedSseEvent): void {
    switch (sse.event) {
      case 'ready':
        this.handleReadyEvent(tracked, reader, sse.data);
        return;
      case 'run-summary':
        this.handleRunSummaryEvent(tracked, reader, sse.data);
        return;
      case 'run-deleted':
        this.handleRunDeletedEvent(tracked, reader, sse.data);
        return;
      case 'usage':
        this.handleUsageEvent(tracked, reader, sse.data);
        return;
      case 'project-removed':
        this.handleProjectRemovedEvent(tracked, reader, sse.data);
        return;
      case 'project-added':
      case 'project-ready':
        this.triggerSnapshotRefresh(tracked, reader);
        return;
      default:
        return;
    }
  }

  private handleReadyEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, rawData: string): void {
    reader.readyTimer = clearTimer(reader.readyTimer);
    const decoded = parseJsonSafe(rawData);
    const parsed = workspaceReadyEventSchema.safeParse(decoded);
    if (!parsed.success) {
      reader.abort.abort();
      return;
    }
    const firstReady = reader.overlay.generation === undefined;
    const { generationChanged, missedFrames } = reader.overlay.onReady(parsed.data.generation, parsed.data.seq);
    const snapshotDiffers = tracked.store.generation !== undefined
      && tracked.store.generation !== parsed.data.generation;
    if (firstReady || generationChanged || missedFrames || snapshotDiffers || !tracked.loaded) {
      this.triggerSnapshotRefresh(tracked, reader);
    } else if (tracked.stale) {
      tracked.stale = false;
      this.emitImmediately(tracked.id, false, true);
    }
  }

  private handleRunSummaryEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, rawData: string): void {
    const parsed = workspaceRunSummaryEventSchema.safeParse(parseJsonSafe(rawData));
    if (!parsed.success) return;
    this.applyStreamChange(tracked, reader, {
      type: 'run',
      project: parsed.data.project,
      seq: parsed.data.seq,
      run: parsed.data.run,
    });
  }

  private handleRunDeletedEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, rawData: string): void {
    const parsed = workspaceRunDeletedEventSchema.safeParse(parseJsonSafe(rawData));
    if (!parsed.success) return;
    this.applyStreamChange(tracked, reader, {
      type: 'deleted',
      project: parsed.data.project,
      seq: parsed.data.seq,
      id: parsed.data.id,
    });
  }

  private handleUsageEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, rawData: string): void {
    const parsed = workspaceUsageEventSchema.safeParse(parseJsonSafe(rawData));
    if (!parsed.success) return;
    if (tracked.loaded && tracked.store.generation === reader.overlay.generation) {
      if (tracked.store.applyUsage(parsed.data.project, parsed.data.usage)) {
        this.bumpVersion();
        this.scheduleCoalescedIndexEvent(tracked.id);
      }
    } else {
      reader.pendingUsage.set(parsed.data.project, parsed.data.usage);
    }
  }

  private handleProjectRemovedEvent(tracked: TrackedHostIndex, reader: ActiveHostReader, rawData: string): void {
    const projectId = parseProjectIdField(rawData);
    if (!projectId) return;
    reader.overlay.dropProject(projectId);
    reader.pendingUsage.delete(projectId);
    if (reader.refreshInFlight) reader.removedProjectsDuringFetch.add(projectId);
    if (tracked.loaded && tracked.store.dropProject(projectId)) {
      this.bumpVersion();
      this.scheduleCoalescedIndexEvent(tracked.id);
    }
  }

  private applyStreamChange(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
    change: HostIndexChange,
  ): void {
    const { accepted, gap } = reader.overlay.record(change);
    if (!accepted) return;
    if (tracked.loaded && tracked.store.generation === reader.overlay.generation) {
      const applied = tracked.store.applyChange(change);
      if (applied.changed) {
        this.bumpVersion();
        this.scheduleCoalescedIndexEvent(tracked.id);
      }
      if (gap || applied.reconcile) {
        this.triggerSnapshotRefresh(tracked, reader);
      }
    } else if (gap) {
      this.triggerSnapshotRefresh(tracked, reader);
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
        const snapshot = await this.fetchHostSnapshot(tracked, reader);
        if (!this.isCurrentReader(tracked.id, reader.token) || reader.abort.signal.aborted) return;
        if (!snapshot) {
          const wasFresh = !tracked.stale;
          tracked.stale = true;
          if (wasFresh) this.emitImmediately(tracked.id, false, true);
          reader.abort.abort();
          return;
        }
        const reconciled = reader.overlay.reconcileSnapshot(tracked.store, snapshot);
        if (reconciled.generationMismatch) {
          const wasFresh = !tracked.stale;
          tracked.stale = true;
          if (wasFresh) this.emitImmediately(tracked.id, false, true);
          reader.abort.abort();
          return;
        }
        for (const removedProject of reader.removedProjectsDuringFetch) {
          tracked.store.dropProject(removedProject);
        }
        reader.removedProjectsDuringFetch.clear();
        for (const [project, usage] of reader.pendingUsage) {
          tracked.store.applyUsage(project, usage);
        }
        reader.pendingUsage.clear();

        tracked.retryAttempt = 0;
        const becameLoadedOrFresh = !tracked.loaded || tracked.stale;
        tracked.loaded = true;
        tracked.stale = false;
        this.bumpVersion();

        if (becameLoadedOrFresh) {
          this.emitImmediately(tracked.id, false, true);
        } else {
          this.scheduleCoalescedIndexEvent(tracked.id);
        }

        if (reconciled.needsRefresh) {
          reader.consecutiveMissedFloor += 1;
          if (reader.consecutiveMissedFloor > 2) {
            // Protect against a misbehaving remote whose snapshot eventSeq never catches up.
            reader.abort.abort();
            return;
          }
          reader.refreshTrailing = true;
        } else {
          reader.consecutiveMissedFloor = 0;
        }

        if (!reader.refreshTrailing) return;
      }
    } finally {
      reader.refreshInFlight = false;
    }
  }

  private async fetchHostSnapshot(
    tracked: TrackedHostIndex,
    reader: ActiveHostReader,
  ): Promise<RunsIndexResponse | undefined> {
    const timed = createTimedAbort(reader.abort.signal, this.opts.snapshotTimeoutMs);
    reader.refreshAbort = timed.controller;
    try {
      const res = await this.opts.fetchHost(
        reader.localPort,
        '/api/v1/workspace/runs-index',
        {
          signal: timed.controller.signal,
          headers: { accept: 'application/json' },
          readHeadersTimeoutMs: this.opts.snapshotTimeoutMs,
        },
      );
      if (!this.isCurrentReader(tracked.id, reader.token) || timed.controller.signal.aborted) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const text = await readResponseTextBounded(res, this.opts.maxSnapshotBytes);
      if (text === undefined) return undefined;
      let decoded: unknown;
      try {
        decoded = JSON.parse(text);
      } catch {
        return undefined;
      }
      const parsed = runsIndexResponseSchema.safeParse(decoded);
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    } finally {
      if (reader.refreshAbort === timed.controller) reader.refreshAbort = undefined;
      timed.cleanup();
    }
  }

  private bumpVersion(): void {
    this.dataVersion += 1;
  }

  private emitImmediately(hostId: string, stateChanged: boolean, indexChanged: boolean): void {
    if (!stateChanged && !indexChanged) return;
    this.pendingEventHostIds.add(hostId);
    if (stateChanged) this.pendingStateChanged = true;
    if (indexChanged) this.pendingIndexChanged = true;
    this.flushPendingEvents();
  }

  private scheduleCoalescedIndexEvent(hostId: string): void {
    this.pendingEventHostIds.add(hostId);
    this.pendingIndexChanged = true;
    if (this.opts.coalesceMs <= 0) {
      this.flushPendingEvents();
      return;
    }
    if (this.coalesceTimer !== undefined) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined;
      this.flushPendingEvents();
    }, this.opts.coalesceMs);
    this.coalesceTimer.unref();
  }

  private flushPendingEvents(): void {
    this.coalesceTimer = clearTimer(this.coalesceTimer);
    if (this.pendingEventHostIds.size === 0) return;
    const payload: HostsChangedEvent = {
      hostIds: [...this.pendingEventHostIds],
      stateChanged: this.pendingStateChanged,
      indexChanged: this.pendingIndexChanged,
    };
    this.pendingEventHostIds.clear();
    this.pendingStateChanged = false;
    this.pendingIndexChanged = false;
    this.workspaceEvents.emit(HOSTS_CHANGED_EVENT, payload);
  }
}

function mergeSortedHostRuns(entries: readonly TrackedHostIndex[]): HostRunIndexEntry[] {
  if (entries.length === 0) return [];
  if (entries.length === 1) return [...entries[0]!.store.getSortedRuns()];
  const merged: HostRunIndexEntry[] = [];
  for (const entry of entries) {
    for (const row of entry.store.getSortedRuns()) {
      merged.push(row);
    }
  }
  merged.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return merged;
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
      getHostSupervisorManager(context),
      context.workspaceEvents,
      options,
    );
    indexManagersByServer.set(context, manager);
  }
  return manager;
}
