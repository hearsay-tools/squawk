import { ExternalLinkIcon, ServerIcon } from 'lucide-react'
import * as React from 'react'
import { useLocation } from 'react-router'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { AddProjectMenu } from '@/components/add-project-menu'
import { SearchIcon } from '@/components/design-icons'
import { HostHomeLink } from '@/components/host-home-link'
import { HostStatePill } from '@/components/host-state-pill'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { ReorderableProjects, type ProjectSort } from '@/components/project-switch/reorderable-projects'
import { AllProjectsRow, SWITCH_LINK_SLOT, SwitchRow, type SwitchStation } from '@/components/project-switch/switch-row'
import { CheckGlyph, CrossGlyph, DiamondGlyph } from '@/components/station-bar/station-glyph'
import { getActiveHostId, localWorkspace } from '@/lib/host-context'
import type { ProjectSwitchTarget } from '@/lib/project-switch'
import { filterSwitchList, matchesQuery, placeVisibleOrder, switchList, type SwitchAllProjects, type SwitchHost, type SwitchList, type SwitchProject } from '@/lib/project-switch-model'
import { stationOfPathname, type StationId } from '@/lib/station-model'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

/** The cockpit has no page for hosts: `hsq host` manages them, and the guide says how. */
const MANAGE_HOSTS_URL = 'https://github.com/hearsay-tools/squawk/blob/main/docs/remote-access.md#remote-execution-hosts-hsq-host'

const HEADING_CLASS = 'flex min-h-8 items-center gap-2 px-2 text-xs font-medium text-soft-foreground'
const FOOTER_CLASS = 'inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring touch:h-tap'

/** The open server's row before the registry answers. */
const LOADING_ALL_PROJECTS: Omit<SwitchAllProjects, 'current'> = { hostId: null, hostLabel: '', open: true, signal: undefined, known: false }

export interface ProjectSwitchPanelProps {
  /** The shell's projects, signals and hosts. Null until the registry answers. */
  nav: MobileProjectNav | null
  /** The open project, or null on All projects. */
  currentProjectId: string | null
  /** `useProjectSwitch`: where a project of the open server goes, and the click that verifies it. */
  projectTarget: (projectId: string) => ProjectSwitchTarget
  onSwitchProject: (projectId: string) => void
  /** Writes the whole project order. Undefined while it cannot be written (`canReorder`). */
  onReorder?: ((ids: readonly string[]) => void) | undefined
  /** Scroll to this host: the panel was opened from the host chip. */
  atHost?: string | null | undefined
  /** The user chose a project. */
  onClose: () => void
  className?: string | undefined
}

/**
 * The content of the project switch (`.ai/specs/2026-12-18-four-stations-shell.md` §4). Its
 * container (a popover, a sheet) focuses the search field, closes on Escape and returns the focus.
 * The rows are links, visited with the arrow keys from the field.
 */
