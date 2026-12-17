import {
  BulkActionErrorAlert,
  GlobalTasksEmptyState,
  GlobalTasksLoadError,
  HostIndexStatusStrip,
  HostSearchMoreMatches,
  OtherProjects,
  TruncatedNotice,
  type HostIndexStatusEntry,
} from './global-tasks-states'
import { FilterBar, panelFacetCount } from './global-tasks-filter-bar'
import { useGlobalBulkActions, useRemoteHostsData } from './global-tasks-hosts'
import { TaskListFocusBoundary } from '@/components/task-list-items'
import { runAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import './task-lists.css'
import {
  TaskBulkActions,
  TaskControlStrip,
  taskListHeader,
  useTaskHeaderScope,
  TaskViewTabs,
  areAllGroupsCollapsed,
  answeredOnce,
  awaitingFirstAnswer,
} from './task-list-parts'
import {
  PageShellActionButton,
  PageShellSparseFooter,
  TablePage,
  pageShellDensity,
} from '@/components/page-shell'
import { useMutation } from '@tanstack/react-query'
import { PlusIcon, SlidersHorizontalIcon } from '@/components/design-icons'
import * as React from 'react'
import { useIsDesktop } from '@/lib/use-desktop'
import { Link } from 'react-router'
import { archiveRun, formatApiError, pinRun, setRunRead } from '@/api/client'
import {
  rememberReferenceStatuses,
  useHealth,
  useProjects,
  useRunsIndex,
  type ReferenceStatusRequest,
} from '@/api/queries'
import { useRunners } from '@/api/runners'
import type {
  CockpitTaskFilterItem,
  ProjectsResponse,
  RunIndexEntry,
  RunnersResponse,
} from '@open-mercato/cezar-api-client'
import { Count } from '@/components/data-primitives'
import { HostBadge } from '@/components/host-state-pill'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { StatusGroupSection } from '@/components/task-status-groups'
import { TaskTable } from '@/components/task-table'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { ownRepoReferences, taskReferences } from '@/lib/tasks-table'
import {
  NO_FILTERS,
  filterGlobalTasks,
  urlStateFromSearchParams,
  urlStateToSearchParams,
  groupGlobalTasks,
  hasActiveFilters,
  tasksExcludingFacet,
  toGlobalTasks,
  toggleFacetValue,
  withOrigin,
  truncatedProjectNames,
  type FacetId,
  type GlobalTask,
  type GlobalTaskFilters,
  type GlobalTasksUrlState,
  type GroupBy,
  type TaskGroup,
} from '@/lib/global-tasks'
import { hostProjectHref, isHostPrefixed } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import { unifiedTableColumns, type NormalizedExpandedColumns } from '@/lib/task-columns'
import { BUCKET_ORDER, bucketOf, type BucketLabel, type ListView } from '@/lib/task-groups'
import { globalTaskToTaskModel, type TaskRowModel } from '@/lib/task-model'
import {
  groupIndexedTasks,
  originCounts,
  rowTasks,
  type TaskOrigin,
  type TaskStatusGroup,
} from '@/lib/task-origin'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useTaskListFolds } from '@/lib/use-task-list-folds'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

/** Backstop polling interval on top of `/workspace/events` stream invalidations. */
const RUNS_INDEX_POLL_MS = 15_000
/** Search input debounce before updating the URL. */
const QUERY_DEBOUNCE_MS = 250
type IndexedRunTarget = { hostId?: string | undefined; projectId: string; runId: string }

/** Archive (or restore) one indexed run in its own host and project. */
function useArchiveIndexedRun() {
  return useIndexedRunMutation({
    request: ({ hostId, projectId, runId, archived }: IndexedRunTarget & { archived: boolean }) =>
      archiveRun(runAddress(runId, { projectId, hostId }), archived),
    patch: ({ archived }) => (run) => ({ ...run, archived }),
  })
}

