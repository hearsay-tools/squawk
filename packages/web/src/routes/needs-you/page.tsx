import { useLayoutEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import type { RunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'
import { useProjects, useRuns, useRunsIndex, useWorkspaceConfig } from '@/api/queries'
import { isProjectListUnavailable } from '@/api/queries-workspace'
import { StationTableLoading } from '../station-table-loading'
import { TablePage, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { decisionKey, decisionSince } from '@/lib/decision-drafts'
import { needsYouGroups } from '@/lib/needs-you-model'
import { RefusedNotes } from '@/lib/refused-notes'
import { indexRuns } from '@/lib/station-data'
import { usePageWidth } from '@/lib/use-page-width'
import { duplicateTitles, TowerDuplicates } from './tower-titles'
import { TowerSide } from './tower-side'
import { BackToTask, type Project } from './calm'
import { DecisionList, type Decision } from './decision-list'
import { useSelection } from './use-selection'

interface PageProps {
  projects: Project[]
  workspace?: boolean
  unread?: string[]
  /** The shell's banner says so and offers Retry. Without the list, Tower does not say that it is clear. */
  projectListUnavailable?: boolean
  refresh: () => void
}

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

function ReadErrorNotice({ refresh, unread }: { refresh: () => void; unread?: string[] }) {
  // Every project was read: the page is incomplete for a reason that the shell shows.
  if (unread?.length === 0) return null
  return <div role="alert" className="flex max-w-[var(--measure)] flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm">
    <span>{unread ? `Could not read ${unread.length} ${unread.length === 1 ? 'project' : 'projects'}: ${unread.join(', ')}` : 'Could not load decisions.'}</span>
    <Button variant="outline" onClick={refresh}>Retry</Button>
  </div>
}

function ReadError({ refresh, unread }: { refresh: () => void; unread?: string[] }) {
  return <TablePage route="needs-you" density="sparse" header={useStationPageHeading({ station: 'needs-you', loadFailed: true })}>
    <ReadErrorNotice refresh={refresh} {...(unread === undefined ? {} : { unread })} />
  </TablePage>
}

function decisions({ id, name, runs }: Project): Decision[] {
  return needsYouGroups(runs).flatMap(group => group.rows.map(row => {
    const since = decisionSince(group.run, row)
    return {
      key: JSON.stringify([id, group.run.id, row.id, decisionKey(group.run, row)]),
      projectId: id, projectName: name, group, row, since,
    }
  }))
}

export function NeedsYouPage({ projects, workspace = false, unread = [], projectListUnavailable = false, refresh }: PageProps) {
  const page = usePageWidth()
  const items = projects.flatMap(decisions)
  const complete = unread.length === 0 && !projectListUnavailable
  const header = useStationPageHeading({
    station: 'needs-you',
    loadFailed: !complete,
    scope: workspace ? 'All projects' : undefined,
  })
  return (
    <div ref={page.ref} className="tower-page"><TablePage
      route="needs-you"
      density={pageShellDensity(items.length)}
      header={header}
    >
      <div data-slot="needs-you-page" className="flex w-full flex-1 flex-col gap-3">
        {!complete ? <ReadErrorNotice refresh={refresh} unread={unread} /> : null}
        <RefusedNotes />
        <TowerDuplicates.Provider value={duplicateTitles(projects)}>
          <DecisionQueue items={items} workspace={workspace} refresh={refresh}
            projects={projects} wide={page.width >= 1100} complete={complete} />
        </TowerDuplicates.Provider>
      </div>
    </TablePage></div>
  )
}

function DecisionQueue({ items, workspace, refresh, projects, wide, complete }: {
  items: Decision[]; workspace: boolean; refresh: () => void; projects: Project[]; wide: boolean; complete: boolean
}) {
  const selection = useSelection(items, 'tower')
  const [answered, setAnswered] = useState<{ projectId: string; runId: string }>()
  function resolve(key: string, recurring?: boolean) {
    const item = items.find(row => row.key === key)
    if (item) setAnswered({ projectId: item.projectId, runId: item.group.run.id })
    selection.resolve(key, recurring)
  }
  const calm = complete && !selection.visible.length && !selection.stale
  const end = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (calm && selection.focus && !selection.open) end.current?.focus({ preventScroll: true })
  }, [calm, selection.focus, selection.open])
  return <div className="tower-columns" data-calm={calm}
    {...(calm ? { ref: end, tabIndex: -1, role: 'region', 'aria-label': 'No remaining decisions' } : {})}>
    {!calm ? <div className="flex min-w-0 flex-col gap-3">
      <DecisionList selection={{ ...selection, resolve }} workspace={workspace} refresh={refresh} />
    </div> : null}
    {complete && (calm || wide) ? <TowerSide projects={projects} workspace={workspace}
      calm={calm ? <BackToTask projects={projects} answered={answered} /> : null} /> : null}
  </div>
}

export function WorkspaceNeedsYouRoute() {
  const registry = useProjects()
  const index = useRunsIndex()
  const config = useWorkspaceConfig()
  const refresh = () => { void index.refetch(); void registry.refetch(); void config.refetch() }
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
  return <NeedsYouPage workspace projects={projects} unread={unread} refresh={refresh} />
}
