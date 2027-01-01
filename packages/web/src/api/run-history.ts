import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { RunEvent, RunHistoryContext, RunHistoryPage } from '@open-mercato/cezar-api-client'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { getRunHistory, getRunHistoryContext } from './client'
import { useHostScope } from './project-scope-context'
import { hostScopedKey } from './query-keys'
import { projectAddress, type ProjectAddress } from './run-address'
import { openItemSnapshots, orderedUnique, useRunEvents } from './run-events'

export const MAX_HISTORY_PAGES = 20
const MAX_RETAINED_BYTES = 8 * 1024 * 1024
const MAX_STAGED_PAGES = 16
/** Older pages read to connect a fresh newest page to the window. Compaction needs one or two. */
const MAX_CONNECTING_READS = 3
const COMPACT_LIVE_AT_EVENTS = 200
const MAX_LIVE_EVENTS = 5_000
/** How often the open session of a task of another host is read again. */
const REMOTE_REFRESH_MS = 2_000

const pageByteSizes = new WeakMap<RunHistoryPage, number>()
const stagedPagesByClient = new WeakMap<QueryClient, Map<string, Promise<RunHistoryPage>>>()

function estimatePageBytes(page: RunHistoryPage): number {
  const cached = pageByteSizes.get(page)
  if (cached !== undefined) return cached
  let bytes = 0
  for (const event of page.events) {
    bytes += JSON.stringify(event).length
  }
  pageByteSizes.set(page, bytes)
  return bytes
}

/** Drop whole pages from one end of the window until it fits the page and byte limits. */
function trimWindow(data: HistoryData, from: 'oldest' | 'newest', keep: number): HistoryData {
  const pages = [...data.pages]
  const pageParams = [...data.pageParams]
  let total = 0
  for (const page of pages) total += estimatePageBytes(page)
  while (pages.length > keep && (pages.length > MAX_HISTORY_PAGES || total > MAX_RETAINED_BYTES)) {
    const removed = from === 'oldest' ? pages.shift()! : pages.pop()!
    if (from === 'oldest') pageParams.shift()
    else pageParams.pop()
    total -= estimatePageBytes(removed)
  }
  return pages.length === data.pages.length ? data : { pages, pageParams }
}

function trimToByteBudget(queryClient: QueryClient, key: readonly unknown[]): void {
  // Evict from the tail side (just like maxPages) while keeping at least 2 pages around the reader.
  // The pinned tail query keeps the live tail and SSE stream intact separately.
  queryClient.setQueryData<HistoryData>(key, (current) => current && trimWindow(current, 'newest', 2))
}

/** The cache entries of one task's session. Those of a task of another host name the host. */
const sessionKeys = ({ projectId, hostId }: ProjectAddress, runId: string | undefined) => ({
  history: hostScopedKey(hostId, ['run-history', projectId, runId]),
  tail: hostScopedKey(hostId, ['run-history-tail', projectId, runId]),
  context: hostScopedKey(hostId, ['run-history-context', projectId, runId]),
})

function stageCacheKey({ projectId, hostId }: ProjectAddress, runId: string, cursor: string): string {
  return `${hostId ?? ''}\0${projectId}\0${runId}\0${cursor}`
}

function clientStagedPages(queryClient: QueryClient): Map<string, Promise<RunHistoryPage>> {
  let map = stagedPagesByClient.get(queryClient)
  if (!map) {
    map = new Map()
    stagedPagesByClient.set(queryClient, map)
  }
  return map
}

function stageOlderPage(
  queryClient: QueryClient,
  address: ProjectAddress,
  runId: string,
  cursor: string,
): void {
  const staged = clientStagedPages(queryClient)
  const key = stageCacheKey(address, runId, cursor)
  if (staged.has(key)) return
  const promise = getRunHistory(runId, cursor, address)
  staged.set(key, promise)
  if (staged.size > MAX_STAGED_PAGES) {
    const oldest = staged.keys().next().value
    if (oldest !== undefined) staged.delete(oldest)
  }
  void promise.catch(() => {
    if (staged.get(key) === promise) staged.delete(key)
  })
}