/** Mark one indexed run read or unread in its own host and project. */
function useReadIndexedRun() {
  return useIndexedRunMutation({
    request: ({ hostId, projectId, runId, read }: IndexedRunTarget & { read: boolean }) =>
      setRunRead(runAddress(runId, { projectId, hostId }), read),
    patch:
      ({ read }) =>
      (run) => {
        if (read) return { ...run, seenAt: new Date().toISOString() }
        const { seenAt: _dropped, ...rest } = run
        return rest
      },
  })
}

/** Pin or unpin one indexed run in its own host and project. */
function usePinIndexedRun() {
  return useIndexedRunMutation({
    request: ({ hostId, projectId, runId, pinned }: IndexedRunTarget & { pinned: boolean }) =>
      pinRun(runAddress(runId, { projectId, hostId }), pinned),
    patch: ({ pinned }) => (run) => ({ ...run, pinned }),
  })
}

function useIndexedRunMutation<V extends IndexedRunTarget>({
  request,
  patch,
}: {
  request: (variables: V) => Promise<unknown>
  patch: (variables: V) => (run: RunIndexEntry) => RunIndexEntry
}) {
  const writer = useRunCacheWriter()
  return useMutation({
    mutationFn: request,
    onMutate: (variables: V) =>
      writer.patchIndex(runAddress(variables.runId, { projectId: variables.projectId, hostId: variables.hostId }), () =>
        patch(variables),
      ),
    onError: (error: Error, _variables, context) => {
      context?.rollback()
      toast(formatApiError(error), { tone: 'danger' })
    },
    onSettled: (_data, _error, { hostId, projectId, runId }, context) => {
      if (context) context.settle()
      else writer.invalidateAfter('indexed', runAddress(runId, { projectId, hostId }))
    },
  })
}

/** The All tasks scope suffix: how many projects (and hosts) the list spans, as one phrase,
 *  so the header's `·` separator stays the only dot in the title. */
function globalTasksScope(projectCount: number, hostCount: number): React.ReactNode {
  if (projectCount <= 0 && hostCount <= 0) return null
  return (
    <span className="tabular-nums">
      {projectCount} {projectCount === 1 ? 'project' : 'projects'}
      {hostCount > 0 ? `, ${hostCount} ${hostCount === 1 ? 'host' : 'hosts'}` : ''}
    </span>
  )
}

function globalTasksHeader({
  title = 'All tasks',
  scope,
  newTaskProject,
  status,
  secondaryActions,
}: {
  title?: string
  scope: { scope: React.ReactNode; ready: boolean }
  newTaskProject: string | null | undefined
  status: React.ReactNode
  secondaryActions: React.ReactNode
}) {
  return {
    ...taskListHeader({ title, scope, status }),
    secondaryActions,
    ...(newTaskProject !== null
      ? {
          primaryAction: (
            <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
              <Link to={scopeTo(newTaskProject ?? 'default', '/new')}>
                <PlusIcon aria-hidden="true" />
                New task
              </Link>
            </PageShellActionButton>
          ),
        }
      : {}),
  }
}

function GlobalTasksCount({
  visible,
  total,
  filtered,
  truncated,
}: {
  visible: number
  total: number
  filtered: boolean
  truncated: boolean
}) {
  return (
    <span
      data-slot="global-tasks-count"
      className={cn(
        'self-center text-xs text-soft-foreground tabular-nums',
        !filtered && !truncated && 'sr-only',
      )}
    >
      {visible} of {total}
      {truncated ? ' loaded' : ''}
    </span>
  )
}

function defaultNewTaskProject(registry: ProjectsResponse | undefined): string | null | undefined {
  if (registry === undefined) return undefined
  if (registry.bootProject !== null) return registry.bootProject
  return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
}

function globalTasksSparseFooter(
  ready: boolean,
  visibleCount: number,
  filtered: boolean,
  newTaskProject: string | null | undefined,
) {
  if (!ready || visibleCount <= 0 || filtered) return undefined
  return (
    <PageShellSparseFooter
      summary={`Showing ${visibleCount} ${visibleCount === 1 ? 'task' : 'tasks'} across registered projects.`}
      actions={
        newTaskProject !== null ? (
          <Button variant="outline" size="sm" asChild>
            <Link to={scopeTo(newTaskProject ?? 'default', '/new')}>Start a task</Link>
          </Button>
        ) : undefined
      }
    />
  )
}

