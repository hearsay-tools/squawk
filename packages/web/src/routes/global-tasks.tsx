import * as React from 'react'
import { Link } from 'react-router'
import type { CockpitTaskFilterItem, ProjectListEntry } from '@open-mercato/cezar-api-client'

import { workspaceQueryKeys } from '@/api/query-keys'
import { HostBadge } from '@/components/host-state-pill'
import {
  NO_FILTERS,
  filterGlobalTasks,
  groupGlobalTasks,
  hasActiveFilters,
  tasksExcludingFacet,
  toGlobalTasks,
  truncatedProjectNames,
  withOrigin,
  type GlobalTask,
  type GlobalTaskFilters,
  type GroupBy,
  type TaskGroup,
} from '@/lib/global-tasks'
import { hostProjectHref } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import { isFinishedOrArchived, type ListView } from '@/lib/task-groups'
import { globalTaskToTaskModel, startOfLocalDay, type TaskRowModel } from '@/lib/task-model'
import { originCounts } from '@/lib/task-origin'
import { useNow } from '@/lib/use-now'
import { revealedBySearch, useTaskListFolds } from '@/lib/use-task-list-folds'
import { FinishedPage } from './finished-page'
import { hostIsOffline, resultPlace, unreadResults } from './hangar/hangar-model'
import type { FinishedEmpty, FinishedFixed, FinishedLoad, FinishedSource } from './finished-source'
import { FilterBar, FiltersToggleButton } from './global-tasks-filter-bar'
import { useArchiveRead } from './hangar/archive-read'
import { useFailedRead } from './hangar/use-failed-read'
import {
  HostIndexStatusStrip,
  HostSearchMoreMatches,
  OtherProjects,
  TruncatedNotice,
  WorkspaceUnreadNotice,
  defaultNewTaskProject,
  type HostIndexStatusEntry,
} from './global-tasks-states'
import { awaitingFirstAnswer } from './task-list-parts'
import { useTaskRowActions } from './task-row-actions'
import { buildGlobalReferenceRequests, RUNS_INDEX_POLL, useWorkspaceTasksBootstrap } from './workspace-tasks-bootstrap'

const WORKSPACE_LIST: FinishedFixed = {
  route: 'global-finished',
  groupIdPrefix: 'global-group',
  countSlot: 'global-tasks-count',
  search: {
    label: 'Search tasks across projects',
    placeholder: { desktop: 'Search every project…', phone: 'Search every project…' },
  },
  loadingLabel: null,
  footerAction: 'Start a task',
  table: {
    scopedLinks: false,
    liveUsageSource: 'snapshot',
    showProject: true,
    tableSlot: 'global-tasks-table',
    rowSlot: 'global-task-row',
    cardSlot: 'global-task-row',
  },
}

const NO_PROJECTS: readonly string[] = []

type WorkspaceData = ReturnType<typeof useWorkspaceTasksBootstrap>

/** The workspace's Finished page at `/finished` (hearsay-tools/squawk#4377). */
export function WorkspaceFinishedRoute() {
  return <FinishedPage source={useWorkspaceFinishedSource()} />
}