function takeStagedPage(
  queryClient: QueryClient,
  address: ProjectAddress,
  runId: string,
  cursor: string,
): Promise<RunHistoryPage> | undefined {
  const staged = stagedPagesByClient.get(queryClient)
  if (!staged) return undefined
  const key = stageCacheKey(address, runId, cursor)
  const promise = staged.get(key)
  if (promise !== undefined) staged.delete(key)
  return promise
}

export { orderedUnique }

type HistoryData = InfiniteData<RunHistoryPage, string | undefined>

function newerPage(
  cached: RunHistoryPage | undefined,
  fresh: RunHistoryPage | undefined,
): RunHistoryPage | undefined {
  if (!cached) return fresh
  if (!fresh) return cached
  return fresh.asOfSeq >= cached.asOfSeq ? fresh : cached
}

/** The window's last page, when it is the run's newest page and not evicted. */
function windowTailOf(pages: readonly RunHistoryPage[]): RunHistoryPage | undefined {
  const last = pages.at(-1)
  return last?.newerCursor === undefined ? last : undefined
}

function setPinnedTail(
  queryClient: QueryClient,
  tailKey: readonly unknown[],
  historyKey: readonly unknown[],
  latestPage: RunHistoryPage,
): void {
  if (latestPage.newerCursor !== undefined) return
  const windowTail = windowTailOf(queryClient.getQueryData<HistoryData>(historyKey)?.pages ?? [])
  queryClient.setQueryData<RunHistoryPage>(tailKey, (cached) => newerPage(newerPage(cached, windowTail), latestPage))
}

/**
 * Whether no event is missing between `seq` and the page. The page can open with the boundary of
 * an older turn, so a boundary event at or below `seq` proves nothing about the events after it.
 */
function pageReaches(page: RunHistoryPage, seq: number): boolean {
  return !page.hasOlder || page.events.some((event) =>
    event.seq <= seq && event.type !== 'user-message' && event.type !== 'turn.started')
}

/**
 * The cursor of the next older page to read before `fresh`, a run of adjacent pages that ends at
 * the newest one, connects to the window. Undefined when it connects, when nothing has to connect,
 * or when the distance is too long to read.
 */
function connectingCursor(current: HistoryData | undefined, fresh: readonly RunHistoryPage[]): string | undefined {
  const tail = windowTailOf(current?.pages ?? [])
  if (!tail || current!.pages.length === 1 || tail.asOfSeq > fresh.at(-1)!.asOfSeq) return undefined
  if (pageReaches(fresh[0]!, tail.asOfSeq) || fresh.length > MAX_CONNECTING_READS) return undefined
  return fresh[0]!.olderCursor
}

/**
 * Put `fresh`, a run of adjacent pages that ends at the newest one, at the end of the window. The
 * window never has a hole: a newest page that starts after the cached one ended would hide the
 * events between them. When `fresh` does not connect, it replaces the whole window, and the reader
 * loads the older pages again from there.
 *
 * When the reader scrolled past retention and evicted the newest page, leave the visible window
 * untouched — the pinned tail entry carries the update instead, so background compaction or
 * re-entry refresh never evicts what the reader is looking at.
 */
function mergeNewestPages(
  queryClient: QueryClient,
  key: readonly unknown[],
  fresh: readonly RunHistoryPage[],
): void {
  queryClient.setQueryData<HistoryData>(key, (current) => {
    const params = fresh.map((_, index) => fresh[index + 1]?.olderCursor)
    if (!current || current.pages.length === 0) return { pages: [...fresh], pageParams: params }
    const tail = windowTailOf(current.pages)
    if (!tail || tail.asOfSeq > fresh.at(-1)!.asOfSeq) return current
    const first = fresh[0]!
    if (current.pages.length === 1 || !pageReaches(first, tail.asOfSeq)) return { pages: [...fresh], pageParams: params }
    // The cached newest page starts where the page before it ends, so its events stay.
    const joined: RunHistoryPage = {
      ...first,
      events: orderedUnique(tail.events as RunEvent[], first.events as RunEvent[]),
      olderCursor: tail.olderCursor,
      hasOlder: tail.hasOlder,
    }
    // The window grows at the live end here, so the oldest pages go first.
    return trimWindow({
      pages: [...current.pages.slice(0, -1), joined, ...fresh.slice(1)],
      pageParams: [...current.pageParams.slice(0, -1), ...params],
    }, 'oldest', 1)
  })
}

