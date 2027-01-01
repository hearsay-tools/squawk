import type { MouseEvent, ReactNode } from 'react'
import { Link as RouterLink } from 'react-router'

import { LayersIcon } from '@/components/design-icons'
import { dragClass, ProjectGrip, type ProjectSort } from '@/components/project-switch/reorderable-projects'
import { ProjectMenu } from '@/components/sidebar-project-header'
import { ElsewhereCounts } from '@/components/station-bar/station-glyph'
import { followProject, isPlainClick } from '@/lib/follow-project'
import { shortAge } from '@/lib/format'
import { hostPrefixedHref, hostProjectHref, workspaceStationPath } from '@/lib/host-context'
import { projectInitials, type ProjectSignal } from '@/lib/project-signal'
import type { ProjectSwitchTarget } from '@/lib/project-switch'
import { projectAside, projectFact, projectNeed, type SwitchAllProjects, type SwitchProject } from '@/lib/project-switch-model'
import { scopeTo } from '@/lib/project-router'
import { STATION_NAMES, stationPathIn, type StationId } from '@/lib/station-model'
import { cn } from '@/lib/utils'

/** The station that a row of a group above the hosts opens. */
export type SwitchStation = Extract<StationId, 'needs-you' | 'finished'>

/** Marks the links that the arrow keys visit. */
export const SWITCH_LINK_SLOT = 'switch-link'

/** `lead` is the row that Enter in the search field opens: it wears the hover fill while the field
 *  has focus. Every row keeps the end free for the grip, so the facts of all rows end at one line;
 *  a finger's grip is 44px wide. */
const linkClass = (lead: boolean) => cn(
  'flex min-h-tap min-w-0 flex-1 items-center gap-3 rounded-md py-1 ps-2 pe-6 touch:pe-12 text-start text-[13px] text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
  lead && 'group-has-[input:focus]/switch:bg-muted',
)

/** The row of the open page, with the edge mark that the Ground menu gives its own. */
const CURRENT_CLASS = 'relative bg-muted before:pointer-events-none before:absolute before:inset-y-1 before:start-0 before:w-0.5 before:rounded-full before:bg-foreground'

const linkProps = (lead: boolean, current: boolean) => ({
  'data-slot': SWITCH_LINK_SLOT,
  'data-lead': lead ? '' : undefined,
  'aria-current': current ? 'page' as const : undefined,
  className: linkClass(lead),
})

/** What a row draws: the mark, the name, a muted second line, and either the counts that ask for
 *  the user or one muted fact. The fact names the unit of the counts, so then it leads the line. */
function RowBody({ mark, name, details, signal, known, workingUnknown, now, end }: {
  mark: ReactNode
  name: string
  details: readonly ReactNode[]
  signal: ProjectSignal | undefined
  known: boolean
  workingUnknown: boolean | undefined
  now: number
  end?: ReactNode
}) {
  const need = projectNeed({ signal, known })
  const fact = projectFact({ signal, known, workingUnknown })
  const aside = projectAside({ signal, known, workingUnknown })
  const line = [need ? fact : null, ...details].filter(Boolean)
  const age = need?.needsYou ? shortAge(signal?.needsYouSince, now) : ''
  return (
    <>
      <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-sm border border-border bg-muted text-xs leading-none font-semibold text-muted-foreground">{mark}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn('truncate font-semibold', !known && 'text-muted-foreground')}>{name}</span>
        {line.length > 0 ? (
          <span className="truncate text-xs text-soft-foreground">
            {line.map((part, index) => <span key={index}>{index > 0 ? ' · ' : null}{part}</span>)}
            {aside ? <span className="sr-only">, {aside}</span> : null}
          </span>
        ) : null}
      </span>
      {need ? (
        <span className="flex shrink-0 items-center gap-2 text-xs">
          <ElsewhereCounts signal={need} />
          {age ? <span data-slot="switch-age" className="text-muted-foreground tabular-nums">{age}</span> : null}
          {end}
        </span>
      ) : <span className="shrink-0 text-xs text-soft-foreground">{fact}</span>}
    </>
  )
}

