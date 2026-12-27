import * as React from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { CockpitTaskFilterItem, RunSummary } from '@open-mercato/cezar-api-client'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { SearchXIcon } from 'lucide-react'

import { useActivityLive } from '@/api/activity-live'
import { patchRun } from '@/api/client'
import {
  queryKeys,
  useHealth,
  usePinRun,
  useProjectRepoBase,
  useProjects,
  useReferenceProjectId,
  useRuns,
} from '@/api/queries'
import { useRunners } from '@/api/runners'
import { CenteredState } from '@/components/centered-state'
import { PlusIcon } from '@/components/design-icons'
import {
  BoardPage,
  PageShellActionButton,
  PageShellEmptyState,
  PageShellSparseFooter,
  pageShellDensity,
} from '@/components/page-shell'
import { StationPageContext } from '@/components/shell-contexts'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TaskTable } from '@/components/task-table'
import { Button } from '@/components/ui/button'
import { NewTaskPanelLink } from '@/components/new-task-panel-link'
import { toast } from '@/components/ui/toaster'
import { useActivityAvailability, useCockpitTaskFilters } from '@/lib/capabilities'
import { Link, useActiveProjectId } from '@/lib/project-router'
import { unifiedTableColumns } from '@/lib/task-columns'
import { isOwnedWorker } from '@/lib/task-groups'
import { queuePositions, sortRuns } from '@/lib/task-groups'
import { projectRunToTaskModel } from '@/lib/task-model'
import { matchesOrigin, originCounts, originEmptyText, type TaskOrigin } from '@/lib/task-origin'
import { TaskTitleEditorProvider } from '@/lib/task-title-editor'
import { filterRuns, taskReference } from '@/lib/tasks-table'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useIsDesktop } from '@/lib/use-desktop'
import { useNow } from '@/lib/use-now'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { isActivityWorkingRoot, workingRoots } from '@/lib/working-run'
import {
  ActivityHeaderActions,
  ActivityQuickLinks,
  activityHeaderProps,
} from '@/routes/activity/activity-header'
import { ActivityLoading } from '@/routes/activity/activity-loading'
import { buildFlow, type ActivityFlow as Flow } from '@/routes/activity/activity-flow-model'
import type { FeedEntry } from '@/routes/activity/activity-feed'
import { projectNotice, readability } from '@/routes/activity/activity-model'
import type { MotionState } from '@/routes/activity/activity-motion'
import { ActivityPulse } from '@/routes/activity/activity-pulse'
import { ActivitySupervisionView } from '@/routes/activity/activity-supervision-view'
import { useActivityMotion } from '@/routes/activity/use-activity-motion'
import { useServerNow } from '@/routes/activity/use-server-now'
import {
  ResultCount,
  TaskControlStrip,
  TasksLoading,
  answeredOnce,
  tasksSearchPlaceholder,
  useOriginOrOwn,
} from '@/routes/task-list-parts'
import { useTasksUrlState, useUrlQuery } from '@/routes/tasks-overview-url-state'
import { filterProjectActivity } from './working-filter'
import '@/routes/activity/activity-motion.css'
import '@/routes/task-lists.css'

const EMPTY_TASK_FILTERS: readonly CockpitTaskFilterItem[] = []

function NewTaskButton() {
  return (
    <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
      <NewTaskPanelLink>
        <PlusIcon aria-hidden="true" />
        New task
      </NewTaskPanelLink>
    </PageShellActionButton>
  )
}

function WorkingFilteredEmpty({
  query,
  origin,
  taskFilters,
  onClear,
}: {
  query: string
  origin: TaskOrigin
  taskFilters: readonly CockpitTaskFilterItem[]
  onClear: () => void
}) {
  const needle = query.trim()
  return (
    <div data-slot="working-filtered-empty" className="flex flex-1 flex-col">
      <CenteredState
        heading="h2"
        icon={<SearchXIcon />}
        tone="neutral"
        title="No matching working tasks"
        subtitle={needle ? `No working tasks match “${needle}”.` : originEmptyText(origin, taskFilters)}
        actions={
          <Button variant="outline" data-action="clear-task-filters" onClick={onClear}>
            Show all working tasks
          </Button>
        }
      />
    </div>
  )
}

