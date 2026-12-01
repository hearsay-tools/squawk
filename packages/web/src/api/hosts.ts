import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import type { HostState, HostSummary } from '@open-mercato/cezar-api-client'
import { getActiveHostId, isHostPrefixed } from '@/lib/host-context'
import { hostStateFromGatewayError } from '@/lib/host-state'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { getMainHosts, getMainHostsProjects, getMainWorkspaceUiState } from './client-hosts'
import { syncMainHostState, useHostConnection } from './host-connection'
import { invalidateLiveReads } from './live-coordinator'
import { usePageActive } from './live-visibility'
import { queryKeys, workspaceQueryKeys } from './query-keys'

const OFFLINE_POLL_MS = 3_000

/** Query keys for requests that always address the main server, even under `/h/<hostId>`. */
export const mainQueryKeys = {
  hosts: ['main', 'hosts'] as const,
  hostsProjects: ['main', 'hosts', 'projects'] as const,
  uiState: ['main', 'workspace', 'ui-state'] as const,
}

/** Saved hosts and their live supervisor states from the main server (`GET /api/v1/hosts`). */
export function useMainHosts(options: { enabled?: boolean; pollWhileOffline?: boolean } = {}) {
  const { enabled = true, pollWhileOffline = false } = options
  const pageActive = usePageActive()
  const connection = useHostConnection()
  const activeHostId = getActiveHostId()
  const shouldPoll = enabled && pollWhileOffline && pageActive && connection.offline

  const query = useQuery({
    queryKey: mainQueryKeys.hosts,
    queryFn: ({ signal }) => getMainHosts({ signal }),
    enabled,
    staleTime: 10_000,
    refetchInterval: liveRefetchInterval(shouldPoll ? OFFLINE_POLL_MS : false),
    refetchOnWindowFocus: enabled && isHostPrefixed(),
  })

  useEffect(() => {
    if (!activeHostId || !query.data) return
    const entry = query.data.hosts.find((host) => host.id === activeHostId)
    if (entry) syncMainHostState(activeHostId, entry.state, query.dataUpdatedAt)
  }, [activeHostId, query.data, query.dataUpdatedAt])

  return query
}

/**
 * Local projects plus each saved host's state and project list from the main server
 * (`GET /api/v1/hosts/projects`). One request at the root and under every host prefix.
 */
export function useMainHostsProjects(options: { enabled?: boolean } = {}) {
  const { enabled = true } = options
  return useQuery({
    queryKey: mainQueryKeys.hostsProjects,
    queryFn: ({ signal }) => getMainHostsProjects({ signal }),
    enabled,
    staleTime: 30_000,
    retry: false,
  })
}

/** Main server's workspace ui-state (used by `AppearanceProvider` under a host prefix). */
export function useMainWorkspaceUiState(enabled: boolean) {
  return useQuery({
    queryKey: mainQueryKeys.uiState,
    queryFn: ({ signal }) => getMainWorkspaceUiState({ signal }),
    enabled,
  })
}

/**
 * When the active remote host recovers from an offline state to `connected`, invalidate active
 * remote queries and wake finite live polling so the cockpit updates without a reload.
 */
export function useHostRecoverySync(): void {
  const queryClient = useQueryClient()
  const { hostId, offline } = useHostConnection()
  const wasOffline = useRef(false)

  useEffect(() => {
    if (hostId === null) {
      wasOffline.current = false
      return
    }
    if (wasOffline.current && !offline) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.health })
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects })
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.runsIndex })
      void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects })
      invalidateLiveReads()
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

/** Resolved offline status for the active remote host, combining gateway errors and `/api/v1/hosts`. */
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

  // Prefer the main server's exact non-connected state (e.g. `connecting`, `needs-node`,
  // `cannot-persist`, `paused`) when available; otherwise fall back to the gateway error code.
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
