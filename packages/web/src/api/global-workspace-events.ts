import type { QueryClient } from '@tanstack/react-query'
import type { HealthResponse, HostsProjectsResponse, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { CORE_WORKSPACE_EVENT_NAMES } from '@open-mercato/cezar-api-client/contract/cockpit-items'

import { getActiveHostId } from '@/lib/host-context'
import { mainQueryKeys, shouldRefreshHostsProjects } from './hosts'
import { dropProjectFromCache, projectCacheScopes } from './project-cache'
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
  'project-ready',
  'cockpit-items-changed',
  'cockpit-row-labels-changed',
] as const

export type CoreWorkspaceEventName = (typeof WORKSPACE_EVENT_NAMES)[number]
export type WorkspaceEventName = CoreWorkspaceEventName | (string & {})

const RESERVED_STREAM_EVENTS = new Set<string>([
  ...CORE_WORKSPACE_EVENT_NAMES,
  'open',
  'error',
  'reconnect',
  'disconnect',
])

/** Deduplicated plugin workspace event names declared by registered screens, excluding core stream events. */
export function screenWorkspaceEventNames(screens: HealthResponse['cockpitScreens']): string[] {
  if (!screens?.length) return []
  const seen = new Set<string>()
  for (const screen of screens) {
    for (const name of screen.workspaceEvents ?? []) {
      if (!RESERVED_STREAM_EVENTS.has(name)) seen.add(name)
    }
  }
  return [...seen]
}

function projectScopesOf(queryClient: QueryClient, rawId: unknown): Set<string> | undefined {
  const projectId = typeof rawId === 'string' && rawId !== '' ? rawId : undefined
  return projectId === undefined ? undefined : new Set(projectCacheScopes(queryClient, projectId))
}

function invalidateWithColdCancel(
  queryClient: QueryClient,
  predicate: (query: { queryKey: readonly unknown[] }) => boolean,
): Promise<void> {
  const isColdInFlight = (query: { queryKey: readonly unknown[]; state: { data: unknown; fetchStatus: string } }) =>
    predicate(query) && query.state.data === undefined && query.state.fetchStatus !== 'idle'
  if (queryClient.getQueryCache().findAll({ predicate: isColdInFlight }).length > 0) {
    // With no cached data, invalidation reuses an in-flight cold request; cancel it first so the
    // query fetches post-event data instead of settling with the pre-event response.
    return queryClient.cancelQueries({ predicate: isColdInFlight }).then(() =>
      queryClient.invalidateQueries({ predicate }),
    )
  } else {
    return queryClient.invalidateQueries({ predicate })
  }
}

/** After a stream gap we cannot know which login changed. Include the per-login child keys. */
export function refreshAllAccounts(client: QueryClient) {
  return invalidateWithColdCancel(client, ({ queryKey }) =>
    workspaceQueryKeys.agentProfiles.every((part, index) => queryKey[index] === part))
}

/** Account status keys are children of the list key. Do not refresh siblings. */
export function refreshAccountStatus(client: QueryClient, profileId: string) {
  const keys = [workspaceQueryKeys.agentProfiles, workspaceQueryKeys.agentAccountStatus(profileId)]
  return invalidateWithColdCancel(client, ({ queryKey }) => keys.some(key =>
    key.length === queryKey.length && key.every((part, index) => part === queryKey[index])))
}

export function refreshNewTaskOptions(client: QueryClient, projectId?: unknown) {
  const scopes = projectScopesOf(client, projectId)
  const hostId = getActiveHostId()
  return invalidateWithColdCancel(client, ({ queryKey }) => queryKey[1] === 'new-task-options'
    && queryKey[2] === hostId && (!scopes || scopes.has(String(queryKey[0]))))
}

function invalidateRowLabelLists(
  queryClient: QueryClient,
  indexSync: RunsIndexSync,
  payload: unknown,
): void {
  const scopes = projectScopesOf(queryClient, (payload as { projectId?: unknown } | null)?.projectId)
  const predicate = ({ queryKey }: { queryKey: readonly unknown[] }) =>
    queryKey[1] === 'runs'
    && (queryKey[2] === 'list' || queryKey[2] === 'archived')
    && (scopes === undefined || scopes.has(String(queryKey[0])))
  void invalidateWithColdCancel(queryClient, predicate)
  void indexSync.reconcile({ hold: true })
}

