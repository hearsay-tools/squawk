import { taskResourceGrid } from '@/lib/task-list-render'
import { TaskListItems, TaskListFocusBoundary } from '@/components/task-list-items'
import { TaskTitleEditorProvider } from '@/lib/task-title-editor'
import { useIsDesktop } from '@/lib/use-desktop'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { projectAddress } from '@/api/run-address'
import './task-lists.css'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import { useNavigate } from '@/lib/project-router'
import { archiveFinished, markAllRunsSeen, patchRun } from '@/api/client'
import { useStableArchiveOne } from '@/components/sidebar-archive'
import { BoundedMetric, FoldedTd, TD_BASE, TaskColumnHeader, UsageTds } from './task-resource-cells'
import {
  queryKeys,
  useHealth,
  usePinRun,
  useProjects,
  useProjectRepoBase,
  useReferenceProjectId,
  useRuns,
} from '@/api/queries'
import { useRunners } from '@/api/runners'
import type { CockpitTaskFilterItem, RunnersResponse, RunSummary } from '@open-mercato/cezar-api-client'
import { DiffStat, RelativeTime } from '@/components/data-primitives'
import {
  ArchivedOlder,
  BranchChip,
  Dash,
  ResultCount,
  TaskBulkActions,
  TaskControlStrip,
  TaskViewTabs,
  TasksEmptyState,
  TasksLoading,
  areAllGroupsCollapsed,
  answeredOnce,
  awaitingFirstAnswer,
  tasksOverviewDensity,
  tasksOverviewHeader,
  useTaskHeaderScope,
  tasksOverviewRootProps,
  tasksOverviewSparseFooter,
  tasksSearchPlaceholder,
  useOriginOrOwn,
  useArchivedPages,
} from './task-list-parts'
import { TablePage } from '@/components/page-shell'
import { DirectionalUsage, directionalUsageLabel } from '@/components/directional-usage'
import { Pill } from '@/components/pill'
import { TaskReferenceChip } from '@/components/reference-conflict-action'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TaskListFrame } from '@/components/task-section-card'
import { StatusGroupSection } from '@/components/task-status-groups'
import { RunReportHeadline } from '@/components/task-report-headline'
import { EditableRunTitle, TaskRowLabelPill, TaskTable } from '@/components/task-table'
import { UNREAD_ROW_CLASS } from '@/components/unread-mark'
import { toast } from '@/components/ui/toaster'
import { TooltipProvider } from '@/components/ui/tooltip'
import { deriveAttention } from '@/lib/attention'
import { runStatusPresentation } from '@/lib/status-semantics'
import { isUnread, unreadDoneCount } from '@/lib/read-state'
import {
  isColumnExpanded,
  normalizeExpandedColumns,
  taskColumnsForCapabilities,
  unifiedTableColumns,
  type NormalizedExpandedColumns,
  type TaskColumnDefinition,
  type TaskColumnId,
} from '@/lib/task-columns'
import { ARCHIVED_WINDOW, BUCKET_ORDER, bucketOf, listCounts, runTitle, withArchivedPages, type BucketLabel, type ListView } from '@/lib/task-groups'
import { projectRunToTaskModel } from '@/lib/task-model'
import {
  archivedTabCount,
  groupMembers,
  groupProjectRuns,
  matchesOrigin,
  originCounts,
  originFilterParam,
  rowTasks,
  type TaskOrigin,
  type TaskStatusGroup,
} from '@/lib/task-origin'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import { useTasksUrlState, useUrlQuery, type TasksQueryWriter } from './tasks-overview-url-state'
import { useTaskListFoldsFromUrl } from '@/lib/use-task-list-folds'
import {
  filterRuns,
  finishedRunCount,
  formatCost,
  scheduledResume,
  taskReference,
  projectTaskReferencesVisible,
  workflowLabel,
} from '@/lib/tasks-table'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

