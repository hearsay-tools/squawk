import type { QueryClient } from '@tanstack/react-query'
import type {
  HostsProjectsResponse,
  HostsRunsIndexResponse,
  ProcessUsage,
  ProjectsResponse,
  RunsIndexResponse,
} from '@open-mercato/cezar-api-client'

import { pruneIndexThreads } from '@/lib/last-thread'
import { isHostPrefixed } from '@/lib/host-context'
import { getMainHostsRunsIndex } from './client-hosts'
import { createWorkspaceSeqFence, type HostRunDeltaEvent, type WorkspaceRunEvent } from './events'
import {
  applyHostsIndexBatch,
  applyIndexBatch,
  applyOwnershipFrames,
  confirmOwnership,
  createIndexOverlay,
  dropIndexProject,
  mergeHostIndexSlice,
  mergeHostsIndexSnapshot,
  mergeIndexSnapshot,
  mergeOwnership,
  overlayDetach,
  overlayDropProject,
  overlayReady,
  overlayRecord,
  pruneOverlay,
  reuseHostsSnapshotIdentity,
  reuseSnapshotIdentity,
  type HostIndexChange,
  type HostProjectKnown,
  type IndexChange,
  type IndexOverlay,
  type OwnershipFloors,
} from './runs-index-cache'

/**
 * The workspace and remote-host runs indexes, kept current from the workspace stream
 * (hearsay-tools/cezarion#2729, hearsay-tools/squawk#4541).
 *
 * Each `run-summary`, `run-deleted`, `usage`, `host-run-summary`, `host-run-deleted`, and
 * `host-usage` frame patches its cached index with no request. Both indexes share one write
 * scheduler (leading animation frame, then `RUNS_INDEX_WRITE_INTERVAL_MS` minimum interval)
 * and one reconciliation coordinator (`RUNS_INDEX_RECONCILE_HOLD_MS` coalescing hold, single
 * in-flight read plus one trailing read).
 */

/** The query key of `useRunsIndex`. Kept here so this module does not import `queries.ts`. */
export const RUNS_INDEX_QUERY_KEY = ['workspace', 'runs-index'] as const
/** The query key of `useHostsRunsIndex`. Kept here so this module does not import `hosts.ts`. */
export const HOSTS_RUNS_INDEX_QUERY_KEY = ['main', 'hosts', 'runs-index'] as const
const PROJECTS_QUERY_KEY = ['workspace', 'projects'] as const
const HOSTS_PROJECTS_QUERY_KEY = ['main', 'hosts', 'projects'] as const

/** How long an event-driven reconciliation waits for more triggers before it fires. The wait
 *  holds its first deadline, so sustained events cannot postpone it. */
export const RUNS_INDEX_RECONCILE_HOLD_MS = 400

/** The visible-only backstop read of the runs index (D2): one per minute per coordination group. */
export const RUNS_INDEX_BACKSTOP_MS = 60_000

/** A hidden document runs no animation frames. Patches still land within this bound. */
const FLUSH_FALLBACK_MS = 100

/** The shortest time between two index writes. Each write re-renders every index reader. */
export const RUNS_INDEX_WRITE_INTERVAL_MS = 250

type QueuedPatch =
  /** `generation`: the stream generation the frame came from. A patch never crosses a restart. */
  | { type: 'change'; change: IndexChange; generation: string | undefined }
  | { type: 'usage'; project: string; usage: Readonly<Record<string, ProcessUsage>>; generation: string | undefined }

type QueuedHostPatch =
  | { type: 'change'; change: HostIndexChange; generation: string | undefined }
  | { type: 'usage'; hostId: string; project: string; usage: Readonly<Record<string, ProcessUsage>>; generation: string | undefined }

export interface RunsIndexSync {
  /** The stream attached: `ready` names its generation and last frame number. */
  ready(generation: string, seq: number): void
  /** A new stream attachment, or a dropped one: its generation is unknown until a `ready`. */
  detach(): void
  /** One run frame of `project`. `gap` is true when the stream's seq fence saw lost frames. */
  run(project: string, event: WorkspaceRunEvent, gap?: boolean): void
  /** One project's usage tick. */
  usage(project: string, usage: Readonly<Record<string, ProcessUsage>>): void
  /** The project left the registry: drop its rows now, with no request. Until the project is
   *  added again (`restoreProject`), no snapshot, from any source, and no frame brings it back. */
  dropProject(project: string): void
  /** The project was added (again): its rows may enter the index. */
  restoreProject(project: string): void
  /**
   * Who recovers a frame of unknown generation. The handler returns true when it took the
   * recovery (the shared workspace source asks its worker for the stream's `ready`); the sync
   * then reads the index once when that `ready` arrives. Without a handler, or when it returns
   * false, the sync asks for one fenced reconciliation at once.
   */
  setUnknownGenerationHandler(handler: (() => boolean) | undefined): void
  /** A shared read uses the same manual cache setter as an optimistic edit. */
  onSnapshot(listener: (index: RunsIndexResponse) => void): void
  /** Fence a snapshot. Every index snapshot passes here before it reaches the cache. */
  merge(snapshot: RunsIndexResponse, readAt?: number): RunsIndexResponse
  /**
   * Ask for a full snapshot. At most one runs at a time, plus one trailing request for triggers
   * that arrive while it runs. `hold` waits `RUNS_INDEX_RECONCILE_HOLD_MS` first, to coalesce a
   * burst; the wait never restarts.
   */
  reconcile(options?: { hold?: boolean }): Promise<void>
  /** Apply the queued patches now. */
  flush(): void
  /** Cancel timers and queued patches. The overlay stays with the query client. */
  stop(): void
}

