import * as React from 'react'
import type { RunIndexEntry } from '@open-mercato/cezar-api-client'

import { ApiError } from '@/api/client-core'
import { useMainHostsRunsSearch, useRootHostsDirectory } from '@/api/hosts'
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
  const { hasHosts, hostLabels, hostStates, projectsByHost, mainHostsProjects } = useRootHostsDirectory(hostPrefixed)
  // Whether the saved hosts are known: a host-prefixed page searches no host, and a 404 means
  // the hosts feature is absent. Until then a host search may still be due.
  const directoryKnown = hostPrefixed || mainHostsProjects.isSuccess
    || (mainHostsProjects.error instanceof ApiError && mainHostsProjects.error.status === 404)
  const [debouncedSearch, setDebouncedSearch] = React.useState('')
  React.useEffect(() => {
    if (!hasHosts || search.trim().length < MIN_RUNS_SEARCH_LENGTH) {
      setDebouncedSearch('')
      return
    }
    const timer = setTimeout(() => setDebouncedSearch(search), REMOTE_PALETTE_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [hasHosts, search])

  const trimmedSearch = search.trim()
  const searchReady = hasHosts && trimmedSearch.length >= MIN_RUNS_SEARCH_LENGTH
  const hostsSearch = useMainHostsRunsSearch(searchReady ? debouncedSearch : '', searchReady)

  const querySettled =
    searchReady
    && debouncedSearch.trim() === trimmedSearch
    && !hostsSearch.isPlaceholderData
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
    /** The saved hosts are known, and no host search for `search` is due or it succeeded. */
    answered: directoryKnown && (!searchReady || (querySettled && hostsSearch.isSuccess && hostsSearch.fetchStatus === 'idle')),
  }
}
