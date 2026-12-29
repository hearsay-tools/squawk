import { useLayoutEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { useProjects, useRuns, useRunsIndex, useWorkspaceConfig } from '@/api/queries'
import { StationTableLoading } from '../station-table-loading'
import { TablePage, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { decisionSince } from '@/lib/decision-drafts'
import { needsYouGroups } from '@/lib/needs-you-model'
import { effectiveDotLimit, RUNNING_SLOTS } from './tower-scope'
import { duplicateTitles, TowerDuplicates } from './tower-titles'
import { useFlight } from './flight'
import { TowerSide } from './tower-side'
import { BackToTask, type Project } from './calm'
import { DecisionList, type Decision } from './decision-list'
import { useSelection } from './use-selection'

interface PageProps {
  projects: Project[]
  workspace?: boolean
  unread?: string[]
  dotLimit?: number
  refresh: () => void
}

export function ProjectNeedsYouRoute() {
  const { projectId } = useParams()
  const runs = useRuns()
  const registry = useProjects()
  const config = useWorkspaceConfig()
  const refresh = () => { void runs.refetch(); void registry.refetch(); void config.refetch() }
  if (runs.isError || registry.isError || config.isError) return <ReadError refresh={refresh} />
  if (!projectId || !runs.data || !registry.data || !config.data) return <StationTableLoading route="needs-you" />
  const project = registry.data.projects.find(item => item.id === projectId)
  const dotLimit = effectiveDotLimit(config.data.resources.maxParallel, project?.maxParallel)
  return <NeedsYouPage key={projectId} projects={[{ id: projectId, name: project?.name ?? '', runs: runs.data }]} dotLimit={dotLimit} refresh={refresh} />
}

function ReadErrorNotice({ refresh, unread }: { refresh: () => void; unread?: string[] }) {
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
      key: JSON.stringify([id, group.run.id, row.id, row.card ? null : since]),
      projectId: id, projectName: name, group, row, since,
    }
  }))
}

export function NeedsYouPage({ projects, workspace = false, unread = [], dotLimit = RUNNING_SLOTS.length, refresh }: PageProps) {
  const items = projects.flatMap(decisions)
  const complete = unread.length === 0
  const header = useStationPageHeading({
    station: 'needs-you',
    loadFailed: !complete,
    scope: workspace ? 'All projects' : undefined,
  })
  return (
    <div className="tower-page"><TablePage
      route="needs-you"
      density={pageShellDensity(items.length)}
      header={header}
    >
      <div data-slot="needs-you-page" className="flex w-full flex-1 flex-col gap-3">
        {!complete ? <ReadErrorNotice refresh={refresh} unread={unread} /> : null}
        <TowerDuplicates.Provider value={duplicateTitles(projects)}>
          <DecisionQueue items={items} workspace={workspace} refresh={refresh}
            projects={projects} dotLimit={dotLimit} complete={complete} />
        </TowerDuplicates.Provider>
      </div>
    </TablePage></div>
  )
}

function DecisionQueue({ items, workspace, refresh, projects, dotLimit, complete }: {
  items: Decision[]; workspace: boolean; refresh: () => void; projects: Project[]; dotLimit: number; complete: boolean
}) {
  const selection = useSelection(items, 'tower')
  const flight = useFlight(projects)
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
    {complete ? <TowerSide projects={projects} workspace={workspace} flight={flight} dotLimit={dotLimit}
      calm={calm ? <BackToTask projects={projects} answered={answered} /> : null} /> : null}
  </div>
}

export function WorkspaceNeedsYouRoute() {
  const registry = useProjects()
  const index = useRunsIndex()
  const config = useWorkspaceConfig()
  const refresh = () => { void index.refetch(); void registry.refetch(); void config.refetch() }
  if (index.isError || registry.isError || config.isError) return <ReadError refresh={refresh} />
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
  const dotLimit = effectiveDotLimit(config.data.resources.maxParallel)
  return <NeedsYouPage workspace projects={projects} unread={unread} dotLimit={dotLimit} refresh={refresh} />
}