export interface HostsRunsIndexSync {
  /** The main server's workspace stream attached with `generation`. */
  ready(generation: string): void
  /** The stream detached or dropped: generation is unknown until the next `ready`. */
  detach(): void
  /** One `host-run-summary` or `host-run-deleted` delta frame. */
  run(event: HostRunDeltaEvent): void
  /** One remote host project's live usage tick (`host-usage`). */
  usage(hostId: string, project: string, usage: Readonly<Record<string, ProcessUsage>>): void
  setUnknownGenerationHandler(handler: (() => boolean) | undefined): void
  /** The read of one host uses the same manual cache setter as an optimistic edit. */
  onSnapshot(listener: (index: HostsRunsIndexResponse) => void): void
  /** Read and fence a full `GET /api/v1/hosts/runs-index` snapshot through the single-reader lane. */
  fetchFull(signal?: AbortSignal): Promise<HostsRunsIndexResponse>
  /** Fence a full `GET /api/v1/hosts/runs-index` snapshot before it enters the cache. */
  merge(snapshot: HostsRunsIndexResponse): HostsRunsIndexResponse
  /** Ask for a full `GET /api/v1/hosts/runs-index` snapshot (only when observed or cached). */
  reconcile(options?: { hold?: boolean }): Promise<void>
  /** Ask for targeted `GET /api/v1/hosts/runs-index?hostId=<id>` updates for specific hosts. */
  reconcileHosts(hostIds: readonly string[], options?: { hold?: boolean }): Promise<void>
  /** Slow finite-transport refresh: reads one host at a time when warm, or full index when cold. */
  reconcileFinite(): Promise<void>
  /** Apply queued patches now. */
  flush(): void
  /** Cancel timers and queued patches. */
  stop(): void
}

const syncs = new WeakMap<QueryClient, RunsIndexSync>()
const hostSyncs = new WeakMap<QueryClient, HostsRunsIndexSync>()

/** The one index sync of a query client, created on first use. */
export function runsIndexSync(queryClient: QueryClient): RunsIndexSync {
  let sync = syncs.get(queryClient)
  if (!sync) {
    sync = createRunsIndexSync(queryClient)
    syncs.set(queryClient, sync)
  }
  return sync
}

/** The one remote-hosts index sync of a query client, created on first use. */
export function hostsRunsIndexSync(queryClient: QueryClient): HostsRunsIndexSync {
  let sync = hostSyncs.get(queryClient)
  if (!sync) {
    sync = createHostsRunsIndexSync(queryClient)
    hostSyncs.set(queryClient, sync)
  }
  return sync
}

/** The shared live read's merge hook (`useLiveRead`): a poll answer is a snapshot like any other. */
export function mergeRunsIndexRead(value: unknown, queryClient: QueryClient): unknown {
  if (typeof value !== 'object' || value === null || !Array.isArray((value as { runs?: unknown }).runs)) return value
  return runsIndexSync(queryClient).merge(value as RunsIndexResponse)
}

function registryOf(queryClient: QueryClient): ReadonlySet<string> | undefined {
  const projects = queryClient.getQueryData<ProjectsResponse>(PROJECTS_QUERY_KEY)?.projects
  return projects ? new Set(projects.map((project) => project.id)) : undefined
}

// A local CLI edit bypasses SSE. Reuse the root task snapshot, not another host poll.
function refreshLocalProjectLists(client: QueryClient, before: RunsIndexResponse | undefined, after: RunsIndexResponse): void {
  if (!before?.projectsDigest || !after.projectsDigest || before.projectsDigest === after.projectsDigest) return
  if (isHostPrefixed() || !client.getQueryData<HostsProjectsResponse>(HOSTS_PROJECTS_QUERY_KEY)?.hosts.length) return
  void client.invalidateQueries({ queryKey: PROJECTS_QUERY_KEY })
  void client.invalidateQueries({ queryKey: HOSTS_PROJECTS_QUERY_KEY, exact: true })
}

