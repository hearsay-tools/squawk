import type { HostProjectsEntry, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import type { HostsData, MobileProjectNav } from '@/components/mobile-projects'
import type { BarHost } from '@/components/station-bar/bar-controls'
import { orderHosts } from '@/lib/host-state'
import { sumSignals, type ProjectSignal } from '@/lib/project-signal'
import { remoteProjectSignal } from '@/lib/remote-project-signal'
import { scopedSignal } from '@/lib/signal-scope'
import type { ElsewhereSignal } from '@/lib/station-model'

/**
 * What the project switch lists (`.ai/specs/2026-12-18-four-stations-shell.md` §4). Pure: the
 * caller supplies the shell's project data and where the user is.
 */

/** The name of the server the user opened the cockpit on, in every list of hosts. */
const THIS_SERVER = 'This server'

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
  current: boolean
}

/** The workspace scope of one server: the pages of all its projects, with their summed counts. */
export interface SwitchAllProjects {
  hostId: string | null
  hostLabel: string
  open: boolean
  signal: ProjectSignal | undefined
  known: boolean
  current: boolean
}

export interface SwitchHost {
  /** Null is This server. */
  id: string | null
  label: string
  open: boolean
  /** Absent for This server, which answers this page. */
  state: HostState | undefined
  /** The projects that are not in the Need you group. */
  projects: readonly SwitchProject[]
  /** Null while a server that is not open has no project to show, and when the search excludes it. */
  allProjects: SwitchAllProjects | null
  /** Why the group lists no project, or null when it lists one or has nothing to say. */
  note: string | null
}

export interface SwitchList {
  needYou: readonly SwitchProject[]
  hosts: readonly SwitchHost[]
}

export function switchList(nav: MobileProjectNav, { currentProjectId, activeHostId }: {
  /** Null on All projects. */
  currentProjectId: string | null
  /** The saved host the cockpit shows, or null on This server (`getActiveHostId`). */
  activeHostId: string | null
}): SwitchList {
  const openRows = (hostId: string | null, hostLabel: string): SwitchProject[] => nav.projects.map((project) => ({
    ...rowOf(hostId, hostLabel, project), open: true, current: project.id === currentProjectId,
    signal: nav.signals?.get(project.id), known: nav.signals !== null && !nav.unread?.includes(project.id),
  }))
  const servers = serversOf(nav.hostsData, activeHostId).map(({ projects, ...server }) => ({
    ...server, open: server.id === activeHostId, answered: projects !== null,
    rows: server.id === activeHostId ? openRows(server.id, server.label) : otherRows(server, projects ?? [], nav.hostsData),
  }))
  const needYou = byNeed(servers.flatMap(({ rows }) => rows).filter(needsLook))
  const taken = new Set(needYou.map((row) => row.key))
  return {
    needYou,
    hosts: servers.map(({ rows, answered, ...server }) => ({
      ...server,
      projects: rows.filter((row) => !taken.has(row.key)),
      allProjects: allProjectsOf(server, rows, nav, currentProjectId),
      note: emptyNote(server.state, answered || server.open, rows.length, rows.some((row) => !taken.has(row.key))),
    })),
  }
}

function allProjectsOf({ id, label, open }: Pick<SwitchHost, 'id' | 'label' | 'open'>, rows: readonly SwitchProject[], nav: MobileProjectNav, currentProjectId: string | null): SwitchAllProjects | null {
  const row = { hostId: id, hostLabel: label, open }
  if (open) return { ...row, signal: scopedSignal(nav, { kind: 'workspaceNeedsYou' }) ?? undefined, known: allProjectsKnown(nav, currentProjectId), current: currentProjectId === null }
  if (rows.length === 0) return null
  return { ...row, signal: sumSignals(rows.map(({ signal }) => signal)), known: rows.every(({ known }) => known), current: false }
}

/** Are the counts of the open server's All projects known? The open project's own list alone is not enough. */
export function allProjectsKnown({ projects, signals, unread = [] }: MobileProjectNav, currentProjectId: string | null): boolean {
  if (signals === null) return false
  return unread.length === 0 || projects.some(({ id }) => id !== currentProjectId && !unread.includes(id))
}

