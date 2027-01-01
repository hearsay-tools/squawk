import type { RunIndexEntry, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { needsYouDecisionCount } from '@/lib/needs-you-model'
import { projectSignal, runSignalCategory, type ProjectSignal } from '@/lib/project-signal'
import { towerDecisions, type TowerDecision } from '@/lib/station-model'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'

/** Undefined when it is not known. */
type OwnsOpenWorker<Run> = (run: Run) => boolean | undefined

/** The open-worker fact of the workspace index for one of its rows. Ids are unique only in one
 *  project. Undefined when the index does not know it: the read failed, or the server is older. */
export function indexOwnsWorker(openWorkers: RunsIndexResponse['openWorkers'], { projectId, id }: Pick<RunIndexEntry, 'projectId' | 'id'>): boolean | undefined {
  return openWorkers && Object.hasOwn(openWorkers, projectId) ? Object.hasOwn(openWorkers[projectId]!, id) : undefined
}

/** `ownsWorker` for the rows of an index. */
export const indexOwnership = ({ openWorkers }: RunsIndexResponse): OwnsOpenWorker<RunIndexEntry> =>
  (run) => indexOwnsWorker(openWorkers, run)

/** A list holds its workers. The rows of the workspace index need `ownsWorker`; unknown counts as none. */
function working<Run extends RunSummary>(runs: readonly Run[], ownsWorker: OwnsOpenWorker<Run> | undefined): RunSummary[] {
  return ownsWorker ? runs.filter((run) => isWorkingRoot(run, ownsWorker(run))) : workingRoots(runs)
}

/** Is the task Working only if a worker is open? */
const restsOnWorker = (run: RunSummary): boolean => !isWorkingRoot(run) && isWorkingRoot(run, true)

/** How many tasks are Working only because a worker is open. A `ProjectSignal` leaves them out.
 *  Undefined when that is not known for one of the tasks. */
function workerParents<Run extends RunSummary>(runs: readonly Run[], ownsWorker: OwnsOpenWorker<Run> | undefined): number | undefined {
  if (!ownsWorker) return working(runs, undefined).filter((run) => !isWorkingRoot(run)).length
  const owners = runs.filter(restsOnWorker).map(ownsWorker)
  return owners.includes(undefined) ? undefined : owners.filter(Boolean).length
}

/** `workerParents` of every project in the workspace index that has one, null for not known. An older
 *  server knows it for no project: the map is then empty, and the counts stay without them. */
export function workerParentsByProject(index: RunsIndexResponse): Map<string, number | null> {
  const parents = new Map<string, number | null>()
  if (!index.openWorkers) return parents
  const ownsWorker = indexOwnership(index)
  for (const run of index.runs) {
    if (!restsOnWorker(run)) continue
    const owns = ownsWorker(run)
    if (owns === undefined) parents.set(run.projectId, null)
    else if (owns) parents.set(run.projectId, (parents.get(run.projectId) ?? 0) + 1)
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
  /** What the switch row of the open project adds to the working tasks of `signal`. Undefined when the
   *  source does not know it. */
  workerParents?: number | undefined
  decisions: readonly TowerDecision[]
  /** The tasks that need the user: the unit of the project switch, where Tower counts decisions. */
  waitingTaskIds: readonly string[]
  /** All projects with a saved host (`withTowerHosts`): the hosts whose decisions are in `decisions`,
   *  and whether a host still has to answer. */
  hosts?: { live: readonly string[]; pending: boolean } | undefined
}

export function stationData<Run extends RunSummary>(runs: readonly Run[], ownsWorker?: OwnsOpenWorker<Run>): StationData {
  return {
    counts: navCounts(runs, ownsWorker),
    signal: projectSignal(runs),
    workerParents: workerParents(runs, ownsWorker),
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
 * In flight comes from the list too: the page of the project draws that list. The switch row takes its
 * working tasks from the index, which places its open workers in the stream; a list has no such place.
 * Where the index does not know them, the row takes both of its working counts from the list, so that no
 * task is in both.
 */
export function mergeStationData(index: StationData | undefined, list: StationData | undefined): StationData | undefined {
  if (!index || !list) return index ?? list
  const row = index.workerParents === undefined ? list : index
  return {
    ...index,
    workerParents: row.workerParents,
    counts: { ...withUnread(index.counts, list.counts), inMotion: list.counts.inMotion },
    signal: { ...withUnread(index.signal, list.signal), inMotion: row.signal.inMotion },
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
    ...(data.workerParents === undefined ? {} : { workerParents: new Map(nav.workerParents).set(projectId, data.workerParents) }),
    unread: others?.filter((id) => id !== projectId),
  }
}