/** Archived runs older than the run list's window (#864). */
export type ArchivedPages = {
  runs: readonly RunSummary[]
  /** The search text these pages answer (`''` for the plain pages), or null while they are a
   *  previous text's pages kept on screen until the next ones load. */
  query: string | null
  /** Whether the server has an older page. */
  hasMore: boolean
  loading: boolean
  onLoadMore: () => void
  /** The last page request failed: the tab still shows what it has and offers a retry. */
  failed?: boolean
  /** Whether the unfiltered archive has an older page, whatever text these pages answer; absent
   *  while no unfiltered page has loaded. */
  plainHasMore?: boolean | undefined
}

const EMPTY_TASK_FILTERS: readonly CockpitTaskFilterItem[] = []

const MODE_COPY = {
  tasks: { route: 'tasks', title: 'Project tasks', activeLabel: 'Active' },
  finished: { route: 'finished', title: 'Finished', activeLabel: 'Finished' },
} as const

function runsForMode(runs: RunSummary[] | undefined, mode: 'tasks' | 'finished'): RunSummary[] {
  if (!runs) return []
  return mode === 'finished' ? runs.filter((run) => run.archived || bucketOf(run, 'active') === 'Finished') : runs
}

/**
 * The Project Tasks overview at `/p/:projectId/` (hearsay-tools/squawk#4377).
 *
 * Uses two-tier chrome inside `<TablePage>` (Tier 1: title, scope, Active/Archived tabs, bulk
 * actions, New task CTA; Tier 2: search, origin filter, Columns popover, fold controls) and
 * renders both desktop summary rows and mobile cards through the shared `<TaskTable />` component.
 * The optional `Resource columns` detailed table remains available from the Columns popover.
 */
