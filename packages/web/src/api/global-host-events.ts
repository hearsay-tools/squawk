/** Main-server multi-host SSE listener and reconciliation helpers (hearsay-tools/squawk#4541). */
import type { QueryClient } from '@tanstack/react-query'
import type { HostsProjectsResponse } from '@open-mercato/cezar-api-client'

import { isHostPrefixed } from '@/lib/host-context'
import { HOST_WORKSPACE_EVENT_NAMES, parseHostWorkspaceEvent } from './events'
import { mainQueryKeys, shouldRefreshHostsProjects } from './hosts'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { hostsRunsIndexSync, type HostsRunsIndexSync } from './runs-index-sync'

/**
 * Reconcile main-server host caches on non-periodic workspace stream recovery
 * (hearsay-tools/squawk#4541). Periodic finite cycles skip host index reads so the full host
 * index is only fetched at start, on a gap, on a changed generation, or on reconnect.
 */
export function reconcileMainHosts(queryClient: QueryClient, periodic: boolean): Promise<void>[] {
  if (isHostPrefixed() || periodic) return []
  const work: Promise<void>[] = [hostsRunsIndexSync(queryClient).reconcile()]
  if (queryClient.getQueryState(mainQueryKeys.hosts)) {
    work.push(queryClient.invalidateQueries({ queryKey: mainQueryKeys.hosts, exact: true }))
  }
  const hostsProjectsState = queryClient.getQueryState<HostsProjectsResponse>(mainQueryKeys.hostsProjects)
  if (
    hostsProjectsState
    && shouldRefreshHostsProjects(hostsProjectsState.data, hostsProjectsState.status === 'error')
  ) {
    work.push(queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true }))
  }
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
      } else if (parsed.type === 'host-usage') {
        hostsSync.usage(parsed.hostId, parsed.project, parsed.usage)
      } else {
        if (parsed.stateChanged) {
          void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hosts, exact: true })
        }
        if (parsed.stateChanged || parsed.indexChanged) {
          void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
        }
        if (parsed.indexChanged) {
          void hostsSync.reconcileHosts(parsed.hostIds)
        }
      }
    })
  }
}
