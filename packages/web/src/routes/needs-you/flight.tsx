import type { ReactNode } from 'react'
import { useHostsRunsIndex } from '@/api/hosts'
import type { TowerHost } from '@/lib/tower-hosts'
import { flightHosts } from '../working/flight-hosts'
import { compactDuration } from '@/lib/format'
import { toGlobalTasks } from '@/lib/global-tasks'
import { flightRow, flightRows, needsYouFlights, projectFlights, type Flight } from '../working/flight-model'
import { useFlightData, useWorkspaceCount } from '../working/use-flight-data'
import { useServerNow } from '../working/use-server-now'
import type { Project } from './calm'

function deadline({ run, offset = 0 }: Flight, now: number) {
  const at = run.waitingOn?.kind === 'timer' ? Date.parse(run.waitingOn.at) - offset : NaN
  return at > now ? at : Infinity
}

function countdownTick(flights: readonly Flight[], now: number) {
  let at = Infinity
  for (const flight of flights) {
    if (flight.run.status !== 'running') at = Math.min(at, deadline(flight, now))
  }
  if (!Number.isFinite(at)) return Infinity
  // Seconds round up before compactDuration drops the partial minute.
  const remaining = at - now
  const seconds = Math.ceil(remaining / 1000)
  const nextSecond = seconds < 60 ? seconds - 1 : Math.floor(seconds / 60) * 60 - 1
  return remaining - nextSecond * 1000
}

export function TimeLeft({ at, title, now }: { at: number; title: ReactNode; now: number }) {
  const seconds = Math.ceil((at - now) / 1000)
  if (!(seconds > 0)) return null
  const left = `in ${seconds < 60 ? `${seconds}s` : compactDuration(seconds)}`
  return <div>
    <dt>Next</dt>
    <dd className="flex min-w-0"><span className="truncate">{title}</span><span className="shrink-0">, {left}</span></dd>
  </div>
}

/** Mount only when the side column is visible. The same joins drive Tower and In flight. */
export function useFlight(projects: Project[], workspace: boolean, hosts: readonly TowerHost[]) {
  const project = projects[0]
  const index = useHostsRunsIndex(hosts.length > 0)
  const remote = flightHosts(index.data, hosts)
  const data = useFlightData(workspace ? { kind: 'workspace' } : { kind: 'project', projectId: project?.id ?? 'default' }, remote)
  const live = data.snapshot?.projects
  const tasks = workspace ? toGlobalTasks(projects.flatMap(p => p.runs.map(run => ({ ...run, projectId: p.id }))), [], remote).filter(task => !task.hostStale) : undefined
  const all = tasks ? data.workspace(tasks) : project ? projectFlights(project.id, project.runs, live?.find(item => item.projectId === project.id)) : []
  const waiting = tasks ? data.waiting(tasks) : needsYouFlights(projects.flatMap(p => p.runs.map(run => ({ projectId: p.id, run }))), live)
  // TowerSide mounts only after the workspace list was read.
  useWorkspaceCount(workspace && data.hasMembership ? all.length : undefined)
  const now = useServerNow(data.snapshot?.generatedAt, data.activity.dataUpdatedAt, [...all, ...waiting], countdownTick)
  const rows = flightRows(all, now)
  const holding = rows.filter(row => row.group === 'Holding')
  const [first] = holding.sort((a, b) => deadline(a, now) - deadline(b, now)
    || Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt))
  const at = first ? deadline(first, now) : Infinity
  const dial = data.dial || (data.summaryDial && all.length + waiting.length > 0)
  // The legend counts a task that is in flight and needs the user once.
  const waitingKeys = new Set(waiting.map(row => row.key))
  const heldOnly = holding.filter(row => !waitingKeys.has(row.key)).length
  const running = rows.filter(row => !waitingKeys.has(row.key)).length - heldOnly
  return { rows, needsYou: waiting.map(row => flightRow(row, now)), now, dial, offline: data.offline, running, holding: heldOnly, next: first, at }
}
