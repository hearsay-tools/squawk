import type { RunIndexEntry, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { needsYouDecisionCount } from '@/lib/needs-you-model'
import { projectSignal, runSignalCategory, type ProjectSignal } from '@/lib/project-signal'
import { towerDecisions, type TowerDecision } from '@/lib/station-model'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'

type OwnsOpenWorker<Run> = (run: Run) => boolean

/** The open-worker fact of the workspace index for one of its rows. Ids are unique only in one
 *  project. Undefined when the index does not know it: the read failed, or the server is older. */
export function indexOwnsWorker(openWorkers: RunsIndexResponse['openWorkers'], { projectId, id }: Pick<RunIndexEntry, 'projectId' | 'id'>): boolean | undefined {
  return openWorkers && Object.hasOwn(openWorkers, projectId) ? Object.hasOwn(openWorkers[projectId]!, id) : undefined
}

/** `ownsWorker` for the rows of an index. Unknown counts as none. */
export const indexOwnership = ({ openWorkers }: RunsIndexResponse): OwnsOpenWorker<RunIndexEntry> =>
  (run) => indexOwnsWorker(openWorkers, run) ?? false

/** A list holds its workers. The rows of the workspace index need `ownsWorker`. */
function working<Run extends RunSummary>(runs: readonly Run[], ownsWorker: OwnsOpenWorker<Run> | undefined): RunSummary[] {
  return ownsWorker ? runs.filter((run) => isWorkingRoot(run, ownsWorker(run))) : workingRoots(runs)
}

/** How many tasks are Working only because a worker is open. A `ProjectSignal` leaves them out. */
const workerParents = (roots: readonly RunSummary[]): number => roots.filter((run) => !isWorkingRoot(run)).length

/** `workerParents` of every project in the workspace index that has one. */
export function workerParentsByProject(index: RunsIndexResponse): Map<string, number> {
  const parents = new Map<string, number>()
  const ownsWorker = indexOwnership(index)
  for (const run of index.runs) {
    if (!isWorkingRoot(run) && isWorkingRoot(run, ownsWorker(run))) parents.set(run.projectId, (parents.get(run.projectId) ?? 0) + 1)
  }
  return parents
}

/** The counts of the task pages. Unlike a project's signal, page counts overlap: a live task with
 *  optional actions also appears on Working. */
export function navCounts<Run extends RunSummary>(runs: readonly Run[], ownsWorker?: OwnsOpenWorker<Run>): ProjectSignal {
  return { ...projectSignal(runs), needsYou: needsYouDecisionCount(runs), inMotion: working(runs, ownsWorker).length }
}

/** What the stations and the chip of a pushed screen show of one scope. */
export interface StationData {
  counts: ProjectSignal
  /** The same tasks in the unit of the project switch, for the row of the open project. */
  signal: ProjectSignal
  /** What the switch row of the open project adds to the working tasks of `signal`. */
  workerParents?: number | undefined
  decisions: readonly TowerDecision[]
  /** The tasks that need the user: the unit of the project switch, where Tower counts decisions. */
  waitingTaskIds: readonly string[]
}

export function stationData<Run extends RunSummary>(runs: readonly Run[], ownsWorker?: OwnsOpenWorker<Run>): StationData {
  return {
    counts: navCounts(runs, ownsWorker),
    signal: projectSignal(runs),
    workerParents: workerParents(working(runs, ownsWorker)),
    decisions: towerDecisions(runs),
    waitingTaskIds: runs.filter((run) => runSignalCategory(run) === 'needsYou').map((run) => run.id),
  }
}

/** How many tasks other than `openTaskId` need the user. */
export function otherWaitingTasks(data: StationData | undefined, openTaskId: string | null): number {
  return data?.waitingTaskIds.filter((id) => id !== openTaskId).length ?? 0
}

/** `stationData` with the previous object while nothing in it changed, so unrelated live events
 *  redraw nothing. */
export function stableStationData(): <Run extends RunSummary>(runs: readonly Run[], ownsWorker?: OwnsOpenWorker<Run>) => StationData {
  let previous: { json: string; data: StationData } | undefined
  return (runs, ownsWorker) => {
    const data = stationData(runs, ownsWorker)
    const json = JSON.stringify(data)
    if (previous?.json !== json) previous = { json, data }
    return previous.data
  }
}

/** The runs of one project in the workspace index, or of every project for null. Undefined when the
 *  server could not read the project: its rows are then missing, not zero. */
export function indexRuns(index: RunsIndexResponse, projectId: string | null): RunsIndexResponse['runs'] | undefined {
  if (projectId === null) return index.runs
  return index.unread?.includes(projectId) ? undefined : index.runs.filter((run) => run.projectId === projectId)
}

/** `signal` with the unread results of `list`. */
function withUnread(signal: ProjectSignal, { failedUnread, finishedUnread, failedUnreadSince }: ProjectSignal): ProjectSignal {
  const { failedUnreadSince: _replaced, ...rest } = signal
  return { ...rest, failedUnread, finishedUnread, ...(failedUnreadSince === undefined ? {} : { failedUnreadSince }) }
}

/**
 * One state from the two sources of a project. Decisions come from the index. Unread results come
 * from the project's own list: Hangar shows them from that list, and the index follows it later.
 * In flight comes from the list too: the page of the project draws that list.
 */
export function mergeStationData(index: StationData | undefined, list: StationData | undefined): StationData | undefined {
  if (!index || !list) return index ?? list
  return {
    ...index,
    counts: { ...withUnread(index.counts, list.counts), inMotion: list.counts.inMotion },
    signal: withUnread(index.signal, list.signal),
  }
}

/** The project switch's data with the open project's signal from `data`, so its row and Tower cannot
 *  disagree. While the index has not answered, only that row is known. */
export function withOpenSignal<Nav extends MobileProjectNav>(nav: Nav, projectId: string | null, data: StationData | undefined): Nav {
  if (projectId === null || !data) return nav
  const others = nav.signals ? nav.unread : nav.projects.map((project) => project.id)
  return {
    ...nav,
    signals: new Map(nav.signals).set(projectId, data.signal),
    workerParents: new Map(nav.workerParents).set(projectId, data.workerParents ?? 0),
    unread: others?.filter((id) => id !== projectId),
  }
}
