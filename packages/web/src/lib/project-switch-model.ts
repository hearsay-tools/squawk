import type { HostProjectsEntry, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import type { HostsData, MobileProjectNav } from '@/components/mobile-projects'
import type { BarHost } from '@/components/station-bar/bar-controls'
import { localHostLabel } from '@/lib/host-context'
import { orderHosts, projectsUnread } from '@/lib/host-state'
import { sumSignals, type ProjectSignal } from '@/lib/project-signal'
import { remoteProjectSignal } from '@/lib/remote-project-signal'
import { scopedSignal } from '@/lib/signal-scope'
import { attentionCounts, unreadWords, type ElsewhereSignal } from '@/lib/station-model'

/**
 * What the project switch lists (`.ai/specs/2026-12-18-four-stations-shell.md` §4). Pure: the
 * caller supplies the shell's project data and where the user is.
 */

export interface SwitchProject {
  /** Unique across hosts. */
  key: string
  hostId: string | null
  hostLabel: string
  /** On the server the cockpit shows now: a route change, where another host is a page load. */
  open: boolean
  project: ProjectListEntry
  signal: ProjectSignal | undefined
  /** False while the counts are unknown: they have not loaded, or the host is not connected. */
  known: boolean
  /** True while the server could not tell which finished tasks own an open worker. The counts of `signal`
   *  are right, but the working tasks can be more. */
  workingUnknown?: boolean | undefined
  current: boolean
}

/** The workspace scope of one server: the pages of all its projects, with their summed counts. */
export interface SwitchAllProjects {
  hostId: string | null
  hostLabel: string
  open: boolean
  signal: ProjectSignal | undefined
  known: boolean
  /** True while the server could not tell which finished tasks own an open worker. The counts of `signal`
   *  are right, but the working tasks can be more. */
  workingUnknown?: boolean | undefined
  current: boolean
}

export interface SwitchHost {
  /** Null is This server. */
  id: string | null
  label: string
  open: boolean
  /** Absent for This server, which answers this page. */
  state: HostState | undefined
  /** Every project of the host, also one that a group above lists. */
  projects: readonly SwitchProject[]
  /** Null while a server that is not open has no project to show, and when the search excludes it. */
  allProjects: SwitchAllProjects | null
  /** Why the group lists no project, or null when it lists one or has nothing to say. */
  note: string | null
}

export interface SwitchList {
  /** Combined workspace on the main server; never a member of a host section. */
  allHosts: SwitchAllProjects | null
  /** The other projects with a task that needs the user. The signal has only those tasks. */
  needYou: readonly SwitchProject[]
  /** The other projects with an unread result. The signal has only those results. */
  results: readonly SwitchProject[]
  hosts: readonly SwitchHost[]
}

export function switchList(nav: MobileProjectNav, { currentProjectId, activeHostId, local = false }: {
  local?: boolean
  /** Null on All projects. */
  currentProjectId: string | null
  /** The saved host the cockpit shows, or null on This server (`getActiveHostId`). */
  activeHostId: string | null
}): SwitchList {
  const openRows = (hostId: string | null, hostLabel: string): SwitchProject[] => nav.projects.map((project) => ({
    ...rowOf(hostId, hostLabel, project), open: true, current: project.id === currentProjectId,
    ...withWorkerParents(nav.signals?.get(project.id), [nav.workerParents?.get(project.id)]), known: nav.signals !== null && !nav.unread?.includes(project.id),
  }))
  const servers = serversOf(nav.hostsData, activeHostId).map(({ projects, ...server }) => ({
    ...server, open: server.id === activeHostId,
    rows: server.id === activeHostId ? openRows(server.id, server.label) : otherRows(server, projects, nav.hostsData),
  }))
  const connected = activeHostId !== null || Boolean(nav.hostsData?.hosts.length)
  const combined = connected && !local && activeHostId === null && currentProjectId === null
  const others = servers.flatMap(({ rows }) => rows).filter((row) => row.known && !row.current)
  const hosts = servers.filter(({ id, rows }) => id !== null || rows.length > 0 || !connected).map(({ rows, answered, ...server }) => ({
    ...server, projects: rows, allProjects: allProjectsOf(server, rows, nav, currentProjectId, combined),
    note: rows.length > 0 ? null : emptyNote(server.state, answered || server.open),
  }))
  return {
    allHosts: connected ? combinedRow(hosts, nav.towerTasks, activeHostId === null, combined) : null,
    needYou: waitingRows(others),
    results: resultRows(others),
    hosts,
  }
}

/** Sum each host once. A task may also appear in a shortcut group. */
function combinedRow(hosts: readonly SwitchHost[], towerTasks: number | undefined, open: boolean, current: boolean): SwitchAllProjects {
  const rows = hosts.flatMap(host => host.allProjects?.known ? [host.allProjects] : [])
  const signal = sumSignals(rows.map(row => row.signal))
  if (towerTasks !== undefined) signal.needsYou = towerTasks
  return {
    hostId: null, hostLabel: 'All hosts', open, current, signal,
    known: rows.length > 0 || Boolean(towerTasks),
    workingUnknown: !signal.inMotion && rows.some(row => row.workingUnknown),
  }
}

/** A row counts a finished task with an open worker as working, as In flight does. */
function withWorkerParents(signal: ProjectSignal | undefined, parents: Iterable<number | null | undefined>): Pick<SwitchProject, 'signal' | 'workingUnknown'> {
  const counts = [...parents]
  const sum = counts.reduce<number>((total, count) => total + (count ?? 0), 0)
  return {
    signal: sum === 0 ? signal : { ...sumSignals([]), ...signal, inMotion: (signal?.inMotion ?? 0) + sum },
    workingUnknown: counts.includes(null),
  }
}

function allProjectsOf({ id, label, open }: Pick<SwitchHost, 'id' | 'label' | 'open'>, rows: readonly SwitchProject[], nav: MobileProjectNav, currentProjectId: string | null, combined: boolean): SwitchAllProjects | null {
  const row = { hostId: id, hostLabel: label, open }
  if (open) {
    const sum = withWorkerParents(scopedSignal(nav, { kind: 'workspaceNeedsYou' }) ?? undefined, nav.workerParents?.values() ?? [])
    // One gap leaves a sum known, as in `allProjectsKnown`. It must not say that nothing works.
    const workingUnknown = sum.workingUnknown && !sum.signal?.inMotion
    return { ...row, signal: sum.signal, workingUnknown, known: allProjectsKnown(nav, currentProjectId), current: currentProjectId === null && !combined }
  }
  if (rows.length === 0) return null
  return { ...row, signal: sumSignals(rows.map(({ signal }) => signal)), known: rows.every(({ known }) => known), current: false }
}

/** Are the counts of the open server's All projects known? The open project's own list alone is not enough. */
export function allProjectsKnown({ projects, signals, unread = [] }: MobileProjectNav, currentProjectId: string | null): boolean {
  if (signals === null) return false
  return unread.length === 0 || projects.some(({ id }) => id !== currentProjectId && !unread.includes(id))
}

type Server = { id: string | null; label: string; state: HostState | undefined; answered: boolean; projects: readonly ProjectListEntry[] }

/** This server first, then the saved hosts in the one order every host list has. */
function serversOf(hostsData: HostsData | undefined, activeHostId: string | null): Server[] {
  const saved = orderHosts(hostsData?.hosts ?? [])
  const servers: Server[] = [
    { id: null, label: localHostLabel(), state: undefined, answered: true, projects: hostsData?.localProjects ?? [] },
    ...saved.map((host) => ({ id: host.id, label: host.label, state: host.state, answered: !projectsUnread(host), projects: host.projects ?? [] })),
  ]
  // The open host left the saved list, or the list has not loaded: its projects still show.
  if (!servers.some((server) => server.id === activeHostId)) servers.push({ id: activeHostId, label: activeHostId ?? '', state: undefined, answered: true, projects: [] })
  return servers
}

const rowOf = (hostId: string | null, hostLabel: string, project: ProjectListEntry) => ({
  key: JSON.stringify([hostId, project.id]), hostId, hostLabel, project,
})

/** The projects of a server the cockpit does not show now. */
function otherRows({ id, label, state }: Pick<Server, 'id' | 'label' | 'state'>, projects: readonly ProjectListEntry[], hostsData: HostsData | undefined): SwitchProject[] {
  const connected = state === undefined || state === 'connected'
  return projects.map((project) => {
    const { signal, known } = remoteProjectSignal(id, project.id, hostsData?.hostSignals)
    return { ...rowOf(id, label, project), open: false, current: false, known: connected && known, signal: connected && known ? signal : undefined }
  })
}

function emptyNote(state: HostState | undefined, answered: boolean): string | null {
  // The header already says why a host that is not connected has none.
  if (state !== undefined && state !== 'connected') return null
  return answered ? 'No projects' : 'Could not load projects'
}

/** The projects with a task that needs the user, the longest wait first. */
function waitingRows(rows: readonly SwitchProject[]): SwitchProject[] {
  return oldestFirst(rows.flatMap((row) => {
    const { needsYou = 0, needsYouSince } = row.signal ?? {}
    return needsYou > 0 ? [{ row: { ...row, signal: { ...sumSignals([]), needsYou, needsYouSince } }, since: needsYouSince }] : []
  }))
}

/** The projects with an unread result: the oldest failure first, then those with only finished
 *  results, for which the server sends no time. */
function resultRows(rows: readonly SwitchProject[]): SwitchProject[] {
  const unread = rows.flatMap((row) => {
    const { failedUnread = 0, finishedUnread = 0, failedUnreadSince } = row.signal ?? {}
    const signal = { ...sumSignals([]), failedUnread, finishedUnread, failedUnreadSince }
    return failedUnread + finishedUnread > 0 ? [{ row: { ...row, signal }, since: failedUnreadSince, failed: failedUnread > 0 }] : []
  })
  return [...oldestFirst(unread.filter(({ failed }) => failed)), ...oldestFirst(unread.filter(({ failed }) => !failed))]
}

/** A row without the time is last. Rows with equal times keep the order of the list. */
function oldestFirst(rows: readonly { row: SwitchProject; since: string | undefined }[]): SwitchProject[] {
  const time = (since: string | undefined) => {
    const parsed = Date.parse(since ?? '')
    return Number.isNaN(parsed) ? Number.MAX_VALUE : parsed
  }
  return [...rows].sort((a, b) => time(a.since) - time(b.since)).map(({ row }) => row)
}

/** The counts a row draws, as the elsewhere chip draws them. Null when nothing asks for the user. */
export function projectNeed({ signal, known }: Pick<SwitchProject, 'signal' | 'known'>): ElsewhereSignal | null {
  return known && signal ? attentionCounts(signal) : null
}

/** The one state fact of a row, in words that name the unit. */
export function projectFact({ signal, known, workingUnknown }: Pick<SwitchProject, 'signal' | 'known' | 'workingUnknown'>): string {
  if (!known) return 'counts unknown'
  const { needsYou = 0, failedUnread = 0, inMotion = 0, finishedUnread = 0 } = signal ?? {}
  if (needsYou > 0) return needsYou === 1 ? '1 task needs you' : `${needsYou} tasks need you`
  if (failedUnread > 0) return unreadWords({ failedUnread, finishedUnread })
  if (workingUnknown) return finishedUnread > 0 ? unreadWords({ failedUnread, finishedUnread }) : 'counts unknown'
  if (inMotion > 0) return `${inMotion} working`
  return finishedUnread > 0 ? unreadWords({ failedUnread, finishedUnread }) : 'idle'
}

/** The unread results of a row in words, when its state fact does not say them. Else null. */
export function projectAside(row: Pick<SwitchProject, 'signal' | 'known' | 'workingUnknown'>): string | null {
  const need = projectNeed(row)
  if (!need || need.failedUnread + need.finishedUnread === 0) return null
  const results = unreadWords(need)
  return results === projectFact(row) ? null : results
}

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean)