export function TasksOverview({
  runs,
  view,
  onViewChange,
  onArchiveFinished,
  archivePending = false,
  onMarkAllRead,
  onRename,
  onTogglePin,
  onArchiveRun,
  now = Date.now(),
  showTokens = true,
  showCost = true,
  expandedColumns = normalizeExpandedColumns(undefined),
  onToggleColumn = () => undefined,
  columnsPending = false,
  projectName,
  projectScopePending,
  runners,
  error,
  onRetry,
  archivedPages,
  archivedTotal,
  onArchivedSearch,
  origin: originProp,
  onOriginChange,
  taskFilters = EMPTY_TASK_FILTERS,
  originsKnown,
  urlQuery = '',
  onQueryChange,
  foldScope = 'project',
  mode = 'tasks',
}: {
  runs: RunSummary[] | undefined
  view: ListView
  onViewChange: (view: ListView) => void
  archivePending?: boolean
  onArchiveFinished: (filter?: string) => void
  onMarkAllRead: (filter?: string) => void
  onRename: (id: string, title: string) => void
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  /** Archive one finished task: the Finished button or phone swipe. Resolving `false` snaps the card back. */
  onArchiveRun?: ((run: RunSummary) => Promise<unknown>) | undefined
  now?: number
  showTokens?: boolean
  showCost?: boolean
  projectName?: string | undefined
  /** True while the project's name is still on its way; the header tabs wait for it. */
  projectScopePending?: boolean
  runners?: RunnersResponse | undefined
  expandedColumns?: NormalizedExpandedColumns
  onToggleColumn?: (id: TaskColumnId) => void
  columnsPending?: boolean
  error?: string | undefined
  onRetry?: (() => void) | undefined
  archivedPages?: ArchivedPages | undefined
  archivedTotal?: number | undefined
  onArchivedSearch?: (needle: string) => void
  origin?: TaskOrigin
  onOriginChange?: (origin: TaskOrigin) => void
  taskFilters?: readonly CockpitTaskFilterItem[] | undefined
  /** `TaskControlStrip`'s: false until health has answered. */
  originsKnown?: boolean | undefined
  urlQuery?: string
  onQueryChange?: TasksQueryWriter
  foldScope?: string
  mode?: 'tasks' | 'finished'
}) {
  const [query, setQuery] = useUrlQuery(urlQuery, onQueryChange)
  React.useEffect(() => {
    onArchivedSearch?.(query.trim())
  }, [onArchivedSearch, query])
  const [origin, setOrigin] = useOriginOrOwn(originProp, onOriginChange, taskFilters, originsKnown)
  const [detailedTable, setDetailedTable] = React.useState(false)
  const desktop = useIsDesktop()
  const copy = MODE_COPY[mode]
  const all = React.useMemo(() => runsForMode(runs, mode), [runs, mode])
  const derived = React.useMemo(
    () => deriveProjectTaskGroups({ all, view, query, origin, archivedPages, archivedTotal, taskFilters }),
    [all, view, query, origin, archivedPages, archivedTotal, taskFilters],
  )
  const { groups, needle, revealed } = derived
  const resourceColumns = React.useMemo(
    () => taskColumnsForCapabilities({ tokens: showTokens, cost: showCost }),
    [showTokens, showCost],
  )
  const unifiedColumns = React.useMemo(() => unifiedTableColumns(), [])
  const folds = useTaskListFoldsFromUrl(foldScope, view, revealed, () => setQuery(''))
  const pinToggle = view === 'archived' ? undefined : onTogglePin
  const bulkActionProps = {
    view,
    unread: derived.unread,
    finished: derived.finished,
    archivePending,
    onMarkAllRead: () => onMarkAllRead(originFilterParam(origin)),
    onArchiveFinished: () => onArchiveFinished(originFilterParam(origin)),
  }

  return (
    <TaskTitleEditorProvider runs={archivedPages ? [...all, ...archivedPages.runs] : all} onRename={onRename}>
      <TablePage
        route={copy.route}
        density={tasksOverviewDensity(runs, derived.visibleCount)}
        headerSpacing="compact"
        rootProps={tasksOverviewRootProps(detailedTable)}
        bodyClassName="gap-3"
        header={tasksOverviewHeader({
          title: copy.title,
          scope: useTaskHeaderScope(projectName, projectScopePending),
          status: (
            <TaskViewTabs
              view={view}
              onSelect={onViewChange}
              activeLabel={copy.activeLabel}
              activeCount={derived.activeCount}
              archivedCount={derived.archivedCount}
              trailing={
                runs !== undefined && groups.length > 0 ? (
                  <ResultCount count={derived.visibleCount} incomplete={derived.incomplete} needle={needle} />
                ) : null
              }
            />
          ),
          secondaryActions: <TaskBulkActions surface="desktop" {...bulkActionProps} />,
        })}
        sparseFooter={tasksOverviewSparseFooter(runs !== undefined, derived.visibleCount, view, needle, mode)}
      >
        <TaskListFocusBoundary
          layout={`${desktop}:${detailedTable}`}
          revision={groups}
          visibilityRevision={JSON.stringify([BUCKET_ORDER.map(folds.isCollapsed), view, expandedColumns])}
          className="flex min-w-0 flex-1 flex-col gap-3"
        >
          <TaskControlStrip
            query={query}
            onQueryChange={setQuery}
            searchPlaceholder={tasksSearchPlaceholder(desktop)}
            searchLabel="Search tasks"
            origin={origin}
            originCounts={derived.originTotals}
            taskFilters={taskFilters}
            originsKnown={originsKnown}
            onOriginChange={setOrigin}
            showReferences={projectTaskReferencesVisible(groups, folds.isCollapsed, detailedTable)}
            columns={detailedTable ? resourceColumns : unifiedColumns}
            expandedColumns={expandedColumns}
            columnsPending={columnsPending}
            onToggleColumn={onToggleColumn}
            detailedTable={detailedTable}
            onToggleDetailed={() => setDetailedTable((value) => !value)}
            groupLabels={groups.map((group) => group.label)}
            allGroupsCollapsed={areAllGroupsCollapsed(groups.map((group) => group.label), folds.isCollapsed)}
            onSetAllFolds={folds.setAll}
            mobileActions={<TaskBulkActions surface="mobile" {...bulkActionProps} />}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            {runs === undefined ? (
              <TasksLoading error={error} onRetry={onRetry} />
            ) : (
              <ProjectTaskResults
                mode={mode}
                view={view}
                query={query}
                origin={origin}
                taskFilters={taskFilters}
                onShowAll={() => {
                  setQuery('')
                  setOrigin('all')
                }}
                groups={groups}
                folds={folds}
                grouped={{
                  desktop,
                  detailedTable,
                  columns: resourceColumns,
                  expandedColumns,
                  onToggleColumn,
                  columnsPending,
                  showArchive: mode === 'finished',
                  onTogglePin: pinToggle,
                  onArchiveRun,
                  now,
                  showTokens,
                  showCost,
                  runners,
                }}
              />
            )}
            {view === 'archived' && archivedPages ? <ArchivedOlder pages={archivedPages} /> : null}
          </div>
        </TaskListFocusBoundary>
      </TablePage>
    </TaskTitleEditorProvider>
  )
}