/** An older-page request writes back the pages it started with, so a write during it is lost. */
async function historyFetchSettled(queryClient: QueryClient, key: readonly unknown[]): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  while (query && query.state.fetchStatus !== 'idle') await query.promise?.catch(() => {})
}

/** The context reaches the newest page when no event between them is missing. The two are read
 *  together, so this holds once the first context lands, and again after each refresh. */
function contextReachesPage(context: RunHistoryContext | undefined, newestPage: RunHistoryPage | undefined): boolean {
  // Both `asOfSeq` values are the file's high water when it was read. A context read at or after
  // the page holds every event before the page's first item. A page's first event can be an
  // older turn opening, so its seq says nothing about the events between.
  return context !== undefined && (newestPage === undefined || context.asOfSeq >= newestPage.asOfSeq)
}

/**
 * The first page and the first context load in parallel, so the context can be read just before
 * the page. Read it again then, once per task and page: a later read reaches it, as the file only
 * grows. The route stays mounted across tasks, so the key names the task too.
 */
function useContextCatchUp(
  runId: string | undefined,
  context: { data: RunHistoryContext | undefined; isFetching: boolean; refetch: () => Promise<unknown> },
  newestPage: RunHistoryPage | undefined,
  active: boolean,
): void {
  const caughtUpFor = useRef<string | undefined>(undefined)
  const behind = active && context.data !== undefined && !context.isFetching && !contextReachesPage(context.data, newestPage)
  const key = runId === undefined || newestPage === undefined ? undefined : `${runId}:${newestPage.asOfSeq}`
  useEffect(() => {
    if (!behind || key === undefined || caughtUpFor.current === key) return
    caughtUpFor.current = key
    void context.refetch()
  }, [behind, context, key])
}

/** Of two context snapshots, the one read later: requests overlap, and an older answer can land
 *  last (hearsay-tools/cezarion#2588). */
function newerContext(cached: RunHistoryContext | undefined, fresh: RunHistoryContext): RunHistoryContext {
  return cached !== undefined && cached.asOfSeq > fresh.asOfSeq ? cached : fresh
}

export interface RunHistoryState {
  visibleEvents: RunEvent[]
  currentEvents: RunEvent[]
  /**
   * `currentEvents` holds the run's whole current state: the context has loaded and reaches the
   * newest page, or the full replay stands in. Before that, it holds the newest page alone, which
   * can miss an agent the page starts after (hearsay-tools/cezarion#2588).
   */
  currentComplete: boolean
  isPending: boolean
  contextPending: boolean
  fallback: boolean
  hasOlder: boolean
  isFetchingOlder: boolean
  olderError: string | undefined
  loadOlder: () => Promise<void>
  prefetchOlder?: (() => void) | undefined
  jumpToLatest: () => Promise<void>
  retainedPages: number
}

function olderPageError(failed: boolean, error: unknown): string | undefined {
  if (!failed) return undefined
  return error instanceof Error ? error.message : 'Could not load earlier items'
}

function useFallbackReplayComplete(fallback: boolean, scope: string, runId: string | undefined): readonly [boolean, () => void, () => void] {
  const identity = `${fallback ? 'fallback' : 'optimized'}:${scope}:${runId ?? ''}`
  const generation = useRef(0)
  const previousIdentity = useRef(identity)
  if (previousIdentity.current !== identity) {
    previousIdentity.current = identity
    generation.current += 1
  }
  const key = `${identity}:${generation.current}`
  const [state, setState] = useState<{ key: string | undefined; complete: boolean }>({ key: undefined, complete: false })
  const complete = useCallback(() => setState({ key, complete: true }), [key])
  const reset = useCallback(() => setState({ key, complete: false }), [key])
  return [state.key === key && state.complete, complete, reset]
}
function currentHistoryComplete(fallback: boolean, replayComplete: boolean, context: RunHistoryContext | undefined, tail: RunHistoryPage | undefined): boolean {
  return fallback ? replayComplete : contextReachesPage(context, tail)
}

/**
 * The run to stream, or none. The live stream names a task by its project and run id, which another
 * host can have too, so a task of another host has no stream.
 */
function streamedRun(address: ProjectAddress, runId: string | undefined): string | undefined {
  return address.hostId === undefined ? runId : undefined
}

