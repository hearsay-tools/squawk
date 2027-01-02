import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { keepPreviousData, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from '@tanstack/react-query'

import type {
  HostProjectsEntry,
  HostState,
  HostsProjectsResponse,
  HostsRunsIndexResponse,
  HostsSignalsResponse,
  HostSummary,
  ProjectListEntry,
} from '@open-mercato/cezar-api-client'
import { getActiveHostId, isHostPrefixed } from '@/lib/host-context'
import { hostSignalsEqual, hostSignalsFromResponse, type HostSignalsSnapshot } from '@/lib/host-signals'
import { hostStateFromGatewayError, projectsUnread, withHostState } from '@/lib/host-state'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { getHealth } from './client'
import { registerHostLabels } from './client-core'
import {
  getMainHealth,
  getMainHosts,
  getMainHostsProjects,
  getMainHostsSignals,
  getMainWorkspaceUiState,
  searchMainHostsRuns,
} from './client-hosts'
import { MIN_RUNS_SEARCH_LENGTH } from './queries-runs'
import {
  beginMainHostsFetch,
  getHostConnectionSnapshot,
  onHostStateCheckNeeded,
  syncMainHostState,
  useHostConnection,
} from './host-connection'
import { liveTransport, onLiveTransport } from './live-coordinator'
import { usePageActive } from './live-visibility'
import { HOSTS_RUNS_INDEX_QUERY_KEY, hostsRunsIndexSync } from './runs-index-sync'

const OFFLINE_POLL_MS = 3_000
export const HOSTS_REFRESH_MS = 30_000
export const HOSTS_SIGNALS_REFRESH_MS = 5_000
const fetchGenByHostsData = new WeakMap<object, number>()

/**
 * Query keys for requests that always address the main server, even under `/h/<hostId>`.
 * Every top-level domain key is distinct from its siblings; `hostsRunsSearchRoot` prefixes only
 * `hostsRunsSearch(q)` so callers can locate cached searches with `findAll` and still invalidate
 * or cancel each search key with `exact: true`.
 */
export const mainQueryKeys = {
  health: ['main', 'health'] as const,
  hostHealthRoot: ['main', 'hosts', 'health'] as const,
  hostHealth: (hostId: string) => ['main', 'hosts', 'health', hostId] as const,
  hosts: ['main', 'hosts', 'list'] as const,
  hostsProjects: ['main', 'hosts', 'projects'] as const,
  hostsSignals: ['main', 'hosts', 'signals'] as const,
  hostsRunsIndex: HOSTS_RUNS_INDEX_QUERY_KEY,
  hostsRunsSearchRoot: ['main', 'hosts', 'runs-search'] as const,
  hostsRunsSearch: (q: string) => ['main', 'hosts', 'runs-search', q] as const,
  uiState: ['main', 'workspace', 'ui-state'] as const,
}

/** Reactive view of the live coordinator's active transport (`'topics'` | `'finite'` | `undefined`). */
export function useLiveTransport() {
  return useSyncExternalStore(onLiveTransport, liveTransport, () => undefined)
}

/**
 * True when this document holds a live workspace SSE connection to the main server and therefore
 * receives `hosts-changed` push events instead of polling `GET /api/v1/hosts` every 30 s.
 *
 * Under a host prefix (`/h/<hostId>`), host-prefix transport rules require finite HTTP reads
 * rather than opening a second permanent SSE stream per remote-host tab, so host-prefixed tabs
 * keep the 30 s finite read (plus 3 s offline recovery polling and immediate gateway-error checks).
 */
function hasMainWorkspaceFeed(transport: ReturnType<typeof liveTransport>): boolean {
  return !isHostPrefixed() && transport === 'topics'
}

/**
 * Main server health (version + update hint) when mounted under `/h/<hostId>`.
 * At the local root, `useHealth()` already reads the main server so this stays disabled.
 */
export function useMainHealth(enabled: boolean) {
  const pageActive = usePageActive()
  return useQuery({
    queryKey: mainQueryKeys.health,
    queryFn: ({ signal }) => getMainHealth({ signal }),
    enabled,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
    staleTime: HOSTS_REFRESH_MS,
    refetchOnWindowFocus: enabled ? 'always' : false,
    // Only mounted under `/h/<hostId>`, where finite HTTP reads apply.
    refetchInterval: liveRefetchInterval(enabled && pageActive ? HOSTS_REFRESH_MS : false),
  })
}

/** Saved hosts and their live supervisor states from the main server (`GET /api/v1/hosts`). */
export function useMainHosts(options: { enabled?: boolean; pollWhileOffline?: boolean } = {}) {
  const { enabled = true, pollWhileOffline = false } = options
  const pageActive = usePageActive()
  const connection = useHostConnection()
  const transport = useLiveTransport()
  const activeHostId = getActiveHostId()
  const pushDriven = hasMainWorkspaceFeed(transport)

  const query = useQuery({
    queryKey: mainQueryKeys.hosts,
    queryFn: async ({ signal }) => {
      const fetchGen = beginMainHostsFetch()
      const data = await getMainHosts({ signal })
      registerHostLabels(data.hosts)
      fetchGenByHostsData.set(data, fetchGen)
      const hostId = getActiveHostId()
      const entry = hostId ? data.hosts.find((host) => host.id === hostId) : undefined
      if (hostId && entry) {
        syncMainHostState(hostId, entry.state, Date.now(), fetchGen)
        // If the remote server died while its SSH tunnel stayed alive, the supervisor can still
        // report `connected`; probe gateway health so recovery clears offline without reload.
        const snapshot = getHostConnectionSnapshot()
        if (pollWhileOffline && entry.state === 'connected' && snapshot.offline && snapshot.gatewayCode === 'host-unreachable') {
          void getHealth({ signal }).catch(() => undefined)
        }
      }
      return data
    },
    enabled,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
    // Generation is keyed by object identity in fetchGenByHostsData; structural sharing would replace the object on any field change.
    structuralSharing: false,
    staleTime: 10_000,
    // Replaced by `hosts-changed` when the main workspace SSE feed is open (keeping retry on error/warning);
    // finite/host-prefix tabs keep 30 s reads and offline recovery keeps 3 s reads.
    refetchInterval: (q) => {
      if (!enabled || !pageActive) return false
      if (pollWhileOffline && connection.offline) return OFFLINE_POLL_MS
      const needsRetry = q.state.status === 'error' || Boolean(q.state.data?.warning)
      if (pushDriven && !needsRetry) return false
      return liveRefetchInterval(HOSTS_REFRESH_MS)
    },
    refetchOnWindowFocus: enabled ? 'always' : false,
  })

  useEffect(() => {
    if (!activeHostId || !query.data) return
    const entry = query.data.hosts.find((host) => host.id === activeHostId)
    if (entry) syncMainHostState(activeHostId, entry.state, query.dataUpdatedAt, fetchGenByHostsData.get(query.data))
  }, [activeHostId, query.data, query.dataUpdatedAt])

  return query
}

/**
 * True when `GET /api/v1/hosts/projects` should keep refreshing on interval, focus, and local
 * workspace events: whenever at least one host is saved, when the registry returned a warning
 * (e.g. corrupt `hosts.json`), or when the last read failed. A clean empty response (`hosts: []`
 * with no `warning`) stops at one load read.
 */
export function shouldRefreshHostsProjects(data: HostsProjectsResponse | undefined, isError: boolean): boolean {
  if (isError) return true
  if (!data) return false
  return data.hosts.length > 0 || Boolean(data.warning)
}

const trailingHostSearchRefreshes = new WeakMap<QueryClient, Set<string>>()
const lastHostsProjectsStates = new WeakMap<QueryClient, Map<string, HostState>>()

function queueTrailingHostSearchRefresh(
  queryClient: QueryClient,
  query: ReturnType<ReturnType<QueryClient['getQueryCache']>['findAll']>[number],
): void {
  let pending = trailingHostSearchRefreshes.get(queryClient)
  if (!pending) {
    pending = new Set<string>()
    trailingHostSearchRefreshes.set(queryClient, pending)
  }
  if (pending.has(query.queryHash)) return
  pending.add(query.queryHash)
  const cache = queryClient.getQueryCache()
  const unsubscribe = cache.subscribe((event) => {
    if (event.query !== query) return
    if (event.type !== 'removed' && query.state.fetchStatus !== 'idle') return
    unsubscribe()
    pending.delete(query.queryHash)
    if (event.type !== 'removed' && query.getObserversCount() > 0) {
      void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'active' })
    }
  })
}

