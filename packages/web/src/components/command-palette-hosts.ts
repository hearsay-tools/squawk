import * as React from 'react'
import type { ProjectListEntry, RunIndexEntry } from '@open-mercato/cezar-api-client'

import { useMainHostsProjects, useMainHostsRunsSearch } from '@/api/hosts'
import { MIN_RUNS_SEARCH_LENGTH } from '@/api/queries'
import { isHostPrefixed } from '@/lib/host-context'
import { formatRemoteTruncatedLabels } from '@/lib/host-search'
import { isOwnedWorker } from '@/lib/task-groups'

/** Separate debounce for remote host search fan-outs (matches `/tasks`, slightly calmer than local 150 ms). */
export const REMOTE_PALETTE_SEARCH_DEBOUNCE_MS = 250

export type PaletteRemoteTask = Omit<RunIndexEntry, 'projectId'> & {
  projectId: string | null
  hostId?: string | undefined
  hostLabel?: string | undefined
  hostStale?: boolean | undefined
}

/**
 * Root-only remote host search for the command palette (`GET /api/v1/hosts/runs-search`,
 * hearsay-tools/squawk#4541). Disabled when zero hosts are saved or under a `/h/<hostId>` prefix.
 */
export function usePaletteRemoteSearch(search: string) {
  const hostPrefixed = isHostPrefixed()
  const mainHostsProjects = useMainHostsProjects({ enabled: !hostPrefixed })
  const savedHosts = React.useMemo(
    () => (hostPrefixed ? [] : (mainHostsProjects.data?.hosts ?? [])),
    [hostPrefixed, mainHostsProjects.data],
  )
  const hasHosts = savedHosts.length > 0
  const [debouncedSearch, setDebouncedSearch] = React.useState('')
  React.useEffect(() => {
    if (!hasHosts || search.trim().length < MIN_RUNS_SEARCH_LENGTH) {
      setDebouncedSearch('')
      return
    }
    const timer = setTimeout(() => setDebouncedSearch(search), REMOTE_PALETTE_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [hasHosts, search])

  const searchReady = hasHosts && search.trim().length >= MIN_RUNS_SEARCH_LENGTH
  const hostsSearch = useMainHostsRunsSearch(searchReady ? debouncedSearch : '', searchReady)

  const hostLabels = React.useMemo(
    () => new Map(savedHosts.map((host) => [host.id, host.label])),
    [savedHosts],
  )
  const hostStates = React.useMemo(
    () => new Map(savedHosts.map((host) => [host.id, host.state])),
    [savedHosts],
  )
  const projectsByHost = React.useMemo(() => {
    const map = new Map<string, readonly ProjectListEntry[]>()
    for (const host of savedHosts) if (host.projects) map.set(host.id, host.projects)
    return map
  }, [savedHosts])

  const querySettled = searchReady && debouncedSearch.trim().length >= MIN_RUNS_SEARCH_LENGTH && !hostsSearch.isPlaceholderData
  const freshData = querySettled ? hostsSearch.data : undefined
  const activeRuns = searchReady ? hostsSearch.data?.runs : undefined

  const remoteTasks = React.useMemo<PaletteRemoteTask[]>(() => {
    if (!activeRuns || activeRuns.length === 0) return []
    const seen = new Set<string>()
    return activeRuns
      .filter((entry) => {
        if (isOwnedWorker(entry)) return false
        const key = `${entry.hostId}/${entry.projectId}/${entry.id}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.hostId.localeCompare(b.hostId) || a.id.localeCompare(b.id))
      .map((entry) => ({
        ...entry,
        hostLabel: hostLabels.get(entry.hostId) ?? entry.hostId,
        hostStale: hostStates.get(entry.hostId) !== 'connected',
      }))
  }, [activeRuns, hostLabels, hostStates])

  const remoteTruncated = React.useMemo(
    () => (freshData ? formatRemoteTruncatedLabels(freshData.truncated, hostLabels, projectsByHost) : []),
    [freshData, hostLabels, projectsByHost],
  )

  const remoteProjectName = React.useCallback(
    (hostId: string, projectId: string): string =>
      projectsByHost.get(hostId)?.find((project) => project.id === projectId)?.name ?? projectId,
    [projectsByHost],
  )

  return {
    hasHosts,
    remoteTasks,
    remoteTruncated,
    remoteProjectName,
    unanswered: freshData?.unanswered ?? [],
    searchError: querySettled && hostsSearch.isError,
    searchWarning: freshData?.warning,
  }
}
