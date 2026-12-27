import { useEffect, useLayoutEffect, useRef } from 'react'
import { Link, useParams } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { useProjects, useRuns, useRunsIndex, useWorkspaceConfig } from '@/api/queries'
import { Count } from '@/components/data-primitives'
import { StationTableLoading } from '../station-table-loading'
import { TablePage, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { PillTab } from '@/components/pill-tab'
import { Button } from '@/components/ui/button'
import { needsYouGroups } from '@/lib/needs-you-model'
import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { bucketOf, isOwnedWorker, queuePositions } from '@/lib/task-groups'
import { useNow } from '@/lib/use-now'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { ClearSkiesEmptyState, ClearSkiesRadar, effectiveDotLimit, RUNNING_SLOTS, type RadarTask } from './clear-skies-radar'
import { DecisionList, kindLabel, type Decision } from './decision-list'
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
    <span>{unread ? `Could not read ${unread.length} projects: ${unread.join(', ')}` : 'Could not load decisions.'}</span>
    <Button variant="outline" onClick={refresh}>Retry</Button>
  </div>
}

function ReadError({ refresh, unread }: { refresh: () => void; unread?: string[] }) {
  return <TablePage route="needs-you" density="sparse" header={useStationPageHeading({ station: 'needs-you', loadFailed: true })}>
    <ReadErrorNotice refresh={refresh} {...(unread === undefined ? {} : { unread })} />
  </TablePage>
}

function decisions({ id, name, runs }: Project): Decision[] {
  return needsYouGroups(runs).flatMap(group => group.rows.map(row => ({
    key: JSON.stringify([id, group.run.id, row.id, row.card ? null : group.since]), projectId: id, projectName: name, group, row, failed: group.failed,
  })))
}

function matches(item: Decision, kind: string | null) {
  if (kind === null) return true
  return kind === 'required' ? item.row.required : item.row.kind === kind
}

export function NeedsYouPage({ projects, workspace = false, unread = [], dotLimit = RUNNING_SLOTS.length, refresh }: PageProps) {
  const [params, write] = useSearchParamsWriter()
  const items = projects.flatMap(decisions).sort((a, b) => Number(a.failed) - Number(b.failed))
  const requested = params.get('kind')
  const kind = requested && items.some(item => matches(item, requested)) ? requested : null
  const complete = unread.length === 0
  useEffect(() => {
    if (complete && requested !== kind) write(next => { next.delete('kind'); return next })
  }, [complete, requested, kind, write])
  const filters = [null, 'required', ...new Set(items.map(item => item.row.kind))]
  const taskCount = new Set(items.map(item => JSON.stringify([item.projectId, item.group.run.id]))).size
  const summary = items.length > 0
    ? `${items.length} ${items.length === 1 ? 'card' : 'cards'} · ${taskCount} ${taskCount === 1 ? 'task' : 'tasks'}`
    : undefined
  const header = useStationPageHeading({
    station: 'needs-you',
    loadFailed: !complete,
    scope: workspace ? 'All projects' : undefined,
    status: summary ? (
      <span data-slot="needs-you-summary" className="pt-1.5 text-xs font-medium text-muted-foreground tabular-nums">
        {summary}
      </span>
    ) : undefined,
  })
  return (
    <TablePage
      route="needs-you"
      density={pageShellDensity(items.length)}
      header={header}
    >
      <div data-slot="needs-you-page" className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4">
        {!complete ? <ReadErrorNotice refresh={refresh} unread={unread} /> : null}
        {items.length > 0 ? (
          <div
            role="group"
            aria-label="Filter decisions"
            className="flex flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden md:flex-wrap md:overflow-x-visible md:py-0"
          >
            {filters.map(filter => (
              <PillTab key={filter ?? ''} active={kind === filter} aria-pressed={kind === filter} onClick={() => write(next => {
                if (filter === null) next.delete('kind')
                else next.set('kind', filter)
                return next
              })}>
                {filter === null ? 'All' : kindLabel(filter)}
                <Count value={items.filter(item => matches(item, filter)).length} />
              </PillTab>
            ))}
          </div>
        ) : null}
        <DecisionQueue key={kind ?? ''} items={items.filter(item => matches(item, kind))} workspace={workspace} refresh={refresh}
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
    {calm ? <div ref={end} tabIndex={-1} role="region" aria-label="No remaining decisions">{empty}</div> : null}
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
  return <ClearSkiesEmptyState radar={<ClearSkiesRadar running={running} holding={holding} limit={dotLimit} workingTo={WORKING_TO} />} title="Clear skies"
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
