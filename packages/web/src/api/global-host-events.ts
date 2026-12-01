/** Main-server multi-host SSE listener and reconciliation helpers (hearsay-tools/squawk#4541). */
import type { QueryClient } from '@tanstack/react-query'

import { isHostPrefixed } from '@/lib/host-context'
import { HOST_WORKSPACE_EVENT_NAMES, parseHostWorkspaceEvent } from './events'
import { mainQueryKeys } from './hosts'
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

const trailingHostSearchRefreshes = new WeakMap<QueryClient, Set<string>>()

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
function refreshIdleHostSearches(queryClient: QueryClient): Promise<void>[] {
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
 * Reconcile main-server host caches on non-periodic workspace stream recovery
 * (hearsay-tools/squawk#4541). Periodic finite cycles skip host index reads so the full host
 * index is only fetched at start, on a gap, on a changed generation, or on reconnect.
 */
export function reconcileMainHosts(queryClient: QueryClient, periodic: boolean): Promise<void>[] {
  if (isHostPrefixed() || periodic) return []
  const work: Promise<void>[] = [hostsRunsIndexSync(queryClient).reconcile()]
  if (queryClient.getQueryState(mainQueryKeys.hosts)) {
    work.push(refreshMainQuery(queryClient, mainQueryKeys.hosts))
  }
  // Always refresh `/hosts/projects` on reconnect (not periodic cycles), even when the cached
  // list was empty, so a first host added during a disconnect appears without reload.
  if (queryClient.getQueryState(mainQueryKeys.hostsProjects)) {
    work.push(refreshMainQuery(queryClient, mainQueryKeys.hostsProjects))
  }
  work.push(...refreshIdleHostSearches(queryClient))
  return work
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
        if (parsed.stateChanged || parsed.indexChanged) {
          void refreshMainQuery(queryClient, mainQueryKeys.hostsProjects)
        }
        if (parsed.indexChanged) {
          void hostsSync.reconcileHosts(parsed.hostIds)
        }
      }
    })
  }
}