/**
 * Global Tasks page at `/tasks` (hearsay-tools/squawk#4377).
 *
 * Shares the two-tier `<TablePage>` chrome, `<TaskControlStrip>`, `<TaskColumnsPopover>`,
 * `<TaskBulkActions>`, and `<TaskTable />` primitives with Project Tasks, adding automatic project
 * badges, cross-project pinning, column selection, and origin+Project/Tag-scoped bulk actions.
 */
function useGlobalRowActions() {
  const { mutate: mutateArchive, mutateAsync: archiveAsync, isPending: archivePending } = useArchiveIndexedRun()
  const { mutate: mutateRead, isPending: readPending } = useReadIndexedRun()
  const { mutate: mutatePin, isPending: pinPending } = usePinIndexedRun()

  const onArchive = React.useCallback(
    (item: TaskRowModel, archived: boolean) => {
      if (item.projectId) mutateArchive({ hostId: item.hostId, projectId: item.projectId, runId: item.runId, archived })
    },
    [mutateArchive],
  )
  // The phone card's swipe: the same archive, resolving `false` on a failure so the card snaps
  // back (the mutation's own error toast still says why).
  const onSwipeArchive = React.useCallback(
    (item: TaskRowModel) =>
      item.projectId
        ? archiveAsync({ hostId: item.hostId, projectId: item.projectId, runId: item.runId, archived: true }).then(
            () => true,
            () => false,
          )
        : Promise.resolve(false),
    [archiveAsync],
  )
  const onSetRead = React.useCallback(
    (item: TaskRowModel, read: boolean) => {
      if (item.projectId) mutateRead({ hostId: item.hostId, projectId: item.projectId, runId: item.runId, read })
    },
    [mutateRead],
  )
  const onTogglePin = React.useCallback(
    (item: TaskRowModel, pinned: boolean) => {
      if (item.projectId) mutatePin({ hostId: item.hostId, projectId: item.projectId, runId: item.runId, pinned })
    },
    [mutatePin],
  )
  return {
    onArchive,
    onSwipeArchive,
    onSetRead,
    onTogglePin,
    busy: archivePending || readPending || pinPending,
  }
}

const GLOBAL_MODE_COPY = {
  tasks: { route: 'global-tasks', title: 'All tasks', activeLabel: 'Active' },
  finished: { route: 'global-finished', title: 'Finished', activeLabel: 'Finished' },
} as const

function globalTasksForMode(tasks: GlobalTask[], mode: 'tasks' | 'finished'): GlobalTask[] {
  return mode === 'finished'
    ? tasks.filter((task) => task.run.archived || bucketOf(task.run, 'active') === 'Finished')
    : tasks
}

function GlobalUnreadAlert({
  unreadProjects,
  onRetry,
}: {
  unreadProjects: readonly string[]
  onRetry: () => void
}) {
  if (unreadProjects.length === 0) return null
  return (
    <div
      role="alert"
      data-slot="workspace-unread-notice"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm"
    >
      <span>Could not read {unreadProjects.length} {unreadProjects.length === 1 ? 'project' : 'projects'}: {unreadProjects.join(', ')}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
    </div>
  )
}

function FiltersToggleButton({
  open,
  narrowing,
  onClick,
}: {
  open: boolean
  narrowing: number
  onClick: () => void
}) {
  return (
    <Button
      variant="outline"
      data-slot="filters-toggle"
      data-active={open || narrowing > 0}
      className={cn(
        'max-md:px-2.5',
        (open || narrowing > 0) &&
          'border-accent-strong bg-accent-strong/10 text-accent-text hover:bg-accent-strong/15 hover:text-accent-text',
      )}
      aria-expanded={open}
      aria-controls="global-tasks-filters"
      onClick={onClick}
    >
      <SlidersHorizontalIcon aria-hidden="true" />
      <span className="max-md:sr-only">Filters</span>
      {narrowing > 0 ? <Count variant="accent" data-slot="filters-count" aria-hidden="true" value={narrowing} /> : null}
    </Button>
  )
}