function hostProjectsLookup(queryClient: QueryClient): HostProjectKnown | undefined {
  const hosts = queryClient.getQueryData<HostsProjectsResponse>(HOSTS_PROJECTS_QUERY_KEY)?.hosts
  if (!hosts) return undefined
  const byHost = new Map<string, ReadonlySet<string>>()
  for (const host of hosts) {
    if (host.projects !== null) byHost.set(host.id, new Set(host.projects.map((project) => project.id)))
  }
  return (hostId, project) => byHost.get(hostId)?.has(project)
}

/**
 * The cached index when it is known to be newer than a late snapshot, which then must not replace
 * it (the merge has already asked for a reconciliation).
 */
function newerCached<T extends { generation?: string | undefined; eventSeq?: number | undefined }>(
  current: T | undefined,
  snapshot: T,
  stream: string | undefined,
): T | undefined {
  if (!current || typeof current.eventSeq !== 'number' || typeof snapshot.eventSeq !== 'number') return undefined
  if (current.generation === snapshot.generation) return snapshot.eventSeq < current.eventSeq ? current : undefined
  return stream !== undefined && current.generation === stream && snapshot.generation !== stream ? current : undefined
}

function toChange(project: string, event: WorkspaceRunEvent): IndexChange {
  return event.type === 'run-summary'
    ? { type: 'run', project, seq: event.seq, run: event.summary }
    : { type: 'deleted', project, seq: event.seq, id: event.id }
}

function toHostChange(event: HostRunDeltaEvent): HostIndexChange {
  return event.type === 'host-run-summary'
    ? { type: 'run', hostId: event.hostId, project: event.project, seq: event.seq, run: event.summary }
    : { type: 'deleted', hostId: event.hostId, project: event.project, seq: event.seq, id: event.id }
}

/**
 * Shared leading-edge + minimum-interval batch write scheduler used by both local and remote-host
 * index syncs. A scheduled flush is never moved, so a stream that never goes quiet cannot postpone it.
 */
