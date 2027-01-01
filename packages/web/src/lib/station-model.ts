import type { RunSummary } from '@open-mercato/cezar-api-client'
import type { MobileProjectNav } from '@/components/mobile-projects'
import type { NavCounts, NavItem } from '@/components/nav-items'
import { isTaskPathname, shellRoute } from '@/lib/app-shell-route'
import { shortAge } from '@/lib/format'
import { getActiveHostId } from '@/lib/host-context'
import { needsYouGroups } from '@/lib/needs-you-model'
import { stripProjectPrefix } from '@/lib/project-router'
import { scopedSignal } from '@/lib/signal-scope'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { bucketOf, runTitle } from '@/lib/task-groups'
import { workingRoots } from '@/lib/working-run'

/**
 * What the four stations bar shows (`.ai/specs/2026-12-18-four-stations-shell.md` §1 to §3).
 * Pure: the caller supplies the route, the counts and the clock.
 */

/** The stations in their fixed order: decide, watch, review, take new work. */
export const STATION_IDS = ['needs-you', 'working', 'finished', 'github'] as const
export type StationId = (typeof STATION_IDS)[number]

/** The place name the bar draws and the plain name its tooltip gives. */
export const STATION_NAMES: Record<StationId, { name: string; plain: string }> = {
  'needs-you': { name: 'Tower', plain: 'Needs you' },
  working: { name: 'In flight', plain: 'Working' },
  finished: { name: 'Hangar', plain: 'Finished' },
  github: { name: 'Intake', plain: 'GitHub' },
}

/**
 * Is this navigation item one of the four stations? Every other item belongs to the Ground menu.
 * A plugin may reuse a core id, so the item must also open the core page: core paths are
 * reserved, and a plugin link to one is `external`.
 */
export function isStation(item: Pick<NavItem, 'id' | 'to' | 'external'>): item is Pick<NavItem, 'to' | 'external'> & { id: StationId } {
  return !item.external && item.to === `/${item.id}` && (STATION_IDS as readonly string[]).includes(item.id)
}

/** The part of the bar that is current: a station, the Ground button, or neither (`/new`). */
export type BarPlace = StationId | 'ground' | null

/** The station of an open task, from its state and the counting rules of the stations.
 *  `runs` is the project's run list: a finished task with a live worker there is In flight. */
export function stationOfTask(run: RunSummary, runs: readonly RunSummary[]): StationId {
  if (run.archived) return 'finished'
  const bucket = bucketOf(run, 'active')
  if (bucket === 'Needs you') return 'needs-you'
  return bucket === 'Working' || workingRoots(runs).some((root) => root.id === run.id) ? 'working' : 'finished'
}

/**
 * Where the user is in the bar. `items` is the navigation of the scope (`visibleNavItems` or
 * `workspaceNavItems`). `taskStation` is `stationOfTask` of the open task, null while it loads.
 */
export function barPlace(pathname: string, items: readonly NavItem[], taskStation: StationId | null): BarPlace {
  if (isTaskPathname(pathname)) return taskStation
  const { current } = shellRoute(pathname, '', false, items)
  if (current === null) return null
  return isStation(current) ? current.id : 'ground'
}

/**
 * Is this the Needs you page itself, of a project or of All projects? `barPlace` does not answer
 * that: it also puts the thread of a task that needs the user on Tower.
 */
export function isTowerPage(pathname: string, items: readonly NavItem[]): boolean {
  return barPlace(pathname, items, null) === 'needs-you'
}

/**
 * The station whose page `pathname` is, in a project or in All projects. An issue or a pull request
 * is a page of Intake. A task thread is none, whatever station the bar marks for it.
 */
export function stationOfPathname(pathname: string): StationId | null {
  const [, first, second] = stripProjectPrefix(pathname).toLowerCase().split('/')
  const station = STATION_IDS.find((id) => id === first)
  return station && (station === 'github' || !second) ? station : null
}

/** The page of `station` in a project, or in All projects (null). Tower where there is no Intake. */
export function stationPathIn(station: StationId, project: { forge?: string | undefined } | null): string {
  return station === 'github' && project?.forge !== 'github' ? '/needs-you' : `/${station}`
}

/** One decision that waits for the user: one row of the Needs you page. */
export interface TowerDecision {
  /** Stable while the decision is open, also across projects and hosts. */
  key: string
  /** The task that asks: its project, its id and its host. Two decisions of one task share it. */
  task: string
  /** The name of the other host that the task is on. Absent: the open server. */
  hostLabel?: string | undefined
  /** The title of the task that asks. */
  title: string
  /** The kind of decision in words: `Permission`, `Merge PR`. */
  kind: string
  /** The start of the task's wait (`NeedsYouGroup.since`). */
  since: string
  /** When this decision was asked: a card's own time, else the start of the wait. */
  askedAt: string
}

