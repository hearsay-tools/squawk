import { NO_FILTERS, filterGlobalTasks, hasActiveFilters, tasksExcludingFacet, toGlobalTasks, withOrigin } from '@/lib/global-tasks'
import { originCounts } from '@/lib/task-origin'
import { useNow } from '@/lib/use-now'
import { isWorkingRoot } from '@/lib/working-run'
import { ActivityLoading } from '@/routes/activity/activity-loading'
import { FilterBar, FiltersToggleButton } from '@/routes/global-tasks-filter-bar'
import { HostIndexStatusStrip, HostSearchMoreMatches, defaultNewTaskProject } from '@/routes/global-tasks-states'
import { TaskControlStrip } from '@/routes/task-list-parts'
import { useWorkspaceTasksBootstrap } from '@/routes/workspace-tasks-bootstrap'
import { flightGroup } from './flight-group'
import { flightHosts } from './flight-hosts'
import { workspaceFlights } from './flight-model'
import { FlightPage } from './flight-page'
import { useFlightData } from './use-flight-data'

type Workspace = ReturnType<typeof useWorkspaceTasksBootstrap>
type Data = ReturnType<typeof useFlightData>

function unreadNames({ registry, index }: Workspace, { snapshot }: Data) {
  const names = new Map(registry.map(project => [project.id, project.name]))
  const unread = new Set(index.data?.unread)
  for (const project of snapshot?.projects ?? []) {
    if (!project.loaded || project.unavailable) unread.add(project.projectId)
    names.set(project.projectId, project.name)
  }
  return Array.from(unread, id => names.get(id) ?? id)
}

function workspaceRows({ filters, indexRuns, registry, taskFilters }: Workspace, data: Data) {
  const indexed = toGlobalTasks(indexRuns, registry, data.hosts)
  const tasks = indexed.filter(task => !task.hostStale)
  const lastKnown = workspaceFlights(filterGlobalTasks(indexed.filter(task => task.hostStale), filters, 'active'))
  const all = data.workspace(tasks)
  const roots = all.map(row => row.global)
  const filtered = filterGlobalTasks(roots, filters, 'active')
  const matches = new Set(filtered)
  const visible = all.filter(row => matches.has(row.global))
  const facet = tasksExcludingFacet(roots, filters, 'active', 'origin')
  const totals = originCounts(facet.map(task => task.run), 'active', taskFilters)
  const needsYou = data.waiting(filterGlobalTasks(tasks, filters, 'active'))
  return { all, visible, lastKnown, needsYou, roots, filtered, totals }
}

export function WorkspaceWorkingRoute() {
  const workspace = useWorkspaceTasksBootstrap()
  const { health, index, projects, registry, remote, filters, taskFilters, originsKnown, commit, setFilters,
    toggle, clearFacet, narrowing, filterDetailsOpen, setFilterDetailsOpen, queryDraft, setQueryDraft } = workspace
  const hosts = flightHosts(remote.hostsIndex.data, remote.savedHosts)
  const data = useFlightData({ kind: 'workspace' }, hosts)
  const now = useNow(30_000)
  if (data.availability === 'unknown' && !health.isError) return <ActivityLoading route="global-working" />

  const rows = workspaceRows(workspace, data)
  const group = flightGroup(workspace.searchParams, workspace.writeSearchParams)
  const clear = () => {
    group.show([])
    setQueryDraft('')
    commit(state => ({ ...state, filters: NO_FILTERS, groupBy: 'none' }))
  }
  const retry = () => {
    void index.refetch()
    void projects.refetch()
    if (data.availability === 'available') void data.activity.refetch()
  }
  const current = new Set(hosts?.hosts.filter(host => !host.stale).map(host => host.id))
  const extra = remote.extraSearchHits.filter(hit => current.has(hit.run.hostId) && isWorkingRoot(hit.run))
  const origin = filters.origin ?? 'all'
  return (
    <FlightPage group={group} projectId={null} name={workspace.scopeName} newTaskProject={defaultNewTaskProject(projects.data)} data={data}
      unreadIds={index.data?.unread} truncated={index.data?.truncated} all={rows.all} visible={rows.visible} lastKnown={rows.lastKnown} needsYou={rows.needsYou} unread={unreadNames(workspace, data)} pending={index.isPending} failed={index.isError} retry={retry}
      filtered={hasActiveFilters(filters)} clear={clear} details={filterDetailsOpen}
      otherResults={extra.length > 0 || remote.hostStatusEntries.length > 0 || Boolean(remote.statusError)}
      extra={<HostSearchMoreMatches hits={extra} now={now} />}>
      <TaskControlStrip query={queryDraft} onQueryChange={setQueryDraft}
        searchPlaceholder={workspace.desktop ? 'Search working tasks across projects…' : 'Search tasks…'} searchLabel="Search working tasks across projects"
        origin={origin} originCounts={rows.totals} taskFilters={taskFilters} originsKnown={originsKnown}
        onOriginChange={next => setFilters(current => withOrigin(current, next))}
        extraControls={<FiltersToggleButton open={filterDetailsOpen} narrowing={narrowing} onClick={() => setFilterDetailsOpen(open => !open)} />}
        mobileOriginOpen={filterDetailsOpen || origin !== 'all'} />
      <FilterBar filters={filters} onToggle={toggle} onClearFacet={clearFacet} onClearAll={clear} groupBy="none"
        projects={[...registry, ...remote.remoteProjectsFlat]} hosts={remote.hostFilterOptions} tasks={rows.roots} visible={rows.filtered} view="active" />
      <HostIndexStatusStrip entries={remote.hostStatusEntries} searchUnanswered={remote.searchUnanswered} searchTruncated={remote.searchTruncated}
        searchError={remote.searchError} searchWarning={remote.searchWarning} error={remote.statusError} onRetry={remote.retryStatus} />
    </FlightPage>
  )
}