function createBatchScheduler(onFlush: () => void) {
  let frame: number | undefined
  let fallback: ReturnType<typeof setTimeout> | undefined
  let lastWrite = -Infinity

  const cancelPending = (): void => {
    if (frame !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
    frame = undefined
    clearTimeout(fallback)
    fallback = undefined
  }

  return {
    markWrite(): void {
      lastWrite = Date.now()
    },
    cancelPending,
    schedule(): void {
      if (fallback !== undefined) return
      const wait = lastWrite + RUNS_INDEX_WRITE_INTERVAL_MS - Date.now()
      if (wait > 0) {
        fallback = setTimeout(onFlush, wait)
        return
      }
      fallback = setTimeout(onFlush, FLUSH_FALLBACK_MS)
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(onFlush)
    },
  }
}

/**
 * Shared single-flight + trailing + coalescing-hold reconciliation coordinator for both indexes.
 */
function createReconcileCoordinator(runOnce: () => Promise<void>) {
  let hold: ReturnType<typeof setTimeout> | undefined
  let inFlight: Promise<void> | undefined
  let trailing = false

  const fire = (): Promise<void> => {
    clearTimeout(hold)
    hold = undefined
    const current: Promise<void> = runOnce().catch(() => undefined).finally(() => {
      if (inFlight !== current) return
      inFlight = undefined
      if (trailing) {
        trailing = false
        void fire()
      }
    })
    inFlight = current
    return current
  }

  return {
    isInFlight(): boolean {
      return inFlight !== undefined
    },
    reconcile(options: { hold?: boolean } = {}): Promise<void> {
      if (inFlight) {
        trailing = true
        return inFlight
      }
      if (options.hold) {
        hold ??= setTimeout(() => { void fire() }, RUNS_INDEX_RECONCILE_HOLD_MS)
        return Promise.resolve()
      }
      return fire()
    },
    stop(): void {
      clearTimeout(hold)
      hold = undefined
      trailing = false
    },
  }
}

/**
 * Invalidate an exact query key, cancelling any in-flight cold read first so a trigger that arrived
 * during the first load never reuses a pre-trigger response.
 */
function invalidateIndexQuery(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  const cold = query !== undefined && query.state.data === undefined && query.state.fetchStatus !== 'idle'
  return cold
    ? queryClient.cancelQueries({ queryKey, exact: true }).then(() => queryClient.invalidateQueries({ queryKey }))
    : queryClient.invalidateQueries({ queryKey })
}

export function createRunsIndexSync(queryClient: QueryClient): RunsIndexSync {
  let onSnapshot: ((index: RunsIndexResponse) => void) | undefined
  const overlay: IndexOverlay<IndexChange> = createIndexOverlay()
  const ownershipFloors: OwnershipFloors = new Map()
  let queue: QueuedPatch[] = []
  const removed = new Set<string>()
  let unknownAsked = false
  let unknownHandler: (() => boolean) | undefined
  let awaitingReady = false

  const cached = () => queryClient.getQueryData<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY)
  const reconciler = createReconcileCoordinator(() => invalidateIndexQuery(queryClient, RUNS_INDEX_QUERY_KEY))

  const unknownGeneration = (): void => {
    if (unknownAsked) return
    unknownAsked = true
    if (unknownHandler?.()) {
      awaitingReady = true
      return
    }
    void reconciler.reconcile({ hold: true })
  }

  const flush = (): void => {
    scheduler.cancelPending()
    const patches = queue
    queue = []
    const data = cached()
    if (!data || patches.length === 0) return
    const registry = registryOf(queryClient)
    const current = patches.filter((patch) => patch.generation === data.generation
      && !removed.has(patch.type === 'usage' ? patch.project : patch.change.project))
    // Fence against the original snapshot, not earlier patches in this flush.
    const applicable = current.filter((patch) => patch.type === 'usage' || patch.change.seq > data.eventSeq)
    const { index, reconcile: needsReconcile } = applyIndexBatch(data, applicable, registry)
    const frames = current.flatMap((patch) => patch.type === 'change' ? [patch.change] : [])
    const openWorkers = applyOwnershipFrames(data.openWorkers, frames, data, ownershipFloors)
    const next = openWorkers && openWorkers !== data.openWorkers ? { ...index, openWorkers } : index
    if (next !== data) write(next)
    if (needsReconcile) void reconciler.reconcile({ hold: true })
  }

  const scheduler = createBatchScheduler(flush)
  const write = (next: RunsIndexResponse): void => {
    scheduler.markWrite()
    queryClient.setQueryData<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY, next)
  }

  return {
    ready(generation, seq) {
      overlayReady(overlay, generation, seq)
      unknownAsked = false
      if (awaitingReady) {
        awaitingReady = false
        void reconciler.reconcile({ hold: true })
      }
    },
    detach() {
      overlayDetach(overlay)
    },
    run(project, event, gap = false) {
      if (removed.has(project)) return
      const change = toChange(project, event)
      if (!overlayRecord(overlay, change, gap)) {
        unknownGeneration()
        return
      }
      queue.push({ type: 'change', change, generation: overlay.stream })
      scheduler.schedule()
    },
    usage(project, usage) {
      if (removed.has(project)) return
      if (overlay.stream === undefined) {
        unknownGeneration()
        return
      }
      queue.push({ type: 'usage', project, usage, generation: overlay.stream })
      scheduler.schedule()
    },
    dropProject(project) {
      removed.add(project)
      overlayDropProject(overlay, project)
      ownershipFloors.delete(project)
      queue = queue.filter((patch) => (patch.type === 'change' ? patch.change.project : patch.project) !== project)
      const data = cached()
      if (!data) return
      const next = dropIndexProject(data, project)
      if (next !== data) write(next)
    },
    setUnknownGenerationHandler(handler) {
      unknownHandler = handler
    },
    restoreProject(project) {
      removed.delete(project)
    },
    onSnapshot(listener) { onSnapshot = listener },
    merge(snapshot, readAt) {
      const current = cached()
      const registry = registryOf(queryClient)
      const openWorkers = mergeOwnership(overlay, current, snapshot, ownershipFloors)
      const result = mergeIndexSnapshot(overlay, openWorkers ? { ...snapshot, openWorkers } : snapshot, registry)
      for (const project of removed) result.index = dropIndexProject(result.index, project)
      // The snapshot is still being written; the next reconciliation must start after it.
      if (result.reconcile) queueMicrotask(() => { void reconciler.reconcile({ hold: true }) })
      const newer = newerCached(current, snapshot, overlay.stream)
      if (!newer) {
        confirmOwnership(ownershipFloors, snapshot)
        pruneIndexThreads(result.index, registry, readAt)
      }
      const next = newer ?? reuseSnapshotIdentity(current, result.index)
      // A late answer may return the optimistic cache object. It proves nothing about it.
      if (!newer) onSnapshot?.(next)
      refreshLocalProjectLists(queryClient, current, next)
      return next
    },
    reconcile: reconciler.reconcile,
    flush,
    stop() {
      scheduler.cancelPending()
      reconciler.stop()
      queue = []
    },
  }
}