export function GlobalTasksRoute({ mode = 'tasks' }: { mode?: 'tasks' | 'finished' } = {}) {
  const copy = GLOBAL_MODE_COPY[mode]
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
  const remote = useRemoteHostsData(hostPrefixed, rawFilters, view, localTaskFilters, localFiltersKnown)
  const { filters, taskFilters, originsKnown } = remote
  const now = useNow(30_000)

  const commit = (next: (current: GlobalTasksUrlState) => GlobalTasksUrlState) =>
    writeSearchParams((current) => {
      const params = urlStateToSearchParams(next(urlStateFromSearchParams(current)))
      const renderer = current.get('tasks')
      if (renderer === 'flat' || renderer === 'virtual') params.set('tasks', renderer)
      return params
    })
  const setFilters = (next: (current: GlobalTaskFilters) => GlobalTaskFilters) =>
    commit((state) => ({ ...state, filters: next(state.filters) }))
  const setGroupBy = (nextGroupBy: GroupBy) => commit((state) => ({ ...state, groupBy: nextGroupBy }))
  const setView = (nextView: ListView) => commit((state) => ({ ...state, view: nextView }))

  const narrowing = panelFacetCount(filters)
  const [filterDetailsOpen, setFilterDetailsOpen] = React.useState(narrowing > 0)
  const [queryDraft, setQueryDraft] = useQueryDraft(filters.query, (query) =>
    setFilters((current) => ({ ...current, query })),
  )

  const indexedStatuses = index.data?.referenceStatuses
  React.useEffect(() => {
    if (indexedStatuses) rememberReferenceStatuses(indexedStatuses)
  }, [indexedStatuses])

  const registry = React.useMemo(() => projects.data?.projects ?? [], [projects.data])
  const allProjects = React.useMemo(
    () => (remote.remoteProjectsFlat.length === 0 ? registry : [...registry, ...remote.remoteProjectsFlat]),
    [registry, remote.remoteProjectsFlat],
  )
  // Count distinct `(hostId, projectId)` pairs across local registry, live host projects, and
  // cached/stale remote rows so identical ids on different hosts count separately and stale rows
  // keep their project counted while a host is temporarily disconnected.
  const projectCount = React.useMemo(() => {
    if (remote.savedHosts.length === 0) return registry.length
    const keys = new Set<string>(registry.map((project) => `\u0000${project.id}`))
    for (const host of remote.savedHosts) {
      for (const project of host.projects ?? []) keys.add(`${host.id}\u0000${project.id}`)
    }
    for (const run of remote.remoteInput?.runs ?? []) keys.add(`${run.hostId}\u0000${run.projectId}`)
    return keys.size
  }, [registry, remote.savedHosts, remote.remoteInput])
  const indexRuns = React.useMemo(() => index.data?.runs ?? [], [index.data])
  const allIndexRuns = React.useMemo(
    () => (remote.remoteInput ? [...indexRuns, ...remote.remoteInput.runs] : indexRuns),
    [indexRuns, remote.remoteInput],
  )
  const allTasks = React.useMemo(
    () => toGlobalTasks(indexRuns, registry, remote.remoteInput),
    [indexRuns, registry, remote.remoteInput],
  )
  const tasks = React.useMemo(() => globalTasksForMode(allTasks, mode), [allTasks, mode])
  const unreadProjects = React.useMemo(() => {
    const names = new Map(registry.map((project) => [project.id, project.name]))
    return (index.data?.unread ?? []).map((id) => names.get(id) ?? id)
  }, [index.data?.unread, registry])
  const { visible, originTotals, statusGroups, folds } = useStatusGroups({
    tasks,
    filters,
    view,
    groupBy,
    index: allIndexRuns,
    taskFilters,
  })
  const groups = React.useMemo(() => groupGlobalTasks(visible, groupBy), [visible, groupBy])
  const showReferences = React.useMemo(() => {
    if (groupBy === 'none') {
      return statusGroups.some(
        (group) =>
          !folds.isCollapsed(group.label) &&
          group.rows.some((row) =>
            rowTasks(row).some((task) => taskReferences(task.run, task.project?.repoUrl).length > 0),
          ),
      )
    }
    return groups.some((group) =>
      group.tasks.some((task) => taskReferences(task.run, task.project?.repoUrl).length > 0),
    )
  }, [groupBy, statusGroups, groups, folds])
  const origin = filters.origin ?? 'all'
  const tabCounts = React.useMemo(() => {
    const runs = tasks.map((task) => task.run)
    return {
      active: originCounts(runs, 'active', taskFilters)[origin] ?? 0,
      archived: originCounts(runs, 'archived', taskFilters)[origin] ?? 0,
    }
  }, [tasks, origin, taskFilters])
  const setOrigin = (next: TaskOrigin) => setFilters((current) => withOrigin(current, next))

  const bulk = useGlobalBulkActions({ tasks, origin, filters })
  const rowActions = useGlobalRowActions()

  const referenceRequests = React.useMemo(() => {
    const seen = new Set<string>()
    const out: ReferenceStatusRequest[] = []
    for (const task of visible) {
      // Stale remote hosts keep their seeded/remembered statuses without firing gateway calls.
      if (task.hostStale) continue
      const refs = ownRepoReferences(task.run, task.project?.repoUrl)
      for (const reference of refs) {
        const key = `${task.hostId ?? ''}\u0000${task.run.projectId}\u0000${reference.kind}\u0000${reference.number}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({
          ...(task.hostId === undefined ? {} : { hostId: task.hostId }),
          projectId: task.run.projectId,
          kind: reference.kind,
          number: reference.number,
        })
      }
    }
    return out
  }, [visible])
  const truncated = React.useMemo(
    () => [...truncatedProjectNames(index.data?.truncated ?? [], registry), ...remote.remoteTruncated],
    [index.data?.truncated, registry, remote.remoteTruncated],
  )

  const toggle = (facet: FacetId, value: string) =>
    setFilters((current) => ({ ...current, [facet]: toggleFacetValue(current[facet] ?? [], value) }))
  const clearFacet = (facet: FacetId) => setFilters((current) => ({ ...current, [facet]: [] }))

  const loadError = index.error ?? projects.error
  const headerScope = useTaskHeaderScope(
    globalTasksScope(projectCount, remote.savedHosts.length),
    awaitingFirstAnswer(projects),
    !loadError,
  )
  if (loadError) {
    return (
      <GlobalTasksLoadError
        groupBy={groupBy}
        filterDetailsOpen={filterDetailsOpen}
        message={loadError.message}
        onRetry={() => {
          void index.refetch()
          void projects.refetch()
        }}
      />
    )
  }

  const density = index.data === undefined ? 'full' : pageShellDensity(visible.length)
  const filtersToggle = (
    <FiltersToggleButton
      open={filterDetailsOpen}
      narrowing={narrowing}
      onClick={() => setFilterDetailsOpen((open) => !open)}
    />
  )

  const bulkActionProps = {
    view,
    unread: bulk.unread,
    finished: bulk.finished,
    archivePending: bulk.archivePending,
    markReadPending: bulk.markReadPending,
    onMarkAllRead: bulk.onMarkAllRead,
    onArchiveFinished: bulk.onArchiveFinished,
  }
  const newTaskProject = defaultNewTaskProject(projects.data)
  const unloadedHosts = remote.hostStatusEntries.filter((entry) => entry.kind !== 'stale')

  return (
    <TablePage
      route={copy.route}
      density={density}
      headerSpacing="compact"
      rootProps={{
        'data-presentation': groupBy === 'none' ? 'summary' : 'cards',
        'data-filter-details': String(filterDetailsOpen),
      }}
      bodyClassName="gap-3"
      header={globalTasksHeader({
        title: copy.title,
        scope: headerScope,
        newTaskProject,
        status: (
          <TaskViewTabs
            view={view}
            onSelect={setView}
            activeLabel={copy.activeLabel}
            activeCount={tabCounts.active}
            archivedCount={tabCounts.archived}
            trailing={
              <GlobalTasksCount
                visible={visible.length}
                total={tasks.length}
                filtered={hasActiveFilters(filters)}
                truncated={truncated.length > 0}
              />
            }
          />
        ),
        secondaryActions: <TaskBulkActions surface="desktop" {...bulkActionProps} />,
      })}
      sparseFooter={globalTasksSparseFooter(
        index.data !== undefined,
        visible.length,
        hasActiveFilters(filters),
        newTaskProject,
      )}
    >
      <TaskListFocusBoundary
        layout={`${groupBy}:${desktop}`}
        revision={groups}
        visibilityRevision={JSON.stringify([
          BUCKET_ORDER.map(folds.isCollapsed),
          view,
          taskTableColumns.expandedColumns,
        ])}
        className="flex min-w-0 flex-1 flex-col gap-3"
      >
        <TaskControlStrip
          query={queryDraft}
          onQueryChange={setQueryDraft}
          searchPlaceholder="Search every project…"
          searchLabel="Search tasks across projects"
          origin={origin}
          originCounts={originTotals}
          taskFilters={taskFilters}
          originsKnown={originsKnown}
          onOriginChange={setOrigin}
          columns={unifiedColumns}
          showReferences={showReferences}
          expandedColumns={taskTableColumns.expandedColumns}
          columnsPending={taskTableColumns.isPending}
          onToggleColumn={taskTableColumns.toggleColumn}
          groupLabels={statusGroups.map((group) => group.label)}
          allGroupsCollapsed={areAllGroupsCollapsed(statusGroups.map((group) => group.label), folds.isCollapsed)}
          onSetAllFolds={folds.setAll}
          extraControls={filtersToggle}
          mobileOriginOpen={filterDetailsOpen || origin !== 'all'}
          mobileActions={<TaskBulkActions surface="mobile" {...bulkActionProps} />}
        />

        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <FilterBar
            filters={filters}
            onToggle={toggle}
            onClearFacet={clearFacet}
            onClearAll={() => {
              setQueryDraft('')
              commit((state) => ({ ...state, filters: NO_FILTERS, groupBy: 'none' }))
            }}
            groupBy={groupBy}
            onGroupByChange={setGroupBy}
            projects={allProjects}
            hosts={remote.hostFilterOptions}
            tasks={tasks}
            visible={visible}
            view={view}
          />

          <BulkActionErrorAlert message={bulk.bulkError} onDismiss={bulk.dismissBulkError} />

          <GlobalUnreadAlert
            unreadProjects={unreadProjects}
            onRetry={() => {
              void index.refetch()
              void projects.refetch()
            }}
          />

          <HostIndexStatusStrip
            entries={remote.hostStatusEntries}
            excludedBulkHosts={bulk.excludedBulkHosts}
            searchUnanswered={remote.searchUnanswered}
            searchTruncated={remote.searchTruncated}
            searchError={remote.searchError}
            searchWarning={remote.searchWarning}
            error={remote.statusError}
            onRetry={remote.retryStatus}
          />

          <TruncatedNotice projects={truncated} perProjectLimit={index.data?.perProjectLimit} />

          {index.data === undefined ? (
            <div role="status" className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
              Loading tasks…
            </div>
          ) : (
            <>
              {visible.length === 0 && remote.extraSearchHits.length > 0 ? null : (
                <GlobalTaskResults
                  mode={mode}
                  view={view}
                  filtered={hasActiveFilters(filters)}
                  visibleCount={visible.length}
                  unloadedHosts={unloadedHosts}
                  unreadProjects={unreadProjects}
                  referenceRequests={referenceRequests}
                  lists={{
                    desktop,
                    groupBy,
                    view,
                    statusGroups,
                    groups,
                    folds,
                    showReferences,
                    expandedColumns: taskTableColumns.expandedColumns,
                    now,
                    runners: runners.data,
                    showTokens: metrics.tokens,
                    showCost: metrics.cost,
                    onTogglePin: view === 'archived' ? undefined : rowActions.onTogglePin,
                    onArchive: rowActions.onArchive,
                    onSwipeArchive: rowActions.onSwipeArchive,
                    onSetRead: rowActions.onSetRead,
                    busy: rowActions.busy,
                  }}
                />
              )}
              <HostSearchMoreMatches hits={remote.extraSearchHits} now={now} />
            </>
          )}
          <OtherProjects registry={registry} />
        </div>
      </TaskListFocusBoundary>
    </TablePage>
  )
}

function GlobalTaskResults({
  mode = 'tasks',
  view,
  filtered,
  visibleCount,
  unloadedHosts,
  unreadProjects = [],
  referenceRequests,
  lists,
}: {
  mode?: 'tasks' | 'finished'
  view: ListView
  filtered: boolean
  visibleCount: number
  unloadedHosts: readonly HostIndexStatusEntry[]
  unreadProjects?: readonly string[]
  referenceRequests: React.ComponentProps<typeof ReferenceStatusProvider>['requests']
  lists: React.ComponentProps<typeof GroupedTaskLists>
}) {
  if (visibleCount === 0) {
    if (unreadProjects.length > 0 && !filtered) return null
    return <GlobalTasksEmptyState mode={mode} view={view} filtered={filtered} unloadedHosts={unloadedHosts} />
  }
  return (
    <ReferenceStatusProvider requests={referenceRequests}>
      <GroupedTaskLists {...lists} />
    </ReferenceStatusProvider>
  )
}

function GroupedTaskLists({
  desktop,
  groupBy,
  view,
  statusGroups,
  groups,
  folds,
  expandedColumns,
  now,
  runners,
  showTokens,
  showCost,
  onTogglePin,
  onArchive,
  onSwipeArchive,
  onSetRead,
  busy,
  showReferences,
}: {
  showReferences: boolean
  desktop: boolean
  groupBy: GroupBy
  view: ListView
  statusGroups: TaskStatusGroup<GlobalTask>[]
  groups: readonly TaskGroup[]
  folds: ReturnType<typeof useTaskListFolds>
  expandedColumns: NormalizedExpandedColumns
  now: number
  runners: RunnersResponse | undefined
  showTokens: boolean
  showCost: boolean
  onTogglePin?: ((item: TaskRowModel, pinned: boolean) => void) | undefined
  onArchive: (item: TaskRowModel, archived: boolean) => void
  onSwipeArchive: (item: TaskRowModel) => Promise<unknown>
  onSetRead: (item: TaskRowModel, read: boolean) => void
  busy: boolean
}) {
  const open = statusGroups.filter((group) => !folds.isCollapsed(group.label))
  const density = desktop ? ('table' as const) : ('card' as const)

  const toModels = (tasks: readonly { task: GlobalTask; queuePosition: number | null }[]) =>
    tasks.map(({ task, queuePosition }) =>
      globalTaskToTaskModel({
        task,
        queuePosition,
        runners,
        now,
        showTokens,
        showCost,
      }),
    )

  const sharedTableProps = {
    density,
    now,
    showReferences,
    expandedColumns,
    showTokens,
    showCost,
    scopedLinks: false as const,
    liveUsageSource: 'snapshot' as const,
    onTogglePin,
    onArchive,
    onSwipeArchive,
    onSetRead,
    busy,
    tableSlot: 'global-tasks-table',
    rowSlot: 'global-task-row',
    cardSlot: 'global-task-row',
  }

  return (
    <>
      {groupBy === 'none'
        ? statusGroups.map((group) => {
            const collapsed = folds.isCollapsed(group.label)
            return (
              <StatusGroupSection
                key={group.label}
                id={`global-group-${view}-${group.label.replaceAll(' ', '-')}`}
                label={group.label}
                count={group.rows.length}
                members={group.label === 'Finished' ? group.rows.map((row) => row.run.run) : []}
                folded={folds.isFolded(group.label)}
                collapsed={collapsed}
                onToggle={() => folds.toggle(group.label)}
              >
                {collapsed ? null : (
                  <TaskTable
                    {...sharedTableProps}
                    items={group.rows.map((row) =>
                      globalTaskToTaskModel({
                        task: row.run,
                        queuePosition: row.run.run.status === 'queued' ? row.queuePosition : null,
                        runners,
                        now,
                        showTokens,
                        showCost,
                      }),
                    )}
                    showHeader={group === open[0]}
                    showProject
                  />
                )}
              </StatusGroupSection>
            )
          })
        : groups.map((group, index) => {
            const orderedTasks =
              view === 'archived'
                ? group.tasks
                : [...group.tasks].sort((a, b) => Number(Boolean(b.run.pinned)) - Number(Boolean(a.run.pinned)))
            return (
              <section key={group.key} data-slot="task-group" data-group-key={group.key}>
                <h2 className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold tracking-[0.04em] text-soft-foreground uppercase">
                  {groupBy === 'project' ? (
                    group.hostId !== undefined ? (
                      <>
                        <a
                          href={hostProjectHref(group.hostId, group.projectId ?? group.key)}
                          data-slot="group-project-link"
                          className="hover:text-foreground hover:underline"
                        >
                          {group.label}
                        </a>
                        <HostBadge label={group.hostLabel ?? group.hostId} hostId={group.hostId} className="normal-case tracking-normal" />
                      </>
                    ) : (
                      <Link
                        to={scopeTo(group.projectId ?? group.key, '/finished')}
                        data-slot="group-project-link"
                        className="hover:text-foreground hover:underline"
                      >
                        {group.label}
                      </Link>
                    )
                  ) : (
                    group.label
                  )}
                  <Count value={orderedTasks.length} className="font-mono text-xs font-medium" />
                </h2>
                <TaskTable
                  {...sharedTableProps}
                  items={toModels(orderedTasks.map((task) => ({ task, queuePosition: null })))}
                  showHeader={index === 0}
                  showProject={groupBy !== 'project'}
                />
              </section>
            )
          })}
    </>
  )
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

function useStatusGroups({
  tasks,
  filters,
  view,
  groupBy,
  index,
  taskFilters,
}: {
  tasks: readonly GlobalTask[]
  filters: GlobalTaskFilters
  view: ListView
  groupBy: GroupBy
  index: readonly (RunIndexEntry & { hostId?: string | undefined })[]
  taskFilters: readonly CockpitTaskFilterItem[]
}) {
  const visible = React.useMemo(() => filterGlobalTasks(tasks, filters, view), [tasks, filters, view])
  const originTotals = React.useMemo(
    () =>
      originCounts(
        (filters.origin === undefined || filters.origin === 'all'
          ? visible
          : tasksExcludingFacet(tasks, filters, view, 'origin')
        ).map((task) => task.run),
        view,
        taskFilters,
      ),
    [tasks, visible, filters, view, taskFilters],
  )
  const statusGroups = React.useMemo(
    () => (groupBy === 'none' ? groupIndexedTasks(visible, view, index) : []),
    [groupBy, visible, view, index],
  )
  const revealed = React.useMemo(
    () => new Set<BucketLabel>(filters.query.trim() !== '' ? statusGroups.map((group) => group.label) : []),
    [filters.query, statusGroups],
  )
  const folds = useTaskListFolds('global', view, revealed)
  return { visible, originTotals, statusGroups, folds }
}

export function WorkspaceFinishedRoute() {
  return <GlobalTasksRoute mode="finished" />
}

/** A project's tag chip, quiet muted pill used in FilterBar and metadata. */
export function TagChip({ tag, className }: { tag: string; className?: string | undefined }) {
  return (
    <span
      data-slot="project-tag"
      className={cn(
        'inline-flex max-w-full items-center truncate rounded-full bg-muted px-1.5 py-px text-xs font-medium text-muted-foreground',
        className,
      )}
    >
      {tag}
    </span>
  )
}
