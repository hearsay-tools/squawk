/** Multi-host bulk-action and remote-host data hooks for GlobalTasksRoute (hearsay-tools/squawk#4541). */
import * as React from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  HostProjectsEntry,
  HostRunsIndexState,
  ProjectListEntry,
} from '@open-mercato/cezar-api-client'

import { archiveFinished, formatApiError, markAllRunsSeen } from '@/api/client'
import { useHostsRunsIndex, useMainHostsProjects, useMainHostsRunsSearch } from '@/api/hosts'
import { MIN_RUNS_SEARCH_LENGTH, queryKeys, rememberReferenceStatuses, workspaceQueryKeys } from '@/api/queries'
import { projectAddress } from '@/api/run-address'
import { hostsRunsIndexSync } from '@/api/runs-index-sync'
import {
  LOCAL_HOST_FILTER,
  projectFilterValue,
  tagValuesOf,
  taskHostValue,
  truncatedProjectNames,
  type GlobalTask,
  type GlobalTaskFilters,
  type RemoteHostsTaskInput,
} from '@/lib/global-tasks'
import { formatRemoteTruncatedLabels, mergeRemoteSearchRuns } from '@/lib/host-search'
import { isUnread, unreadDoneCount } from '@/lib/read-state'
import { matchesOrigin, originAutomationFlag, type TaskOrigin } from '@/lib/task-origin'
import { finishedRunCount } from '@/lib/tasks-table'
import type { HostIndexStatusEntry } from './global-tasks-states'

const ARCHIVABLE_STATUSES = new Set(['done', 'failed', 'cancelled'])

export interface BulkGroupTarget {
  hostId?: string | undefined
  hostLabel: string
  projectId: string
}

interface BulkGroupFailure {
  hostId?: string | undefined
  hostLabel: string
  message: string
}

interface BulkSweepOutcome {
  succeeded: BulkGroupTarget[]
  failures: BulkGroupFailure[]
}

/**
 * Bulk cross-host, cross-project sweep helper: sends one call per `(host, project)` group in
 * parallel via `Promise.allSettled`, so a failed host never stops the remaining hosts.
 */
async function runAcrossHostProjects(
  targets: readonly BulkGroupTarget[],
  action: (target: BulkGroupTarget) => Promise<unknown>,
): Promise<BulkSweepOutcome> {
  if (targets.length === 0) return { succeeded: [], failures: [] }
  const results = await Promise.allSettled(targets.map((target) => action(target)))
  const succeeded: BulkGroupTarget[] = []
  const failures: BulkGroupFailure[] = []
  results.forEach((result, index) => {
    const target = targets[index]!
    if (result.status === 'fulfilled') {
      succeeded.push(target)
    } else {
      const message = result.reason instanceof Error ? result.reason.message : String(result.reason)
      failures.push({ hostId: target.hostId, hostLabel: target.hostLabel, message })
    }
  })
  return { succeeded, failures }
}

function formatBulkFailureMessage(actionLabel: string, outcome: BulkSweepOutcome): string {
  const byHost = new Map<string, string>()
  for (const failure of outcome.failures) {
    if (!byHost.has(failure.hostLabel)) byHost.set(failure.hostLabel, failure.message)
  }
  const details = [...byHost.entries()].map(([label, message]) => `${label} (${message})`).join(', ')
  const partialNote = outcome.succeeded.length > 0 ? ' Other hosts were updated.' : ''
  return `${actionLabel} failed on ${details}.${partialNote}`
}

/**
 * Filter loaded tasks to the bulk-action scope: active origin plus any selected Host, Project, or
 * Tag filter. Search text and status/workflow facets do not narrow bulk actions.
 */