/** In place of a stream: the newest page and context of a task of another host, read on a timer. */
function useRemoteRefresh(
  address: ProjectAddress,
  runId: string | undefined,
  ready: boolean,
  refreshNewest: (signal?: AbortSignal) => Promise<RunHistoryPage>,
): void {
  useQuery({
    queryKey: [...sessionKeys(address, runId).history, 'refresh'],
    enabled: address.hostId !== undefined && runId !== undefined && ready,
    queryFn: async ({ signal }) => (await refreshNewest(signal)).asOfSeq,
    refetchInterval: liveRefetchInterval(REMOTE_REFRESH_MS),
    // The newest page is fresh when this starts, so the first read is the first tick.
    initialData: 0,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
}

/**
 * Bounded transcript hydration: newest page and compact current-state context load in parallel,
 * then one cursor-resumed SSE carries live frames. Any optimized-path failure switches once to
 * the protected full-replay hook so a missing optimization never makes a session unreadable.
 */
export function useRunHistory(runId: string | undefined, scope = queryScope()): RunHistoryState {
  const queryClient = useQueryClient()
  const hostId = useHostScope()
  const address = useMemo(() => projectAddress({ projectId: scope, hostId }), [scope, hostId])
  const { history: historyKey, tail: tailKey, context: contextKey } = sessionKeys(address, runId)

  const history = useInfiniteQuery({
    queryKey: historyKey,
    // Only the first load. An invalidation (host recovery) would read as many pages as the window
    // holds, from the oldest on, and can end before the newest one.
    enabled: (query: { state: { data: unknown } }) => runId !== undefined && query.state.data === undefined,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (pageParam !== undefined) {
        const staged = takeStagedPage(queryClient, address, runId!, pageParam)
        if (staged !== undefined) return staged
      }
      const result = await getRunHistory(runId!, pageParam, { ...address, signal })
      if (pageParam === undefined && result.newerCursor === undefined) {
        setPinnedTail(queryClient, tailKey, historyKey, result)
      }
      return result
    },
    getPreviousPageParam: (firstPage) => firstPage.olderCursor,
    getNextPageParam: (lastPage) => lastPage.newerCursor,
    maxPages: MAX_HISTORY_PAGES,
    // Freshness is the refresh on entry below, which replaces the newest page only. A stale
    // infinite query would instead refetch every retained page, oldest first, on mount.
    staleTime: Infinity,
    retry: 1,
  })
  const tailQuery = useQuery<RunHistoryPage>({
    queryKey: tailKey,
    enabled: false,
    staleTime: Infinity,
  })
  const context = useQuery({
    queryKey: contextKey,
    enabled: runId !== undefined,
    // A refetch that started before a newer write must not put the older snapshot back.
    queryFn: async ({ signal }) => {
      const fresh = await getRunHistoryContext(runId!, { ...address, signal })
      return newerContext(queryClient.getQueryData(contextKey), fresh)
    },
    retry: 1,
  })

  // The newest page and then the context are read every time the newest page is replaced:
  // a new page drops the live frames before it, and a context older than those frames would leave
  // them out of the current state until a reload (hearsay-tools/cezarion#2588).
  const refreshNewest = useCallback(async (signal?: AbortSignal) => {
    const options = { ...address, signal }
    // The page first: the context read after it reaches it (`contextReachesPage`).
    const latest = await getRunHistory(runId!, undefined, options)
    const current = await getRunHistoryContext(runId!, options)
    const keys = sessionKeys(address, runId)
    const fresh = [latest]
    let connecting = true
    for (;;) {
      await historyFetchSettled(queryClient, keys.history)
      signal?.throwIfAborted()
      const cursor = connecting ? connectingCursor(queryClient.getQueryData<HistoryData>(keys.history), fresh) : undefined
      if (cursor === undefined) break
      try {
        fresh.unshift(await getRunHistory(runId!, cursor, options))
      } catch {
        // The newest page is good without its older neighbours: it starts the window again.
        connecting = false
      }
    }
    // No await from the last check to these writes: the tail and the window change together.
    setPinnedTail(queryClient, keys.tail, keys.history, latest)
    mergeNewestPages(queryClient, keys.history, fresh)
    queryClient.setQueryData<RunHistoryContext>(keys.context, (cached) => newerContext(cached, current))
    return latest
  }, [address, queryClient, runId])

  const recoverLive = useCallback(async (_reason: string, signal: AbortSignal) => {
    if (runId === undefined) return
    const latest = await refreshNewest(signal)
    return { cursor: latest.liveCursor, afterSeq: latest.asOfSeq }
  }, [refreshNewest, runId])

  const fallback = history.isError || context.isError
  const [fallbackReplayComplete, fallbackReplayCompleted, fallbackReplayReset] = useFallbackReplayComplete(fallback, scope, runId)
  const recoverFallbackLive = useCallback(async (reason: string, signal: AbortSignal) => {
    fallbackReplayReset()
    return recoverLive(reason, signal)
  }, [fallbackReplayReset, recoverLive])
  const fallbackEvents = useRunEvents(fallback ? streamedRun(address, runId) : undefined, {
    projectId: scope,
    onReset: recoverFallbackLive,
    onReplayComplete: fallbackReplayCompleted,
  })
  const pages = history.data?.pages ?? []
  const windowTail = windowTailOf(pages)
  const tailInWindow = windowTail !== undefined
  const pinnedTail = newerPage(tailQuery.data, windowTail)
  const compactingLive = useRef(false)
  const compactLive = useCallback(() => {
    if (runId === undefined || compactingLive.current) return
    compactingLive.current = true
    void refreshNewest()
      // Compaction is an optimization, not a load: this call is fire-and-forget (`void`), so a
      // rejection here has no query to reject and would surface as an unhandled rejection. The
      // live buffer still holds every event, and the next `onCompact` retries — so swallowing is
      // the graceful outcome. Reachable via a transport error, and now also via a malformed page
      // body, which the client validates rather than casts (#827).
      .catch(() => {})
      .finally(() => {
        compactingLive.current = false
      })
  }, [refreshNewest, runId])

  // Re-entry (#881): a cached newest page is as old as the last visit, and the stream would
  // replay everything since from its `asOfSeq`, one frame at a time. Read the newest page again
  // first, keep the cached one on screen meanwhile, and open the stream from the fresh page.
  // Decided while rendering, so the stream never opens at the stale cursor before the refresh.
  const hasCachedHistory = (id: string | undefined) =>
    id !== undefined && queryClient.getQueryData(sessionKeys(address, id).history) !== undefined
  const [refresh, setRefresh] = useState(() => ({ runId, pending: hasCachedHistory(runId) }))
  let refreshPending = refresh.pending
  if (refresh.runId !== runId) {
    refreshPending = hasCachedHistory(runId)
    setRefresh({ runId, pending: refreshPending })
  }
  useEffect(() => {
    if (!refreshPending || runId === undefined) return
    let cancelled = false
    const controller = new AbortController()
    void refreshNewest(controller.signal)
      // A failed refresh leaves the cached page, and the stream replays from its cursor as before.
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setRefresh({ runId, pending: false })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [refreshNewest, refreshPending, runId])

  const live = !fallback && pinnedTail !== undefined && !refreshPending
  useRemoteRefresh(address, runId, live, refreshNewest)

  const pagedEvents = useMemo(
    () => orderedUnique(...pages.map((page) => page.events as RunEvent[])),
    [pages],
  )
  const carrySource = useMemo(
    () => (tailInWindow ? pagedEvents : ((pinnedTail?.events ?? []) as RunEvent[])),
    [pagedEvents, pinnedTail, tailInWindow],
  )
  // Compaction restarts the stream at the new page. The page lacks the ephemeral deltas of an
  // item still streaming, so keep one folded snapshot per such item until the stream sends its own.
  // The pages before the refresh stay readable: the new page can start after the item opened.
  const paged = useRef({ runId, current: carrySource, previous: [] as RunEvent[] })
  if (paged.current.current !== carrySource || paged.current.runId !== runId) {
    const previous = paged.current.runId === runId ? paged.current.current : []
    paged.current = { runId, current: carrySource, previous }
  }
  const carryOpenItems = useCallback((live: RunEvent[]) => {
    const { current, previous } = paged.current
    return openItemSnapshots(orderedUnique(previous, current, live), live)
  }, [])
  const liveEvents = useRunEvents(live ? streamedRun(address, runId) : undefined, {
    projectId: scope,
    cursor: pinnedTail?.liveCursor,
    afterSeq: pinnedTail?.asOfSeq,
    maxEvents: MAX_LIVE_EVENTS,
    compactAt: COMPACT_LIVE_AT_EVENTS,
    onCompact: compactLive,
    onReset: recoverLive,
    carryOver: carryOpenItems,
  })

  // Exit (#881): live frames die with this component. Fold them into the cached newest page so
  // the next entry shows them at once, while its own refresh is in flight.
  const liveCount = useRef(0)
  liveCount.current = liveEvents.length
  useEffect(() => () => {
    if (liveCount.current > 0) compactLive()
  }, [compactLive])

  const visibleEvents = useMemo(
    () => (fallback ? fallbackEvents : tailInWindow ? orderedUnique(pagedEvents, liveEvents) : pagedEvents),
    [fallback, fallbackEvents, pagedEvents, liveEvents, tailInWindow],
  )
  useContextCatchUp(runId, context, pinnedTail, !fallback)
  const currentComplete = currentHistoryComplete(fallback, fallbackReplayComplete, context.data, pinnedTail)
  const currentEvents = useMemo(() => {
    if (fallback) return fallbackEvents
    const contextEvents = (context.data?.contextEvents ?? []) as RunEvent[]
    const contextHighWater = context.data?.asOfSeq ?? 0
    const tailEvents = tailInWindow
      ? visibleEvents
      : orderedUnique((pinnedTail?.events ?? []) as RunEvent[], liveEvents)
    return orderedUnique(contextEvents, tailEvents.filter(({ seq }) => seq > contextHighWater))
  }, [context.data, fallback, fallbackEvents, liveEvents, pinnedTail, tailInWindow, visibleEvents])

  const loadOlder = useCallback(async () => {
    await history.fetchPreviousPage()
    if (runId !== undefined) trimToByteBudget(queryClient, sessionKeys(address, runId).history)
  }, [address, history.fetchPreviousPage, queryClient, runId])

  const oldestCursor = pages[0]?.olderCursor
  const isFetchingOlder = history.isFetchingPreviousPage
  const prefetchOlder = useCallback(() => {
    if (fallback || runId === undefined || oldestCursor === undefined || isFetchingOlder) return
    stageOlderPage(queryClient, address, runId, oldestCursor)
  }, [address, fallback, isFetchingOlder, oldestCursor, queryClient, runId])

  const jumpToLatest = useCallback(async () => {
    // Full replay already includes the tail and remains subscribed to live SSE.
    if (fallback || runId === undefined) return
    const { history: currentHistoryKey, tail: currentTailKey, context: currentContextKey } = sessionKeys(address, runId)
    if (queryClient.isFetching({ queryKey: currentHistoryKey, exact: true }) > 0) {
      await queryClient.cancelQueries({ queryKey: currentHistoryKey, exact: true })
    }
    const current = queryClient.getQueryData<HistoryData>(currentHistoryKey)
    if (windowTailOf(current?.pages ?? [])) return
    const pinned = queryClient.getQueryData<RunHistoryPage>(currentTailKey)
    if (pinned !== undefined) {
      queryClient.setQueryData<HistoryData>(currentHistoryKey, { pages: [pinned], pageParams: [undefined] })
      return
    }
    // Defensive fallback if the pinned tail entry was evicted independently: replace in place
    // without calling resetQueries, so the thread never unmounts into ThreadLoading.
    const latest = await getRunHistory(runId, undefined, address)
    const currentContext = await getRunHistoryContext(runId, address)
    setPinnedTail(queryClient, currentTailKey, currentHistoryKey, latest)
    queryClient.setQueryData<HistoryData>(currentHistoryKey, { pages: [latest], pageParams: [undefined] })
    queryClient.setQueryData<RunHistoryContext>(currentContextKey, (cached) => newerContext(cached, currentContext))
  }, [address, fallback, queryClient, runId])

  return {
    visibleEvents,
    currentEvents,
    currentComplete,
    isPending: !fallback && history.isPending,
    contextPending: !fallback && context.isPending,
    fallback,
    hasOlder: !fallback && Boolean(history.hasPreviousPage),
    isFetchingOlder: history.isFetchingPreviousPage,
    olderError: olderPageError(history.isFetchPreviousPageError, history.error),
    loadOlder,
    prefetchOlder,
    jumpToLatest,
    retainedPages: pages.length,
  }
}