/** Bounded backoff schedule (ms) when a targeted `?hostId=` slice read rejects. */
export const SLICE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
/** Slow steady-state retry (ms) after fast backoff is spent so a connected host never stays stale for good. */
export const SLICE_SLOW_RETRY_MS = 60_000

function markHostStaleInCache(queryClient: QueryClient, hostId: string): void {
  queryClient.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, (current) => {
    if (!current) return current
    const target = current.hosts.find((host) => host.id === hostId)
    if (!target || target.stale) return current
    return {
      ...current,
      hosts: current.hosts.map((host) => (host.id === hostId ? { ...host, stale: true } : host)),
    }
  })
}

/**
 * Remote-host runs index sync (`GET /api/v1/hosts/runs-index`), sharing the same overlay, seq
 * fence, write cadence, and reconciliation coordinator as the local index.
 *
 * Uses one serialized HTTP reader at a time so full reads and per-host `?hostId=<id>` slices
 * never overlap: a slice asked for while a full read is in flight waits until that full answer
 * is applied, and a full read asked for while a slice is in flight waits for the single in-flight
 * slice call to settle (stopping the remaining batch) before sending its full request.
 */
export function createHostsRunsIndexSync(
  queryClient: QueryClient,
  fetchHostSlice: (hostId: string) => Promise<HostsRunsIndexResponse> = (hostId) => getMainHostsRunsIndex({ hostId }),
  sliceRetryDelaysMs: readonly number[] = SLICE_RETRY_DELAYS_MS,
  sliceSlowRetryMs: number = SLICE_SLOW_RETRY_MS,
  fetchFullIndex: (signal?: AbortSignal) => Promise<HostsRunsIndexResponse> = (signal) => getMainHostsRunsIndex({ signal }),
): HostsRunsIndexSync {
  const overlay: IndexOverlay<HostIndexChange> = createIndexOverlay()
  const seqFence = createWorkspaceSeqFence()
  const perHostEventSeq = new Map<string, number>()
  const sliceRetries = new Map<string, number>()
  const sliceRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let fullRetryAttempt = 0
  let fullRetryTimer: ReturnType<typeof setTimeout> | undefined
  let queue: QueuedHostPatch[] = []
  let unknownAsked = false
  let unknownHandler: (() => boolean) | undefined
  let awaitingReady = false
  let reconciledSinceDetach = false
  let projectsRefreshPending = false
  let onSnapshot: ((index: HostsRunsIndexResponse) => void) | undefined
  let sliceHold: ReturnType<typeof setTimeout> | undefined
  let activeSlice: Promise<void> | undefined
  let activeFull: Promise<void> | undefined
  let fullQueued = false
  let stopEpoch = 0
  let hostQueueVersion = 0
  let pendingImmediate = false
  const pendingHosts = new Map<string, number>()

  const cached = () => queryClient.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)
  const indexQuery = () => queryClient.getQueryCache().find({ queryKey: HOSTS_RUNS_INDEX_QUERY_KEY, exact: true })

  const refreshHostsProjectsOnce = (): void => {
    if (projectsRefreshPending) return
    projectsRefreshPending = true
    void queryClient.invalidateQueries({ queryKey: HOSTS_PROJECTS_QUERY_KEY, exact: true }).finally(() => {
      projectsRefreshPending = false
    })
  }

  const clearRetryTimer = (hostId: string): void => {
    const timer = sliceRetryTimers.get(hostId)
    if (timer !== undefined) {
      clearTimeout(timer)
      sliceRetryTimers.delete(hostId)
    }
  }

  const clearFullRetry = (): void => {
    if (fullRetryTimer !== undefined) {
      clearTimeout(fullRetryTimer)
      fullRetryTimer = undefined
    }
    fullRetryAttempt = 0
  }

  const clearAllRetries = (): void => {
    for (const timer of sliceRetryTimers.values()) clearTimeout(timer)
    sliceRetryTimers.clear()
    sliceRetries.clear()
    clearFullRetry()
  }

  const reconciler = createReconcileCoordinator(() => {
    const query = indexQuery()
    if (!query) return Promise.resolve()
    reconciledSinceDetach = true
    return invalidateIndexQuery(queryClient, HOSTS_RUNS_INDEX_QUERY_KEY)
  })

  const unknownGeneration = (): void => {
    if (unknownAsked) return
    unknownAsked = true
    if (unknownHandler?.()) {
      awaitingReady = true
      return
    }
    void reconciler.reconcile({ hold: true })
  }

  const armFullRetry = (): void => {
    if ((indexQuery()?.getObserversCount() ?? 0) === 0) return
    const delayMs = sliceRetryDelaysMs[fullRetryAttempt] ?? sliceSlowRetryMs
    fullRetryAttempt += 1
    if (fullRetryTimer !== undefined) clearTimeout(fullRetryTimer)
    fullRetryTimer = setTimeout(() => {
      fullRetryTimer = undefined
      void reconciler.reconcile()
    }, delayMs)
  }

  const armSliceRetry = (hostId: string): void => {
    if ((indexQuery()?.getObserversCount() ?? 0) === 0) return
    const attempt = sliceRetries.get(hostId) ?? 0
    const delayMs = sliceRetryDelaysMs[attempt] ?? sliceSlowRetryMs
    sliceRetries.set(hostId, attempt + 1)
    clearRetryTimer(hostId)
    sliceRetryTimers.set(
      hostId,
      setTimeout(() => {
        sliceRetryTimers.delete(hostId)
        void reconcileHosts([hostId])
      }, delayMs),
    )
  }

  const scheduleSliceRetry = (hostId: string): void => {
    markHostStaleInCache(queryClient, hostId)
    armSliceRetry(hostId)
  }

  const applySliceResult = (hostId: string, slice: HostsRunsIndexResponse): boolean => {
    const current = cached()
    if (!current) return false
    if (slice.generation !== current.generation || (overlay.stream !== undefined && overlay.stream !== slice.generation)) {
      void reconciler.reconcile()
      return true
    }
    const hostFloor = perHostEventSeq.get(hostId) ?? current.eventSeq
    if (slice.eventSeq < hostFloor) {
      // Older than the floor already merged for this host: drop it and back off before retrying.
      scheduleSliceRetry(hostId)
      return false
    }
    const merged = mergeHostIndexSlice(current, slice, hostId, overlay, hostProjectsLookup(queryClient))
    if (merged.fullReconcile) {
      void reconciler.reconcile()
      return true
    }
    const mergedHost = merged.index.hosts.find((host) => host.id === hostId)
    if (mergedHost) {
      perHostEventSeq.set(hostId, slice.eventSeq)
      if (mergedHost.state === 'connected' && mergedHost.stale) {
        armSliceRetry(hostId)
      } else {
        clearRetryTimer(hostId)
        sliceRetries.delete(hostId)
      }
    } else {
      clearRetryTimer(hostId)
      sliceRetries.delete(hostId)
      perHostEventSeq.delete(hostId)
    }
    // Never seed the global `seqFence` from a per-host slice: lost frames of another host below
    // `slice.eventSeq` must still raise a gap. Only full reads advance the global fence.
    const nextIndex = reuseHostsSnapshotIdentity(current, merged.index)
    if (nextIndex !== current) write(nextIndex)
    onSnapshot?.(nextIndex)
    if (merged.reconcileHosts.length > 0) {
      void reconcileHosts(merged.reconcileHosts, { hold: true })
    }
    return false
  }

  const readyForSlices = (options: { hold?: boolean } = {}): Promise<void> | undefined => {
    const query = indexQuery()
    if (!query) return Promise.resolve()
    if (query.getObserversCount() === 0) {
      void queryClient.invalidateQueries({ queryKey: HOSTS_RUNS_INDEX_QUERY_KEY, exact: true, refetchType: 'none' })
      return Promise.resolve()
    }
    if (!cached()) return reconciler.reconcile(options)
    return undefined
  }

  const waitForFullCommit = (): Promise<void> => {
    const query = indexQuery()
    if (!query || query.state.fetchStatus !== 'fetching') return Promise.resolve()
    return new Promise<void>((resolve) => {
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.query !== query) return
        if (query.state.fetchStatus !== 'fetching') {
          unsubscribe()
          resolve()
        }
      })
    })
  }

  const fireSlices = (): Promise<void> => {
    clearTimeout(sliceHold)
    sliceHold = undefined
    const epoch = stopEpoch
    if (activeFull || fullQueued) {
      return (activeFull ?? Promise.resolve()).then(() => {
        if (stopEpoch !== epoch || pendingHosts.size === 0) return
        return fireSlices()
      })
    }
    if (activeSlice) return activeSlice
    const batch = [...pendingHosts.entries()]
    pendingHosts.clear()
    pendingImmediate = false
    if (batch.length === 0) return Promise.resolve()
    const blocked = readyForSlices()
    if (blocked) return blocked
    // Fetch one host slice at a time to avoid bursting the main server and SSH tunnels.
    const requeueRemaining = (fromIndex: number): void => {
      for (let j = fromIndex; j < batch.length; j += 1) {
        const [remId, remVer] = batch[j]!
        if (!pendingHosts.has(remId)) pendingHosts.set(remId, remVer)
      }
    }
    const current: Promise<void> = (async () => {
      for (let i = 0; i < batch.length; i += 1) {
        const [hostId] = batch[i]!
        if (stopEpoch !== epoch) break
        if (fullQueued) {
          requeueRemaining(i)
          break
        }
        try {
          const slice = await fetchHostSlice(hostId)
          if (stopEpoch !== epoch) break
          if (applySliceResult(hostId, slice)) {
            requeueRemaining(i + 1)
            break
          }
        } catch {
          if (stopEpoch === epoch) {
            if (fullQueued) {
              requeueRemaining(i)
              break
            }
            scheduleSliceRetry(hostId)
          }
        }
      }
    })().finally(() => {
      if (activeSlice !== current) return
      activeSlice = undefined
      if (!fullQueued && !activeFull && stopEpoch === epoch && pendingHosts.size > 0) {
        if (pendingImmediate) {
          void fireSlices()
        } else {
          sliceHold ??= setTimeout(() => { void fireSlices() }, RUNS_INDEX_RECONCILE_HOLD_MS)
        }
      }
    })
    activeSlice = current
    return current
  }

  const reconcileHosts = (hostIds: readonly string[], options: { hold?: boolean } = {}): Promise<void> => {
    if (hostIds.length === 0) return Promise.resolve()
    const blocked = readyForSlices(options)
    if (blocked) return blocked
    for (const id of hostIds) pendingHosts.set(id, ++hostQueueVersion)
    if (!options.hold) pendingImmediate = true
    if (activeSlice) return activeSlice
    if (options.hold && !pendingImmediate && !activeFull && !fullQueued) {
      sliceHold ??= setTimeout(() => { void fireSlices() }, RUNS_INDEX_RECONCILE_HOLD_MS)
      return Promise.resolve()
    }
    return fireSlices()
  }

  const flush = (): void => {
    scheduler.cancelPending()
    const patches = queue
    queue = []
    const data = cached()
    if (!data || patches.length === 0) return
    const applicable = patches.filter((patch) => {
      if (patch.generation !== data.generation) return false
      if (patch.type === 'usage') return true
      const floorSeq = perHostEventSeq.get(patch.change.hostId) ?? data.eventSeq
      return patch.change.seq > floorSeq
    })
    const { index: next, reconcileHosts: hostsToReconcile, refreshProjects } = applyHostsIndexBatch(
      data,
      applicable,
      hostProjectsLookup(queryClient),
    )
    if (next !== data) write(next)
    if (refreshProjects) refreshHostsProjectsOnce()
    if (hostsToReconcile.length > 0) void reconcileHosts(hostsToReconcile, { hold: true })
  }

  const scheduler = createBatchScheduler(flush)
  const write = (next: HostsRunsIndexResponse): void => {
    scheduler.markWrite()
    queryClient.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, next)
  }

  const syncFullRetries = (hosts: HostsRunsIndexResponse['hosts']): void => {
    const staleConnected = new Set(
      hosts.filter((host) => host.state === 'connected' && host.stale).map((host) => host.id),
    )
    for (const id of [...sliceRetryTimers.keys()]) {
      if (!staleConnected.has(id)) {
        clearRetryTimer(id)
        sliceRetries.delete(id)
      }
    }
    for (const id of [...sliceRetries.keys()]) {
      if (!staleConnected.has(id)) sliceRetries.delete(id)
    }
    for (const id of staleConnected) {
      if (!sliceRetryTimers.has(id)) armSliceRetry(id)
    }
  }

  const applyFullSnapshot = (snapshot: HostsRunsIndexResponse): HostsRunsIndexResponse => {
    const current = cached()
    const result = mergeHostsIndexSnapshot(overlay, snapshot, hostProjectsLookup(queryClient))
    const chosen = newerCached(current, snapshot, overlay.stream)
    const next = chosen ?? (() => {
      // Single-reader serialization ensures this full request started after every prior slice
      // finished, so no per-host floor can outrun `snapshot.eventSeq`.
      perHostEventSeq.clear()
      syncFullRetries(result.index.hosts)
      if (overlay.stream === snapshot.generation || overlay.lastStream === snapshot.generation) {
        seqFence.seed(snapshot.eventSeq)
      }
      return reuseHostsSnapshotIdentity(current, result.index)
    })()
    const epoch = stopEpoch
    if (result.refreshProjects) queueMicrotask(() => { if (stopEpoch === epoch) refreshHostsProjectsOnce() })
    if (result.reconcile) queueMicrotask(() => { if (stopEpoch === epoch) void reconciler.reconcile({ hold: true }) })
    else if (result.reconcileHosts.length > 0) queueMicrotask(() => { if (stopEpoch === epoch) void reconcileHosts(result.reconcileHosts, { hold: true }) })
    return next
  }

  const fetchFull = (signal?: AbortSignal): Promise<HostsRunsIndexResponse> => {
    fullQueued = true
    clearTimeout(sliceHold)
    sliceHold = undefined
    const epoch = stopEpoch
    const priorFull = activeFull
    const priorSlice = activeSlice
    const run = (async (): Promise<HostsRunsIndexResponse> => {
      if (priorFull) await priorFull
      if (priorSlice) await priorSlice.catch(() => undefined)
      if (stopEpoch !== epoch || signal?.aborted) {
        throw signal?.reason ?? new DOMException('Aborted', 'AbortError')
      }
      // Only retire hosts queued up to `coveredVersion` AFTER the full HTTP read succeeds, so a
      // rejected full read never discards interrupted or pending per-host slices.
      const coveredVersion = hostQueueVersion
      let snapshot: HostsRunsIndexResponse
      try {
        snapshot = await fetchFullIndex(signal)
      } catch (error) {
        if (stopEpoch === epoch && !signal?.aborted) armFullRetry()
        throw error
      }
      if (stopEpoch !== epoch || signal?.aborted) {
        throw signal?.reason ?? new DOMException('Aborted', 'AbortError')
      }
      clearFullRetry()
      for (const [id, ver] of [...pendingHosts.entries()]) {
        if (ver <= coveredVersion) pendingHosts.delete(id)
      }
      return applyFullSnapshot(snapshot)
    })()
    let settled!: Promise<void>
    // Wait for TanStack Query to commit the snapshot on success before clearing the full-read lock;
    // on rejection release immediately so TanStack Query's own retry never deadlocks behind `priorFull`.
    settled = run.then(() => waitForFullCommit(), () => undefined).then(() => {
      if (activeFull === settled) {
        activeFull = undefined
        fullQueued = false
        if (stopEpoch === epoch && pendingHosts.size > 0) void fireSlices()
      }
    })
    activeFull = settled
    return run
  }

  return {
    ready(generation) {
      const previous = overlay.lastStream
      overlayReady(overlay, generation)
      unknownAsked = false
      const current = cached()
      const generationChanged = (previous !== undefined && previous !== generation)
        || (current !== undefined && current.generation !== generation)
      // If the initial HTTP snapshot started or completed before the first stream attachment, events
      // fired in that window were neither in the snapshot nor delivered on the stream; reconcile once.
      const coldSnapshotBeforeStream = previous === undefined
        && (current !== undefined || indexQuery()?.state.fetchStatus === 'fetching')
      const skipDuplicate = reconciledSinceDetach && reconciler.isInFlight()
      reconciledSinceDetach = false
      if (generationChanged) seqFence.reset()
      else if (coldSnapshotBeforeStream && current) seqFence.seed(current.eventSeq)
      if ((generationChanged || awaitingReady || coldSnapshotBeforeStream) && !skipDuplicate) {
        awaitingReady = false
        void reconciler.reconcile({ hold: true })
      } else if (skipDuplicate) {
        awaitingReady = false
      }
    },
    detach() {
      overlayDetach(overlay)
      seqFence.reset()
      reconciledSinceDetach = false
    },
    run(event) {
      const gap = seqFence.frame(event.seq)
      const change = toHostChange(event)
      if (!overlayRecord(overlay, change, gap)) {
        unknownGeneration()
        return
      }
      pruneOverlay(overlay)
      queue.push({ type: 'change', change, generation: overlay.stream })
      scheduler.schedule()
      if (gap) void reconciler.reconcile({ hold: true })
    },
    usage(hostId, project, usage) {
      if (overlay.stream === undefined) {
        unknownGeneration()
        return
      }
      queue.push({ type: 'usage', hostId, project, usage, generation: overlay.stream })
      scheduler.schedule()
    },
    onSnapshot(listener) { onSnapshot = listener },
    setUnknownGenerationHandler(handler) {
      unknownHandler = handler
    },
    fetchFull,
    merge: applyFullSnapshot,
    reconcile: reconciler.reconcile,
    reconcileHosts,
    reconcileFinite() {
      const current = cached()
      if (!current) return reconciler.reconcile()
      const knownHosts = queryClient.getQueryData<HostsProjectsResponse>(HOSTS_PROJECTS_QUERY_KEY)?.hosts ?? []
      const hostIds = [...new Set([...current.hosts.map((host) => host.id), ...knownHosts.map((host) => host.id)])]
      if (hostIds.length === 0) return reconciler.reconcile()
      return reconcileHosts(hostIds)
    },
    flush,
    stop() {
      stopEpoch += 1
      fullQueued = false
      activeFull = undefined
      activeSlice = undefined
      scheduler.cancelPending()
      reconciler.stop()
      clearTimeout(sliceHold)
      sliceHold = undefined
      clearAllRetries()
      pendingImmediate = false
      pendingHosts.clear()
      queue = []
    },
  }
}