/** One project. Its link is a route change on the open server and a page load on another host. */
export function SwitchRow({ row, station, here, lead, target, now, sort, onSwitchProject, onClose }: {
  row: SwitchProject
  /** The row is in the group of this station, not under its host: it opens the station and names the host. */
  station?: SwitchStation | undefined
  /** The station of the open page: a row under its host opens the same one. `target` knows it. */
  here: StationId | null
  lead: boolean
  target: ProjectSwitchTarget
  now: number
  sort?: ProjectSort | undefined
  onSwitchProject: (projectId: string) => void
  onClose: () => void
}) {
  const { project, current } = row
  const to = station ? { href: String(scopeTo(project.id, `/${station}`)), verify: false } : target
  const base = linkProps(lead, current)
  // The menu of the open project keeps the grip's room itself.
  const link = current ? { ...base, className: cn(base.className, 'touch:pe-2') } : base
  const body = (
    <RowBody
      mark={projectInitials(project.name)} name={project.name} signal={row.signal} known={row.known} workingUnknown={row.workingUnknown} now={now}
      end={station ? <StationHint station={station} lead={lead} /> : null}
      details={[station ? row.hostLabel : null, project.branch ? <span data-slot="switch-branch" className="font-mono">{project.branch}</span> : null, current ? 'you are here' : null]}
    />
  )
  return (
    <div
      ref={sort?.setNodeRef}
      style={sort?.style}
      {...sort?.listeners}
      data-slot="switch-project"
      data-host-id={row.hostId ?? 'local'}
      data-project-id={project.id}
      data-dragging={sort?.isDragging ? '' : undefined}
      className={cn('group/row relative flex items-center rounded-md', current && CURRENT_CLASS, dragClass(sort))}
    >
      {row.open ? (
        <RouterLink {...link} to={to.href} onClick={(event) => followProject(event, project.id, to, { onSwitchProject, onSelectProject: onClose })}>{body}</RouterLink>
      ) : (
        <a {...link} href={hostProjectHref(row.hostId, project.id) + (station ?? (here ? stationPathIn(here, project).slice(1) : ''))} onClick={closeOn(onClose)}>{body}</a>
      )}
      {current ? <ProjectMenu projectId={project.id} triggerClassName="me-6 size-7 touch:me-12 touch:size-tap" /> : null}
      {sort ? <ProjectGrip slot="switch-grip" name={project.name} sort={sort} /> : null}
    </div>
  )
}

/** Where the row goes, in words while it is the one that a click or Enter opens. */
function StationHint({ station, lead }: { station: SwitchStation; lead: boolean }) {
  return (
    <span className={cn(
      'w-12 text-end text-muted-foreground max-md:sr-only',
      'opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100',
      lead && 'group-has-[input:focus]/switch:opacity-100',
    )}>{STATION_NAMES[station].name}</span>
  )
}

const closeOn = (onClose: () => void) => (event: MouseEvent) => { if (isPlainClick(event)) onClose() }

/** Every project of one server. As with a project, another server is a page load. It keeps the
 *  station of the open page. */
export function AllProjectsRow({ row, here, showHost, allHosts = false, lead, onClose }: {
  row: SwitchAllProjects
  here: StationId | null
  /** Name this server in the second line: the list has the same row for another server. */
  showHost: boolean
  allHosts?: boolean
  lead: boolean
  onClose: () => void
}) {
  const { hostId, current } = row
  const to = workspaceStationPath(here ? stationPathIn(here, null) : '/needs-you', showHost && hostId === null)
  const link = { ...linkProps(lead, current), onClick: closeOn(onClose) }
  const named = hostId !== null && !row.open
  const body = (
    <RowBody
      mark={<LayersIcon className={cn('size-[1.2em]', allHosts && 'text-accent-text')} />} name={allHosts ? 'All hosts' : named ? `All projects on ${row.hostLabel}` : 'All projects'} signal={row.signal} known={row.known} workingUnknown={row.workingUnknown} now={0}
      details={[showHost && !named ? row.hostLabel : null, current ? 'you are here' : null]}
    />
  )
  return (
    <div data-slot={allHosts ? 'switch-all-hosts' : 'switch-all-projects'} data-host-id={allHosts ? undefined : hostId ?? 'local'} className={cn('flex rounded-md', current && CURRENT_CLASS)}>
      {row.open
        ? <RouterLink {...link} to={to}>{body}</RouterLink>
        : <a {...link} href={hostId === null ? to : hostPrefixedHref(hostId, to)}>{body}</a>}
    </div>
  )
}