function useWorkspaceFinishedSource(): FinishedSource {
  const data = useWorkspaceTasksBootstrap({ preserveRenderer: true })
  const { filters, metrics, originsKnown, projects, remote, setQueryDraft, taskFilters, taskTableColumns, view } = data
  const now = useNow(30_000)
  const { tasks, visible, rows, allUnread, shownUnread, sections } = useWorkspaceRows(data, now)
  const { viewCounts, originTotals } = useWorkspaceCounts(tasks, visible, filters, view, taskFilters)
  const truncated = useTruncatedProjects(data)
  const unreadProjects = useUnreadProjects(data)
  const unreadable = data.index.data?.unread
  const origin = filters.origin ?? 'all'
  const { staleError, projectsError } = useListErrors(data)
  const stale = staleError !== undefined
  const bulk = useArchiveRead(rows, stale || data.queryDraft.trim() !== filters.query.trim())
  const filtered = hasActiveFilters(filters)
  const newTaskProject = defaultNewTaskProject(projects.data)
  const moreMatches = React.useMemo(
    () => remote.extraSearchHits.filter((hit) => isFinishedOrArchived(hit.run)),
    [remote.extraSearchHits],
  )
  const load = workspaceLoad(data, staleError)
  const unexplained = !stale && moreMatches.length === 0 && (filtered || unreadProjects.length === 0)

  return {
    fixed: WORKSPACE_LIST,
    load,
    now,
    rows,
    unread: {
      scope: 'global',
      all: allUnread,
      shown: shownUnread,
      unreadable: unreadable ?? NO_PROJECTS,
      incomplete: remote.hostStatusEntries.some((host) => host.kind !== 'stale'),
      stale,
    },
    view,
    setView: data.setView,
    scope: {
      label: workspaceScope(useProjectCount(data), remote.savedHosts.length),
      pending: awaitingFirstAnswer(projects),
    },
    newTaskTo: newTaskProject === null ? null : scopeTo(newTaskProject ?? 'default', '/new'),
    viewCounts,
    count: {
      text: `${visible.length} of ${tasks.length}${truncated.length > 0 ? ' loaded' : ''}`,
      quiet: !filtered && truncated.length === 0,
    },
    search: { text: data.queryDraft, set: setQueryDraft },
    origin: {
      value: origin,
      set: (next) => data.setFilters((current) => withOrigin(current, next)),
      counts: originTotals,
      filters: taskFilters,
      known: originsKnown,
    },
    bulk,
    folds: useTaskListFolds('global', view, revealedBySearch(filters.query)),
    columns: {
      expanded: taskTableColumns.expandedColumns,
      toggle: taskTableColumns.toggleColumn,
      pending: taskTableColumns.isPending,
    },
    metrics,
    actions: useTaskRowActions(),
    references: {
      requests: React.useMemo(() => buildGlobalReferenceRequests(visible), [visible]),
      // Also during the automatic retry of a failed read: it can still answer.
      repoPending: !projects.isFetched,
    },
    empty: unexplained ? workspaceEmpty(view, filtered, remote.hostStatusEntries) : undefined,
    footer: filtered
      ? undefined
      : `Showing ${visible.length} ${visible.length === 1 ? 'task' : 'tasks'} across registered projects.`,
    facets: {
      open: data.filterDetailsOpen,
      toggle: (
        <FiltersToggleButton
          open={data.filterDetailsOpen}
          label={view === 'active' ? 'Filter' : 'Filters'}
          narrowing={data.narrowing + Number(view === 'active' && origin !== 'all')}
          onClick={() => data.setFilterDetailsOpen((open) => !open)}
        />
      ),
      bar: <WorkspaceFacets data={data} tasks={tasks} visible={visible} />,
    },
    sections,
    notices: (
      <>
        <WorkspaceUnreadNotice staleError={staleError} projectsError={projectsError} unread={unreadProjects} onRetry={() => retryWorkspace(data)} />
        <HostIndexStatusStrip
          entries={remote.hostStatusEntries}
          excludedBulkHosts={excludedHosts(rows, shownUnread)}
          searchUnanswered={remote.searchUnanswered}
          searchTruncated={remote.searchTruncated}
          searchError={remote.searchError}
          searchWarning={remote.searchWarning}
          error={remote.statusError}
          onRetry={remote.retryStatus}
        />
        <TruncatedNotice projects={truncated} perProjectLimit={data.index.data?.perProjectLimit} />
      </>
    ),
    afterList: (
      <>
        {load.state === 'ready' ? <HostSearchMoreMatches hits={moreMatches} now={now} /> : null}
        <OtherProjects registry={data.registry} />
      </>
    ),
  }
}

function excludedHosts(rows: readonly TaskRowModel[], unread: readonly TaskRowModel[]) {
  const names = [...rows, ...unread]
    .filter(row => !row.run.archived && hostIsOffline(row))
    .map(row => row.hostLabel ?? row.hostId ?? 'Remote host')
  return [...new Set(names)]
}

function retryWorkspace({ index, projects }: WorkspaceData) {
  void index.refetch()
  void projects.refetch()
}

/** `staleError`: the last read of a list that answered before failed, so the page shows an old list.
 *  `projectsError`: the projects never answered. The tasks still show, without project details. */
function useListErrors({ index, projects }: WorkspaceData): { staleError?: string | undefined; projectsError?: string | undefined } {
  const indexFailure = useFailedRead(workspaceQueryKeys.runsIndex, RUNS_INDEX_POLL)
  const projectsFailure = useFailedRead(workspaceQueryKeys.projects)
  if (index.data === undefined) return {}
  if (projects.data === undefined) return { staleError: indexFailure?.message, projectsError: projectsFailure?.message }
  return { staleError: (indexFailure ?? projectsFailure)?.message }
}

