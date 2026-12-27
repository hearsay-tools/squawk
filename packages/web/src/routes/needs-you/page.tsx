import { useLayoutEffect, useRef } from 'react'
import { Link, useParams } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { useProjects, useRuns, useRunsIndex, useWorkspaceConfig } from '@/api/queries'
import { StationTableLoading } from '../station-table-loading'
import { TablePage, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { decisionSince } from '@/lib/decision-drafts'
import { needsYouGroups } from '@/lib/needs-you-model'
import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { bucketOf, isOwnedWorker, queuePositions } from '@/lib/task-groups'
import { useNow } from '@/lib/use-now'
import { ClearSkiesEmptyState, ClearSkiesRadar, effectiveDotLimit, RUNNING_SLOTS, type RadarTask } from './clear-skies-radar'
import { DecisionList, type Decision } from './decision-list'
import { useSelection } from './use-selection'

type Project = { id: string; name: string; runs: readonly RunSummary[] }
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
  return <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm">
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
      projectId: id, projectName: name, group, row, failed: group.failed, since,
    }
  }))
}

export function NeedsYouPage({ projects, workspace = false, unread = [], dotLimit = RUNNING_SLOTS.length, refresh }: PageProps) {
  const items = projects.flatMap(decisions).sort((a, b) => Number(a.failed) - Number(b.failed))
  const complete = unread.length === 0
  const header = useStationPageHeading({
    station: 'needs-you',
    loadFailed: !complete,
    scope: workspace ? 'All projects' : undefined,
  })
  return (
    <TablePage
      route="needs-you"
      density={pageShellDensity(items.length)}
      header={header}
    >
      <div data-slot="needs-you-page" className="flex w-full max-w-[var(--measure)] flex-1 flex-col gap-3">
        {!complete ? <ReadErrorNotice refresh={refresh} unread={unread} /> : null}
        <DecisionQueue items={items} workspace={workspace} refresh={refresh}
          empty={complete ? <ClearSkies projects={projects} dotLimit={dotLimit} /> : null} />
      </div>
    </TablePage>
  )
}

function DecisionQueue({ items, workspace, refresh, empty }: {
  items: Decision[]; workspace: boolean; refresh: () => void; empty: React.ReactNode
}) {
  const selection = useSelection(items)
  const calm = !selection.decisions.length && !selection.stale
  const end = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (calm && selection.focus && !selection.open) end.current?.focus({ preventScroll: true })
  }, [calm, selection.focus, selection.open])
  return <>
    {calm && empty ? <div ref={end} tabIndex={-1} role="region" aria-label="No remaining decisions">{empty}</div> : null}
    <DecisionList selection={selection} workspace={workspace} refresh={refresh} />
  </>
}

const WORKING_TO = '../working'

/** Root tasks the Working group holds, split into those running now and the rest, which hold for something. */
function radarTasks(projects: readonly Project[], now: number): { running: RadarTask[]; holding: RadarTask[] } {
  const running: RadarTask[] = []
  const holding: RadarTask[] = []
  for (const project of projects) {
    const positions = queuePositions(project.runs)
    for (const run of project.runs) {
      if (isOwnedWorker(run) || run.archived || bucketOf(run, 'active') !== 'Working') continue
      if (run.status === 'running') {
        running.push({ projectId: project.id, run })
        continue
      }
      const stateWord = metaStateWord(deriveAttention(run), positions.get(run.id) ?? null, run, now)
      holding.push({ projectId: project.id, run, stateWord })
    }
  }
  return { running, holding }
}

function inFlightText(running: number, holding: number): string {
  const total = running + holding
  const notice = 'You get a notification when one needs you.'
  if (total === 0) return `No tasks in flight. ${notice}`
  return `${total} ${total === 1 ? 'task' : 'tasks'} in flight: ${running} running, ${holding} holding. ${notice}`
}

function ClearSkies({ projects, dotLimit }: { projects: readonly Project[]; dotLimit: number }) {
  const { running, holding } = radarTasks(projects, useNow(30_000))
  return <ClearSkiesEmptyState radar={<ClearSkiesRadar running={running} holding={holding} limit={dotLimit} workingTo={WORKING_TO} />} title="Tasks in flight"
    description={inFlightText(running.length, holding.length)}
    actions={<Button asChild variant="outline"><Link to={WORKING_TO} relative="path">See what's in flight</Link></Button>} />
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