function deriveProjectTaskGroups({
  all,
  view,
  query,
  origin,
  archivedPages,
  archivedTotal,
  taskFilters,
}: {
  all: readonly RunSummary[]
  view: ListView
  query: string
  origin: TaskOrigin
  archivedPages: ArchivedPages | undefined
  archivedTotal: number | undefined
  taskFilters: readonly CockpitTaskFilterItem[]
}) {
  const needle = query.trim()
  const answered = archivedPages?.query === needle
  const matched = new Set(answered ? archivedPages.runs.map((run) => run.id) : [])
  const paged = withArchivedPages(all, answered || needle === '' ? archivedPages?.runs ?? [] : []).slice(all.length)
  const listed = filterRuns(all, query)
  const listedIds = new Set(listed.map((run) => run.id))
  const serverMatched = filterRuns(
    all.filter((run) => matched.has(run.id) && !listedIds.has(run.id)),
    '',
  )
  const inOrigin = (run: RunSummary) => matchesOrigin(run, origin)
  const groups = groupProjectRuns([...listed, ...serverMatched, ...filterRuns(paged, '')].filter(inOrigin), view, all)
  const withPages = withArchivedPages(all, archivedPages?.query === '' ? archivedPages.runs : [])
  const archivedFull = listCounts(all).archived >= ARCHIVED_WINDOW
  const scoped = all.filter(inOrigin)
  return {
    groups,
    needle,
    revealed: new Set<BucketLabel>(needle ? groups.map((group) => group.label) : []),
    visibleCount: groups.reduce((total, group) => total + groupMembers(group).length, 0),
    originTotals: originCounts(withPages, view, taskFilters),
    activeCount: originCounts(all, 'active', taskFilters)[origin] ?? 0,
    archivedCount: archivedTabCount(all, withPages, origin, archivedPages?.plainHasMore, archivedTotal, taskFilters),
    incomplete: view === 'archived' && archivedFull && archivedPages?.hasMore !== false,
    finished: finishedRunCount(scoped),
    unread: unreadDoneCount(scoped),
  }
}

function ProjectTaskResults({
  mode = 'tasks',
  view,
  query,
  origin,
  taskFilters,
  onShowAll,
  groups,
  folds,
  grouped,
}: {
  mode?: 'tasks' | 'finished'
  view: ListView
  query: string
  origin: TaskOrigin
  taskFilters: readonly CockpitTaskFilterItem[]
  onShowAll: () => void
  groups: TaskStatusGroup<RunSummary>[]
  folds: ReturnType<typeof useTaskListFoldsFromUrl>
  grouped: Omit<React.ComponentProps<typeof GroupedTasks>, 'group' | 'showHeader' | 'showReference'>
}) {
  if (groups.length === 0) {
    return <TasksEmptyState mode={mode} view={view} query={query} origin={origin} taskFilters={taskFilters} onShowAll={onShowAll} />
  }
  const open = groups.filter((group) => !folds.isCollapsed(group.label))
  const showReference = projectTaskReferencesVisible(groups, folds.isCollapsed)
  return (
    <div className="flex flex-col gap-3">
      {groups.map((group) => {
        const members = groupMembers(group)
        return (
          <StatusGroupSection
            key={group.label}
            id={`tasks-group-${view}-${group.label.replaceAll(' ', '-')}`}
            label={group.label}
            count={members.length}
            members={members}
            folded={folds.isFolded(group.label)}
            collapsed={folds.isCollapsed(group.label)}
            onToggle={() => folds.toggle(group.label)}
          >
            <GroupedTasks group={group} showHeader={group === open[0]} showReference={showReference} {...grouped} />
          </StatusGroupSection>
        )
      })}
    </div>
  )
}