function ProjectWorkingTableFallback({
  runs,
  filteredRuns,
  error,
  onRetry,
  hasFilter,
  query,
  origin,
  taskFilters,
  onClear,
  now,
}: {
  runs: readonly RunSummary[] | undefined
  filteredRuns: readonly RunSummary[]
  error: string | undefined
  onRetry: () => void
  hasFilter: boolean
  query: string
  origin: TaskOrigin
  taskFilters: readonly CockpitTaskFilterItem[]
  onClear: () => void
  now: number
}) {
  const desktop = useIsDesktop()
  const runners = useRunners()
  const health = useHealth()
  const metrics = usageMetricVisibility(health.data)
  const taskTableColumns = useTaskTableColumns()
  const queryClient = useQueryClient()
  const pin = usePinRun()
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => patchRun(id, { title }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
    onError: (err: Error) => toast(err.message, { tone: 'danger' }),
  })
  const projectId = useReferenceProjectId()
  const repoBase = useProjectRepoBase(undefined, { retryOnMount: false })
  const positions = React.useMemo(() => queuePositions(runs ?? []), [runs])
  const ordered = React.useMemo(() => sortRuns(filteredRuns, 'active'), [filteredRuns])
  const models = React.useMemo(
    () =>
      ordered.map((run) =>
        projectRunToTaskModel({
          run,
          queuePosition: run.status === 'queued' ? (positions.get(run.id) ?? null) : null,
          runners: runners.data,
          now,
          showTokens: metrics.tokens,
          showCost: metrics.cost,
        }),
      ),
    [ordered, positions, runners.data, now, metrics.tokens, metrics.cost],
  )
  const referenceRequests = React.useMemo(
    () =>
      projectId === undefined
        ? []
        : ordered.flatMap((run) => {
            const ref = taskReference(run)
            return ref ? [{ projectId, kind: ref.kind, number: ref.number }] : []
          }),
    [ordered, projectId],
  )
  const showReferences = React.useMemo(
    () => ordered.some((run) => taskReference(run) !== undefined),
    [ordered],
  )

  if (runs === undefined) return <TasksLoading error={error} onRetry={onRetry} />
  if (ordered.length === 0) {
    if (hasFilter) {
      return <WorkingFilteredEmpty query={query} origin={origin} taskFilters={taskFilters} onClear={onClear} />
    }
    return (
      <PageShellEmptyState
        slot="activity-empty"
        title="No active work in this project."
        description="Running tasks and outside waits will appear here live."
        actions={<ActivityQuickLinks primary />}
      />
    )
  }

  return (
    <TaskTitleEditorProvider
      runs={ordered}
      onRename={(id, title) => rename.mutate({ id, title })}
    >
      <ReferenceStatusProvider projectId={projectId} repoBase={repoBase} requests={referenceRequests}>
        <div data-slot="working-table-fallback">
          <TaskTable
            items={models}
            density={desktop ? 'table' : 'card'}
            now={now}
            showHeader
            showProject={false}
            showReferences={showReferences}
            expandedColumns={taskTableColumns.expandedColumns}
            showTokens={metrics.tokens}
            showCost={metrics.cost}
            scopedLinks
            liveUsageSource="stream"
            allowRename={desktop}
            onTogglePin={(item, pinned) => pin.mutate({ id: item.run.id, pinned })}
          />
        </div>
      </ReferenceStatusProvider>
    </TaskTitleEditorProvider>
  )
}

