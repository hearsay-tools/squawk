/** Remote-host data hooks for WorkspaceFinishedRoute (hearsay-tools/squawk#4541). */
import * as React from 'react'
import { useQueries, useQueryClient } from '@tanstack/react-query'
import type {
  CockpitTaskFilterItem,
  HostProjectsEntry,
  HostRunIndexEntry,
  HostRunsIndexState,
  HostsRunsIndexResponse,
  ProjectListEntry,
} from '@open-mercato/cezar-api-client'

import { getHostHealth } from '@/api/client'
import {
  HOSTS_REFRESH_MS,
  mainQueryKeys,
  useHostsRunsIndex,
  useMainHostsRunsSearch,
  useRootHostsDirectory,
  type useMainHostsProjects,
} from '@/api/hosts'
import { MIN_RUNS_SEARCH_LENGTH } from '@/api/queries'
import { hasHostIndexRow } from '@/api/runs-index-cache'
import {
  filterGlobalTasks,
  LOCAL_HOST_FILTER,
  toGlobalTasks,
  truncatedProjectNames,
  withOrigin,
  type GlobalTaskFilters,
  type RemoteHostsTaskInput,
} from '@/lib/global-tasks'
import { formatRemoteTruncatedLabels, selectExtraHostSearchHits } from '@/lib/host-search'
import { liveRefetchInterval } from '@/lib/live-refetch'
import type { ListView } from '@/lib/task-groups'
import { availableOrigin, mergeTaskFilters } from '@/lib/task-origin'
import type { HostIndexStatusEntry } from './global-tasks-states'
import { awaitingFirstAnswer } from './task-list-parts'

function deriveHostStatusEntries(
  savedHosts: readonly HostProjectsEntry[],
  hostStates: readonly HostRunsIndexState[] | undefined,
  indexPending: boolean,
): HostIndexStatusEntry[] {
  if (savedHosts.length === 0) return []
  const byId = new Map((hostStates ?? []).map((host) => [host.id, host]))
  const entries: HostIndexStatusEntry[] = []
  for (const saved of savedHosts) {
    const stateEntry = byId.get(saved.id)
    const state = stateEntry?.state ?? saved.state
    const loaded = stateEntry?.loaded ?? false
    const stale = stateEntry?.stale ?? (state !== 'connected')
    if (!loaded) {
      entries.push({
        id: saved.id,
        label: stateEntry?.label ?? saved.label,
        state,
        kind: state === 'connected' || (indexPending && state === 'connecting') ? 'loading' : 'offline',
      })
    } else if (stale) {
      entries.push({
        id: saved.id,
        label: stateEntry?.label ?? saved.label,
        state,
        kind: 'stale',
      })
    }
  }
  return entries
}

export interface ExtraHostSearchHit {
  run: HostRunIndexEntry
  hostLabel: string
  projectName: string
}

function collectIndexTruncated(
  indexHosts: readonly HostRunsIndexState[] | undefined,
  projectsByHost: ReadonlyMap<string, readonly ProjectListEntry[]>,
): string[] {
  const names: string[] = []
  for (const host of indexHosts ?? []) {
    if (host.truncated.length === 0) continue
    for (const name of truncatedProjectNames(host.truncated, projectsByHost.get(host.id) ?? [])) {
      names.push(`${name} (${host.label})`)
    }
  }
  return names
}

function resolveHostsStatusControls(
  hostPrefixed: boolean,
  mainHostsProjects: ReturnType<typeof useMainHostsProjects>,
  hostsIndex: ReturnType<typeof useHostsRunsIndex>,
): { statusError: string | undefined; retryStatus: (() => void) | undefined } {
  if (hostPrefixed) return { statusError: undefined, retryStatus: undefined }
  const warning = mainHostsProjects.data?.warning
  const statusError = mainHostsProjects.error?.message ?? warning ?? hostsIndex.error?.message
  const retryStatus = mainHostsProjects.isError || Boolean(warning)
    ? () => { void mainHostsProjects.refetch() }
    : hostsIndex.isError
      ? () => { void hostsIndex.refetch() }
      : undefined
  return { statusError, retryStatus }
}

function normalizeHostFilters(
  rawFilters: GlobalTaskFilters,
  hostPrefixed: boolean,
  hostsResolved: boolean,
  savedHosts: readonly HostProjectsEntry[],
): GlobalTaskFilters {
  const requestedHosts = rawFilters.hosts
  if (!requestedHosts || requestedHosts.length === 0) return rawFilters
  if (hostPrefixed) return { ...rawFilters, hosts: [] }
  if (!hostsResolved) return rawFilters
  if (savedHosts.length === 0) return { ...rawFilters, hosts: [] }
  const validIds = new Set<string>([LOCAL_HOST_FILTER, ...savedHosts.map((host) => host.id)])
  const validHosts = requestedHosts.filter((id) => validIds.has(id))
  return validHosts.length === requestedHosts.length ? rawFilters : { ...rawFilters, hosts: validHosts }
}