/** Does every word of `query` occur in `text`? An empty query matches. */
export function matchesQuery(text: string, query: string): boolean {
  const haystack = text.toLowerCase()
  return words(query).every((word) => haystack.includes(word))
}

/** The rows whose name or host name has the words of `query`. A host stays for its own name. */
export function filterSwitchList({ allHosts, needYou, results, hosts }: SwitchList, query: string): SwitchList {
  if (words(query).length === 0) return { allHosts, needYou, results, hosts }
  const matching = (rows: readonly SwitchProject[]) => rows.filter((row) => matchesQuery(`${row.project.name} ${row.hostLabel}`, query))
  return {
    allHosts: matchesQuery('All hosts', query) ? allHosts : null,
    needYou: matching(needYou),
    results: matching(results),
    hosts: hosts.map((host) => ({
      ...host, projects: matching(host.projects),
      allProjects: matchesQuery(`All projects on ${host.label}`, query) ? host.allProjects : null,
    })).filter((host) => host.projects.length > 0 || host.allProjects !== null || matchesQuery(host.label, query)),
  }
}

/**
 * The whole stored order after a reorder of only some projects: `visible` in its new order takes the
 * places its projects had, and every other project keeps its place. The store writes the whole
 * order, so a list that hides projects must not write only its own rows.
 */