type GroupedTask = { run: RunSummary; queuePosition: number | null }

function GroupedTasks({
  showHeader,
  showReference,
  desktop,
  group,
  detailedTable,
  columns,
  expandedColumns,
  onToggleColumn,
  columnsPending,
  showArchive,
  onTogglePin,
  onArchiveRun,
  now,
  showTokens,
  showCost,
  runners,
}: {
  showHeader: boolean
  showReference: boolean
  desktop: boolean
  group: TaskStatusGroup<RunSummary>
  detailedTable: boolean
  columns: readonly TaskColumnDefinition[]
  expandedColumns: NormalizedExpandedColumns
  onToggleColumn: (id: TaskColumnId) => void
  columnsPending: boolean
  showArchive: boolean
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  onArchiveRun?: ((run: RunSummary) => Promise<unknown>) | undefined
  now: number
  showTokens: boolean
  showCost: boolean
  runners?: RunnersResponse | undefined
}) {
  const rows: GroupedTask[] = React.useMemo(
    () =>
      group.rows.flatMap((row) =>
        rowTasks(row).map((run) => ({ run, queuePosition: run.status === 'queued' ? row.queuePosition : null })),
      ),
    [group.rows],
  )
  const models = React.useMemo(
    () =>
      rows.map(({ run, queuePosition }) =>
        projectRunToTaskModel({
          run,
          queuePosition,
          runners,
          now,
          showTokens,
          showCost,
        }),
      ),
    [rows, runners, now, showTokens, showCost],
  )

  const handleTogglePin = React.useCallback(
    (item: { run: RunSummary }, pinned: boolean) => {
      onTogglePin?.(item.run, pinned)
    },
    [onTogglePin],
  )
  const handleSwipeArchive = React.useCallback(
    (item: { run: RunSummary }) => onArchiveRun?.(item.run) ?? Promise.resolve(false),
    [onArchiveRun],
  )

  if (desktop && detailedTable) {
    return (
      <TaskListFrame data-slot="tasks-table" className="overflow-x-auto">
        <TooltipProvider>
          <div
            role="table"
            aria-rowcount={rows.length + 1}
            className="task-resource-grid"
            style={taskResourceGrid(columns, expandedColumns) as React.CSSProperties}
          >
            <div role="row" aria-rowindex={1} className="task-resource-row">
              {columns.map((column) => (
                <TaskColumnHeader
                  key={column.id}
                  column={column}
                  expanded={isColumnExpanded(column.id, expandedColumns)}
                  onToggle={onToggleColumn}
                  disabled={columnsPending}
                />
              ))}
            </div>
            <TaskListItems itemSize={76} items={rows} itemKey={({ run }) => run.id}>
              {({ run, queuePosition }, index) => (
                <TableRow
                  rowIndex={index + 2}
                  run={run}
                  queuePosition={queuePosition}
                  onQuickArchive={showArchive ? onArchiveRun : undefined}
                  onTogglePin={onTogglePin}
                  now={now}
                  columns={columns}
                  expandedColumns={expandedColumns}
                />
              )}
            </TaskListItems>
          </div>
        </TooltipProvider>
      </TaskListFrame>
    )
  }

  return (
    <TaskTable
      items={models}
      density={desktop ? 'table' : 'card'}
      now={now}
      showHeader={showHeader}
      showProject={false}
      showReferences={showReference}
      expandedColumns={expandedColumns}
      showTokens={showTokens}
      showCost={showCost}
      scopedLinks
      liveUsageSource="stream"
      allowRename={desktop}
      onTogglePin={onTogglePin ? handleTogglePin : undefined}
      onQuickArchive={showArchive && onArchiveRun ? handleSwipeArchive : undefined}
      onSwipeArchive={onArchiveRun ? handleSwipeArchive : undefined}
    />
  )
}