/**
 * Invalidate cached remote-host searches by exact key without cancelling a search already in
 * flight, queuing at most one trailing refresh when a host state changes mid-search so a
 * recovered host does not remain excluded until refocus or retyping.
 */
export function refreshIdleHostSearches(queryClient: QueryClient): Promise<void>[] {
  const searches = queryClient.getQueryCache().findAll({ queryKey: mainQueryKeys.hostsRunsSearchRoot })
  const work: Promise<void>[] = []
  for (const query of searches) {
    if (query.state.fetchStatus !== 'idle') {
      if (query.getObserversCount() > 0) queueTrailingHostSearchRefresh(queryClient, query)
      continue
    }
    work.push(queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'active' }))
  }
  return work
}

function hostStatesChanged(
  prev: ReadonlyMap<string, HostState>,
  next: ReadonlyMap<string, HostState>,
): boolean {
  if (prev.size !== next.size) return true
  for (const [id, state] of next) if (prev.get(id) !== state) return true
  return false
}

function notifyFiniteHostsProjectsState(
  queryClient: QueryClient,
  hosts: readonly { id: string; state: HostState }[],
): void {
  if (isHostPrefixed()) return
  const next = new Map<string, HostState>()
  for (const host of hosts) next.set(host.id, host.state)
  const prev = lastHostsProjectsStates.get(queryClient)
  lastHostsProjectsStates.set(queryClient, next)
  if (!prev || liveTransport() !== 'finite') return
  if (hostStatesChanged(prev, next)) void Promise.all(refreshIdleHostSearches(queryClient))
}