function projectExtraSearchHits(
  rawExtraRuns: readonly HostRunIndexEntry[],
  currentIndexedRuns: readonly HostRunIndexEntry[],
  hostStates: readonly HostRunsIndexState[],
  hostLabels: ReadonlyMap<string, string>,
  projectsByHost: ReadonlyMap<string, readonly ProjectListEntry[]>,
  filters: GlobalTaskFilters,
  view: ListView,
): ExtraHostSearchHit[] {
  if (rawExtraRuns.length === 0) return []
  // Drop hits that have since entered the live index via O(1) lookup per extra hit (<= search limit).
  const unindexed = currentIndexedRuns.length === 0
    ? rawExtraRuns
    : rawExtraRuns.filter((run) => !hasHostIndexRow(currentIndexedRuns, run.hostId, run.projectId, run.id))
  if (unindexed.length === 0) return []
  const projected = toGlobalTasks([], [], { runs: unindexed, hosts: hostStates, projectsByHost })
  // Server search already matched `filters.query` (including non-rendered fields); apply every facet + view via filterGlobalTasks.
  const filtered = filterGlobalTasks(projected, { ...filters, query: '' }, view)
  return filtered.map((task) => {
    const run = task.run as HostRunIndexEntry
    return {
      run,
      hostLabel: hostLabels.get(run.hostId) ?? task.hostLabel ?? run.hostId,
      projectName: task.projectName,
    }
  })
}

function resolveOriginFilter(
  filters: GlobalTaskFilters,
  originsKnown: boolean,
  taskFilters: readonly CockpitTaskFilterItem[],
): GlobalTaskFilters {
  if (!originsKnown) return filters
  const current = filters.origin ?? 'all'
  const resolved = availableOrigin(current, taskFilters)
  return resolved === current ? filters : withOrigin(filters, resolved)
}