const TableRow = React.memo(function TableRow({
  rowIndex,
  run,
  queuePosition,
  onQuickArchive,
  onTogglePin,
  now,
  columns,
  expandedColumns,
}: {
  rowIndex: number
  run: RunSummary
  queuePosition: number | null
  onQuickArchive?: ((run: RunSummary) => void) | undefined
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  now: number
  columns: readonly TaskColumnDefinition[]
  expandedColumns: NormalizedExpandedColumns
}) {
  const navigate = useNavigate()
  const attention = deriveAttention(run)
  const scheduled = scheduledResume(run)
  const to = `/tasks/${run.id}`
  const cost = formatCost(run.costUsd)
  const reference = taskReference(run)

  return (
    <div
      role="row"
      aria-rowindex={rowIndex}
      data-slot="task-table-row"
      data-run-id={run.id}
      onClick={(event) => {
        if ((event.target as Element).closest('a, button, input')) return
        navigate(to)
      }}
      className={cn('task-resource-row group/row cursor-pointer hover:bg-muted', isUnread(run) && UNREAD_ROW_CLASS)}
    >
      {columns.map((column) => {
        if (column.id === 'memory') return null
        if (column.id === 'cpu') {
          const cpuExpanded = isColumnExpanded('cpu', expandedColumns)
          const memoryExpanded = isColumnExpanded('memory', expandedColumns)
          return queuePosition !== null && (cpuExpanded || memoryExpanded) ? (
            <div
              role="cell"
              key={column.id}
              data-slot="queue-note"
              data-column-id="cpu-memory"
              aria-colspan={2}
              style={{ gridColumn: 'span 2' }}
              className={cn(TD_BASE, 'text-right font-mono text-xs text-supporting-foreground')}
            >
              #{queuePosition} in queue
            </div>
          ) : (
            <UsageTds key={column.id} run={run} cpuExpanded={cpuExpanded} memoryExpanded={memoryExpanded} />
          )
        }
        return (
          <TaskTableCell
            key={column.id}
            column={column}
            expanded={isColumnExpanded(column.id, expandedColumns)}
            run={run}
            attention={attention}
            scheduled={scheduled}
            reference={reference}
            cost={cost}
            to={to}
            onQuickArchive={onQuickArchive}
            onTogglePin={onTogglePin}
            now={now}
          />
        )
      })}
    </div>
  )
})

function DetailedTaskCell({
  run,
  to,
  onQuickArchive,
  onTogglePin,
}: {
  run: RunSummary
  to: string
  onQuickArchive?: ((run: RunSummary) => void) | undefined
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
}) {
  const rowLabels = run.cockpitRowLabels?.filter(label => !label.sidebarOnly) ?? []
  return (
    <div role="cell" data-column-id="task" className={cn(TD_BASE, 'min-w-0 whitespace-normal')}>
      <TitleCell lines={2} run={run} to={to} onQuickArchive={onQuickArchive} onTogglePin={onTogglePin} />
      <RunReportHeadline run={run} className="mt-0.5" />
      {rowLabels.length > 0 ? (
        <div className="mt-1 flex flex-wrap items-center gap-1">
          {rowLabels.map((label) => (
            <TaskRowLabelPill key={label.id} label={label} />
          ))}
        </div>
      ) : null}
    </div>
  )
}