/** The root feed announces project edits even when no task row changes. Keep finite
 * reads for tabs without that feed and retry failed or partial reads. */
export function useMainHostsProjects(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options
  const pageActive = usePageActive()
  const queryClient = useQueryClient()
  const pushDriven = hasMainWorkspaceFeed(useLiveTransport())
  return useQuery({
    queryKey: mainQueryKeys.hostsProjects,
    queryFn: async ({ signal }) => {
      const data = await getMainHostsProjects({ signal })
      registerHostLabels(data.hosts)
      notifyFiniteHostsProjectsState(queryClient, data.hosts)
      return data
    },
    enabled,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
    staleTime: HOSTS_REFRESH_MS,
    retry: false,
    // Keep a clean zero-host response at one load read even when a secondary observer (such as ⌘K)
    // mounts more than 30 s after boot.
    refetchOnMount: (query) =>
      enabled && (query.state.data === undefined ? true : shouldRefreshHostsProjects(query.state.data, query.state.status === 'error')),
    refetchOnWindowFocus: (query) => (enabled && shouldRefreshHostsProjects(query.state.data, query.state.status === 'error') ? 'always' : false),
    refetchInterval: (query) => {
      if (!enabled || !pageActive) return false
      const { data, status } = query.state
      if (!shouldRefreshHostsProjects(data, status === 'error')) return false
      if (pushDriven && status !== 'error' && !data?.warning && !data?.hosts.some(projectsUnread)) return false
      return liveRefetchInterval(HOSTS_REFRESH_MS)
    },
  })
}

/**
 * Lightweight per-project signal counts across the main server (`local`) and every saved remote
 * host (`GET /api/v1/hosts/signals`). Enabled only under a host prefix (`/h/<hostId>/…`), where
 * the root workspace SSE feed is not open; at the root cockpit, `useRunsIndex` + `useHostsRunsIndex`
 * already supply live counts over SSE.
 */
