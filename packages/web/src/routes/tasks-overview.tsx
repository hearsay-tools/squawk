import { useMutation, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import type { CockpitTaskFilterItem, RunSummary, RunnersResponse } from '@open-mercato/cezar-api-client'

import { archiveFinished, markAllRunsSeen, patchRun, setRunRead } from '@/api/client'
import {
  queryKeys,
  useHealth,
  usePinRun,
  useProjectRepoBase,
  useProjects,
  useReferenceProjectId,
  useRuns,
} from '@/api/queries'
import { projectAddress, runAddress } from '@/api/run-address'
import { useRunners } from '@/api/runners'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { useStableArchiveOne } from '@/components/sidebar-archive'
import { toast } from '@/components/ui/toaster'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import { useProjectPath } from '@/lib/project-router'
import { unreadDoneCount } from '@/lib/read-state'
import type { TaskRowModel } from '@/lib/task-model'
import { taskColumnsForCapabilities } from '@/lib/task-columns'
import { ARCHIVED_WINDOW, isFinishedOrArchived, listCounts, withArchivedPages, type ListView } from '@/lib/task-groups'
import { projectRunToTaskModel, startOfLocalDay } from '@/lib/task-model'
import {
  archivedTabCount,
  availableOrigin,
  matchesOrigin,
  originCounts,
  originEmptyText,
  originFilterParam,
  type TaskOrigin,
} from '@/lib/task-origin'
import { filterRuns, finishedRunCount, taskReference } from '@/lib/tasks-table'
import { usageMetricVisibility } from '@/lib/token-metrics'
import { useNow } from '@/lib/use-now'
import { revealedBySearch, useTaskListFoldsFromUrl } from '@/lib/use-task-list-folds'
import { useTaskTableColumns } from '@/lib/use-task-table-columns'
import { FinishedPage } from './finished-page'
import { partitionFinishedTasks } from './hangar/hangar-model'
import type { FinishedEmpty, FinishedFixed, FinishedLoad, FinishedSource } from './finished-source'
import {
  ArchivedOlder,
  answeredOnce,
  awaitingFirstAnswer,
  resultCaption,
  tasksSearchPlaceholder,
  useArchivedPages,
  type ArchivedPages,
} from './task-list-parts'
import { TaskResourceTable } from './task-resource-table'
import { useTasksUrlState, useUrlQuery } from './tasks-overview-url-state'

const PROJECT_LIST: FinishedFixed = {
  route: 'finished',
  groupIdPrefix: 'tasks-group',
  countSlot: 'tasks-result-count',
  search: {
    label: 'Search tasks',
    placeholder: { desktop: tasksSearchPlaceholder(true), phone: tasksSearchPlaceholder(false) },
  },
  loadingLabel: 'Loading tasks',
  footerAction: 'Start another task',
  table: { scopedLinks: true, liveUsageSource: 'stream' },
}

const NO_FILTERS: readonly CockpitTaskFilterItem[] = []

/** What the project's queries, URL and mutations answer, before `useProjectFinishedSource` words it. */
export interface ProjectFinishedData
  extends Pick<FinishedSource, 'actions' | 'columns' | 'metrics' | 'now' | 'references' | 'scope'> {
  /** The project's run list; `undefined` until it loads. */
  runs: readonly RunSummary[] | undefined
  error: string | undefined
  retry: () => void
  runners: RunnersResponse | undefined
  taskFilters: readonly CockpitTaskFilterItem[] | undefined
  originsKnown: boolean
  url: ReturnType<typeof useTasksUrlState>
  archived: ReturnType<typeof useArchivedPages>
  foldScope: string
  archiveFinished: (filter: string | undefined) => void
  archivePending: boolean
  markAllRead: (filter: string | undefined) => void
  rename: (id: string, title: string) => void
}

/** A project's Finished page at `/p/:projectId/finished` (hearsay-tools/squawk#4377). */
export function ProjectFinishedRoute() {
  return <FinishedPage source={useProjectFinishedSource(useProjectFinishedData())} />
}

function useProjectFinishedData(): ProjectFinishedData {
  const runs = useRuns()
  const runners = useRunners()
  const health = useHealth()
  const taskFilters = useCockpitTaskFilters()
  const url = useTasksUrlState()
  const archived = useArchivedPages(runs.data, url.view)
  const { tokens, cost } = usageMetricVisibility(health.data)
  const { expandedColumns, toggleColumn, isPending } = useTaskTableColumns()
  const projectId = useReferenceProjectId()
  const repoBase = useProjectRepoBase(undefined, { retryOnMount: false })
  const projects = useProjects({ retryOnMount: false })
  const projectName = projects.data?.projects?.find((project) => project.id === projectId)?.name
  const requests = React.useMemo(
    () =>
      projectId === undefined
        ? []
        : (runs.data ?? []).flatMap((run) => {
            const reference = taskReference(run)
            return reference ? [{ projectId, kind: reference.kind, number: reference.number }] : []
          }),
    [runs.data, projectId],
  )
  return {
    ...useProjectWrites(),
    runs: runs.data,
    error: runs.error?.message,
    retry: () => void runs.refetch(),
    runners: runners.data,
    taskFilters,
    originsKnown: taskFilters !== undefined || answeredOnce(health),
    url,
    archived,
    now: useNow(30_000),
    metrics: { tokens, cost },
    columns: { expanded: expandedColumns, toggle: toggleColumn, pending: isPending },
    scope: {
      label: projectName,
      // The project id waits on health outside a project URL; the name waits on the registry.
      pending:
        projectName === undefined &&
        (awaitingFirstAnswer(projects) || (projectId === undefined && awaitingFirstAnswer(health))),
    },
    foldScope: `project:${projectId ?? 'default'}`,
    references: { projectId, repoBase, requests },
  }
}

function useProjectWrites(): Pick<
  ProjectFinishedData,
  'actions' | 'archiveFinished' | 'archivePending' | 'markAllRead' | 'rename'
> {
  const writer = useRunCacheWriter()
  const queryClient = useQueryClient()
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
  const markRead = useMutation({
    mutationFn: ({ id, read }: { id: string; read: boolean }) => setRunRead(runAddress(id, { projectId: projectAddress().projectId }), read),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const { mutate: renameRun } = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) => patchRun(id, { title }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const { mutate: pinRun } = usePinRun()
  const archiveOne = useStableArchiveOne()
  const actions = React.useMemo<FinishedSource['actions']>(
    () => ({
      archive: (row) => archiveOne(row.run),
      togglePin: (row, pinned) => pinRun({ id: row.runId, pinned }),
      setRead: (row, read) => markRead.mutate({ id: row.runId, read }),
      busy: markRead.isPending,
    }),
    [archiveOne, markRead, pinRun],
  )
  return {
    actions,
    archiveFinished: (filter) => {
      if (!archive.isPending) archive.mutate(filter)
    },
    archivePending: archive.isPending,
    markAllRead: (filter) => markAllRead.mutate(filter),
    rename: React.useCallback((id: string, title: string) => renameRun({ id, title }), [renameRun]),
  }
}

/** Words the project's data for the page: the rows in view, their counts and their texts. */
export function useProjectFinishedSource(data: ProjectFinishedData): FinishedSource {
  const { archived, metrics, originsKnown, runners, runs, url } = data
  const { pages, search: searchArchive, total } = archived
  const { view } = url
  const taskFilters = data.taskFilters ?? NO_FILTERS
  const [query, setQuery] = useUrlQuery(url.urlQuery, url.writeQuery)
  React.useEffect(() => {
    searchArchive(query.trim())
  }, [searchArchive, query])
  const origin = availableOrigin(url.origin, originsKnown ? taskFilters : undefined)

  const all = React.useMemo(() => (runs ?? []).filter(isFinishedOrArchived), [runs])
  const listed = React.useMemo(() => listProjectRuns({ all, view, query, origin, pages }), [all, view, query, origin, pages])
  const counts = React.useMemo(
    () => countProjectRuns({ all, view, origin, pages, total, taskFilters }),
    [all, view, origin, pages, total, taskFilters],
  )
  const today = startOfLocalDay(data.now)
  const rows = React.useMemo(
    () =>
      listed.map((run) =>
        projectRunToTaskModel({ run, runners, now: today, showTokens: metrics.tokens, showCost: metrics.cost }),
      ),
    [listed, runners, today, metrics.tokens, metrics.cost],
  )
  const partition = React.useMemo(() => partitionFinishedTasks(rows), [rows])
  const resourceColumns = React.useMemo(
    () => taskColumnsForCapabilities({ tokens: metrics.tokens, cost: metrics.cost }),
    [metrics.tokens, metrics.cost],
  )
  const needle = query.trim()

  return {
    fixed: PROJECT_LIST,
    load: projectLoad(data),
    now: data.now,
    rows: view === 'active' ? partition.read : partition.archive,
    unread: view === 'active' ? unreadSummary(partition.unread) : undefined,
    view,
    setView: url.setView,
    scope: data.scope,
    newTaskTo: useProjectPath()('/new'),
    tabCounts: counts.tabs,
    count:
      rows.length > 0
        ? { text: resultCaption(rows.length, counts.incomplete, needle), quiet: needle === '' && !counts.incomplete }
        : undefined,
    search: { text: query, set: setQuery },
    origin: { value: origin, set: url.setOrigin, counts: counts.origins, filters: taskFilters, known: originsKnown },
    bulk: {
      unread: counts.unread,
      finished: counts.finished,
      archivePending: data.archivePending,
      markReadPending: false,
      onMarkAllRead: () => data.markAllRead(originFilterParam(origin)),
      onArchiveFinished: () => data.archiveFinished(originFilterParam(origin)),
    },
    folds: useTaskListFoldsFromUrl(data.foldScope, view, revealedBySearch(query), () => setQuery('')),
    columns: data.columns,
    metrics,
    actions: data.actions,
    rename: { runs: pages ? [...all, ...pages.runs] : all, commit: data.rename },
    references: data.references,
    empty: projectEmpty(view, needle, origin, taskFilters, () => {
      setQuery('')
      url.setOrigin('all')
    }),
    footer: needle === '' ? projectFooter(rows.length, view) : undefined,
    resourceTable: { columns: resourceColumns, Table: TaskResourceTable },
    afterList: view === 'archived' && pages ? <ArchivedOlder pages={pages} /> : null,
  }
}

function unreadSummary(rows: readonly TaskRowModel[]) {
  const failedUnread = rows.filter((row) => row.run.status === 'failed').length
  return { rows, failedUnread, finishedUnread: rows.length - failedUnread }
}

function projectLoad({ runs, error, retry }: ProjectFinishedData): FinishedLoad {
  if (runs !== undefined) return { state: 'ready' }
  return error ? { state: 'failed', message: error, retry } : { state: 'loading' }
}

/** The runs of `view` that match the search and the origin, older archived pages included. */
function listProjectRuns({
  all,
  view,
  query,
  origin,
  pages,
}: {
  all: readonly RunSummary[]
  view: ListView
  query: string
  origin: TaskOrigin
  pages: ArchivedPages | undefined
}): RunSummary[] {
  const needle = query.trim()
  const answered = pages?.query === needle
  const matched = new Set(answered ? pages.runs.map((run) => run.id) : [])
  const paged = withArchivedPages(all, answered || needle === '' ? pages?.runs ?? [] : []).slice(all.length)
  const listed = filterRuns(all, query)
  const listedIds = new Set(listed.map((run) => run.id))
  const serverMatched = filterRuns(
    all.filter((run) => matched.has(run.id) && !listedIds.has(run.id)),
    '',
  )
  return [...listed, ...serverMatched, ...filterRuns(paged, '')].filter(
    (run) => run.archived === (view === 'archived') && matchesOrigin(run, origin),
  )
}

function countProjectRuns({
  all,
  view,
  origin,
  pages,
  total,
  taskFilters,
}: {
  all: readonly RunSummary[]
  view: ListView
  origin: TaskOrigin
  pages: ArchivedPages | undefined
  total: number | undefined
  taskFilters: readonly CockpitTaskFilterItem[]
}) {
  const withPages = withArchivedPages(all, pages?.query === '' ? pages.runs : [])
  const scoped = all.filter((run) => matchesOrigin(run, origin))
  return {
    tabs: {
      active: originCounts(all, 'active', taskFilters)[origin] ?? 0,
      archived: archivedTabCount(all, withPages, origin, pages?.plainHasMore, total, taskFilters),
    },
    origins: originCounts(withPages, view, taskFilters),
    incomplete: view === 'archived' && listCounts(all).archived >= ARCHIVED_WINDOW && pages?.hasMore !== false,
    finished: finishedRunCount(scoped),
    unread: unreadDoneCount(scoped),
  }
}

function projectFooter(count: number, view: ListView): string {
  return `${count} ${view === 'archived' ? 'archived' : 'finished'} ${count === 1 ? 'task' : 'tasks'} in this project.`
}

function projectEmpty(
  view: ListView,
  needle: string,
  origin: TaskOrigin,
  taskFilters: readonly CockpitTaskFilterItem[],
  onShowAll: () => void,
): FinishedEmpty {
  if (needle || origin !== 'all') {
    return {
      kind: 'search-miss',
      title: 'No matching tasks',
      subtitle: needle ? `No tasks match “${needle}”.` : originEmptyText(origin, taskFilters),
      onShowAll,
    }
  }
  if (view === 'archived') {
    return { kind: 'archive', title: 'Nothing archived yet', subtitle: 'Finished tasks you archive land here.' }
  }
  return { kind: 'no-tasks', title: 'No finished tasks yet', subtitle: 'Completed tasks appear here.', inviteTask: true }
}
