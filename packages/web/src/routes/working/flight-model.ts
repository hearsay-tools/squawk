import type { RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import type { ActivityProject, ActivityRun, ActivityWait } from '@open-mercato/cezar-api-client/contract/activity'
import { formatPrWatchSnapshotFacts } from '@open-mercato/cezar-api-client/contract/ci-wait'
import { isOpenWorkerStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'

import { TASK_STAGES } from '@/lib/task-stages'
import { compactDuration } from '@/lib/format'
import { needsYouGroups } from '@/lib/needs-you-model'
import { projectFilterValue, type GlobalTask } from '@/lib/global-tasks'
import { PENDING_FINISH_LABEL } from '@/lib/pr-watch-display'
import { indexOwnsWorker } from '@/lib/station-data'
import { runStatusPresentation } from '@/lib/status-semantics'
import { queuePositions } from '@/lib/task-groups'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'
import { clockOf } from '@/routes/activity/activity-format'

export const FLIGHT_GROUPS = ['Running', 'Holding', 'On other hosts'] as const

export function stageName(stage: ActivityRun['stage']) {
  return TASK_STAGES.find(item => item.stage === stage)?.label ?? 'No stage'
}

export interface Flight {
  key: string
  projectId: string
  run: RunSummary
  global?: GlobalTask
  live: ActivityRun | undefined
  position: number | undefined
}

function liveTasks(project: ActivityProject | undefined) {
  return new Map(project?.loaded && !project.unavailable ? project.tasks.map(task => [task.runId, task]) : [])
}

/** A project list already includes workers. An older Activity frame must not resurrect one. */
export function projectFlights(projectId: string, runs: readonly RunSummary[], project: ActivityProject | undefined): Flight[] {
  const live = liveTasks(project)
  const positions = queuePositions(runs)
  return workingRoots(runs).map(run => ({
    key: `${projectId}/${run.id}`, projectId, run, live: live.get(run.id), position: positions.get(run.id),
  }))
}

/** The tasks that need the user, in the order of Tower. The scope marks them, also those that are not in flight. */
export function needsYouFlights(tasks: readonly { projectId: string; run: RunSummary }[], projects: readonly ActivityProject[] = []): Flight[] {
  const live = new Map(projects.map(project => [project.projectId, liveTasks(project)]))
  // Two projects can hold the same run ID, so the summary itself is the key.
  const owners = new Map(tasks.map(task => [task.run, task.projectId]))
  return needsYouGroups(tasks.map(task => task.run)).map(({ run }) => {
    const projectId = owners.get(run)!
    return { key: `${projectId}/${run.id}`, projectId, run, live: live.get(projectId)?.get(run.id), position: undefined }
  })
}

const scope = (task: GlobalTask) => projectFilterValue(task.run.projectId, task.hostId)

function workspaceQueues(tasks: readonly GlobalTask[], live: Map<string, Map<string, ActivityRun>>) {
  const queues = new Map<string, Pick<RunSummary, 'id' | 'archived' | 'status' | 'createdAt'>[]>()
  for (const { run, hostId } of tasks) {
    if (hostId || run.status !== 'queued') continue
    const queue = queues.get(run.projectId) ?? []
    queue.push(run)
    queues.set(run.projectId, queue)
  }
  for (const [id, queue] of queues) {
    for (const root of live.get(id)?.values() ?? []) {
      for (const { runId, status, createdAt } of root.workers) {
        if (status === 'queued' && createdAt) queue.push({ id: runId, status, createdAt, archived: false })
      }
    }
  }
  return new Map(Array.from(queues, ([id, group]) => [id, queuePositions(group)]))
}

/** The index omits workers, and says in `openWorkers` which local tasks own an open one. It is live, so
 *  it wins over an Activity answer. Activity decides only where the index does not know. */
export function workspaceFlights(tasks: readonly GlobalTask[], projects: readonly ActivityProject[] = [],
  { membershipOnly = false, openWorkers }: { membershipOnly?: boolean; openWorkers?: RunsIndexResponse['openWorkers'] } = {}): (Flight & { global: GlobalTask })[] {
  const live = new Map(projects.map(project => [project.projectId, liveTasks(project)]))
  const positions = membershipOnly ? undefined : workspaceQueues(tasks, live)
  return tasks.flatMap(global => {
    const { run } = global
    const task = global.hostId ? undefined : live.get(run.projectId)?.get(run.id)
    const owns = global.hostId ? false : indexOwnsWorker(openWorkers, run) ?? task?.workers.some(worker => isOpenWorkerStatus(worker.status))
    if (!isWorkingRoot(run, owns)) return []
    const id = scope(global)
    return [{ key: `${id}/${run.id}`, projectId: run.projectId, run, global, live: membershipOnly ? undefined : task, position: positions?.get(id)?.get(run.id) }]
  })
}

function matchingWait({ run, live }: Flight): ActivityWait | undefined {
  const wait = live?.wait
  const summary = run.waitingOn
  if (!wait || !summary || wait.kind !== summary.kind) return undefined
  if (summary.kind === 'pr' && wait.kind === 'pr' && summary.prNumber !== wait.detail.number) return undefined
  if (summary.kind === 'timer' && wait.kind === 'timer' && summary.at !== wait.detail.wakeAt) return undefined
  return wait
}

function stateLabel({ run, position, live }: Flight, wait: ActivityWait | undefined): string {
  if (run.status === 'running') return runStatusPresentation(run).label
  if (run.status === 'queued') return live && position !== undefined ? `Queued · #${position}` : 'Queued'
  if (run.status !== 'waiting') return 'Waiting for workers'
  const summary = run.waitingOn
  if (summary?.kind === 'workers' && summary.replies) return 'Waiting for reply'
  if (summary?.kind === 'timer') return `Timer · ${clockOf(summary.at)}`
  const { label } = runStatusPresentation(run)
  if (summary?.kind !== 'pr') return label
  const facts = wait?.kind === 'pr' ? formatPrWatchSnapshotFacts(wait.detail, { includeChecks: true }) : []
  const pr = label.includes('PR #') ? label : `${label} · PR #${summary.prNumber}`
  return [pr, run.pendingFinish && PENDING_FINISH_LABEL, ...facts].filter(Boolean).join(' · ')
}

function holdStart({ run, live }: Flight, wait: ActivityWait | undefined) {
  if (!live) return Infinity
  if (wait && 'since' in wait) return Date.parse(wait.since)
  if (run.status === 'queued') return Date.parse(run.createdAt)
  if (run.status !== 'waiting' && run.finishedAt) return Date.parse(run.finishedAt)
  return live.lastOutputAt ? Date.parse(live.lastOutputAt) : Infinity
}

function outputAge({ live, run }: Flight, now: number) {
  const elapsed = live?.lastOutputAt ? now - Date.parse(live.lastOutputAt) : 0
  const quiet = elapsed >= 60_000
  const recent = live && (live.lastOutputAt || run.status === 'running') ? 'now' : ''
  return {
    age: quiet ? compactDuration(elapsed / 1000) : recent,
    bold: elapsed >= 600_000,
    quietSince: quiet ? now - elapsed : Infinity,
  }
}

export function flightRow(flight: Flight, now: number) {
  const { run, live, global } = flight
  const start = Date.parse(run.startedAt ?? run.createdAt)
  const running = run.status === 'running'
  const group = global?.hostId ? 'On other hosts' : running ? 'Running' : 'Holding'
  const { age, bold, quietSince } = outputAge(flight, now)
  const wait = matchingWait(flight)
  const order = running ? quietSince : holdStart(flight, wait)
  const state = stateLabel(flight, wait)
  const line = running ? live?.outputs?.[0] ?? (live?.lastOutputAt ? '' : 'Starting') : state
  return { ...flight, group, start, order, age, bold, state, line: live ? line : '' } as const
}

export type FlightRow = ReturnType<typeof flightRow>

/** Short enough for the final column and the lock. Keep state for the full hint. */
export function waitLabel({ run, live, state }: FlightRow) {
  if (state === 'Waiting for workers' && run.status !== 'waiting') {
    const count = live?.workers.filter(worker => isOpenWorkerStatus(worker.status)).length
    if (count) return `${count} ${count === 1 ? 'worker' : 'workers'}`
  }
  const wait = run.waitingOn
  if (state === 'Waiting for reply') return wait?.kind === 'workers' && wait.peers ? 'task reply' : 'reply'
  if (wait?.kind === 'pr') return `PR #${wait.prNumber}`
  if (state.startsWith('Timer · ')) return state
  return state.replace(/^Waiting for /, '').replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase())
}

/** Infinite order ties fall through to start time, also when the whole snapshot is missing. */
export function flightRows(flights: readonly Flight[], now: number): FlightRow[] {
  return flights.map(flight => flightRow(flight, now)).sort((a, b) =>
    FLIGHT_GROUPS.indexOf(a.group) - FLIGHT_GROUPS.indexOf(b.group)
    || a.order - b.order || a.start - b.start || a.key.localeCompare(b.key))
}