function ProjectWorkingLiveBody({
  isPending,
  error,
  onRetry,
  project,
  notice,
  hasFilter,
  query,
  origin,
  taskFilters,
  onClear,
  filteredProjects,
  filteredFlow,
  filteredRequestsCount,
  now,
  motion,
  feed,
}: {
  isPending: boolean
  error: Error | null
  onRetry: () => void
  project: ActivityProject | undefined
  notice: string | undefined
  hasFilter: boolean
  query: string
  origin: TaskOrigin
  taskFilters: readonly CockpitTaskFilterItem[]
  onClear: () => void
  filteredProjects: readonly ActivityProject[]
  filteredFlow: Flow
  filteredRequestsCount: number
  now: number
  motion: MotionState
  feed: readonly FeedEntry[]
}) {
  if (isPending) {
    return (
      <p data-slot="activity-loading" role="status" className="text-xs text-muted-foreground">
        Loading working tasks…
      </p>
    )
  }
  if (!project) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
        {error ? `Could not load activity: ${error.message}` : 'This project has no activity snapshot.'}
        <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
      </div>
    )
  }
  if (notice) {
    return (
      <p data-slot="activity-project-notice" role="status" className="rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
        {notice}
      </p>
    )
  }
  const filteredEmpty =
    hasFilter &&
    filteredFlow.outside.length === 0 &&
    filteredFlow.cards.length === 0 &&
    filteredRequestsCount === 0
  if (filteredEmpty) {
    return <WorkingFilteredEmpty query={query} origin={origin} taskFilters={taskFilters} onClear={onClear} />
  }
  if (!hasFilter && project.tasks.length === 0 && project.requests.length === 0 && feed.length === 0) {
    return (
      <PageShellEmptyState
        slot="activity-empty"
        title="No active work in this project."
        description="Running tasks and outside waits will appear here live."
        actions={<ActivityQuickLinks primary />}
      />
    )
  }
  return (
    <ActivitySupervisionView
      projects={filteredProjects}
      flow={filteredFlow}
      now={now}
      global={false}
      grouped={false}
      projectOrder={[project.projectId]}
      motion={motion}
      feed={hasFilter ? [] : feed}
      emptyMessage="No active work in this project."
    />
  )
}

function projectWorkingDensity(
  showTableFallback: boolean,
  runsLoaded: boolean,
  activityPending: boolean,
  visibleCount: number,
  projectTaskCount: number,
) {
  if (showTableFallback) return runsLoaded ? pageShellDensity(visibleCount) : 'full'
  return activityPending ? 'full' : pageShellDensity(projectTaskCount)
}

function projectWorkingSparseFooter(
  notice: string | undefined,
  hasFilter: boolean,
  visibleCount: number,
  displayName: string,
) {
  if (notice || hasFilter || visibleCount <= 0) return undefined
  return (
    <PageShellSparseFooter
      summary={`${visibleCount} active ${visibleCount === 1 ? 'task' : 'tasks'} in ${displayName}. Start more work in parallel or inspect finished tasks.`}
      actions={<ActivityQuickLinks />}
    />
  )
}

function useProjectWorkingView(
  scopeId: string,
  activityEnabled: boolean,
  runs: readonly RunSummary[] | undefined,
  query: string,
  origin: TaskOrigin,
  taskFilters: readonly CockpitTaskFilterItem[],
) {
  const activity = useActivityLive({ kind: 'project', projectId: scopeId }, activityEnabled)
  const fallbackNow = useNow(30_000)
  const serverNow = useServerNow(activity.data?.generatedAt, activity.dataUpdatedAt)
  const now = activityEnabled ? serverNow : fallbackNow
  const { motion, feed, paused } = useActivityMotion(activityEnabled ? activity.data : undefined, scopeId)
  const project = activityEnabled ? activity.data?.projects[0] : undefined
  const activeActivityRootIds = React.useMemo(
    () => new Set((project?.tasks ?? []).filter(isActivityWorkingRoot).map((task) => task.runId)),
    [project],
  )
  const rootRuns = React.useMemo(
    () => (runs ? runs.filter((run) => !run.archived && !isOwnedWorker(run)) : undefined),
    [runs],
  )
  const workingRuns = React.useMemo(
    () => (runs ? workingRoots(runs, (run) => activeActivityRootIds.has(run.id)) : undefined),
    [runs, activeActivityRootIds],
  )
  const filteredRuns = React.useMemo(
    () => filterRuns(workingRuns ?? [], query).filter((run) => matchesOrigin(run, origin)),
    [workingRuns, query, origin],
  )
  const originTotals = React.useMemo(
    () => originCounts(workingRuns ?? [], 'active', taskFilters),
    [workingRuns, taskFilters],
  )
  const fullProjects = React.useMemo(() => (project ? [project] : []), [project])
  const fullFlow = React.useMemo(() => buildFlow(fullProjects), [fullProjects])
  const filteredActivity = React.useMemo(
    () => (project ? filterProjectActivity(project, rootRuns, query, origin) : null),
    [project, rootRuns, query, origin],
  )
  const filteredProjects = React.useMemo(
    () => (filteredActivity ? [filteredActivity.project] : []),
    [filteredActivity],
  )
  const filteredFlow = React.useMemo(() => buildFlow(filteredProjects), [filteredProjects])
  return {
    activity,
    now,
    motion,
    feed,
    paused,
    workingRuns,
    filteredRuns,
    originTotals,
    project,
    fullFlow,
    filteredActivity,
    filteredProjects,
    filteredFlow,
  }
}