export function placeVisibleOrder(all: readonly string[], visible: readonly string[]): string[] {
  const moved = new Set(visible)
  const next = visible.filter((id) => all.includes(id))[Symbol.iterator]()
  return all.map((id) => moved.has(id) ? next.next().value ?? id : id)
}

/** What the bar's host chip says of each host state. Null has no chip: the host is well, or its
 *  state ends without the user or was the user's choice. */
const HOST_HEALTH: Record<HostState, BarHost['health'] | null> = {
  connected: null,
  connecting: null,
  paused: null,
  unreachable: 'offline',
  'needs-node': 'offline',
  'not-hosted': 'offline',
  'identity-changed': 'offline',
  'cannot-persist': 'offline',
  'version-mismatch': 'degraded',
  'several-servers': 'degraded',
}

/** The one host the bar names: an offline host before a degraded one, then the order of the list. */
export function barHost(hosts: readonly Pick<HostProjectsEntry, 'id' | 'label' | 'state' | 'previousState'>[]): (BarHost & { id: string }) | null {
  const unwell = orderHosts(hosts).flatMap(({ id, label, state, previousState }) => {
    const health = HOST_HEALTH[state === 'connecting' ? (previousState ?? state) : state]
    return health ? [{ id, name: label, health }] : []
  })
  return unwell.find(({ health }) => health === 'offline') ?? unwell[0] ?? null
}