/** The decisions of one scope. Their number is the Tower count (`needsYouDecisionCount`). */
export function towerDecisions(runs: readonly (RunSummary & { projectId?: string; hostId?: string })[]): TowerDecision[] {
  const owners = new Map(runs.map((run) => [run, [run.projectId ?? null, run.id, run.hostId]]))
  // Two hosts can have the same project and task ids.
  const keyOf = (run: RunSummary, ...row: string[]) => {
    const [projectId, id, hostId] = owners.get(run)!
    return JSON.stringify([projectId, id, ...row, ...(hostId === undefined ? [] : [hostId])])
  }
  return needsYouGroups(runs).flatMap(({ run, rows, since }) => rows.map((row) => ({
    key: keyOf(run, row.id),
    task: keyOf(run),
    title: runTitle(run),
    kind: cardKindLabel(row.kind),
    since,
    askedAt: row.card?.createdAt ?? since,
  })))
}

/** The start of the longest wait, or undefined when nothing waits or no time is readable. */
export function oldestDecisionSince(decisions: readonly TowerDecision[]): string | undefined {
  return byTime(decisions, 'since')[0]?.since
}

/** The decision asked last, or undefined when nothing waits. */
export function newestDecision(decisions: readonly TowerDecision[]): TowerDecision | undefined {
  return byTime(decisions, 'askedAt').at(-1) ?? decisions[0]
}

function byTime(decisions: readonly TowerDecision[], field: 'since' | 'askedAt'): TowerDecision[] {
  return decisions
    .filter((decision) => !Number.isNaN(Date.parse(decision[field])))
    .sort((a, b) => Date.parse(a[field]) - Date.parse(b[field]))
}

/** The count of a station. The tone is absent for a plain number: a fact that asks for nothing. */
export interface StationCount {
  /** `?` when the tasks could not be read. */
  value: number | '?'
  tone?: 'amber' | 'red' | 'green'
  /** The age of the longest wait. Tower only. */
  age?: string
  /** The count in words, for assistive technology. */
  words: string
}

export interface Station {
  id: StationId
  /** The flat route path. */
  to: string
  name: string
  plain: string
  count: StationCount | null
}

export interface StationInput {
  /** The navigation of the scope. An absent item (no forge) gives no station. */
  items: readonly NavItem[]
  /** Counts of the scope. Undefined until they load. The Tower count comes from `decisions`. */
  counts: NavCounts | undefined
  /** `towerDecisions` of the scope. Undefined until the tasks load. */
  decisions: readonly TowerDecision[] | undefined
  /** The tasks could not be read, where undefined counts alone mean that they still load. */
  unread?: boolean | undefined
  now: number
}

/** No tone: an unknown count does not ask for the user. */
const UNKNOWN_COUNT: StationCount = { value: '?', words: 'count unknown' }

/** The stations of the bar, in the fixed order, with one count each at most. */
export function stationsOf({ items, counts, decisions, unread = false, now }: StationInput): Station[] {
  const countOf: Record<StationId, () => StationCount | null> = {
    'needs-you': () => towerCount(decisions ?? [], now),
    working: () => flightCount(counts?.inMotion ?? 0),
    finished: () => hangarCount(counts?.failedUnread ?? 0, counts?.finishedUnread ?? 0),
    github: () => null,
  }
  return STATION_IDS.flatMap((id) => {
    const item = items.find((entry) => entry.id === id && isStation(entry))
    return item ? [{ id, to: item.to, ...STATION_NAMES[id], count: unread && id !== 'github' ? UNKNOWN_COUNT : countOf[id]() }] : []
  })
}

function towerCount(decisions: readonly TowerDecision[], now: number): StationCount | null {
  const value = decisions.length
  if (value === 0) return null
  const since = oldestDecisionSince(decisions)
  const words = decisionWords(value)
  if (since === undefined) return { value, tone: 'amber', words }
  return { value, tone: 'amber', age: shortAge(since, now), words: `${words}, ${value === 1 ? '' : 'the oldest '}for ${ageWords(since, now)}` }
}

/** `1 decision waits`, `3 decisions wait`. */
export function decisionWords(count: number): string {
  return count === 1 ? '1 decision waits' : `${count} decisions wait`
}

function flightCount(value: number): StationCount | null {
  return value === 0 ? null : { value, words: `${value} running or holding ${value === 1 ? 'task' : 'tasks'}` }
}

/** One fact: the failed results while one is unread, else the finished ones. Never their sum. */
function hangarCount(failed: number, finished: number): StationCount | null {
  if (failed > 0) return { value: failed, tone: 'red', words: unreadWords({ failedUnread: failed, finishedUnread: 0 }) }
  return finished > 0 ? { value: finished, tone: 'green', words: unreadWords({ failedUnread: 0, finishedUnread: finished }) } : null
}