function invalidateCockpitItems(queryClient: QueryClient, payload: unknown): void {
  const record = payload && typeof payload === 'object' ? payload as {
    projectId?: unknown
    runId?: unknown
    invalidateArtifacts?: unknown
  } : null
  const scopes = projectScopesOf(queryClient, record?.projectId)
  const runId = typeof record?.runId === 'string' && record.runId !== '' ? record.runId : undefined
  const hostId = getActiveHostId()
  const invalidateArtifacts = record?.invalidateArtifacts === true
  const predicate = ({ queryKey }: { queryKey: readonly unknown[] }) => {
    if (queryKey[1] !== 'runs') return false
    if (scopes !== undefined && !scopes.has(String(queryKey[0]))) return false
    if (queryKey[2] === 'cockpit-items') {
      return (runId === undefined || queryKey[3] === runId) && queryKey[4] === hostId
    }
    if (invalidateArtifacts && queryKey[2] === 'artifacts') {
      return runId === undefined || queryKey[3] === runId
    }
    return false
  }
  void invalidateWithColdCancel(queryClient, predicate)
}

const isProjectsQuery = ({ queryKey }: { queryKey: readonly unknown[] }) =>
  workspaceQueryKeys.projects.every((part, index) => queryKey[index] === part)

/** Commits and Changes poll only while the detail says that the task runs. A detail read again here
 *  can end that poll, so they need their own last read. */
const RUN_READS_BEFORE_ATTACHMENT = new Set<unknown>([
  'detail', 'relationships', 'archived', 'cockpit-items', 'artifacts', 'commits', 'changes',
])

/**
 * Read again, once, what the page asked for before its stream first attached
 * (hearsay-tools/squawk#6030): a change in that gap was announced to nobody. The run lists, the
 * runs index, health and the host queries have their own refresh. A key without an active reader
 * only goes stale, so its next reader fetches it.
 */
export function refreshReadsBeforeAttachment(client: QueryClient): Promise<void> {
  const roots = [workspaceQueryKeys.providerStatus, workspaceQueryKeys.agentProfiles, workspaceQueryKeys.projects]
  return invalidateWithColdCancel(client, ({ queryKey }) =>
    roots.some(root => root.every((part, index) => queryKey[index] === part))
    || (queryKey[1] === 'runs' && RUN_READS_BEFORE_ATTACHMENT.has(queryKey[2]))
    || queryKey[1] === 'worktrees'
    || (queryKey[1] === 'repo' && queryKey[2] === 'branches'))
}

/**
 * Call when a stream has attached again: details that arrived before it did were announced to nobody.
 * Only an answer with an entry that still waits for them is read again: the reconnect itself
 * already read the registry.
 */
export function refreshPendingProjects(queryClient: QueryClient): void {
  const query = queryClient.getQueryCache().find<ProjectsResponse>({ queryKey: workspaceQueryKeys.projects, exact: true })
  const refresh = (data: ProjectsResponse | undefined) => {
    if (data?.projects.some((project) => project.detailsPending)) void invalidateWithColdCancel(queryClient, isProjectsQuery)
  }
  // The running read can hold an answer from before the attachment: look at it when it lands.
  if (query?.state.fetchStatus === 'fetching') void query.promise?.then(refresh, () => undefined)
  else refresh(query?.state.data)
}

function invalidateProjectsCache(queryClient: QueryClient): void {
  void invalidateWithColdCancel(queryClient, isProjectsQuery)
  const hostsState = queryClient.getQueryState<HostsProjectsResponse>(mainQueryKeys.hostsProjects)
  if (hostsState && shouldRefreshHostsProjects(hostsState.data, hostsState.status === 'error')) {
    void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
  }
}

export function applyWorkspaceStreamEvent(
  queryClient: QueryClient,
  indexSync: RunsIndexSync,
  name: CoreWorkspaceEventName,
  payload: unknown,
): void {
  if (name === 'project-ready') {
    // Recovery ran before any stream listened to that project's store, so the index still
    // holds the cold read: runs the restart interrupted, shown as failed (#667).
    void indexSync.reconcile({ hold: true })
    return
  }
  if (name === 'cockpit-items-changed') {
    invalidateCockpitItems(queryClient, payload)
    return
  }
  if (name === 'cockpit-row-labels-changed') {
    invalidateRowLabelLists(queryClient, indexSync, payload)
    return
  }
  if (name === 'checkout-progress') return
  if (name === 'project-updated' || name === 'project-removed') {
    void refreshNewTaskOptions(queryClient, (payload as { id?: unknown } | null)?.id)
  }
  if (name === 'project-added') {
    const id = (payload as { project?: { id?: unknown } } | null)?.project?.id
    if (typeof id === 'string' && id !== '') indexSync.restoreProject(id)
    void indexSync.reconcile({ hold: true })
  } else if (name === 'project-removed') {
    const id = (payload as { id?: unknown } | null)?.id
    if (typeof id === 'string' && id !== '') {
      dropProjectFromCache(queryClient, id)
      indexSync.dropProject(id)
    }
  }
  invalidateProjectsCache(queryClient)
}
