import { useLayoutEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import type { RunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'
import { useProjects, useRuns, useRunsIndex, useWorkspaceConfig } from '@/api/queries'
import { isProjectListUnavailable } from '@/api/queries-workspace'
import { StationTableLoading } from '../station-table-loading'
import { TablePage, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { DecisionSkeleton } from '@/components/decision-skeleton'
import { Button } from '@/components/ui/button'
import { needsYouGroups } from '@/lib/needs-you-model'
import { RefusedNotes } from '@/lib/refused-notes'
import { indexRuns } from '@/lib/station-data'
import { usePageWidth } from '@/lib/use-page-width'
import { hostPending, type TowerHost } from '@/lib/tower-hosts'
import { useTowerHosts, type TowerHosts } from '@/lib/use-tower-hosts'
import { TowerSide } from './tower-side'
import { BackToTask, type Project } from './calm'
import { DecisionList } from './decision-list'
import { towerList, type Decision } from './tower-decisions'
import { hasHostNotes, TowerHostNotes } from './tower-host-parts'
import { useSelection } from './use-selection'

interface PageProps {
  projects: Project[]
  workspace?: boolean
  unread?: string[]
  /** The shell's banner says so and offers Retry. Without the list, Tower does not say that it is clear. */
  projectListUnavailable?: boolean
  /** All projects: the saved hosts, whose decisions are in the same list. */
  tower?: Omit<TowerHosts, 'refresh'>
  refresh: () => void
}

const NO_HOSTS: Omit<TowerHosts, 'refresh'> = { hosts: [], pending: false, failed: false }

type Read<T> = Pick<ReturnType<typeof useRuns>, 'isFetching' | 'isFetchedAfterMount' | 'dataUpdatedAt'> & { data: T | undefined }

/**
 * The tasks of Tower. The bar counts decisions from the workspace index, which is live for every
 * project, so while the project's own list is on its way the page shows the index: a decision that
 * the bar counts is then on the page too. A saved list keeps its other tasks, such as workers.
 */
function towerRuns(projectId: string, list: Read<RunSummary[]>, index: Pick<Read<RunsIndexResponse>, 'data' | 'dataUpdatedAt'>): RunSummary[] | undefined {
  // After its first read of this visit the list is live itself, and the index may trail it.
  if (list.data && (list.isFetchedAfterMount || !list.isFetching || index.dataUpdatedAt <= list.dataUpdatedAt)) return list.data
  const live = index.data && indexRuns(index.data, projectId)
  if (!live) return list.data
  // Without decisions there is nothing to show early, and only the list may say that Tower is clear.
  if (!list.data) return needsYouGroups(live).length > 0 ? live : undefined
  const ids = new Set(live.map(run => run.id))
  return [...live, ...list.data.filter(run => !ids.has(run.id))]
}

export function ProjectNeedsYouRoute() {
  const { projectId } = useParams()
  const runs = useRuns()
  const index = useRunsIndex()
  const registry = useProjects()
  const config = useWorkspaceConfig()
  const projectListUnavailable = isProjectListUnavailable(registry)
  const refresh = () => {
    void runs.refetch()
    if (!projectListUnavailable) void registry.refetch()
    void config.refetch()
  }
  if (runs.isError || config.isError) return <ReadError refresh={refresh} />
  const known = projectId ? towerRuns(projectId, runs, index) : undefined
  if (!projectId || !known || (!registry.data && !projectListUnavailable) || (!config.data && needsYouGroups(known).length === 0)) return <StationTableLoading route="needs-you" />
  const project = registry.data?.projects.find(item => item.id === projectId)
  return <NeedsYouPage key={projectId} projects={[{ id: projectId, name: project?.name ?? '', runs: known }]}
    projectListUnavailable={projectListUnavailable} refresh={refresh} />
}

function ReadErrorNotice({ refresh, unread, what = 'decisions' }: { refresh: () => void; unread?: string[]; what?: string }) {
  // Every project was read: the page is incomplete for a reason that the shell shows.
  if (unread?.length === 0) return null
  return <div role="alert" className="flex max-w-[var(--measure)] flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm">
    <span>{unread ? `Could not read ${unread.length} ${unread.length === 1 ? 'project' : 'projects'}: ${unread.join(', ')}` : `Could not load ${what}.`}</span>
    <Button variant="outline" onClick={refresh}>Retry</Button>
  </div>
}

function ReadError({ refresh, unread }: { refresh: () => void; unread?: string[] }) {
  return <TablePage route="needs-you" density="sparse" header={useStationPageHeading({ station: 'needs-you', loadFailed: true })}>
    <ReadErrorNotice refresh={refresh} {...(unread === undefined ? {} : { unread })} />
  </TablePage>
}

export function NeedsYouPage({ projects, workspace = false, unread = [], projectListUnavailable = false, tower = NO_HOSTS, refresh }: PageProps) {
  const page = usePageWidth()
  const { hosts } = tower
  const items = towerList(projects, hosts)
  const complete = unread.length === 0 && !projectListUnavailable
  const rowsComing = tower.pending || hosts.some(({ phase }) => phase === 'loading')
  const header = useStationPageHeading({
    station: 'needs-you',
    loadFailed: !complete || tower.failed,
    scope: workspace ? 'All projects' : undefined,
  })
  return (
    <div ref={page.ref} className="tower-page"><TablePage
      route="needs-you"
      density={pageShellDensity(items.length)}
      header={hasHostNotes(hosts) ? { ...header, subtitle: <>{header.subtitle} <TowerHostNotes hosts={hosts} decisions={items} /></> } : header}
    >
      <div data-slot="needs-you-page" className="flex w-full flex-1 flex-col gap-3">
        {!complete ? <ReadErrorNotice refresh={refresh} unread={unread} /> : null}
        {tower.failed ? <ReadErrorNotice refresh={refresh} what="the decisions of other hosts" /> : null}
        <RefusedNotes />
        <DecisionQueue items={items} workspace={workspace} refresh={refresh}
          projects={projects} hosts={hosts} wide={page.width >= 1100} complete={complete} clear={complete && !tower.failed && !tower.pending && !hosts.some(hostPending)}
          rowsComing={rowsComing} />
      </div>
    </TablePage></div>
  )
}

function DecisionQueue({ items, workspace, refresh, projects, hosts, wide, complete, clear, rowsComing }: {
  items: Decision[]; workspace: boolean; refresh: () => void; projects: Project[]; hosts: readonly TowerHost[]; wide: boolean
  /** Every project of this server was read. */
  complete: boolean
  /** An empty list means that nothing waits: every connected host answered too. */
  clear: boolean
  /** The rows of a host are on their way. */
  rowsComing: boolean
}) {
  const selection = useSelection(items, 'tower', items, !rowsComing)
  const [answered, setAnswered] = useState<{ projectId: string; runId: string }>()
  function resolve(key: string, recurring?: boolean) {
    const item = items.find(row => row.key === key)
    // The task of another host is never the last one opened here, also when the ids are the same.
    if (item) setAnswered(item.host ? undefined : { projectId: item.projectId, runId: item.group.run.id })
    selection.resolve(key, recurring)
  }
  const calm = clear && !selection.visible.length && !selection.stale
  const end = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (calm && selection.focus && !selection.open) end.current?.focus({ preventScroll: true })
  }, [calm, selection.focus, selection.open])
  return <div className="tower-columns" data-calm={calm}
    {...(calm ? { ref: end, tabIndex: -1, role: 'region', 'aria-label': 'No remaining decisions' } : {})}>
    {!calm ? <div className="flex min-w-0 flex-col gap-3" onInputCapture={selection.hold} onKeyDownCapture={selection.hold} onPointerDownCapture={selection.hold}>
      <DecisionList selection={{ ...selection, resolve }} workspace={workspace} hosts={hosts} refresh={refresh} />
      {rowsComing && !selection.visible.length ? <div className="rounded-xl border border-border bg-card p-4 md:p-5"><DecisionSkeleton label="Loading decisions…" /></div> : null}
    </div> : null}
    {complete && (calm || wide) ? <TowerSide projects={projects} workspace={workspace} otherHosts={hosts.some(({ state }) => state === 'connected')}
      calm={calm ? <BackToTask projects={projects} answered={answered} /> : null} /> : null}
  </div>
}

export function WorkspaceNeedsYouRoute() {
  const registry = useProjects()
  const index = useRunsIndex()
  const config = useWorkspaceConfig()
  const tower = useTowerHosts()
  const refresh = () => { void index.refetch(); void registry.refetch(); void config.refetch(); tower.refresh() }
  if (index.isError || (registry.isError && !registry.data) || config.isError) return <ReadError refresh={refresh} />
  if (!index.data || !registry.data || !config.data) return <StationTableLoading route="needs-you" />
  const names = new Map(registry.data.projects.map(project => [project.id, project.name]))
  const byProject = new Map<string, RunSummary[]>()
  for (const run of index.data.runs) {
    const existing = byProject.get(run.projectId)
    if (existing) existing.push(run)
    else byProject.set(run.projectId, [run])
    if (!names.has(run.projectId)) names.set(run.projectId, run.projectId)
  }
  const projects = Array.from(names, ([id, name]) => ({ id, name, runs: byProject.get(id) ?? [] }))
  const unread = (index.data.unread ?? []).map(id => names.get(id) ?? id)
  return <NeedsYouPage workspace projects={projects} unread={unread} tower={tower} refresh={refresh} />
}