function DetailedStatusCell({
  run,
  attention,
  scheduled,
}: {
  run: RunSummary
  attention: ReturnType<typeof deriveAttention>
  scheduled: ReturnType<typeof scheduledResume>
}) {
  const status = runStatusPresentation(run, attention)
  return (
    <div role="cell" data-column-id="status" className={cn(TD_BASE, 'overflow-hidden')}>
      <Pill
        dot={status.tone}
        shape={status.shape}
        pulse={status.pulse}
        title={scheduled?.title ?? status.label}
        className="w-full max-w-full overflow-hidden"
      >
        <span className="min-w-0 whitespace-normal">
          {status.label}
          {scheduled ? (
            <>
              {' '}
              <span className="block tabular-nums">{scheduled.label}</span>
            </>
          ) : null}
        </span>
      </Pill>
    </div>
  )
}

function TaskTableCell({
  column,
  expanded,
  run,
  attention,
  scheduled,
  reference,
  cost,
  to,
  onQuickArchive,
  onTogglePin,
  now,
}: {
  column: TaskColumnDefinition
  expanded: boolean
  run: RunSummary
  attention: ReturnType<typeof deriveAttention>
  scheduled: ReturnType<typeof scheduledResume>
  reference: ReturnType<typeof taskReference>
  cost: string
  to: string
  onQuickArchive?: ((run: RunSummary) => void) | undefined
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  now: number
}) {
  if (!expanded) return <FoldedTd column={column.id} />

  switch (column.id) {
    case 'status':
      return <DetailedStatusCell run={run} attention={attention} scheduled={scheduled} />
    case 'task':
      return (
        <DetailedTaskCell
          run={run}
          to={to}
          onQuickArchive={onQuickArchive}
          onTogglePin={onTogglePin}
        />
      )
    case 'workflow':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'max-w-0 truncate text-[13px] text-muted-foreground')}>
          {workflowLabel(run)}
        </div>
      )
    case 'branch':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'max-w-0 overflow-hidden')}>
          {run.branch ? <BranchChip branch={run.branch} /> : <Dash />}
        </div>
      )
    case 'diff':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'overflow-hidden')}>
          {run.diffStat ? <DiffStat stat={run.diffStat} compact className="block max-w-full" /> : <Dash />}
        </div>
      )
    case 'reference':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'overflow-hidden')}>
          {reference ? (
            <TaskReferenceChip run={run} reference={reference} className="max-w-full overflow-hidden" />
          ) : (
            <Dash />
          )}
        </div>
      )
    case 'tokens': {
      const tokensLabel = directionalUsageLabel(run.inputTokens, run.outputTokens)
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'text-right text-xs text-muted-foreground')}>
          <DirectionalUsage
            inputTokens={run.inputTokens}
            outputTokens={run.outputTokens}
            variant="table"
            omitWhenUnknown={false}
            title={tokensLabel}
            className="block max-w-full overflow-hidden text-ellipsis"
          />
        </div>
      )
    }
    case 'cost':
      return (
        <div
          role="cell"
          data-column-id={column.id}
          className={cn(TD_BASE, 'text-right font-mono text-xs text-muted-foreground tabular-nums')}
        >
          {cost ? <BoundedMetric text={cost} accessibleText={`$${run.costUsd}`} /> : <Dash />}
        </div>
      )
    case 'started':
      return (
        <div role="cell" data-column-id={column.id} className={cn(TD_BASE, 'text-right text-xs text-supporting-foreground')}>
          <RelativeTime iso={run.startedAt ?? run.createdAt} now={now} />
        </div>
      )
    default:
      return null
  }
}

function TitleCell({
  onQuickArchive,
  run,
  to,
  onTogglePin,
  lines = 1,
}: {
  run: RunSummary
  to: string
  lines?: 1 | 2
  onQuickArchive?: ((run: RunSummary) => void) | undefined
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
}) {
  return (
    <EditableRunTitle
      run={run}
      to={to}
      title={runTitle(run)}
      isWorker={run.delegation?.role === 'worker'}
      pinned={Boolean(run.pinned)}
      onTogglePin={onTogglePin ? (pinned) => onTogglePin(run, pinned) : undefined}
      onQuickArchive={onQuickArchive ? () => onQuickArchive(run) : undefined}
      lines={lines}
    />
  )
}