function selectBulkScopeTasks(
  tasks: readonly GlobalTask[],
  origin: TaskOrigin,
  filters: GlobalTaskFilters,
): GlobalTask[] {
  const hostSet = filters.hosts && filters.hosts.length > 0 ? new Set(filters.hosts) : undefined
  const projectSet = filters.projects && filters.projects.length > 0 ? new Set(filters.projects) : undefined
  const tagSet =
    filters.tags.length > 0 ? new Set(filters.tags.map((tag) => tag.toLowerCase())) : undefined
  return tasks.filter((task) => {
    if (!matchesOrigin(task.run, origin)) return false
    if (hostSet && !hostSet.has(taskHostValue(task))) return false
    if (projectSet && !projectSet.has(projectFilterValue(task.run.projectId, task.hostId))) return false
    if (tagSet) {
      const taskTags = tagValuesOf(task)
      if (!taskTags.some((tag) => tagSet.has(tag.toLowerCase()))) return false
    }
    return true
  })
}

function uniqueBulkTargets(tasks: readonly GlobalTask[]): BulkGroupTarget[] {
  const map = new Map<string, BulkGroupTarget>()
  for (const task of tasks) {
    const key = `${task.hostId ?? ''}\u0000${task.run.projectId}`
    if (!map.has(key)) {
      map.set(key, {
        ...(task.hostId === undefined ? {} : { hostId: task.hostId }),
        hostLabel: task.hostLabel ?? 'This server',
        projectId: task.run.projectId,
      })
    }
  }
  return [...map.values()]
}

const isLiveBulkTask = (task: GlobalTask): boolean =>
  task.hostId === undefined || (task.hostState === 'connected' && !task.hostStale)

export function useGlobalBulkActions({
  tasks,
  origin,
  filters,
}: {
  tasks: readonly GlobalTask[]
  origin: TaskOrigin
  filters: GlobalTaskFilters
}) {
  const queryClient = useQueryClient()
  const [bulkError, setBulkError] = React.useState<string | null>(null)
  const scopedTasks = React.useMemo(
    () => selectBulkScopeTasks(tasks, origin, filters),
    [tasks, origin, filters],
  )
  // Leave out hosts that are not connected and live so bulk counts clear cleanly and never spam
  // failing requests at offline/stale hosts.
  const bulkScopeTasks = React.useMemo(
    () => scopedTasks.filter(isLiveBulkTask),
    [scopedTasks],
  )
  const excludedBulkHosts = React.useMemo(() => {
    const names = new Set<string>()
    for (const task of scopedTasks) {
      if (isLiveBulkTask(task)) continue
      if (isUnread(task.run) || (!task.run.archived && ARCHIVABLE_STATUSES.has(task.run.status))) {
        names.add(task.hostLabel ?? task.hostId ?? 'Remote host')
      }
    }
    return [...names]
  }, [scopedTasks])
  const bulkRuns = React.useMemo(() => bulkScopeTasks.map((task) => task.run), [bulkScopeTasks])
  const unread = React.useMemo(() => unreadDoneCount(bulkRuns), [bulkRuns])
  const finished = React.useMemo(() => finishedRunCount(bulkRuns), [bulkRuns])

  const finishSweep = React.useCallback(
    (actionLabel: string, targets: readonly BulkGroupTarget[], outcome: BulkSweepOutcome) => {
      if (targets.some((target) => target.hostId === undefined)) {
        void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.runsIndex })
        void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
      }
      // Write nothing for remote host rows: ask the single host-index reader for one slice per
      // touched remote host so each host's own events and authoritative slice govern the cache.
      const remoteHostIds = [
        ...new Set(targets.map((target) => target.hostId).filter((id): id is string => id !== undefined)),
      ]
      if (remoteHostIds.length > 0) {
        void hostsRunsIndexSync(queryClient).reconcileHosts(remoteHostIds)
      }
      if (outcome.failures.length > 0) {
        setBulkError(formatBulkFailureMessage(actionLabel, outcome))
      } else {
        setBulkError(null)
      }
    },
    [queryClient],
  )

  const markAllRead = useMutation({
    mutationFn: ({ targets, origin: requestOrigin }: { targets: readonly BulkGroupTarget[]; origin: TaskOrigin }) =>
      runAcrossHostProjects(targets, ({ projectId, hostId }) =>
        markAllRunsSeen(originAutomationFlag(requestOrigin), projectAddress({ projectId, hostId })),
      ),
    onSuccess: (outcome, { targets }) => finishSweep('Mark all read', targets, outcome),
    onError: (error: Error) => {
      setBulkError(formatApiError(error))
    },
  })
  const archiveAllFinished = useMutation({
    mutationFn: ({ targets, origin: requestOrigin }: { targets: readonly BulkGroupTarget[]; origin: TaskOrigin }) =>
      runAcrossHostProjects(targets, ({ projectId, hostId }) =>
        archiveFinished(projectAddress({ projectId, hostId }), undefined, originAutomationFlag(requestOrigin)),
      ),
    onSuccess: (outcome, { targets }) => finishSweep('Archive finished', targets, outcome),
    onError: (error: Error) => {
      setBulkError(formatApiError(error))
    },
  })

  const onMarkAllRead = React.useCallback(() => {
    if (markAllRead.isPending) return
    const targets = uniqueBulkTargets(bulkScopeTasks.filter((task) => isUnread(task.run)))
    if (targets.length > 0) markAllRead.mutate({ targets, origin })
  }, [bulkScopeTasks, markAllRead, origin])

  const onArchiveFinished = React.useCallback(() => {
    if (archiveAllFinished.isPending) return
    const targets = uniqueBulkTargets(
      bulkScopeTasks.filter((task) => !task.run.archived && ARCHIVABLE_STATUSES.has(task.run.status)),
    )
    if (targets.length > 0) archiveAllFinished.mutate({ targets, origin })
  }, [bulkScopeTasks, archiveAllFinished, origin])

  return {
    unread,
    finished,
    archivePending: archiveAllFinished.isPending,
    markReadPending: markAllRead.isPending,
    onMarkAllRead,
    onArchiveFinished,
    excludedBulkHosts,
    bulkError,
    dismissBulkError: React.useCallback(() => setBulkError(null), []),
  }
}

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