export function useMainHostsSignals(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options
  const pageActive = usePageActive()
  const active = enabled && isHostPrefixed()
  const selectSignals = useMemo(() => {
    let previous: HostSignalsSnapshot | undefined
    return (response: HostsSignalsResponse): HostSignalsSnapshot => {
      const next = hostSignalsFromResponse(response)
      if (hostSignalsEqual(previous, next)) return previous!
      previous = next
      return next
    }
  }, [])
  return useQuery<HostsSignalsResponse, Error, HostSignalsSnapshot>({
    queryKey: mainQueryKeys.hostsSignals,
    queryFn: ({ signal }) => getMainHostsSignals({ signal }),
    enabled: active,
    select: selectSignals,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
    structuralSharing: false,
    staleTime: HOSTS_SIGNALS_REFRESH_MS,
    retry: false,
    refetchOnWindowFocus: active ? 'always' : false,
    refetchInterval: liveRefetchInterval(active && pageActive ? HOSTS_SIGNALS_REFRESH_MS : false),
  })
}

/** Shared finite-transport timer per `HostsRunsIndexSync` so multiple mounted callers share one poll. */
const finiteIndexTimers = new WeakMap<object, { count: number; timer: ReturnType<typeof setInterval> }>()

function acquireFiniteIndexTimer(sync: ReturnType<typeof hostsRunsIndexSync>, intervalMs: number): () => void {
  const existing = finiteIndexTimers.get(sync)
  if (existing) {
    existing.count += 1
  } else {
    const timer = setInterval(() => {
      void sync.reconcileFinite()
    }, intervalMs)
    finiteIndexTimers.set(sync, { count: 1, timer })
  }
  return () => {
    const entry = finiteIndexTimers.get(sync)
    if (!entry) return
    entry.count -= 1
    if (entry.count <= 0) {
      clearInterval(entry.timer)
      finiteIndexTimers.delete(sync)
    }
  }
}

/**
 * Remote hosts' task index from the main server (`GET /api/v1/hosts/runs-index`,
 * hearsay-tools/squawk#4541). Read once when at least one host is saved at the root, then patched
 * live from `host-run-summary`, `host-run-deleted`, and `host-usage`; re-read only on a `seq`
 * gap, a changed `generation`, reconnect, or `hosts-changed` with `indexChanged` (via `?hostId=`).
 * Failed full reads retry on the same bounded backoff as host slices inside `runs-index-sync`
 * (with or without cached rows) and also retry on window focus while the last read errored.
 */
export function useHostsRunsIndex<T>(
  enabled: boolean,
  select: (index: HostsRunsIndexResponse) => T,
): UseQueryResult<T>
export function useHostsRunsIndex(enabled: boolean): UseQueryResult<HostsRunsIndexResponse>
export function useHostsRunsIndex<T = HostsRunsIndexResponse>(
  enabled: boolean,
  select?: (index: HostsRunsIndexResponse) => T,
): UseQueryResult<T> {
  const queryClient = useQueryClient()
  const sync = hostsRunsIndexSync(queryClient)
  const pageActive = usePageActive()
  const transport = useLiveTransport()
  const active = enabled && !isHostPrefixed()
  const finiteInterval = active && pageActive && transport === 'finite' ? liveRefetchInterval(HOSTS_REFRESH_MS) : false

  useEffect(() => {
    if (!finiteInterval) return
    return acquireFiniteIndexTimer(sync, finiteInterval)
  }, [finiteInterval, sync])

  return useQuery<HostsRunsIndexResponse, Error, T>({
    queryKey: mainQueryKeys.hostsRunsIndex,
    queryFn: ({ signal }) => sync.fetchFull(signal),
    enabled: active,
    ...(select ? { select } : {}),
    // `runs-index-cache` preserves unchanged row object identity and WeakMap tables keyed by `runs`;
    // structural sharing deep-walks and clones the whole array on every delta event.
    structuralSharing: false,
    staleTime: Infinity,
    // `runs-index-sync` owns the bounded backoff retries for failed full reads.
    retry: false,
    refetchOnWindowFocus: (query) => (active && query.state.status === 'error' ? 'always' : false),
  })
}

/** Text, so an index event that changes no host state gives an equal value. */
const selectHostStates = ({ hosts }: HostsRunsIndexResponse): string => JSON.stringify(hosts.map(({ id, state }) => [id, state]))

/** A host that just connected and has no earlier project list still connects until its list is read:
 *  an empty list would say that it has no projects. */
function withIndexState(host: HostProjectsEntry, state: HostState): HostProjectsEntry {
  const listUnread = state === 'connected' && host.state !== 'connected' && !host.projects?.length
  return listUnread ? { id: host.id, label: host.label, state: 'connecting', projects: host.projects } : withHostState(host, state)
}

