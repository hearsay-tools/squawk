import * as React from 'react'
import type { RunsIndexResponse } from '@open-mercato/cezar-api-client'

import {
  useHealth,
  useProjects,
  useRunsIndex,
  type ReferenceStatusRequest,
} from '@/api/queries'
import { useRunners } from '@/api/runners'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import {
  toggleFacetValue,
  urlStateFromSearchParams,
  urlStateToSearchParams,
  type FacetId,
  type GlobalTask,
  type GlobalTaskFilters,
  type GlobalTasksUrlState,
  type GroupBy,
} from '@/lib/global-tasks'
import { isHostPrefixed } from '@/lib/host-context'
import { unifiedTableColumns } from '@/lib/task-columns'
import type { ListView } from '@/lib/task-groups'
import { ownRepoReferences } from '@/lib/tasks-table'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useIsDesktop } from '@/lib/use-desktop'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { panelFacetCount, useQueryDraft } from './global-tasks-filter-bar'
import { useRemoteHostsData } from './global-tasks-hosts'
import type { SharedPoll } from './hangar/use-failed-read'
import { answeredOnce } from './task-list-parts'

const RUNS_INDEX_POLL_MS = 15_000

/** The poll of the task index. A frame leaves the sequence number of the last full read as it is,
 *  so the cache holds an answer when both have the same one. */
export const RUNS_INDEX_POLL: SharedPoll = {
  path: '/api/v1/workspace/runs-index',
  intervalMs: RUNS_INDEX_POLL_MS,
  isWritten: (answer, cached) => {
    const read = answer as RunsIndexResponse | undefined
    const index = cached as RunsIndexResponse | undefined
    return Array.isArray(read?.runs) && read.generation === index?.generation && read.eventSeq === index.eventSeq
  },
}

/** Deduplicated reference-status lookup requests for visible workspace tasks. */
export function buildGlobalReferenceRequests(visible: readonly GlobalTask[]): ReferenceStatusRequest[] {
  const seen = new Set<string>()
  const out: ReferenceStatusRequest[] = []
  for (const task of visible) {
    // Stale remote hosts keep their indexed statuses without firing gateway calls.
    if (task.hostStale) continue
    for (const ref of ownRepoReferences(task.run, task.project?.repoUrl)) {
      const key = `${task.hostId ?? ''}\u0000${task.run.projectId}\u0000${ref.kind}\u0000${ref.number}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        ...(task.hostId === undefined ? {} : { hostId: task.hostId }),
        projectId: task.run.projectId,
        kind: ref.kind,
        number: ref.number,
      })
    }
  }
  return out
}

/** Shared workspace data, URL filter state, and column setup for Finished and Working routes. */
export function useWorkspaceTasksBootstrap({ preserveRenderer = false }: { preserveRenderer?: boolean } = {}) {
  const desktop = useIsDesktop()
  const hostPrefixed = isHostPrefixed()
  const projects = useProjects()
  const runners = useRunners()
  const health = useHealth()
  const metrics = usageMetricVisibility(health.data)
  const index = useRunsIndex(true, RUNS_INDEX_POLL_MS)
  const taskTableColumns = useTaskTableColumns()
  const unifiedColumns = React.useMemo(() => unifiedTableColumns(), [])
  const [searchParams, writeSearchParams] = useSearchParamsWriter()
  const localTaskFilters = useCockpitTaskFilters()
  const localFiltersKnown = localTaskFilters !== undefined || answeredOnce(health)
  const { filters: rawFilters, groupBy, view } = React.useMemo(
    () => urlStateFromSearchParams(searchParams),
    [searchParams],
  )
  const remote = useRemoteHostsData(
    hostPrefixed,
    rawFilters,
    preserveRenderer ? view : 'active',
    localTaskFilters,
    localFiltersKnown,
  )
  const { filters, taskFilters, originsKnown } = remote

  const commit = (next: (current: GlobalTasksUrlState) => GlobalTasksUrlState) =>
    writeSearchParams((current) => {
      const params = urlStateToSearchParams(next(urlStateFromSearchParams(current)))
      if (!preserveRenderer) for (const key of current.getAll('flight')) params.append('flight', key)
      if (preserveRenderer) {
        const renderer = current.get('tasks')
        if (renderer === 'flat' || renderer === 'virtual') params.set('tasks', renderer)
      }
      return params
    })
  const setFilters = (next: (current: GlobalTaskFilters) => GlobalTaskFilters) =>
    commit((state) => ({ ...state, filters: next(state.filters) }))
  const setGroupBy = (nextGroupBy: GroupBy) => commit((state) => ({ ...state, groupBy: nextGroupBy }))
  const setView = (nextView: ListView) => commit((state) => ({ ...state, view: nextView }))
  const toggle = (facet: FacetId, value: string) =>
    setFilters((current) => ({ ...current, [facet]: toggleFacetValue(current[facet] ?? [], value) }))
  const clearFacet = (facet: FacetId) => setFilters((current) => ({ ...current, [facet]: [] }))

  const narrowing = panelFacetCount(filters)
  const [filterDetailsOpen, setFilterDetailsOpen] = React.useState(narrowing > 0)
  const [queryDraft, setQueryDraft] = useQueryDraft(filters.query, (query) =>
    setFilters((current) => ({ ...current, query })),
  )

  const registry = React.useMemo(() => projects.data?.projects ?? [], [projects.data])
  const indexRuns = React.useMemo(() => index.data?.runs ?? [], [index.data])

  return {
    searchParams, writeSearchParams,
    desktop,
    projects,
    runners,
    health,
    metrics,
    index,
    taskTableColumns,
    unifiedColumns,
    groupBy,
    view,
    remote,
    filters,
    taskFilters,
    originsKnown,
    commit,
    setFilters,
    setGroupBy,
    setView,
    toggle,
    clearFacet,
    narrowing,
    filterDetailsOpen,
    setFilterDetailsOpen,
    queryDraft,
    setQueryDraft,
    registry,
    indexRuns,
  }
}