function mergeSearchHostStates(
  indexHosts: readonly HostRunsIndexState[],
  searchHostIds: readonly string[],
  hostLabels: ReadonlyMap<string, string>,
): HostRunsIndexState[] {
  if (searchHostIds.length === 0) return indexHosts as HostRunsIndexState[]
  const known = new Set(indexHosts.map((host) => host.id))
  const extra: HostRunsIndexState[] = []
  for (const hostId of searchHostIds) {
    if (known.has(hostId)) continue
    known.add(hostId)
    extra.push({
      id: hostId,
      label: hostLabels.get(hostId) ?? hostId,
      state: 'connected',
      loaded: true,
      stale: false,
      truncated: [],
      referenceStatuses: {},
    })
  }
  return extra.length === 0 ? (indexHosts as HostRunsIndexState[]) : [...indexHosts, ...extra]
}

function collectRemoteTruncated(
  indexHosts: readonly HostRunsIndexState[] | undefined,
  searchTruncated: readonly { hostId: string; projectId: string }[] | undefined,
  hostLabels: ReadonlyMap<string, string>,
  projectsByHost: ReadonlyMap<string, readonly ProjectListEntry[]>,
): string[] {
  const names = new Set<string>()
  for (const host of indexHosts ?? []) {
    if (host.truncated.length === 0) continue
    for (const name of truncatedProjectNames(host.truncated, projectsByHost.get(host.id) ?? [])) {
      names.add(`${name} (${host.label})`)
    }
  }
  if (searchTruncated) {
    for (const label of formatRemoteTruncatedLabels(searchTruncated, hostLabels, projectsByHost)) {
      names.add(label)
    }
  }
  return [...names]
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

export function useRemoteHostsData(
  hostPrefixed: boolean,
  searchQuery = '',
  hostFilter: readonly string[] = [],
) {
  const mainHostsProjects = useMainHostsProjects({ enabled: !hostPrefixed })
  const savedHosts = React.useMemo(
    () => (hostPrefixed ? [] : (mainHostsProjects.data?.hosts ?? [])),
    [hostPrefixed, mainHostsProjects.data],
  )
  const hasHosts = savedHosts.length > 0
  const hostsIndex = useHostsRunsIndex(hasHosts)
  const localOnly = hostFilter.length > 0 && !hostFilter.some((id) => id !== LOCAL_HOST_FILTER)
  const trimmedQuery = searchQuery.trim()
  const searchEnabled = !hostPrefixed && hasHosts && !localOnly && trimmedQuery.length >= MIN_RUNS_SEARCH_LENGTH
  const hostsSearch = useMainHostsRunsSearch(trimmedQuery, searchEnabled)
  const freshSearch = searchEnabled && !hostsSearch.isPlaceholderData ? hostsSearch.data : undefined

  const remoteHostStates = hostsIndex.data?.hosts
  React.useEffect(() => {
    if (!remoteHostStates) return
    for (const host of remoteHostStates) {
      rememberReferenceStatuses(host.referenceStatuses, host.id)
    }
  }, [remoteHostStates])

  const hostLabels = React.useMemo(
    () => new Map(savedHosts.map((host) => [host.id, host.label])),
    [savedHosts],
  )
  const projectsByHost = React.useMemo(() => {
    const map = new Map<string, readonly ProjectListEntry[]>()
    for (const host of savedHosts) {
      if (host.projects) map.set(host.id, host.projects)
    }
    return map
  }, [savedHosts])

  const remoteInput = React.useMemo<RemoteHostsTaskInput | undefined>(() => {
    if (!hasHosts) return undefined
    const indexRuns = hostsIndex.data?.runs ?? []
    const searchRuns = freshSearch?.runs ?? []
    if (!hostsIndex.data && searchRuns.length === 0) return undefined
    const runs = mergeRemoteSearchRuns(indexRuns, searchRuns)
    const hosts = mergeSearchHostStates(
      hostsIndex.data?.hosts ?? [],
      searchRuns.map((run) => run.hostId),
      hostLabels,
    )
    return { runs, hosts, projectsByHost }
  }, [hasHosts, hostsIndex.data, freshSearch, hostLabels, projectsByHost])

  const hostStatusEntries = React.useMemo(
    () => deriveHostStatusEntries(savedHosts, hostsIndex.data?.hosts, hostsIndex.isPending),
    [savedHosts, hostsIndex.data?.hosts, hostsIndex.isPending],
  )

  const remoteProjectsFlat = React.useMemo(
    () => savedHosts.flatMap((host) => host.projects ?? []),
    [savedHosts],
  )

  const remoteTruncated = React.useMemo(
    () => collectRemoteTruncated(hostsIndex.data?.hosts, freshSearch?.truncated, hostLabels, projectsByHost),
    [hostsIndex.data?.hosts, freshSearch?.truncated, hostLabels, projectsByHost],
  )

  const searchUnanswered = React.useMemo(() => {
    const entries = freshSearch?.unanswered ?? []
    if (hostFilter.length === 0) return entries
    const selected = new Set(hostFilter)
    return entries.filter((entry) => selected.has(entry.hostId))
  }, [freshSearch, hostFilter])

  const hostFilterOptions = React.useMemo(
    () => savedHosts.map((host) => ({ id: host.id, label: host.label })),
    [savedHosts],
  )

  const { statusError, retryStatus } = resolveHostsStatusControls(hostPrefixed, mainHostsProjects, hostsIndex)

  return {
    hasHosts,
    hostsResolved: hostPrefixed || mainHostsProjects.isSuccess,
    savedHosts,
    hostsIndex,
    remoteInput,
    hostStatusEntries,
    remoteProjectsFlat,
    remoteTruncated,
    hostFilterOptions,
    statusError,
    retryStatus,
    searchUnanswered,
    searchError: searchEnabled && hostsSearch.isError && !hostsSearch.isPlaceholderData,
    searchWarning: freshSearch?.warning,
  }
}