/**
 * The saved hosts in the states of the hosts runs index, which Tower and the task lists use too.
 * `GET /hosts/projects` waits up to 5 s for the project list of every connected host, so its
 * states can be older: the bar then called a host offline while Tower took answers for it.
 */
export function useCurrentHostsProjects(projects: HostsProjectsResponse | undefined): HostsProjectsResponse | undefined {
  const indexed = !isHostPrefixed() && Boolean(projects?.hosts.length)
  const states = useHostsRunsIndex(indexed, selectHostStates).data
  return useMemo(() => {
    if (!projects || !indexed || states === undefined) return projects
    const byId = new Map(JSON.parse(states) as [string, HostState][])
    const hosts = projects.hosts.map((host) => withIndexState(host, byId.get(host.id) ?? host.state))
    return hosts.every((host, at) => host === projects.hosts[at]) ? projects : { ...projects, hosts }
  }, [projects, indexed, states])
}

/** Root-only saved hosts directory plus memoized label, state, and project lookups. */
export function useRootHostsDirectory(hostPrefixed: boolean) {
  const mainHostsProjects = useMainHostsProjects({ enabled: !hostPrefixed })
  const current = useCurrentHostsProjects(hostPrefixed ? undefined : mainHostsProjects.data)
  const savedHosts = useMemo(() => current?.hosts ?? [], [current])
  const lookups = useMemo(() => {
    const hostLabels = new Map<string, string>()
    const hostStates = new Map<string, HostState>()
    const projectsByHost = new Map<string, readonly ProjectListEntry[]>()
    for (const host of savedHosts) {
      hostLabels.set(host.id, host.label)
      hostStates.set(host.id, host.state)
      if (host.projects) projectsByHost.set(host.id, host.projects)
    }
    return { hostLabels, hostStates, projectsByHost }
  }, [savedHosts])
  return {
    mainHostsProjects,
    savedHosts,
    hasHosts: savedHosts.length > 0,
    ...lookups,
  }
}

/**
 * Server-side task search across every connected remote host (`GET /api/v1/hosts/runs-search`,
 * hearsay-tools/squawk#4541). Enabled only at the root cockpit when at least one host is saved
 * and the trimmed query meets `MIN_RUNS_SEARCH_LENGTH`. Cancels a superseded or closed in-flight
 * search when no observer still watches its exact key so upstream host fan-outs abort promptly.
 */
export function useMainHostsRunsSearch(q: string, enabled: boolean) {
  const queryClient = useQueryClient()
  const query = q.trim()
  const active = enabled && !isHostPrefixed() && query.length >= MIN_RUNS_SEARCH_LENGTH
  const activeQuery = active ? query : null

  useEffect(() => {
    if (activeQuery === null) return
    const key = mainQueryKeys.hostsRunsSearch(activeQuery)
    return () => {
      const cached = queryClient.getQueryCache().find({ queryKey: key, exact: true })
      if (cached && cached.state.fetchStatus === 'fetching' && cached.getObserversCount() === 0) {
        void queryClient.cancelQueries({ queryKey: key, exact: true })
      }
    }
  }, [activeQuery, queryClient])

  return useQuery({
    queryKey: mainQueryKeys.hostsRunsSearch(query),
    queryFn: ({ signal }) => searchMainHostsRuns(query, { signal }),
    enabled: active,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
    retry: false,
    refetchOnWindowFocus: active ? true : false,
  })
}

/** Main server's workspace ui-state (used by `AppearanceProvider` under a host prefix). */
export function useMainWorkspaceUiState(enabled: boolean) {
  return useQuery({
    queryKey: mainQueryKeys.uiState,
    queryFn: ({ signal }) => getMainWorkspaceUiState({ signal }),
    enabled,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
  })
}

/**
 * Coordinates main-server host-state refreshes with the active host connection edges:
 * - On any gateway host error trigger, reads `GET /api/v1/hosts` from the main server at once.
 * - On an offline or online edge, refreshes `hostsProjects` once.
 * (Host-scoped query pause/resume and single-shot recovery invalidation live in `createQueryClient`.)
 */
