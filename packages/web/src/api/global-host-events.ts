/** Main-server multi-host SSE listener and reconciliation helpers (hearsay-tools/squawk#4541). */
import type { QueryClient } from '@tanstack/react-query'

import { isHostPrefixed } from '@/lib/host-context'
import { HOST_WORKSPACE_EVENT_NAMES, parseHostWorkspaceEvent } from './events'
import { mainQueryKeys, refreshIdleHostSearches } from './hosts'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { hostRunDetailKey } from './query-keys'
import { hostsRunsIndexSync, type HostsRunsIndexSync } from './runs-index-sync'

function refreshMainQuery(queryClient: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (query && query.state.fetchStatus !== 'idle') {
    return queryClient.cancelQueries({ queryKey, exact: true })
      .then(() => queryClient.invalidateQueries({ queryKey, exact: true }))
  }
  return queryClient.invalidateQueries({ queryKey, exact: true })
}

// The Hosts page scopes its reads to the current connections. Only refresh live
// observers, not a previous connection or a hidden page. Cancel cold reads too.
function refreshManagement(client: QueryClient, stateChanged: boolean) {
  const roots = [mainQueryKeys.hostsProjects, mainQueryKeys.hostsSignals, ...(stateChanged ? [mainQueryKeys.hosts] : [])]
  return roots.flatMap(root => client.getQueryCache()
    .findAll({ queryKey: [...root, 'manage'], type: 'active' })
    .map(query => refreshMainQuery(client, query.queryKey)))
}

function hasInFlightRemoteRunMutation(queryClient: QueryClient, hostId: string, projectId: string, runId: string): boolean {
  const detailKey = hostRunDetailKey(hostId, projectId, runId)
  if (queryClient.isMutating({ mutationKey: detailKey, exact: true }) > 0) return true
  return queryClient.getMutationCache().getAll().some((mutation) => {
    if (mutation.state.status !== 'pending') return false
    const v = mutation.state.variables as { hostId?: unknown; projectId?: unknown; runId?: unknown } | undefined
    return v?.hostId === hostId && v?.projectId === projectId && v?.runId === runId
  })
}

/**
 * Read again each host query that the page already asked for, also when its first read is still
 * running. The task index is not here: it has its own fence (`hostsRunsIndexSync`).
 */
export function refreshMainHostQueries(queryClient: QueryClient): Promise<void>[] {
  if (isHostPrefixed()) return []
  // `/hosts/projects` also when the cached list was empty, so a first host added while no stream
  // was attached appears without reload.
  const keys = [
    mainQueryKeys.hosts,
    mainQueryKeys.hostsProjects,
    ...queryClient.getQueryCache().findAll({ queryKey: mainQueryKeys.hostHealthRoot }).map((query) => query.queryKey),
  ].filter((key) => queryClient.getQueryState(key))
  return [
    ...keys.map((key) => refreshMainQuery(queryClient, key)),
    ...refreshManagement(queryClient, true),
    ...refreshIdleHostSearches(queryClient),
  ]
}

/**
 * Reconcile main-server host caches on non-periodic workspace stream recovery
 * (hearsay-tools/squawk#4541). Periodic finite cycles skip host index reads so the full host
 * index is only fetched at start, on a gap, on a changed generation, or on reconnect.
 */
export function reconcileMainHosts(queryClient: QueryClient, periodic: boolean): Promise<void>[] {
  if (isHostPrefixed() || periodic) return []
  return [hostsRunsIndexSync(queryClient).reconcile(), ...refreshMainHostQueries(queryClient)]
}

/**
 * Attach root-only listeners for main-server multi-host SSE events (`host-run-summary`,
 * `host-run-deleted`, `host-usage`, and `hosts-changed`).
 */
export function attachHostWorkspaceListeners(
  source: LiveWorkspaceSource,
  queryClient: QueryClient,
  hostsSync: HostsRunsIndexSync,
): void {
  if (isHostPrefixed()) return
  for (const name of HOST_WORKSPACE_EVENT_NAMES) {
    source.addEventListener(name, (event) => {
      const parsed = parseHostWorkspaceEvent(name, (event as MessageEvent<string>).data)
      if (!parsed) return
      if (parsed.type === 'host-run-summary' || parsed.type === 'host-run-deleted') {
        hostsSync.run(parsed)
        const runId = parsed.type === 'host-run-summary' ? parsed.summary.id : parsed.id
        const detailKey = hostRunDetailKey(parsed.hostId, parsed.project, runId)
        if (parsed.type === 'host-run-deleted') {
          if (queryClient.getQueryState(detailKey)) {
            queryClient.removeQueries({ queryKey: detailKey, exact: true })
          }
        } else if (
          queryClient.getQueryState(detailKey)
          && !hasInFlightRemoteRunMutation(queryClient, parsed.hostId, parsed.project, runId)
        ) {
          void queryClient.invalidateQueries({ queryKey: detailKey, exact: true })
        }
      } else if (parsed.type === 'host-usage') {
        hostsSync.usage(parsed.hostId, parsed.project, parsed.usage)
      } else {
        if (parsed.stateChanged) {
          void refreshMainQuery(queryClient, mainQueryKeys.hosts)
          void Promise.all(refreshIdleHostSearches(queryClient))
        }
        if (parsed.stateChanged || parsed.indexChanged || parsed.projectsChanged) {
          void Promise.all(refreshManagement(queryClient, parsed.stateChanged))
          void refreshMainQuery(queryClient, mainQueryKeys.hostsProjects)
          if (parsed.hostIds.length > 0) {
            for (const hostId of parsed.hostIds) {
              const key = mainQueryKeys.hostHealth(hostId)
              if (queryClient.getQueryState(key)) void refreshMainQuery(queryClient, key)
            }
          } else if (queryClient.getQueryCache().findAll({ queryKey: mainQueryKeys.hostHealthRoot }).length > 0) {
            void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostHealthRoot })
          }
        }
        if (parsed.indexChanged) {
          void hostsSync.reconcileHosts(parsed.hostIds)
        }
      }
    })
  }
}