export function ProjectSwitchPanel({ nav, currentProjectId, projectTarget, onSwitchProject, onReorder, atHost, onClose, className }: ProjectSwitchPanelProps) {
  const now = useNow(30_000)
  const { pathname, search } = useLocation()
  const here = stationOfPathname(pathname)
  const local = localWorkspace(search)
  const panel = React.useRef<HTMLDivElement>(null)
  const [query, setQuery] = React.useState('')
  const all = React.useMemo(() => nav && switchList(nav, { currentProjectId, activeHostId: getActiveHostId(), local }), [nav, currentProjectId, local])
  const list = React.useMemo(() => all && filterSwitchList(all, query), [all, query])
  const lead = list && [...list.needYou, ...list.results, ...list.hosts.flatMap((host) => host.projects)][0]
  const leadHost = lead ? undefined : leadAllProjects(list?.hosts ?? [])

  React.useEffect(() => {
    if (!atHost) return
    // The container limits the height only after it has placed the panel.
    const frame = requestAnimationFrame(() => {
      const groups = [...panel.current?.querySelectorAll<HTMLElement>('[data-slot="switch-host"]') ?? []]
      groups.find((group) => group.dataset.hostId === atHost)?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [atHost])

  const renderRow = (row: SwitchProject, station?: SwitchStation, sort?: ProjectSort) => (
    <SwitchRow
      key={row.key} row={row} station={station} here={here} lead={row === lead} target={projectTarget(row.project.id)}
      now={now} sort={sort} onSwitchProject={onSwitchProject} onClose={onClose}
    />
  )

  return (
    <div ref={panel} data-slot="project-switch-panel" onKeyDown={(event) => { if (panel.current) moveInList(event, panel.current) }} className={cn('group/switch flex min-h-0 flex-col', className)}>
      <label data-slot="picker-search" className="flex h-tap shrink-0 items-center gap-2 border-b border-border px-4">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-soft-foreground" />
        <input
          type="text" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Find a project or host" aria-label="Find a project or host"
          autoComplete="off" spellCheck={false}
          className="h-full min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-soft-foreground md:text-sm"
        />
      </label>
      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain p-2">
        {list?.allHosts ? <AllProjectsRow row={list.allHosts} here={here} showHost={false} allHosts lead={!lead && !leadHost} onClose={onClose} /> : null}
        {list?.needYou.length ? (
          <Group heading={<><DiamondGlyph className="text-semantic-amber" />Need you</>} label="Need you" slot="switch-need-you">
            {list.needYou.map((row) => renderRow(row, 'needs-you'))}
          </Group>
        ) : null}
        {list?.results.length ? (
          <Group heading={<><ResultGlyphs rows={list.results} />Unread results</>} label="Unread results" slot="switch-results">
            {list.results.map((row) => renderRow(row, 'finished'))}
          </Group>
        ) : null}
        {list?.hosts.map((host) => {
          const connected = Boolean(all?.allHosts)
          const workspace = host.allProjects && <AllProjectsRow row={host.allProjects} here={here} showHost={connected} lead={host === leadHost} onClose={onClose} />
          return (
            <Group key={host.id ?? 'local'} hostId={host.id} heading={<HostHeading host={host} connected={connected} />} label={host.label} slot="switch-host">
              {connected && workspace}
              {host.open
                ? <OpenProjects host={host} nav={nav} searching={query.trim() !== ''} onReorder={onReorder} renderRow={renderRow} />
                : host.projects.map((row) => renderRow(row))}
              {host.note ? <p className="px-2 py-1 text-xs text-soft-foreground">{host.note}</p> : null}
              {!connected && workspace}
            </Group>
          )
        })}
        {list ? <NoMatch list={list} /> : <LoadingProjects here={here} query={query} current={currentProjectId === null} onClose={onClose} />}
        {nav?.hostsData?.warning ? <p role="alert" className="px-2 py-1 text-xs text-muted-foreground">{nav.hostsData.warning}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-border p-2">
        <AddProjectMenu className={FOOTER_CLASS} iconClassName="size-3.5" />
        <a href={MANAGE_HOSTS_URL} target="_blank" rel="noreferrer" data-slot="manage-hosts" aria-label="Manage hosts: open the guide in a new tab" title="Open the guide in a new tab" className={FOOTER_CLASS}>
          Manage hosts
          <ExternalLinkIcon aria-hidden="true" className="size-3" />
        </a>
        <span aria-hidden="true" className="ms-auto px-2 text-xs text-soft-foreground max-md:hidden">↑ ↓ move · Enter open</span>
      </div>
    </div>
  )
}

/** The marks of the outcomes in the group, as its rows draw them. */
function ResultGlyphs({ rows }: { rows: readonly SwitchProject[] }) {
  return (
    <span className="flex items-center gap-1">
      {rows.some(({ signal }) => signal?.failedUnread) ? <CrossGlyph className="text-semantic-red" /> : null}
      {rows.some(({ signal }) => signal?.finishedUnread) ? <CheckGlyph className="text-semantic-green" /> : null}
    </span>
  )
}

/** Enter opens All projects only when no project matches: that of the open server before another. */
function leadAllProjects(hosts: readonly SwitchHost[]): SwitchHost | undefined {
  const found = hosts.filter((host) => host.allProjects)
  return found.find((host) => host.open) ?? found[0]
}

function NoMatch({ list }: { list: SwitchList }) {
  if (list.allHosts || list.hosts.length > 0) return null
  return <p role="status" className="px-2 py-6 text-center text-sm text-muted-foreground">Nothing matches.</p>
}

/** Before the registry answers, the open server's All projects is the one place to go. */
function LoadingProjects({ here, query, current, onClose }: { here: StationId | null; query: string; current: boolean; onClose: () => void }) {
  return (
    <>
      <p className="px-2 py-6 text-center text-sm text-muted-foreground">Loading projects…</p>
      {matchesQuery('All projects', query) ? <AllProjectsRow row={{ ...LOADING_ALL_PROJECTS, current }} here={here} showHost={false} lead onClose={onClose} /> : null}
    </>
  )
}

function Group({ heading, label, slot, hostId, children }: { heading: React.ReactNode; label: string; slot: string; hostId?: string | null; children: React.ReactNode }) {
  return (
    <section aria-label={label} data-slot={slot} data-host-id={hostId === undefined ? undefined : hostId ?? 'local'} className="border-t border-border pt-1 first:border-t-0 first:pt-0">
      <div className={HEADING_CLASS}>{heading}</div>
      {children}
    </section>
  )
}

function HostHeading({ host, connected }: { host: SwitchHost; connected: boolean }) {
  return (
    <>
      <ServerIcon aria-hidden="true" className="size-[1.25em] shrink-0 text-accent-text" />
      <HostHomeLink connected={connected} hostId={host.id} state={host.state} active={host.open} className="min-w-0 truncate rounded-sm font-mono text-accent-text uppercase active:text-foreground touch:min-w-tap touch:py-[14px] pointer-hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">{host.label}</HostHomeLink>
      {host.state ? <HostStatePill state={host.state} className="ms-auto shrink-0 px-2 py-px" /> : null}
    </>
  )
}

/** The projects of the open server, in the order the user gave them. */
function OpenProjects({ host, nav, searching, onReorder, renderRow }: {
  host: SwitchHost
  nav: MobileProjectNav | null
  searching: boolean
  onReorder: ((ids: readonly string[]) => void) | undefined
  renderRow: (row: SwitchProject, station?: SwitchStation, sort?: ProjectSort) => React.ReactNode
}) {
  const rows = React.useRef<HTMLDivElement>(null)
  const registry = nav?.projects
  const listed = JSON.stringify(host.projects.map((row) => row.project.id))
  // The same array until the order or the membership changes: a new one drops the drop just made.
  const projects = React.useMemo(() => {
    const ids = new Set<string>(JSON.parse(listed) as string[])
    return registry?.filter((project) => ids.has(project.id)) ?? []
  }, [registry, listed])
  const write = registry && onReorder && !searching ? (visible: readonly string[]) => onReorder(placeVisibleOrder(registry.map(({ id }) => id), visible)) : undefined
  return (
    <div ref={rows}>
      <ReorderableProjects
        projects={projects} onReorder={write} list={rows}
        renderProject={(project: ProjectListEntry, sort) => {
          const row = host.projects.find((entry) => entry.project.id === project.id)
          return row ? renderRow(row, undefined, sort) : null
        }}
      />
    </div>
  )
}

/** The arrow keys walk from the field through the rows and back; Enter in the field opens the lead
 *  row. Keys on any other control, such as a grip that reorders, stay with it. */
function moveInList(event: React.KeyboardEvent<HTMLElement>, panel: HTMLElement): void {
  const field = panel.querySelector('input')
  const links = [...panel.querySelectorAll<HTMLElement>(`[data-slot="${SWITCH_LINK_SLOT}"]`)]
  const at = links.indexOf(event.target as HTMLElement)
  if ((at === -1 && event.target !== field) || event.nativeEvent.isComposing) return
  if (event.key === 'Enter' && at === -1) {
    event.preventDefault()
    panel.querySelector<HTMLElement>('[data-lead]')?.click()
    return
  }
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (step === undefined) return
  event.preventDefault()
  const next = at + step
  if (next === -1) field?.focus()
  else links[next]?.focus()
}