export function useHostRecoverySync(): void {
  const queryClient = useQueryClient()
  const { hostId, offline } = useHostConnection()
  const wasOffline = useRef(false)

  useEffect(() => {
    if (!isHostPrefixed()) return
    return onHostStateCheckNeeded(() => {
      void queryClient.refetchQueries({ queryKey: mainQueryKeys.hosts, exact: true })
    })
  }, [queryClient])

  useEffect(() => {
    if (hostId === null) {
      wasOffline.current = false
      return
    }
    if (wasOffline.current !== offline) {
      void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects })
      void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsSignals })
    }
    wasOffline.current = offline
  }, [hostId, offline, queryClient])
}

export interface ActiveHostStatus {
  hostId: string
  hostLabel: string
  offline: boolean
  state: Exclude<HostState, 'connected'> | null
  gatewayCode: ReturnType<typeof useHostConnection>['gatewayCode']
}

/** Resolved offline status for the active remote host, combining main-server state and gateway errors. */
export function useActiveHostStatus(): ActiveHostStatus | null {
  const activeHostId = getActiveHostId()
  const connection = useHostConnection()
  const hosts = useMainHosts({ enabled: activeHostId !== null, pollWhileOffline: true })
  if (activeHostId === null) return null

  const summary: HostSummary | undefined = hosts.data?.hosts.find((host) => host.id === activeHostId)
  const hostLabel = summary?.label ?? activeHostId

  if (!connection.offline) {
    return {
      hostId: activeHostId,
      hostLabel,
      offline: false,
      state: null,
      gatewayCode: null,
    }
  }

  const exactState =
    summary && summary.state !== 'connected'
      ? summary.state
      : connection.reportedState && connection.reportedState !== 'connected'
        ? connection.reportedState
        : connection.gatewayCode
          ? hostStateFromGatewayError(connection.gatewayCode)
          : null

  return {
    hostId: activeHostId,
    hostLabel,
    offline: true,
    state: exactState ?? 'unreachable',
    gatewayCode: connection.gatewayCode,
  }
}

/** Page-only reads have no retained admin snapshot on re-entry. Keep directory reads
 * under the existing list prefix so hosts-changed also refreshes this view. */
export function useHostManagement() {
  const active = usePageActive()
  const options = {
    enabled: active, staleTime: 0, gcTime: 0, retry: false,
    refetchInterval: liveRefetchInterval<number | false>(active ? 3000 : false),
  }
  const directory = useQuery({
    ...options, queryKey: [...mainQueryKeys.hosts, 'manage'],
    queryFn: ({ signal }) => getMainHosts({ signal: bounded(signal) }),
  })
  const health = useQuery({
    ...options, queryKey: [...mainQueryKeys.health, 'manage'],
    queryFn: ({ signal }) => getMainHealth({ signal: bounded(signal) }),
  })
  const allowed = health.isSuccess ? health.data.capabilities?.settingsAdmin === true : undefined
  const detailed = directory.isSuccess ? !!directory.data.sshSuggestions : undefined
  const admin = allowed === true && detailed === true && !directory.data?.warning
  const polling = admin && active
  const connections = admin ? directory.data?.hosts.map(h => [h.id, h.revision, h.state, h.connectedAt]) : null
  const projects = useQuery({
    ...options, enabled: polling, queryKey: [...mainQueryKeys.hostsProjects, 'manage', connections],
    queryFn: ({ signal }) => getMainHostsProjects({ signal: bounded(signal) }),
    refetchInterval: liveRefetchInterval(polling ? HOSTS_REFRESH_MS : false),
  })
  const signals = useQuery({
    ...options, enabled: polling, queryKey: [...mainQueryKeys.hostsSignals, 'manage', connections],
    queryFn: ({ signal }) => getMainHostsSignals({ signal: bounded(signal) }),
    refetchInterval: liveRefetchInterval(polling ? HOSTS_SIGNALS_REFRESH_MS : false),
  })
  return {
    directory, admin, version: health.data?.version,
    denied: allowed === false || detailed === false,
    projects: projects.isSuccess ? projects.data : undefined,
    signals: signals.isSuccess ? signals.data : undefined,
  }
}

function bounded(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(6000)])
}