function workspaceLoad(data: WorkspaceData, staleError: string | undefined): FinishedLoad {
  const { error } = data.index
  if (error && staleError === undefined) {
    return {
      state: 'page-failed',
      title: 'Tasks across projects did not load',
      message: error.message,
      retry: () => retryWorkspace(data),
    }
  }
  return { state: data.index.data === undefined ? 'loading' : 'ready' }
}

/** Every finished task of the workspace, the ones in view, and their rows and sections. */
function useWorkspaceRows(
  { filters, groupBy, indexRuns, metrics, registry, remote, runners, view }: WorkspaceData,
  now: number,
) {
  const tasks = React.useMemo(
    () => toGlobalTasks(indexRuns, registry, remote.remoteInput).filter((task) => isFinishedOrArchived(task.run)),
    [indexRuns, registry, remote.remoteInput],
  )
  const visible = React.useMemo(() => filterGlobalTasks(tasks, filters, view), [tasks, filters, view])
  const today = startOfLocalDay(now)
  const toRow = React.useCallback(
    (task: GlobalTask) =>
      globalTaskToTaskModel({
        task,
        runners: runners.data,
        now: today,
        showTokens: metrics.tokens,
        showCost: metrics.cost,
      }),
    [runners.data, today, metrics.tokens, metrics.cost],
  )
  const listed = React.useMemo(() => visible.filter((task) => resultPlace(task.run) === (view === 'archived' ? 'archive' : 'read')), [visible, view])
  const rows = React.useMemo(() => listed.map(toRow), [listed, toRow])
  const allUnread = React.useMemo(
    () => unreadResults(tasks.filter((task) => resultPlace(task.run) === 'unread').map(toRow)),
    [tasks, toRow],
  )
  const shownUnread = React.useMemo(() => {
    const runs = new Set(visible.map((task) => task.run))
    return allUnread.filter((row) => runs.has(row.run as GlobalTask['run']))
  }, [allUnread, visible])
  const sections = React.useMemo<FinishedSource['sections']>(
    () =>
      view !== 'archived' || groupBy === 'none'
        ? undefined
        : {
            by: groupBy,
            items: groupGlobalTasks(listed, groupBy).map((group) => ({
              key: group.key,
              heading: <SectionHeading group={group} by={groupBy} />,
              rows: group.tasks.map(toRow),
            })),
          },
    [view, groupBy, listed, toRow],
  )
  return { tasks, visible, rows, allUnread, shownUnread, sections }
}

function useWorkspaceCounts(
  tasks: readonly GlobalTask[],
  visible: readonly GlobalTask[],
  filters: GlobalTaskFilters,
  view: ListView,
  taskFilters: readonly CockpitTaskFilterItem[],
) {
  const origin = filters.origin ?? 'all'
  const originTotals = React.useMemo(
    () =>
      originCounts(
        (origin === 'all' ? visible : tasksExcludingFacet(tasks, filters, view, 'origin')).map((task) => task.run),
        view,
        taskFilters,
      ),
    [origin, tasks, visible, filters, view, taskFilters],
  )
  const viewCounts = React.useMemo(() => {
    const runs = tasks.map((task) => task.run)
    return {
      active: originCounts(runs, 'active', taskFilters)[origin] ?? 0,
      archived: originCounts(runs, 'archived', taskFilters)[origin] ?? 0,
    }
  }, [tasks, origin, taskFilters])
  return { originTotals, viewCounts }
}

/** Distinct `(hostId, projectId)` pairs across the local registry, live host projects and
 *  cached remote rows, so identical ids on different hosts count separately and stale rows
 *  keep their project counted while a host is temporarily disconnected. */
function useProjectCount({ registry, remote: { savedHosts, remoteInput } }: WorkspaceData): number {
  return React.useMemo(() => {
    if (savedHosts.length === 0) return registry.length
    const keys = new Set<string>(registry.map((project) => `\u0000${project.id}`))
    for (const host of savedHosts) {
      for (const project of host.projects ?? []) keys.add(`${host.id}\u0000${project.id}`)
    }
    for (const run of remoteInput?.runs ?? []) keys.add(`${run.hostId}\u0000${run.projectId}`)
    return keys.size
  }, [registry, savedHosts, remoteInput])
}

function useTruncatedProjects({ index, registry, remote }: WorkspaceData): string[] {
  return React.useMemo(
    () => [...truncatedProjectNames(index.data?.truncated ?? [], registry), ...remote.remoteTruncated],
    [index.data?.truncated, registry, remote.remoteTruncated],
  )
}