/** Query live connected, non-stale remote hosts' health and merge with local plugin task filters. */
function useRemoteTaskFilters({
  hostPrefixed,
  hasHosts,
  remoteHostStates,
  indexSettled,
  hostsProjectsPending,
  localTaskFilters,
  localFiltersKnown,
}: {
  hostPrefixed: boolean
  hasHosts: boolean
  remoteHostStates: readonly HostRunsIndexState[] | undefined
  indexSettled: boolean
  hostsProjectsPending: boolean
  localTaskFilters: readonly CockpitTaskFilterItem[] | undefined
  localFiltersKnown: boolean
}) {
  const liveRemoteHostIds = React.useMemo(() => {
    if (hostPrefixed || !hasHosts || !remoteHostStates) return []
    return remoteHostStates
      .filter((host) => host.state === 'connected' && !host.stale)
      .map((host) => host.id)
      .sort()
  }, [hostPrefixed, hasHosts, remoteHostStates])
  const remoteHealthQueries = useQueries({
    queries: liveRemoteHostIds.map((hostId) => ({
      queryKey: mainQueryKeys.hostHealth(hostId),
      queryFn: ({ signal }: { signal: AbortSignal }) => getHostHealth(hostId, { signal }),
      staleTime: HOSTS_REFRESH_MS,
      retry: false,
      refetchOnWindowFocus: 'always' as const,
      refetchOnReconnect: true,
      refetchInterval: (q: { state: { status: string } }) =>
        q.state.status === 'error' ? liveRefetchInterval(HOSTS_REFRESH_MS) : false,
    })),
  })
  const remoteTaskFiltersKey = remoteHealthQueries
    .map((q, index) => `${liveRemoteHostIds[index]}:${q.dataUpdatedAt}:${q.status}`)
    .join(',')
  const remoteTaskFilters = React.useMemo<readonly CockpitTaskFilterItem[]>(
    () => mergeTaskFilters(remoteHealthQueries.map((q) => q.data?.cockpitTaskFilters)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by settled timestamps/statuses across dynamic host list
    [remoteTaskFiltersKey],
  )
  const remoteTaskFiltersKnown =
    hostPrefixed ||
    (!hostsProjectsPending &&
      (!hasHosts || (indexSettled && remoteHealthQueries.every((q) => !awaitingFirstAnswer(q)))))
  const taskFilters = React.useMemo(
    () => mergeTaskFilters([localTaskFilters, remoteTaskFilters]),
    [localTaskFilters, remoteTaskFilters],
  )
  return { taskFilters, originsKnown: localFiltersKnown && remoteTaskFiltersKnown }
}

export function useRemoteHostsData(
  hostPrefixed: boolean,
  rawFilters: GlobalTaskFilters,
  view: ListView = 'active',
  localTaskFilters?: readonly CockpitTaskFilterItem[],
  localFiltersKnown?: boolean,
) {
  const queryClient = useQueryClient()
  const { mainHostsProjects, savedHosts, hasHosts, hostLabels, projectsByHost } = useRootHostsDirectory(hostPrefixed)
  const hostsResolved = hostPrefixed || mainHostsProjects.isSuccess
  const hostFilters = React.useMemo(
    () => normalizeHostFilters(rawFilters, hostPrefixed, hostsResolved, savedHosts),
    [rawFilters, hostPrefixed, hostsResolved, savedHosts],
  )
  const effectiveHostFilter = hostFilters.hosts ?? []
  const hostsIndex = useHostsRunsIndex(hasHosts)
  const localOnly = effectiveHostFilter.length > 0 && !effectiveHostFilter.some((id) => id !== LOCAL_HOST_FILTER)
  const trimmedQuery = hostFilters.query.trim()
  const searchEnabled = !hostPrefixed && hasHosts && !localOnly && trimmedQuery.length >= MIN_RUNS_SEARCH_LENGTH
  const hostsSearch = useMainHostsRunsSearch(trimmedQuery, searchEnabled)
  const freshSearch = searchEnabled && !hostsSearch.isPlaceholderData ? hostsSearch.data : undefined

  const remoteHostStates = hostsIndex.data?.hosts
  const indexSettled = hostsIndex.data !== undefined || hostsIndex.isError
  const { taskFilters, originsKnown } = useRemoteTaskFilters({
    hostPrefixed,
    hasHosts,
    remoteHostStates,
    indexSettled,
    hostsProjectsPending: awaitingFirstAnswer(mainHostsProjects),
    localTaskFilters,
    localFiltersKnown: localFiltersKnown !== false,
  })
  const filters = React.useMemo(
    () => resolveOriginFilter(hostFilters, originsKnown, taskFilters),
    [hostFilters, originsKnown, taskFilters],
  )

  // Live index rows stay strictly separate from server search hits so row events and usage ticks
  // never re-scan search results and deleted/archived rows can never reappear from a cached search.
  const remoteInput = React.useMemo<RemoteHostsTaskInput | undefined>(() => {
    if (!hasHosts || !hostsIndex.data) return undefined
    return { runs: hostsIndex.data.runs, hosts: hostsIndex.data.hosts, projectsByHost }
  }, [hasHosts, hostsIndex.data, projectsByHost])

  // Compute outside-index membership ONCE per search answer after the initial index settles.
  // Never re-run when filters or host directory change so deleted indexed rows cannot reappear.
  const rawExtraRuns = React.useMemo<HostRunIndexEntry[]>(() => {
    if (!freshSearch || freshSearch.runs.length === 0 || !indexSettled) return []
    const indexedSnapshot = queryClient.getQueryData<HostsRunsIndexResponse>(mainQueryKeys.hostsRunsIndex)?.runs ?? []
    return selectExtraHostSearchHits(freshSearch.runs, indexedSnapshot)
  }, [freshSearch, indexSettled, queryClient])

  const extraSearchHits = React.useMemo<ExtraHostSearchHit[]>(() => {
    if (rawExtraRuns.length === 0) return []
    return projectExtraSearchHits(
      rawExtraRuns,
      hostsIndex.data?.runs ?? [],
      hostsIndex.data?.hosts ?? [],
      hostLabels,
      projectsByHost,
      filters,
      view,
    )
  }, [rawExtraRuns, hostsIndex.data?.runs, hostsIndex.data?.hosts, hostLabels, projectsByHost, filters, view])

  const hostStatusEntries = React.useMemo(
    () => deriveHostStatusEntries(savedHosts, hostsIndex.data?.hosts, hostsIndex.isPending),
    [savedHosts, hostsIndex.data?.hosts, hostsIndex.isPending],
  )

  const remoteProjectsFlat = React.useMemo(
    () => savedHosts.flatMap((host) => host.projects ?? []),
    [savedHosts],
  )

  const remoteTruncated = React.useMemo(
    () => hasHosts ? collectIndexTruncated(hostsIndex.data?.hosts, projectsByHost) : [],
    [hasHosts, hostsIndex.data?.hosts, projectsByHost],
  )

  const searchTruncated = React.useMemo(
    () => (freshSearch ? formatRemoteTruncatedLabels(freshSearch.truncated, hostLabels, projectsByHost) : []),
    [freshSearch, hostLabels, projectsByHost],
  )

  const searchUnanswered = React.useMemo(() => {
    const entries = freshSearch?.unanswered ?? []
    if (effectiveHostFilter.length === 0) return entries
    const selected = new Set(effectiveHostFilter)
    return entries.filter((entry) => selected.has(entry.hostId))
  }, [freshSearch, effectiveHostFilter])

  const hostFilterOptions = React.useMemo(
    () => savedHosts.map((host) => ({ id: host.id, label: host.label })),
    [savedHosts],
  )

  const { statusError, retryStatus } = resolveHostsStatusControls(hostPrefixed, mainHostsProjects, hostsIndex)

  return {
    filters,
    hasHosts,
    hostsResolved,
    savedHosts,
    hostsIndex,
    remoteInput,
    extraSearchHits,
    hostStatusEntries,
    remoteProjectsFlat,
    remoteTruncated,
    searchTruncated,
    hostFilterOptions,
    statusError,
    retryStatus,
    searchUnanswered,
    searchError: searchEnabled && hostsSearch.isError && !hostsSearch.isPlaceholderData,
    searchWarning: freshSearch?.warning,
    taskFilters,
    originsKnown,
  }
}