type Server = { id: string | null; label: string; state: HostState | undefined; projects: readonly ProjectListEntry[] | null }

/** This server first, then the saved hosts in the one order every host list has. */
function serversOf(hostsData: HostsData | undefined, activeHostId: string | null): Server[] {
  const saved = orderHosts(hostsData?.hosts ?? [])
  const servers: Server[] = [
    { id: null, label: THIS_SERVER, state: undefined, projects: hostsData?.localProjects ?? [] },
    ...saved.map(({ id, label, state, projects }) => ({ id, label, state, projects })),
  ]
  // The open host left the saved list, or the list has not loaded: its projects still show.
  if (!servers.some((server) => server.id === activeHostId)) servers.push({ id: activeHostId, label: activeHostId ?? '', state: undefined, projects: [] })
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

function emptyNote(state: HostState | undefined, answered: boolean, total: number, listed: boolean): string | null {
  if (listed) return null
  if (total > 0) return 'All its projects are under Need you'
  // The header already says why a host that is not connected has none.
  if (state !== undefined && state !== 'connected') return null
  return answered ? 'No projects' : 'Could not load projects'
}

function needsLook(row: SwitchProject): boolean {
  return !row.current && projectNeed(row) !== null
}

/**
 * The tasks that need the user first, the longest wait first; then the projects with only an unread
 * failed result, the oldest failure first. A project without the time is last in its part, and
 * projects with equal times keep the order of the list.
 */
function byNeed(rows: readonly SwitchProject[]): SwitchProject[] {
  const rank = ({ signal }: SwitchProject): [part: number, since: number] => {
    const waits = (signal?.needsYou ?? 0) > 0
    const since = Date.parse((waits ? signal?.needsYouSince : signal?.failedUnreadSince) ?? '')
    return [waits ? 0 : 1, Number.isNaN(since) ? Number.MAX_VALUE : since]
  }
  return rows.map((row) => ({ row, rank: rank(row) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1])
    .map(({ row }) => row)
}

/** The counts a row draws, as the elsewhere chip draws them. Null when nothing asks for the user. */
export function projectNeed({ signal, known }: Pick<SwitchProject, 'signal' | 'known'>): ElsewhereSignal | null {
  if (!known || !signal || signal.needsYou + signal.failedUnread === 0) return null
  return { needsYou: signal.needsYou, failedUnread: signal.failedUnread }
}

/** The one state fact of a row, in words that name the unit. */
export function projectFact({ signal, known }: Pick<SwitchProject, 'signal' | 'known'>): string {
  if (!known) return 'counts unknown'
  const { needsYou = 0, failedUnread = 0, inMotion = 0, finishedUnread = 0 } = signal ?? {}
  if (needsYou > 0) return needsYou === 1 ? '1 task needs you' : `${needsYou} tasks need you`
  if (failedUnread > 0) return failedWords(failedUnread)
  if (inMotion > 0) return `${inMotion} working`
  return finishedUnread > 0 ? `${finishedUnread} unread ${finishedUnread === 1 ? 'result' : 'results'}` : 'idle'
}

export const failedWords = (count: number) => `${count} failed ${count === 1 ? 'result' : 'results'} unread`

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean)

/** Does every word of `query` occur in `text`? An empty query matches. */
export function matchesQuery(text: string, query: string): boolean {
  const haystack = text.toLowerCase()
  return words(query).every((word) => haystack.includes(word))
}

/** The rows whose name or host name has the words of `query`. A host stays for its own name. */
export function filterSwitchList({ needYou, hosts }: SwitchList, query: string): SwitchList {
  if (words(query).length === 0) return { needYou, hosts }
  const matching = (rows: readonly SwitchProject[]) => rows.filter((row) => matchesQuery(`${row.project.name} ${row.hostLabel}`, query))
  return {
    needYou: matching(needYou),
    hosts: hosts.map((host) => ({
      ...host, projects: matching(host.projects),
      allProjects: matchesQuery(`All projects ${host.label}`, query) ? host.allProjects : null,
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