/** `1 failed result unread`, `1 failed, 2 finished results unread`. */
export function unreadWords({ failedUnread, finishedUnread }: Pick<ElsewhereSignal, 'failedUnread' | 'finishedUnread'>): string {
  const outcomes = [failedUnread > 0 && `${failedUnread} failed`, finishedUnread > 0 && `${finishedUnread} finished`].filter(Boolean)
  return `${outcomes.join(', ')} ${failedUnread + finishedUnread === 1 ? 'result' : 'results'} unread`
}

/** A wait as a person says it: `14 minutes`. One unit is enough for a spoken age. */
function ageWords(since: string, now: number): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(since)) / 60_000)
  if (minutes < 1) return 'less than a minute'
  const [value, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day']
  return `${value} ${unit}${value === 1 ? '' : 's'}`
}

/** What other projects need: tasks that need the user and unread failed results. */
export interface ElsewhereSignal {
  needsYou: number
  failedUnread: number
  finishedUnread: number
}

/**
 * The elsewhere chip. On a project: every other project and connected host. On All projects
 * (`projectId` null): the other hosts only, because the stations already count the open one. Tower on
 * All projects of this server counts the decisions of the hosts too, so there the chip has only
 * their unread results.
 * Null when nothing there waits or is unread, and while activity is unknown.
 */
export function elsewhereSignal(nav: MobileProjectNav | null | undefined, projectId: string | null): ElsewhereSignal | null {
  const signal = scopedSignal(nav, projectId === null ? { kind: 'otherHosts' } : { kind: 'elsewhere', except: projectId })
  if (!signal) return null
  return attentionCounts(projectId === null && getActiveHostId() === null ? { ...signal, needsYou: 0 } : signal)
}

/** The counts the elsewhere chip and the project switch draw. Null when all are zero. */
export function attentionCounts({ needsYou, failedUnread, finishedUnread }: ElsewhereSignal): ElsewhereSignal | null {
  return needsYou + failedUnread + finishedUnread === 0 ? null : { needsYou, failedUnread, finishedUnread }
}

/** The elsewhere counts in words. The unit is the task, where the Tower count is the decision. */
export function elsewhereWords({ needsYou, failedUnread, finishedUnread }: ElsewhereSignal, where: 'in other projects' | 'on other hosts'): string {
  const parts: string[] = []
  if (needsYou > 0) parts.push(`${needsYou} ${needsYou === 1 ? 'task' : 'tasks'} ${where} ${needsYou === 1 ? 'needs' : 'need'} you`)
  if (failedUnread + finishedUnread > 0) parts.push(`${unreadWords({ failedUnread, finishedUnread })} ${where}`)
  return parts.join(', ')
}

/** Does the edge line show? Everywhere but on Tower (`isTowerPage`), while a decision waits. */
export function edgeLineShows(onTower: boolean, decisions: readonly TowerDecision[] | undefined): boolean {
  return !onTower && (decisions?.length ?? 0) > 0
}

/** The scope of a `TowerSnapshot`: the project, or All projects with the hosts that count in it. A host
 *  that comes or goes changes the scope, so the decisions it brings are not arrivals. */
export function towerScope(projectId: string | null, liveHosts: readonly string[] = []): string | null {
  return projectId === null && liveHosts.length > 0 ? JSON.stringify(liveHosts) : projectId
}

/** The decisions of one scope at one moment. `scope` is the project id, or null for All projects. */
export interface TowerSnapshot {
  scope: string | null
  decisions: readonly TowerDecision[] | undefined
}

/**
 * The decision that arrived between two moments, or null. An arrival is a rise of the count while
 * the user watches one scope: the first loaded count, and the count of another scope, are not.
 */
export function arrivedDecision(previous: TowerSnapshot | null, next: TowerSnapshot): TowerDecision | null {
  if (!previous?.decisions || !next.decisions || previous.scope !== next.scope) return null
  if (next.decisions.length <= previous.decisions.length) return null
  const known = new Set(previous.decisions.map((decision) => decision.key))
  return newestDecision(next.decisions.filter((decision) => !known.has(decision.key))) ?? null
}

/** What the bar gives up when the window is narrow, in order (spec §1). The search field first
 *  shrinks on its own; `detail` is the word "elsewhere" and the age in the Tower pill. */
export const DROP_ORDER = ['search', 'detail', 'ground', 'new-task', 'host'] as const
export type BarDrop = (typeof DROP_ORDER)[number]

/** The shortest run of drops with which the bar fits; all of them when nothing fits. */
export function dropsThatFit(fits: (drops: readonly BarDrop[]) => boolean): readonly BarDrop[] {
  for (let count = 0; count < DROP_ORDER.length; count += 1) {
    const drops = DROP_ORDER.slice(0, count)
    if (fits(drops)) return drops
  }
  return DROP_ORDER
}