function projectWorkingHeaderTiming(
  activityEnabled: boolean,
  view: ReturnType<typeof useProjectWorkingView>,
) {
  if (!activityEnabled) {
    return { pausedAttr: undefined, headerNow: undefined, updatedAt: undefined, stale: false }
  }
  return {
    pausedAttr: view.paused ? 'true' : undefined,
    headerNow: view.activity.data ? view.now : undefined,
    updatedAt: view.activity.data?.generatedAt,
    stale: view.activity.isError,
  }
}

function deriveProjectWorkingMeta({
  activityEnabled,
  view,
  projectName,
  projectId,
  runsLoaded,
  query,
  origin,
}: {
  activityEnabled: boolean
  view: ReturnType<typeof useProjectWorkingView>
  projectName: string | undefined
  projectId: string | null
  runsLoaded: boolean
  query: string
  origin: TaskOrigin
}) {
  const displayName = view.project?.name ?? projectName ?? projectId ?? 'project'
  const notice = view.project ? projectNotice(view.project) : undefined
  const showTableFallback = !activityEnabled
  const hasFilter = query.trim() !== '' || origin !== 'all'
  const visibleCount = showTableFallback
    ? view.filteredRuns.length
    : view.filteredFlow.outside.length + view.filteredFlow.cards.length
  const density = projectWorkingDensity(
    showTableFallback,
    runsLoaded,
    view.activity.isPending,
    visibleCount,
    view.project?.tasks.length ?? 0,
  )
  return {
    displayName,
    notice,
    activityReadFailed: !view.activity.isPending && (!view.project || notice !== undefined),
    showTableFallback,
    hasFilter,
    visibleCount,
    density,
    ...projectWorkingHeaderTiming(activityEnabled, view),
    scopeProjectId: projectId ?? view.project?.projectId ?? null,
    filteredRequestsCount: view.filteredActivity?.project.requests.length ?? 0,
  }
}

/**
 * `/p/:projectId/working`: live working supervision for one project, combining Activity's live
 * rows, wait flow, summary pulse, and outside waits with Tasks' search and origin filter.
 * Degrades quietly to a live Working tasks table when `capabilities.activity` is absent.
 */
