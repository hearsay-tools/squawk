import { compactDuration } from '@/lib/format'
import { useNow } from '@/lib/use-now'
import { toGlobalTasks } from '@/lib/global-tasks'
import { flightRows, projectFlights, type Flight } from '../working/flight-model'
import { useFlightData, useWorkspaceCount } from '../working/use-flight-data'
import { useServerNow } from '../working/use-server-now'
import type { Project } from './calm'

function deadline({ run }: Flight, now: number) {
  const at = run.waitingOn?.kind === 'timer' ? Date.parse(run.waitingOn.at) : NaN
  return at > now ? at : Infinity
}

type Countdown = { at: number; title: string }

function countdown({ at, title }: Countdown, now: number) {
  const seconds = Math.ceil((at - now) / 1000)
  if (!(seconds > 0)) return null
  const left = `in ${seconds < 60 ? `${seconds}s` : compactDuration(seconds)}`
  return <div>
    <dt>Next</dt>
    <dd className="flex min-w-0"><span className="truncate">{title}</span><span className="shrink-0">, {left}</span></dd>
  </div>
}

export function TimeLeft(props: Countdown) {
  const now = useNow(30_000)
  if (props.at <= now) return null
  return props.at - now <= 60_000 ? <Seconds {...props} /> : countdown(props, now)
}

function Seconds(props: Countdown) {
  return countdown(props, useNow(1000))
}

/** Mount only when the side column is visible. The same joins drive Tower and In flight. */
export function useFlight(projects: Project[], workspace: boolean) {
  const project = projects[0]
  const data = useFlightData(workspace ? { kind: 'workspace' } : { kind: 'project', projectId: project?.id ?? 'default' })
  const live = data.snapshot?.projects
  const all = workspace
    ? data.workspace(toGlobalTasks(projects.flatMap(p => p.runs.map(run => ({ ...run, projectId: p.id }))), []))
    : project ? projectFlights(project.id, project.runs, live?.find(item => item.projectId === project.id)) : []
  // TowerSide mounts only after the workspace list was read.
  useWorkspaceCount(workspace && data.hasMembership ? all.length : undefined)
  const now = useServerNow(data.snapshot?.generatedAt, data.activity.dataUpdatedAt, all)
  const rows = flightRows(all, now)
  const holding = rows.filter(row => row.group === 'Holding')
  const clock = useNow(30_000)
  const [first] = holding.sort((a, b) => deadline(a, clock) - deadline(b, clock)
    || Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt))
  const at = first ? deadline(first, clock) : Infinity
  // Tower qualifies duplicate titles by identity. The workspace join copied the summaries.
  const next = first && projects.find(p => p.id === first.projectId)?.runs.find(run => run.id === first.run.id)
  return { rows, now, dial: data.dial, offline: data.offline, running: rows.length - holding.length, holding: holding.length, next, at }
}
