import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import type { HostState, HostsProjectsResponse, HostSummary } from '@open-mercato/cezar-api-client'
import { getActiveHostId, isHostPrefixed } from '@/lib/host-context'
import { hostStateFromGatewayError } from '@/lib/host-state'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { getHealth } from './client'
import { getMainHealth, getMainHosts, getMainHostsProjects, getMainWorkspaceUiState } from './client-hosts'
import {
  beginMainHostsFetch,
  getHostConnectionSnapshot,
  onHostStateCheckNeeded,
  syncMainHostState,
  useHostConnection,
} from './host-connection'
import { usePageActive } from './live-visibility'

const OFFLINE_POLL_MS = 3_000
const HOSTS_REFRESH_MS = 30_000
const fetchGenByHostsData = new WeakMap<object, number>()

/** Query keys for requests that always address the main server, even under `/h/<hostId>`. */
export const mainQueryKeys = {
  health: ['main', 'health'] as const,
  hosts: ['main', 'hosts'] as const,
  hostsProjects: ['main', 'hosts', 'projects'] as const,
  uiState: ['main', 'workspace', 'ui-state'] as const,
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
    // S5 replaces this 30 s interval with a main-server workspace event.
    refetchInterval: liveRefetchInterval(enabled && pageActive ? HOSTS_REFRESH_MS : false),
  })
}

/** Saved hosts and their live supervisor states from the main server (`GET /api/v1/hosts`). */
export function useMainHosts(options: { enabled?: boolean; pollWhileOffline?: boolean } = {}) {
  const { enabled = true, pollWhileOffline = false } = options
  const pageActive = usePageActive()
  const connection = useHostConnection()
  const activeHostId = getActiveHostId()
  const refetchInterval = !enabled || !pageActive
    ? false
    : pollWhileOffline && connection.offline
      ? OFFLINE_POLL_MS
      : liveRefetchInterval(HOSTS_REFRESH_MS)

  const query = useQuery({
    queryKey: mainQueryKeys.hosts,
    queryFn: async ({ signal }) => {
      const fetchGen = beginMainHostsFetch()
      const data = await getMainHosts({ signal })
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
    // S5 replaces the 30 s idle interval with a main-server workspace event; offline recovery keeps polling.
    refetchInterval,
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

/**
 * Local projects plus each saved host's state and project list from the main server
 * (`GET /api/v1/hosts/projects`). Refreshes every 30 s and on window focus at the root and under
 * every prefix unless a clean zero-host response (`hosts: []`, no `warning`) was read.
 */
export function useMainHostsProjects(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options
  const pageActive = usePageActive()
  return useQuery({
    queryKey: mainQueryKeys.hostsProjects,
    queryFn: ({ signal }) => getMainHostsProjects({ signal }),
    enabled,
    ...(isHostPrefixed() ? { networkMode: 'always' as const } : {}),
    staleTime: HOSTS_REFRESH_MS,
    retry: false,
    refetchOnWindowFocus: (query) => (enabled && shouldRefreshHostsProjects(query.state.data, query.state.status === 'error') ? 'always' : false),
    // S5 replaces this 30 s interval with a main-server workspace event.
    refetchInterval: (query) => {
      if (!enabled || !pageActive) return false
      if (!shouldRefreshHostsProjects(query.state.data, query.state.status === 'error')) return false
      return liveRefetchInterval(HOSTS_REFRESH_MS)
    },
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
