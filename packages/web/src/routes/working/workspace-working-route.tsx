import * as React from 'react'
import type { ProjectListEntry, ProjectsResponse, RunIndexEntry } from '@open-mercato/cezar-api-client'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'

import { useActivityLive } from '@/api/activity-live'
import { rememberReferenceStatuses, useHealth, useProjects, useRunsIndex } from '@/api/queries'
import { useRunners } from '@/api/runners'
import { BoardPage } from '@/components/page-shell'
import { useActivityAvailability, useCockpitTaskFilters } from '@/lib/capabilities'
import {
  NO_FILTERS,
  filterGlobalTasks,
  groupGlobalTasks,
  hasActiveFilters,
  tasksExcludingFacet,
  toGlobalTasks,
  toggleFacetValue,
  urlStateFromSearchParams,
  urlStateToSearchParams,
  withOrigin,
  type FacetId,
  type GlobalTask,
  type GlobalTaskFilters,
  type GlobalTasksUrlState,
  type GroupBy,
} from '@/lib/global-tasks'
import { isHostPrefixed } from '@/lib/host-context'
import { orderProjects } from '@/lib/project-order'
import { unifiedTableColumns } from '@/lib/task-columns'
import { originCounts, type TaskOrigin } from '@/lib/task-origin'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useIsDesktop } from '@/lib/use-desktop'
import { useNow } from '@/lib/use-now'
import { useProjectOrder } from '@/lib/use-project-order'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { ActivityHeaderActions, activityHeaderProps } from '@/routes/activity/activity-header'
import { ActivityLoading } from '@/routes/activity/activity-loading'
import { buildFlow } from '@/routes/activity/activity-flow-model'
import { projectNotice, readability } from '@/routes/activity/activity-model'
import { ActivityPulse } from '@/routes/activity/activity-pulse'
import { groupProjects, inRailOrder } from '@/routes/activity/global-model'
import { useActivityMotion } from '@/routes/activity/use-activity-motion'
import { useServerNow } from '@/routes/activity/use-server-now'
import { FilterBar, panelFacetCount } from '@/routes/global-tasks-filter-bar'
import { useRemoteHostsData } from '@/routes/global-tasks-hosts'
import { HostIndexStatusStrip, HostSearchMoreMatches } from '@/routes/global-tasks-states'
import { TaskControlStrip, answeredOnce } from '@/routes/task-list-parts'
import { filterWorkspaceActivity, isWorkingRun } from './working-filter'
import {
  FiltersToggleButton,
  WorkspaceNewTaskAction,
  WorkspaceNoticePanels,
  WorkspaceUnreadNotice,
  WorkspaceWorkingLiveBody,
  WorkspaceWorkingTableBody,
  workspaceWorkingDensity,
  workspaceWorkingSparseFooter,
} from './workspace-working-parts'
import '@/routes/activity/activity-motion.css'
import '@/routes/task-lists.css'

const WORKSPACE = { kind: 'workspace' } as const
const RUNS_INDEX_POLL_MS = 15_000
const QUERY_DEBOUNCE_MS = 250

function useRailIds(): string[] | undefined {
  const registry = useProjects().data?.projects
  const { order } = useProjectOrder()
  return React.useMemo(
    () => (registry ? orderProjects(registry, order).map((project) => project.id) : undefined),
    [registry, order],
  )
}

function defaultNewTaskProject(registry: ProjectsResponse | undefined): string | null | undefined {
  if (registry === undefined) return undefined
  if (registry.bootProject !== null) return registry.bootProject
  return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
}