export function ProjectWorkingRoute() {
  const stationContext = React.useContext(StationPageContext)
  const scopeId = queryScope()
  const projectId = useActiveProjectId()
  const availability = useActivityAvailability()
  const activityEnabled = availability === 'available'
  const runs = useRuns()
  const health = useHealth()
  const projectsQuery = useProjects({ retryOnMount: false })
  const rawTaskFilters = useCockpitTaskFilters()
  const taskFilters = rawTaskFilters ?? EMPTY_TASK_FILTERS
  const originsKnown = rawTaskFilters !== undefined || answeredOnce(health)
  const { origin: urlOrigin, setOrigin: setUrlOrigin, urlQuery, writeQuery } = useTasksUrlState()
  const [origin, setOrigin] = useOriginOrOwn(urlOrigin, setUrlOrigin, taskFilters, originsKnown)
  const [query, setQuery] = useUrlQuery(urlQuery, writeQuery)
  const desktop = useIsDesktop()
  const taskTableColumns = useTaskTableColumns()
  const unifiedColumns = React.useMemo(() => unifiedTableColumns(), [])
  const view = useProjectWorkingView(scopeId, activityEnabled, runs.data, query, origin, taskFilters)

  if (availability === 'unknown' && !(health.isError && !health.isFetching)) {
    return <ActivityLoading />
  }

  const projectName = projectsQuery.data?.projects?.find((item) => item.id === (projectId ?? scopeId))?.name
  const meta = deriveProjectWorkingMeta({
    activityEnabled,
    view,
    projectName,
    projectId,
    runsLoaded: runs.data !== undefined,
    query,
    origin,
  })
  const clearFilters = () => {
    setQuery('')
    setOrigin('all')
  }

  return (
    <BoardPage
      route="working"
      density={meta.density}
      headerSpacing="compact"
      rootProps={{ 'data-activity-paused': meta.pausedAttr }}
      bodyClassName="gap-2 md:gap-3.5"
      header={activityHeaderProps(stationContext, {
        name: meta.displayName,
        loadFailed: meta.showTableFallback
          ? runs.isError && runs.data === undefined
          : meta.activityReadFailed,
        now: meta.headerNow,
        updatedAt: meta.updatedAt,
        stale: meta.stale,
        scopeSwitch: (
          <ActivityHeaderActions
            scope="project"
            projectId={meta.scopeProjectId}
            projectName={meta.displayName}
            showLegend={activityEnabled}
          />
        ),
        primaryAction: <NewTaskButton />,
      })}
      sparseFooter={projectWorkingSparseFooter(meta.notice, meta.hasFilter, meta.visibleCount, meta.displayName)}
    >
      {activityEnabled && view.project ? (
        <ActivityPulse
          flow={view.fullFlow}
          openRequests={view.project.requests.length}
          inReview={view.project.inReview}
          tasksTo="/needs-you"
          bumps={view.motion.bumps}
          readable={readability([view.project])}
        />
      ) : null}

      <div className="flex flex-col gap-2">
        <TaskControlStrip
          query={query}
          onQueryChange={setQuery}
          searchPlaceholder={tasksSearchPlaceholder(desktop)}
          searchLabel="Search working tasks"
          origin={origin}
          originCounts={view.originTotals}
          taskFilters={taskFilters}
          originsKnown={originsKnown}
          onOriginChange={setOrigin}
          columns={meta.showTableFallback ? unifiedColumns : undefined}
          expandedColumns={meta.showTableFallback ? taskTableColumns.expandedColumns : undefined}
          columnsPending={taskTableColumns.isPending}
          onToggleColumn={meta.showTableFallback ? taskTableColumns.toggleColumn : undefined}
        />
        {meta.hasFilter ? <ResultCount count={meta.visibleCount} incomplete={false} needle={query.trim()} /> : null}
      </div>

      {meta.showTableFallback ? (
        <ProjectWorkingTableFallback
          runs={view.workingRuns}
          filteredRuns={view.filteredRuns}
          error={runs.error?.message}
          onRetry={() => void runs.refetch()}
          hasFilter={meta.hasFilter}
          query={query}
          origin={origin}
          taskFilters={taskFilters}
          onClear={clearFilters}
          now={view.now}
        />
      ) : (
        <ProjectWorkingLiveBody
          isPending={view.activity.isPending}
          error={view.activity.error}
          onRetry={() => void view.activity.refetch()}
          project={view.project}
          notice={meta.notice}
          hasFilter={meta.hasFilter}
          query={query}
          origin={origin}
          taskFilters={taskFilters}
          onClear={clearFilters}
          filteredProjects={view.filteredProjects}
          filteredFlow={view.filteredFlow}
          filteredRequestsCount={meta.filteredRequestsCount}
          now={view.now}
          motion={view.motion}
          feed={view.feed}
        />
      )}
    </BoardPage>
  )
}