export function TasksOverviewRoute({ mode = 'tasks' }: { mode?: 'tasks' | 'finished' } = {}) {
  const runs = useRuns()
  const runners = useRunners()
  const health = useHealth()
  const metricVisibility = usageMetricVisibility(health.data)
  const taskFilters = useCockpitTaskFilters()
  const { view, setView, origin, setOrigin, urlQuery, writeQuery } = useTasksUrlState()
  const writer = useRunCacheWriter()
  const queryClient = useQueryClient()
  const archived = useArchivedPages(runs.data, view)
  const archive = useMutation({
    mutationFn: (filter?: string) => archiveFinished(projectAddress(), undefined, filter),
    onSuccess: () => writer.invalidateAfter('runs', () => projectAddress()),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const markAllRead = useMutation({
    mutationFn: (filter?: string) => markAllRunsSeen(filter),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => patchRun(id, { title }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const pin = usePinRun()
  const archiveRun = useStableArchiveOne()
  const now = useNow(30_000)
  const taskTableColumns = useTaskTableColumns()
  const projectId = useReferenceProjectId()
  const repoBase = useProjectRepoBase(undefined, { retryOnMount: false })
  const projects = useProjects({ retryOnMount: false })
  const projectName = projects.data?.projects?.find((project) => project.id === projectId)?.name
  // The project id waits on health outside a project URL; the name waits on the registry.
  const projectScopePending =
    projectName === undefined &&
    (awaitingFirstAnswer(projects) || (projectId === undefined && awaitingFirstAnswer(health)))
  const referenceRequests = React.useMemo(
    () =>
      projectId === undefined
        ? []
        : (runs.data ?? []).flatMap((run) => {
            const reference = taskReference(run)
            return reference ? [{ projectId, kind: reference.kind, number: reference.number }] : []
          }),
    [runs.data, projectId],
  )

  const onRename = React.useCallback((id: string, title: string) => rename.mutate({ id, title }), [rename.mutate])
  const onTogglePin = React.useCallback(
    (run: RunSummary, pinned: boolean) => pin.mutate({ id: run.id, pinned }),
    [pin.mutate],
  )

  return (
    <ReferenceStatusProvider projectId={projectId} repoBase={repoBase} requests={referenceRequests}>
      <TasksOverview
        mode={mode}
        runs={runs.data}
        runners={runners.data}
        projectName={projectName}
        projectScopePending={projectScopePending}
        error={runs.error?.message}
        onRetry={() => void runs.refetch()}
        view={view}
        onViewChange={setView}
        origin={origin}
        onOriginChange={setOrigin}
        taskFilters={taskFilters}
        originsKnown={taskFilters !== undefined || answeredOnce(health)}
        urlQuery={urlQuery}
        onQueryChange={writeQuery}
        foldScope={`project:${projectId ?? 'default'}`}
        onArchiveFinished={(filter) => {
          if (!archive.isPending) archive.mutate(filter)
        }}
        archivePending={archive.isPending}
        onMarkAllRead={(filter) => markAllRead.mutate(filter)}
        onRename={onRename}
        onTogglePin={onTogglePin}
        onArchiveRun={archiveRun}
        now={now}
        showTokens={metricVisibility.tokens}
        showCost={metricVisibility.cost}
        expandedColumns={taskTableColumns.expandedColumns}
        onToggleColumn={taskTableColumns.toggleColumn}
        columnsPending={taskTableColumns.isPending}
        archivedPages={archived.pages}
        archivedTotal={archived.total}
        onArchivedSearch={archived.search}
      />
    </ReferenceStatusProvider>
  )
}

export function ProjectFinishedRoute() {
  return <TasksOverviewRoute mode="finished" />
}
