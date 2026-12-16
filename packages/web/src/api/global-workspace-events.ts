import type { QueryClient } from '@tanstack/react-query'
import type { HostsProjectsResponse } from '@open-mercato/cezar-api-client'

import { mainQueryKeys, shouldRefreshHostsProjects } from './hosts'
import { bootProjectOf } from './project-cache'
import { workspaceQueryKeys } from './query-keys'
import type { RunsIndexSync } from './runs-index-sync'

/**
 * The workspace-only names (server: `WorkspaceEventName`). Unlike the run-feed events these are not
 * project-stamped run frames — they are registry and plugin invalidation news that fan out to
 * `onWorkspaceEvent` listeners and refresh the matching caches.
 */
export const WORKSPACE_EVENT_NAMES = [
  'project-added',
  'project-updated',
  'project-removed',
  'checkout-progress',
  'automation-change',
  'project-ready',
  'cockpit-row-labels-changed',
] as const

export type WorkspaceEventName = (typeof WORKSPACE_EVENT_NAMES)[number]

function invalidateRowLabelLists(
  queryClient: QueryClient,
  indexSync: RunsIndexSync,
  payload: unknown,
): void {
  const rawId = (payload as { projectId?: unknown } | null)?.projectId
  const projectId = typeof rawId === 'string' && rawId !== '' ? rawId : undefined
  const bootProject = bootProjectOf(queryClient)
  const scopes = projectId === undefined
    ? undefined
    : new Set([projectId, ...(bootProject === undefined || bootProject === projectId ? ['default'] : [])])
  const predicate = ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[1] === 'runs'
    && (queryKey[2] === 'list' || queryKey[2] === 'archived')
    && (scopes === undefined || scopes.has(String(queryKey[0])))
  const isColdInFlight = (query: { queryKey: readonly unknown[]; state: { data: unknown; fetchStatus: string } }) =>
    predicate(query) && query.state.data === undefined && query.state.fetchStatus !== 'idle'
  if (queryClient.getQueryCache().findAll({ predicate: isColdInFlight }).length > 0) {
    // With no cached data, invalidation reuses an in-flight cold request; cancel it first so the
    // list fetches post-event labels instead of settling with the pre-event response.
    void queryClient.cancelQueries({ predicate: isColdInFlight }).then(() =>
      queryClient.invalidateQueries({ predicate }),
    )
  } else {
    void queryClient.invalidateQueries({ predicate })
  }
  void indexSync.reconcile({ hold: true })
}

function invalidateProjectsCache(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects })
  const hostsState = queryClient.getQueryState<HostsProjectsResponse>(mainQueryKeys.hostsProjects)
  if (hostsState && shouldRefreshHostsProjects(hostsState.data, hostsState.status === 'error')) {
    void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
  }
}

export function applyWorkspaceStreamEvent(
  queryClient: QueryClient,
  indexSync: RunsIndexSync,
  name: WorkspaceEventName,
  payload: unknown,
): void {
  if (name === 'project-ready') {
    // Recovery ran before any stream listened to that project's store, so the index still
    // holds the cold read: runs the restart interrupted, shown as failed (#667).
    void indexSync.reconcile({ hold: true })
    return
  }
  if (name === 'cockpit-row-labels-changed') {
    invalidateRowLabelLists(queryClient, indexSync, payload)
    return
  }
  if (name === 'checkout-progress' || name === 'automation-change') return
  invalidateProjectsCache(queryClient)
  if (name === 'project-added') {
    const id = (payload as { project?: { id?: unknown } } | null)?.project?.id
    if (typeof id === 'string' && id !== '') indexSync.restoreProject(id)
    void indexSync.reconcile({ hold: true })
  } else if (name === 'project-removed') {
    const id = (payload as { id?: unknown } | null)?.id
    if (typeof id === 'string' && id !== '') indexSync.dropProject(id)
  }
}
