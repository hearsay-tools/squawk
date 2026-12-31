import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useHealth, useProjects, useRuns } from '@/api/queries'
import { useCockpitTaskFilters } from '@/lib/capabilities'
import { useActiveProjectId } from '@/lib/project-router'
import { matchesOrigin, originCounts } from '@/lib/task-origin'
import { filterRuns } from '@/lib/tasks-table'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { useIsDesktop } from '@/lib/use-desktop'
import { ActivityLoading } from '@/routes/activity/activity-loading'
import { TaskControlStrip, answeredOnce, tasksSearchPlaceholder, useOriginOrOwn } from '@/routes/task-list-parts'
import { useTasksQuery, useUrlQuery } from '@/routes/tasks-overview-url-state'
import { needsYouFlights, projectFlights } from './flight-model'
import { flightGroup } from './flight-group'
import { FlightPage } from './flight-page'
import { useFlightData } from './use-flight-data'

function projectRead(data: ReturnType<typeof useFlightData>, projectId: string, name: string) {
  const project = data.snapshot?.projects[0]
  if (data.snapshot && (!project?.loaded || project.unavailable)) return { unread: [name], unreadIds: [projectId] }
  return { unread: [], unreadIds: [] }
}

export function ProjectWorkingRoute() {
  const scopeId = queryScope()
  const activeId = useActiveProjectId()
  const data = useFlightData({ kind: 'project', projectId: scopeId })
  const runs = useRuns()
  const health = useHealth()
  const projects = useProjects({ retryOnMount: false })
  const rawFilters = useCockpitTaskFilters()
  const taskFilters = rawFilters ?? []
  const originsKnown = rawFilters !== undefined || answeredOnce(health)
  const url = useSearchParamsWriter()
  const { origin: urlOrigin, setOrigin: writeOrigin, urlQuery, writeQuery } = useTasksQuery(url)
  const [origin, setOrigin] = useOriginOrOwn(urlOrigin, writeOrigin, taskFilters, originsKnown)
  const [query, setQuery] = useUrlQuery(urlQuery, writeQuery)
  const desktop = useIsDesktop()
  if (data.availability === 'unknown' && !health.isError) return <ActivityLoading />

  const project = data.snapshot?.projects[0]
  const projectId = activeId ?? project?.projectId ?? scopeId
  const name = projects.data?.projects.find(item => item.id === projectId)?.name ?? project?.name ?? projectId
  const all = projectFlights(projectId, runs.data ?? [], project)
  const roots = all.map(row => row.run)
  const matches = new Set(filterRuns(roots, query))
  const visible = all.filter(row => matches.has(row.run) && matchesOrigin(row.run, origin))
  const needsYou = needsYouFlights(filterRuns(runs.data ?? [], query).filter(run => matchesOrigin(run, origin)).map(run => ({ projectId, run })), data.snapshot?.projects)
  const group = flightGroup(...url)
  const retry = () => {
    void runs.refetch()
    if (data.availability === 'available') void data.activity.refetch()
  }
  return (
    <FlightPage group={group} projectId={projectId} name={name} newTaskProject={projectId} data={data} all={all} visible={visible} needsYou={needsYou} {...projectRead(data, projectId, name)}
      pending={runs.isPending} failed={runs.isError} retry={retry} filtered={query.trim() !== '' || origin !== 'all'} clear={() => { group.show([]); setQuery(''); setOrigin('all') }}>
      <TaskControlStrip query={query} onQueryChange={setQuery} searchPlaceholder={tasksSearchPlaceholder(desktop)} searchLabel="Search working tasks"
        origin={origin} originCounts={originCounts(roots, 'active', taskFilters)} taskFilters={taskFilters} originsKnown={originsKnown} onOriginChange={setOrigin} />
    </FlightPage>
  )
}
