import type { QueryClient } from '@tanstack/react-query'
import type {
  HostsProjectsResponse,
  HostsRunsIndexResponse,
  ProcessUsage,
  ProjectsResponse,
  RunsIndexResponse,
} from '@open-mercato/cezar-api-client'

import { getMainHostsRunsIndex } from './client-hosts'
import { createWorkspaceSeqFence, type HostRunDeltaEvent, type WorkspaceRunEvent } from './events'
import {
  applyHostsIndexBatch,
  applyIndexBatch,
  createIndexOverlay,
  dropIndexProject,
  dropRemovedHosts,
  mergeHostIndexSlice,
  mergeHostsIndexSnapshot,
  mergeIndexSnapshot,
  overlayDetach,
  overlayDropProject,
  overlayReady,
  overlayRecord,
  preserveNewerHostStates,
  pruneOverlay,
  reuseHostsSnapshotIdentity,
  reuseSnapshotIdentity,
  type HostIndexChange,
  type HostProjectKnown,
  type IndexChange,
  type IndexOverlay,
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
  /** Fence a snapshot. Every index snapshot passes here before it reaches the cache. */
  merge(snapshot: RunsIndexResponse): RunsIndexResponse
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

function invalidateIndexQuery(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  // Invalidation reuses a running cold request, which may predate the trigger. Cancel it first.
  const cold = query !== undefined && query.state.data === undefined && query.state.fetchStatus !== 'idle'
  return cold
    ? queryClient.cancelQueries({ queryKey, exact: true })
      .then(() => queryClient.invalidateQueries({ queryKey }))
    : queryClient.invalidateQueries({ queryKey })
}

export function createRunsIndexSync(queryClient: QueryClient): RunsIndexSync {
  const overlay: IndexOverlay<IndexChange> = createIndexOverlay()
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
    const applicable = patches.filter((patch) => {
      // Fence against the original snapshot, not earlier patches in this flush.
      if (patch.generation !== data.generation) return false
      if (patch.type === 'usage') return !removed.has(patch.project)
      return !removed.has(patch.change.project) && patch.change.seq > data.eventSeq
    })
    const { index: next, reconcile: needsReconcile } = applyIndexBatch(data, applicable, registry)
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
    merge(snapshot) {
      const current = cached()
      const result = mergeIndexSnapshot(overlay, snapshot, registryOf(queryClient))
      for (const project of removed) result.index = dropIndexProject(result.index, project)
      // The snapshot is still being written; the next reconciliation must start after it.
      if (result.reconcile) queueMicrotask(() => { void reconciler.reconcile({ hold: true }) })
      return newerCached(current, snapshot, overlay.stream) ?? reuseSnapshotIdentity(current, result.index)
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
 * Uses per-host `?hostId=<id>` reads on `hosts-changed` with `indexChanged` (with bounded retry
 * on rejection and per-host seq floors so slices never overwrite or block full repairs), and
 * escalates to a full read only on a `seq` gap, a changed `generation`, or reconnect.
 */
export function createHostsRunsIndexSync(
  queryClient: QueryClient,
  fetchHostSlice: (hostId: string) => Promise<HostsRunsIndexResponse> = (hostId) => getMainHostsRunsIndex({ hostId }),
  sliceRetryDelaysMs: readonly number[] = SLICE_RETRY_DELAYS_MS,
  sliceSlowRetryMs: number = SLICE_SLOW_RETRY_MS,
): HostsRunsIndexSync {
  const overlay: IndexOverlay<HostIndexChange> = createIndexOverlay()
  const seqFence = createWorkspaceSeqFence()
  const perHostEventSeq = new Map<string, number>()
  const sliceRetries = new Map<string, number>()
  const sliceRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const slicedDuringFullRead = new Set<string>()
  const removedDuringFullRead = new Set<string>()
  let queue: QueuedHostPatch[] = []
  let unknownAsked = false
  let unknownHandler: (() => boolean) | undefined
  let awaitingReady = false
  let reconciledSinceDetach = false
  let projectsRefreshPending = false
  let sliceHold: ReturnType<typeof setTimeout> | undefined
  let sliceInFlight: Promise<void> | undefined
  const pendingHosts = new Set<string>()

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

  const clearAllRetries = (): void => {
    for (const timer of sliceRetryTimers.values()) clearTimeout(timer)
    sliceRetryTimers.clear()
    sliceRetries.clear()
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

  const scheduleSliceRetry = (hostId: string): void => {
    markHostStaleInCache(queryClient, hostId)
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

  const applySliceResult = (hostId: string, slice: HostsRunsIndexResponse): boolean => {
    const current = cached()
    if (!current) return false
    if (slice.generation !== current.generation || (overlay.stream !== undefined && overlay.stream !== slice.generation)) {
      void reconciler.reconcile()
      return true
    }
    const hostFloor = perHostEventSeq.get(hostId) ?? current.eventSeq
    if (slice.eventSeq < hostFloor) {
      // Older than the floor already merged for this host: drop it and read this host again.
      void reconcileHosts([hostId], { hold: true })
      return false
    }
    const merged = mergeHostIndexSlice(current, slice, hostId, overlay, hostProjectsLookup(queryClient))
    if (merged.fullReconcile) {
      void reconciler.reconcile()
      return true
    }
    clearRetryTimer(hostId)
    sliceRetries.delete(hostId)
    const fullReadInFlight = indexQuery()?.state.fetchStatus === 'fetching' || reconciler.isInFlight()
    if (merged.index.hosts.some((host) => host.id === hostId)) {
      perHostEventSeq.set(hostId, slice.eventSeq)
      removedDuringFullRead.delete(hostId)
      if (fullReadInFlight) slicedDuringFullRead.add(hostId)
    } else {
      perHostEventSeq.delete(hostId)
      slicedDuringFullRead.delete(hostId)
      if (fullReadInFlight) removedDuringFullRead.add(hostId)
    }
    // Never seed the global `seqFence` from a per-host slice: lost frames of another host below
    // `slice.eventSeq` must still raise a gap. Only full reads advance the global fence.
    const nextIndex = reuseHostsSnapshotIdentity(current, merged.index)
    if (nextIndex !== current) write(nextIndex)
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

  const fireSlices = (): Promise<void> => {
    clearTimeout(sliceHold)
    sliceHold = undefined
    const batch = [...pendingHosts]
    pendingHosts.clear()
    if (batch.length === 0) return Promise.resolve()
    const blocked = readyForSlices()
    if (blocked) return blocked
    // Fetch one host slice at a time to avoid bursting the main server and SSH tunnels.
    const current: Promise<void> = (async () => {
      for (const hostId of batch) {
        try {
          const slice = await fetchHostSlice(hostId)
          if (applySliceResult(hostId, slice)) break
        } catch {
          scheduleSliceRetry(hostId)
        }
      }
    })().finally(() => {
      if (sliceInFlight !== current) return
      sliceInFlight = undefined
      if (pendingHosts.size > 0) void fireSlices()
    })
    sliceInFlight = current
    return current
  }

  const reconcileHosts = (hostIds: readonly string[], options: { hold?: boolean } = {}): Promise<void> => {
    if (hostIds.length === 0) return Promise.resolve()
    const blocked = readyForSlices(options)
    if (blocked) return blocked
    for (const id of hostIds) pendingHosts.add(id)
    if (sliceInFlight) return sliceInFlight
    if (options.hold) {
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

  const updatePerHostFloors = (hosts: HostsRunsIndexResponse['hosts'], eventSeq: number, sameGen: boolean): void => {
    const liveIds = new Set(hosts.map((host) => host.id))
    for (const id of [...perHostEventSeq.keys()]) if (!liveIds.has(id)) perHostEventSeq.delete(id)
    for (const host of hosts) {
      const prior = sameGen ? perHostEventSeq.get(host.id) : undefined
      perHostEventSeq.set(host.id, prior === undefined ? eventSeq : Math.max(prior, eventSeq))
    }
  }

  const syncFullFloors = (
    finalIndex: HostsRunsIndexResponse,
    previous: HostsRunsIndexResponse | undefined,
    snapshot: HostsRunsIndexResponse,
  ): { index: HostsRunsIndexResponse; resliceHosts: string[]; removedHosts: Set<string> } => {
    const sameGen = previous !== undefined && previous.generation === snapshot.generation
    const newerHosts = new Set<string>()
    const resliceHosts: string[] = []
    const removedHosts = sameGen ? new Set(removedDuringFullRead) : new Set<string>()
    if (sameGen) {
      for (const host of finalIndex.hosts) {
        if (removedHosts.has(host.id)) continue
        const floor = perHostEventSeq.get(host.id)
        const slicedDuring = slicedDuringFullRead.has(host.id)
        if (floor !== undefined && (floor > snapshot.eventSeq || (slicedDuring && floor === snapshot.eventSeq))) {
          newerHosts.add(host.id)
        }
        if (slicedDuring) resliceHosts.push(host.id)
      }
    } else {
      perHostEventSeq.clear()
    }
    slicedDuringFullRead.clear()
    removedDuringFullRead.clear()
    clearAllRetries()
    const mergedNewer = sameGen && newerHosts.size > 0
      ? preserveNewerHostStates(finalIndex, previous, newerHosts)
      : finalIndex
    const preserved = dropRemovedHosts(mergedNewer, removedHosts)
    updatePerHostFloors(preserved.hosts, snapshot.eventSeq, sameGen)
    if (overlay.stream === snapshot.generation || overlay.lastStream === snapshot.generation) {
      seqFence.seed(snapshot.eventSeq)
    }
    return { index: reuseHostsSnapshotIdentity(previous, preserved), resliceHosts, removedHosts }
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
    setUnknownGenerationHandler(handler) {
      unknownHandler = handler
    },
    merge(snapshot) {
      const current = cached()
      const result = mergeHostsIndexSnapshot(overlay, snapshot, hostProjectsLookup(queryClient))
      const chosen = newerCached(current, snapshot, overlay.stream)
      const synced = chosen
        ? { index: chosen, resliceHosts: [], removedHosts: new Set<string>() }
        : syncFullFloors(result.index, current, snapshot)
      if (chosen) {
        slicedDuringFullRead.clear()
        removedDuringFullRead.clear()
      }
      if (result.refreshProjects) queueMicrotask(refreshHostsProjectsOnce)
      if (result.reconcile) queueMicrotask(() => { void reconciler.reconcile({ hold: true }) })
      else {
        const reslice = [...new Set([...result.reconcileHosts.filter((id) => !synced.removedHosts.has(id)), ...synced.resliceHosts])]
        if (reslice.length > 0) queueMicrotask(() => { void reconcileHosts(reslice, { hold: true }) })
      }
      return synced.index
    },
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
      scheduler.cancelPending()
      reconciler.stop()
      clearTimeout(sliceHold)
      sliceHold = undefined
      clearAllRetries()
      slicedDuringFullRead.clear()
      removedDuringFullRead.clear()
      pendingHosts.clear()
      queue = []
    },
  }
}