function useQueryDraft(query: string, send: (query: string) => void) {
  const [queryDraft, setQueryDraft] = React.useState(query)
  const sentQuery = React.useRef(query)
  React.useEffect(() => {
    if (query !== sentQuery.current) setQueryDraft(query)
    sentQuery.current = query
  }, [query])
  React.useEffect(() => {
    if (queryDraft === sentQuery.current) return
    const timer = setTimeout(() => {
      sentQuery.current = queryDraft
      send(queryDraft)
    }, QUERY_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryDraft])
  return [queryDraft, setQueryDraft] as const
}

function useWorkspaceActivityProjection(
  snapshot: readonly ActivityProject[] | undefined,
  railIds: readonly string[] | undefined,
  registry: readonly ProjectListEntry[],
  allLocalWorking: readonly GlobalTask[],
  visibleLocalWorking: readonly GlobalTask[],
  filters: GlobalTaskFilters,
) {
  const ordered = React.useMemo(() => inRailOrder(snapshot ?? [], railIds), [snapshot, railIds])
  const filteredActivity = React.useMemo(
    () =>
      filterWorkspaceActivity({
        projects: ordered,
        registry,
        allLocalWorking,
        visibleLocalWorking,
        filters,
      }),
    [ordered, registry, allLocalWorking, visibleLocalWorking, filters],
  )
  const fullGroups = React.useMemo(() => groupProjects(ordered), [ordered])
  const fullActiveProjects = React.useMemo(
    () => fullGroups.panels.filter((project) => projectNotice(project) === undefined),
    [fullGroups.panels],
  )
  const fullNoticeProjects = React.useMemo(
    () => fullGroups.panels.filter((project) => projectNotice(project) !== undefined),
    [fullGroups.panels],
  )
  const fullUnread = React.useMemo(
    () => ({
      notLoaded: fullNoticeProjects.filter((project) => !project.unavailable).length,
      unavailable: fullNoticeProjects.filter((project) => project.unavailable).length,
    }),
    [fullNoticeProjects],
  )
  const fullFlow = React.useMemo(() => buildFlow(fullActiveProjects), [fullActiveProjects])

  const viewGroups = React.useMemo(() => groupProjects(filteredActivity.projects), [filteredActivity.projects])
  const activeProjects = React.useMemo(
    () => viewGroups.panels.filter((project) => projectNotice(project) === undefined),
    [viewGroups.panels],
  )
  const noticeProjects = React.useMemo(
    () => viewGroups.panels.filter((project) => projectNotice(project) !== undefined),
    [viewGroups.panels],
  )
  const viewFlow = React.useMemo(() => buildFlow(activeProjects), [activeProjects])
  const projectOrder = React.useMemo(
    () => filteredActivity.projects.map((project) => project.projectId),
    [filteredActivity.projects],
  )

  return {
    filteredActivity,
    fullGroups,
    fullActiveProjects,
    fullUnread,
    fullFlow,
    viewGroups,
    activeProjects,
    noticeProjects,
    viewFlow,
    projectOrder,
  }
}

function useWorkspaceWorkingLists(
  indexRuns: readonly RunIndexEntry[],
  registry: readonly ProjectListEntry[],
  remote: ReturnType<typeof useRemoteHostsData>,
  groupBy: GroupBy,
) {
  const { filters, taskFilters } = remote
  const allProjects = React.useMemo(
    () => (remote.remoteProjectsFlat.length === 0 ? registry : [...registry, ...remote.remoteProjectsFlat]),
    [registry, remote.remoteProjectsFlat],
  )
  const allWorkingTasks = React.useMemo(
    () => toGlobalTasks(indexRuns, registry, remote.remoteInput).filter((task) => isWorkingRun(task.run)),
    [indexRuns, registry, remote.remoteInput],
  )
  const visibleWorkingTasks = React.useMemo(
    () => filterGlobalTasks(allWorkingTasks, filters, 'active'),
    [allWorkingTasks, filters],
  )
  const allLocalWorking = React.useMemo(
    () => allWorkingTasks.filter((task) => task.hostId === undefined),
    [allWorkingTasks],
  )
  const visibleLocalWorking = React.useMemo(
    () => visibleWorkingTasks.filter((task) => task.hostId === undefined),
    [visibleWorkingTasks],
  )
  const visibleRemoteWorking = React.useMemo(
    () => visibleWorkingTasks.filter((task) => task.hostId !== undefined),
    [visibleWorkingTasks],
  )
  const origin = filters.origin ?? 'all'
  const originTotals = React.useMemo(
    () =>
      originCounts(
        (origin === 'all'
          ? visibleWorkingTasks
          : tasksExcludingFacet(allWorkingTasks, filters, 'active', 'origin')
        ).map((task) => task.run),
        'active',
        taskFilters,
      ),
    [allWorkingTasks, visibleWorkingTasks, filters, origin, taskFilters],
  )
  const groupedTasks = React.useMemo(
    () => groupGlobalTasks(visibleWorkingTasks, groupBy),
    [visibleWorkingTasks, groupBy],
  )
  const extraRemoteWorkingHits = React.useMemo(
    () => remote.extraSearchHits.filter((hit) => isWorkingRun(hit.run)),
    [remote.extraSearchHits],
  )
  return {
    allProjects,
    allWorkingTasks,
    visibleWorkingTasks,
    allLocalWorking,
    visibleLocalWorking,
    visibleRemoteWorking,
    origin,
    originTotals,
    groupedTasks,
    extraRemoteWorkingHits,
  }
}

function useWorkspaceWorkingUrl() {
  const [searchParams, writeSearchParams] = useSearchParamsWriter()
  const { filters, groupBy } = React.useMemo(() => urlStateFromSearchParams(searchParams), [searchParams])
  const commit = (next: (current: GlobalTasksUrlState) => GlobalTasksUrlState) =>
    writeSearchParams((current) => urlStateToSearchParams(next(urlStateFromSearchParams(current))))
  const setFilters = (next: (current: GlobalTaskFilters) => GlobalTaskFilters) =>
    commit((state) => ({ ...state, filters: next(state.filters) }))
  const setGroupBy = (nextGroupBy: GroupBy) => commit((state) => ({ ...state, groupBy: nextGroupBy }))
  const toggle = (facet: FacetId, value: string) =>
    setFilters((current) => ({ ...current, [facet]: toggleFacetValue(current[facet] ?? [], value) }))
  const clearFacet = (facet: FacetId) => setFilters((current) => ({ ...current, [facet]: [] }))
  return { rawFilters: filters, groupBy, commit, setFilters, setGroupBy, toggle, clearFacet }
}

function deriveWorkspaceWorkingMeta({
  activityEnabled,
  activityData,
  activityError,
  now,
  registry,
  indexUnread,
  indexLoaded,
  projection,
  lists,
  groupBy,
  filters,
  remoteEntries,
  paused,
}: {
  activityEnabled: boolean
  activityData: ReturnType<typeof useActivityLive>['data']
  activityError: boolean
  now: number
  registry: readonly ProjectListEntry[]
  indexUnread: readonly string[]
  indexLoaded: boolean
  projection: ReturnType<typeof useWorkspaceActivityProjection>
  lists: ReturnType<typeof useWorkspaceWorkingLists>
  groupBy: GroupBy
  filters: GlobalTaskFilters
  remoteEntries: ReturnType<typeof useRemoteHostsData>['hostStatusEntries']
  paused: boolean
}) {
  const snapshot = activityEnabled ? activityData?.projects : undefined
  const hasFilter = hasActiveFilters(filters)
  const useTableForAll = !activityEnabled || (groupBy !== 'none' && groupBy !== 'project')
  const projectNames = new Map(registry.map((project) => [project.id, project.name]))
  const indexUnreadNames = indexUnread.map((id) => projectNames.get(id) ?? id)
  const noticeIds = new Set(projection.noticeProjects.map((project) => project.projectId))
  const uncoveredUnread = indexUnread
    .filter((id) => !activityEnabled || !noticeIds.has(id))
    .map((id) => projectNames.get(id) ?? id)
  const unloadedHosts = remoteEntries.filter((entry) => entry.kind !== 'stale')
  const totalLiveTasks = projection.activeProjects.reduce((sum, project) => sum + project.tasks.length, 0)
  const density = workspaceWorkingDensity({
    activityEnabled,
    hasSnapshot: Boolean(snapshot),
    totalLiveTasks,
    noticeCount: projection.noticeProjects.length,
    remoteCount: lists.visibleRemoteWorking.length,
    indexLoaded,
    visibleCount: lists.visibleWorkingTasks.length,
  })
  return {
    snapshot,
    hasFilter,
    useTableForAll,
    indexUnreadNames,
    uncoveredUnread,
    unloadedHosts,
    density,
    pausedAttr: activityEnabled && paused ? 'true' : undefined,
    headerNow: activityEnabled && activityData ? now : undefined,
    updatedAt: activityEnabled ? activityData?.generatedAt : undefined,
    stale: activityEnabled && activityError,
    openRequests: snapshot ? snapshot.reduce((sum, project) => sum + project.requests.length, 0) : 0,
    inReview: snapshot ? snapshot.reduce((sum, project) => sum + project.inReview, 0) : 0,
  }
}

/**
 * `/working`: workspace-wide live Working supervision, unifying Activity's live view (pulse,
 * project notices, Agents at work, wait flow, outside waits, rail, idle line) with Tasks' search
 * and facet filters (origin, host, project, tag, status, workflow, group-by) and remote host rows.
 * Degrades quietly to a live Working tasks table when `capabilities.activity` is absent.
 */
export function WorkspaceWorkingRoute() {
  const desktop = useIsDesktop()
  const hostPrefixed = isHostPrefixed()
  const availability = useActivityAvailability()
  const activityEnabled = availability === 'available'
  const activity = useActivityLive(WORKSPACE, activityEnabled)
  const projects = useProjects()
  const runners = useRunners()
  const health = useHealth()
  const metrics = usageMetricVisibility(health.data)
  const index = useRunsIndex(true, RUNS_INDEX_POLL_MS)
  const taskTableColumns = useTaskTableColumns()
  const unifiedColumns = React.useMemo(() => unifiedTableColumns(), [])
  const url = useWorkspaceWorkingUrl()
  const localTaskFilters = useCockpitTaskFilters()
  const localFiltersKnown = localTaskFilters !== undefined || answeredOnce(health)
  const remote = useRemoteHostsData(hostPrefixed, url.rawFilters, 'active', localTaskFilters, localFiltersKnown)
  const { filters, taskFilters, originsKnown } = remote
  const railIds = useRailIds()
  const fallbackNow = useNow(30_000)
  const serverNow = useServerNow(activity.data?.generatedAt, activity.dataUpdatedAt)
  const now = activityEnabled ? serverNow : fallbackNow

  const narrowing = panelFacetCount(filters)
  const [filterDetailsOpen, setFilterDetailsOpen] = React.useState(narrowing > 0)
  const [queryDraft, setQueryDraft] = useQueryDraft(filters.query, (query) =>
    url.setFilters((current) => ({ ...current, query })),
  )
  const clearAllFilters = () => {
    setQueryDraft('')
    url.commit((state) => ({ ...state, filters: NO_FILTERS, groupBy: 'none' }))
  }

  const indexedStatuses = index.data?.referenceStatuses
  React.useEffect(() => {
    if (indexedStatuses) rememberReferenceStatuses(indexedStatuses)
  }, [indexedStatuses])

  const registry = React.useMemo(() => projects.data?.projects ?? [], [projects.data])
  const indexRuns = React.useMemo(() => index.data?.runs ?? [], [index.data])
  const lists = useWorkspaceWorkingLists(indexRuns, registry, remote, url.groupBy)
  const snapshot = activityEnabled ? activity.data?.projects : undefined
  const projection = useWorkspaceActivityProjection(
    snapshot,
    railIds,
    registry,
    lists.allLocalWorking,
    lists.visibleLocalWorking,
    filters,
  )
  const { motion, feed, paused, reduced } = useActivityMotion(
    activityEnabled ? activity.data : undefined,
    'workspace',
  )

  if (availability === 'unknown' && !(health.isError && !health.isFetching)) {
    return <ActivityLoading route="global-working" />
  }

  const meta = deriveWorkspaceWorkingMeta({
    activityEnabled,
    activityData: activity.data,
    activityError: activity.isError,
    now,
    registry,
    indexUnread: index.data?.unread ?? [],
    indexLoaded: index.data !== undefined,
    projection,
    lists,
    groupBy: url.groupBy,
    filters,
    remoteEntries: remote.hostStatusEntries,
    paused,
  })
  const toggleProjectGrouping = () => url.setGroupBy(url.groupBy === 'project' ? 'none' : 'project')

  return (
    <BoardPage
      route="global-working"
      density={meta.density}
      headerSpacing="compact"
      rootProps={{ 'data-activity-paused': meta.pausedAttr, 'data-filter-details': String(filterDetailsOpen) }}
      bodyClassName="gap-2 md:gap-3.5"
      header={activityHeaderProps({
        title: 'Working',
        name: 'All projects',
        now: meta.headerNow,
        updatedAt: meta.updatedAt,
        stale: meta.stale,
        scopeSwitch: (
          <ActivityHeaderActions
            scope="all"
            projectId={null}
            grouped={url.groupBy === 'project'}
            onToggleGroup={toggleProjectGrouping}
            showLegend={activityEnabled}
          />
        ),
        primaryAction: WorkspaceNewTaskAction({ project: defaultNewTaskProject(projects.data) }),
      })}
      sparseFooter={workspaceWorkingSparseFooter(
        activityEnabled,
        Boolean(meta.snapshot),
        meta.hasFilter,
        projection.fullGroups.panels.length,
        projection.fullActiveProjects.length,
      )}
    >
      {meta.snapshot ? (
        <ActivityPulse
          flow={projection.fullFlow}
          openRequests={meta.openRequests}
          inReview={meta.inReview}
          tasksTo="/needs-you"
          bumps={motion.bumps}
          readable={readability(meta.snapshot)}
          unread={projection.fullUnread}
        />
      ) : null}

      <TaskControlStrip
        query={queryDraft}
        onQueryChange={setQueryDraft}
        searchPlaceholder="Search working tasks across projects…"
        searchLabel="Search working tasks across projects"
        origin={lists.origin}
        originCounts={lists.originTotals}
        taskFilters={taskFilters}
        originsKnown={originsKnown}
        onOriginChange={(next: TaskOrigin) => url.setFilters((current) => withOrigin(current, next))}
        columns={meta.useTableForAll ? unifiedColumns : undefined}
        expandedColumns={meta.useTableForAll ? taskTableColumns.expandedColumns : undefined}
        columnsPending={taskTableColumns.isPending}
        onToggleColumn={meta.useTableForAll ? taskTableColumns.toggleColumn : undefined}
        extraControls={
          <FiltersToggleButton
            open={filterDetailsOpen}
            narrowing={narrowing}
            onClick={() => setFilterDetailsOpen((open) => !open)}
          />
        }
        mobileOriginOpen={filterDetailsOpen || lists.origin !== 'all'}
      />

      <FilterBar
        filters={filters}
        onToggle={url.toggle}
        onClearFacet={url.clearFacet}
        onClearAll={clearAllFilters}
        groupBy={url.groupBy}
        onGroupByChange={url.setGroupBy}
        projects={lists.allProjects}
        hosts={remote.hostFilterOptions}
        tasks={lists.allWorkingTasks}
        visible={lists.visibleWorkingTasks}
        view="active"
      />

      <WorkspaceUnreadNotice
        unread={meta.uncoveredUnread}
        onRetry={() => {
          void index.refetch()
          void projects.refetch()
        }}
      />

      <HostIndexStatusStrip
        entries={remote.hostStatusEntries}
        searchUnanswered={remote.searchUnanswered}
        searchTruncated={remote.searchTruncated}
        searchError={remote.searchError}
        searchWarning={remote.searchWarning}
        error={remote.statusError}
        onRetry={remote.retryStatus}
      />

      <WorkspaceNoticePanels
        enabled={activityEnabled}
        projects={projection.noticeProjects}
        now={now}
        motion={motion}
        paused={paused || reduced}
      />

      {meta.useTableForAll ? (
        <WorkspaceWorkingTableBody
          isError={index.isError}
          error={index.error}
          onRetry={() => void index.refetch()}
          loaded={index.data !== undefined}
          visibleWorkingTasks={lists.visibleWorkingTasks}
          groupedTasks={lists.groupedTasks}
          groupBy={url.groupBy}
          desktop={desktop}
          expandedColumns={taskTableColumns.expandedColumns}
          now={now}
          runners={runners.data}
          showTokens={metrics.tokens}
          showCost={metrics.cost}
          hasFilter={meta.hasFilter}
          unloadedHosts={meta.unloadedHosts}
          unreadProjects={meta.indexUnreadNames}
          extraHitsCount={lists.extraRemoteWorkingHits.length}
          onClear={clearAllFilters}
        />
      ) : (
        <WorkspaceWorkingLiveBody
          isPending={activity.isPending}
          isError={activity.isError}
          error={activity.error}
          onRetry={() => void activity.refetch()}
          snapshot={meta.snapshot}
          hasFilter={meta.hasFilter}
          fullPanelsCount={projection.fullGroups.panels.length}
          fullIdleCount={projection.fullGroups.idle.length}
          uncoveredUnreadCount={meta.uncoveredUnread.length}
          includeLocal={projection.filteredActivity.includeLocal}
          activeProjects={projection.activeProjects}
          viewFlow={projection.viewFlow}
          viewPanelsCount={projection.viewGroups.panels.length}
          viewIdle={projection.viewGroups.idle}
          groupBy={url.groupBy}
          projectOrder={projection.projectOrder}
          now={now}
          motion={motion}
          feed={feed}
          visibleRemoteWorking={lists.visibleRemoteWorking}
          extraHitsCount={lists.extraRemoteWorkingHits.length}
          unloadedHosts={meta.unloadedHosts}
          unreadProjects={meta.indexUnreadNames}
          desktop={desktop}
          expandedColumns={taskTableColumns.expandedColumns}
          runners={runners.data}
          showTokens={metrics.tokens}
          showCost={metrics.cost}
          onClear={clearAllFilters}
        />
      )}

      <HostSearchMoreMatches hits={lists.extraRemoteWorkingHits} now={now} />
    </BoardPage>
  )
}