function useUnreadProjects({ index, registry }: WorkspaceData): string[] {
  return React.useMemo(() => {
    const names = new Map(registry.map((project) => [project.id, project.name]))
    return (index.data?.unread ?? []).map((id) => names.get(id) ?? id)
  }, [index.data?.unread, registry])
}

/** How many projects (and hosts) the list spans, as one phrase, so the header's `·` separator
 *  stays the only dot in the title. */
function workspaceScope(projectCount: number, hostCount: number): React.ReactNode {
  if (projectCount <= 0 && hostCount <= 0) return null
  return (
    <span className="tabular-nums">
      {projectCount} {projectCount === 1 ? 'project' : 'projects'}
      {hostCount > 0 ? `, ${hostCount} ${hostCount === 1 ? 'host' : 'hosts'}` : ''}
    </span>
  )
}

/** What an empty workspace list honestly means, given how it got empty. */
function workspaceEmpty(
  view: ListView,
  filtered: boolean,
  hosts: readonly HostIndexStatusEntry[],
): FinishedEmpty {
  if (filtered) {
    return {
      kind: 'search-miss',
      title: 'No matching tasks',
      subtitle: 'No task in any project matches these filters.',
    }
  }
  const loading = hosts.some((host) => host.kind === 'loading')
  const offline = hosts.some((host) => host.kind === 'offline')
  if (loading || offline) return { kind: 'no-tasks', ...hostsEmptyText(loading, offline) }
  return view === 'archived'
    ? {
        kind: 'archive',
        title: 'Nothing archived yet',
        subtitle: 'Finished tasks you archive land here, from every project.',
      }
    : { kind: 'no-tasks', title: 'No read results.', subtitle: 'Completed tasks across projects appear here.' }
}

function hostsEmptyText(loading: boolean, offline: boolean): Pick<FinishedEmpty, 'title' | 'subtitle'> {
  if (!loading) {
    return {
      title: 'No tasks available yet',
      subtitle: 'No local tasks yet. Offline hosts are not connected and have no cached tasks.',
    }
  }
  return offline
    ? {
        title: 'No tasks available yet',
        subtitle: 'Connected hosts are loading and offline hosts have no cached tasks.',
      }
    : {
        title: 'Loading remote host tasks…',
        subtitle: 'No local tasks yet. Tasks from connected remote hosts are loading.',
      }
}

function WorkspaceFacets({
  data,
  tasks,
  visible,
}: {
  data: WorkspaceData
  tasks: readonly GlobalTask[]
  visible: readonly GlobalTask[]
}) {
  const { registry, remote } = data
  const projects = React.useMemo<readonly ProjectListEntry[]>(
    () => (remote.remoteProjectsFlat.length === 0 ? registry : [...registry, ...remote.remoteProjectsFlat]),
    [registry, remote.remoteProjectsFlat],
  )
  return (
    <FilterBar
      filters={data.filters}
      onToggle={data.toggle}
      onClearFacet={data.clearFacet}
      onClearAll={() => {
        data.setQueryDraft('')
        data.commit((state) => ({ ...state, filters: NO_FILTERS, groupBy: 'none' }))
      }}
      groupBy={data.view === 'archived' ? data.groupBy : 'none'}
      onGroupByChange={data.view === 'archived' ? data.setGroupBy : undefined}
      projects={projects}
      hosts={remote.hostFilterOptions}
      tasks={tasks}
      visible={visible}
      view={data.view}
    />
  )
}

/** A project's section links to that project's own Finished page; the others name their value. */
function SectionHeading({ group, by }: { group: TaskGroup; by: GroupBy }) {
  if (by !== 'project') return group.label
  const projectId = group.projectId ?? group.key
  if (group.hostId === undefined) {
    return (
      <Link
        to={scopeTo(projectId, '/finished')}
        data-slot="group-project-link"
        className="hover:text-foreground hover:underline"
      >
        {group.label}
      </Link>
    )
  }
  return (
    <>
      <a
        href={`${hostProjectHref(group.hostId, projectId)}finished`}
        data-slot="group-project-link"
        className="hover:text-foreground hover:underline"
      >
        {group.label}
      </a>
      <HostBadge label={group.hostLabel ?? group.hostId} hostId={group.hostId} className="normal-case tracking-normal" />
    </>
  )
}
