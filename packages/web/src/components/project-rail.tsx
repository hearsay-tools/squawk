import { GripVerticalIcon, PanelLeftCloseIcon, PanelLeftOpenIcon } from 'lucide-react'
import * as React from 'react'
import { Link as RouterLink, useLocation } from 'react-router'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { AddProjectMenu } from '@/components/add-project-menu'
import { ShellSidebarWidthContext } from '@/components/shell-contexts'
import { ActivityIcon } from 'lucide-react'
import { LayersIcon, PlusIcon, Settings2Icon } from '@/components/design-icons'
import { FOOTER_ICON_ACTIVE_CLASS } from '@/components/nav-row-styles'
import { useTheme } from '@/components/theme-provider'
import { ThemeToggle } from '@/components/theme-toggle'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { pathnameProjectId, scopeTo } from '@/lib/project-router'
import type { ProjectSwitchTarget } from '@/lib/project-switch'
import { AttentionBadge } from '@/components/signal-pill'
import { scopedSignal } from '@/lib/signal-scope'
import { ProjectStateWords } from '@/components/project-state-words'
import { RailHostsContent, RailHostsWarning, type RailHostsData } from '@/components/rail-hosts'
import { projectInitials, projectSignalLabel, type ProjectSignal } from '@/lib/project-signal'
import {
  PROJECT_RAIL_COLLAPSED_WIDTH,
  PROJECT_RAIL_EXPANDED_WIDTH,
  railCanExpand,
  readStoredRailExpanded,
  writeStoredRailExpanded,
} from '@/lib/project-rail-expanded'
import { cn } from '@/lib/utils'

const SortableRailProjects = React.lazy(() => import('./project-rail-sortable'))

/**
 * The project rail (#618): a 60px, workspace-level column left of the desktop sidebar. Every
 * registered project gets a mark, and every mark carries the attention badge: one counter for its
 * most urgent state (amber needs you, red failed, violet working, green finished) and one dot for
 * the next (`AttentionBadge`, hearsay-tools/squawk#4882). The sidebar next to it stays
 * project-level. The whole column is `md`-up; below it the drawer carries the same signal (slice 4).
 *
 * On a wide screen it unfolds (#711) to 232px: the same marks and badges beside each project's full
 * name and its state in words, the mobile drawer's row at desktop scale. One toggle at the top of
 * the bottom group switches; the choice is per browser (`lib/project-rail-expanded.ts`), and a
 * window too narrow to keep the main column at 640px shows the collapsed rail with no toggle.
 *
 * Presentational: it takes the registry rows and the four counts per project. `ProjectRailContainer`
 * wires the live data. The counts come from `lib/project-signal.ts`; nothing here decides what a
 * run means.
 *
 * Projects are sortable in both widths (hearsay-tools/cezarion#438, port of open-mercato/cezar#952):
 * a pointer drags the whole row once it has moved a few pixels, so a plain click stays a click.
 * The keyboard lifts from one control per row — the mark's link when collapsed (Space; Enter still
 * navigates), the grip when expanded — then arrows move and Space drops. The order itself lives in
 * the workspace ui-state (`lib/use-project-order.ts`) and arrives here already applied.
 */

/** What a row needs from the rail's `useSortable` call. Absent when the rail cannot reorder. */
export type RailSort = {
  setNodeRef: (element: HTMLElement | null) => void
  setActivatorNodeRef: (element: HTMLElement | null) => void
  style: React.CSSProperties
  /** Pointer and keyboard listeners, on the row wrapper: pointerdown from anywhere in the row
   *  bubbles up to it, and dnd-kit only lifts on a key when the target is the activator. */
  listeners: Record<string, unknown> | undefined
  /** dnd-kit's aria attributes, for the activator. */
  attributes: Record<string, unknown>
  isDragging: boolean
  position: number
  total: number
}

/** The lifted row, faded in place and above its neighbours (no overlay copy: the row moves). */
function dragClass(sort: RailSort | undefined) {
  // No iOS link callout on a sortable row: a long press there lifts the project instead.
  if (sort === undefined) return undefined
  return sort.isDragging ? 'relative z-10 opacity-40 [-webkit-touch-callout:none]' : '[-webkit-touch-callout:none]'
}

/** One project's row: 52px tall so the badge's counter and dot never touch its neighbours. */
function ProjectMark({
  project,
  signal,
  known,
  current,
  target,
  onSwitchProject,
  onSelectProject,
  sort,
}: {
  project: ProjectListEntry
  signal: ProjectSignal | undefined
  known: boolean
  current: boolean
  /** Where the mark goes: the project's remembered page, or its home. */
  target: ProjectSwitchTarget
  onSwitchProject?: ((projectId: string) => void) | undefined
  onSelectProject?: ((projectId: string) => void) | undefined
  sort?: RailSort | undefined
}) {
  const label = projectSignalLabel(project.name, signal, { unknown: !known })
  return (
    <div
      ref={sort?.setNodeRef}
      style={sort?.style}
      {...sort?.listeners}
      data-slot="rail-project"
      data-project-id={project.id}
      data-dragging={sort?.isDragging ? '' : undefined}
      className={cn('relative flex h-[52px] w-full shrink-0 items-center justify-center', dragClass(sort))}
    >
      {current ? (
        // The current project's bar on the rail's left edge, vertically centred on the mark.
        <span aria-hidden="true" data-slot="rail-current-bar" className="absolute top-1/2 left-0 h-5 w-[3px] -translate-y-1/2 rounded-r-[2px] bg-foreground" />
      ) : null}
      <div className="relative size-9">
        <RouterLink
          ref={sort?.setActivatorNodeRef}
          // The link stays a link: only the reorder instructions join it, never dnd-kit's
          // `role="button"`. No room for a grip at 60px, so Space on the mark lifts it.
          aria-describedby={sort?.attributes['aria-describedby'] as string | undefined}
          to={target.href}
          onClick={(event) => {
            // New-tab/window gestures must not change the sidebar in this window.
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            onSelectProject?.(project.id)
            if (target.verify && onSwitchProject) {
              event.preventDefault()
              onSwitchProject(project.id)
            }
          }}
          aria-label={label}
          title={label}
          aria-current={current ? 'page' : undefined}
          className={cn(
            'flex size-full items-center justify-center rounded-[9px] border text-[12px] leading-none font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
            current
              ? 'border-soft-foreground bg-sidebar-row-selected text-foreground'
              : 'border-border bg-muted text-muted-foreground hover:text-foreground',
          )}
        >
          {projectInitials(project.name)}
        </RouterLink>
        <AttentionBadge signal={signal} />
      </div>
    </div>
  )
}

/** Names and state words mount with the expanded rail and fade in after its width settles. */
const TEXT_IN = 'motion-safe:rail-text-in'

/** The expanded rail's project row (#711): 52px, the collapsed rail's mark on the left (same badge,
 *  same positions), the full name and at most two state words. The whole row is the link. */
function ExpandedProjectRow({
  project,
  signal,
  known,
  current,
  target,
  onSwitchProject,
  onSelectProject,
  sort,
}: {
  project: ProjectListEntry
  signal: ProjectSignal | undefined
  known: boolean
  current: boolean
  /** Where the mark goes: the project's remembered page, or its home. */
  target: ProjectSwitchTarget
  onSwitchProject?: ((projectId: string) => void) | undefined
  onSelectProject?: ((projectId: string) => void) | undefined
  sort?: RailSort | undefined
}) {
  // The words are on screen, so no tooltip; the accessible name still spells all four counts.
  const label = projectSignalLabel(project.name, signal, { unknown: !known })
  // The badge's ring is the surface under them, so the cut-out follows the row's fill.
  const ring = current ? 'border-sidebar-row-selected' : 'border-background group-hover:border-sidebar-row-hover'
  return (
    <div
      ref={sort?.setNodeRef}
      style={sort?.style}
      {...sort?.listeners}
      data-slot="rail-project"
      data-project-id={project.id}
      data-dragging={sort?.isDragging ? '' : undefined}
      className={cn('group/row relative w-full shrink-0', dragClass(sort))}
    >
      <RouterLink
        to={target.href}
        onClick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          onSelectProject?.(project.id)
          if (target.verify && onSwitchProject) {
            event.preventDefault()
            onSwitchProject(project.id)
          }
        }}
        aria-label={label}
        aria-current={current ? 'page' : undefined}
        className={cn(
          // `pr-6` keeps the name clear of the grip, which sits over the row's right edge.
          'group flex h-[52px] w-full items-center gap-[10px] rounded-[8px] px-[6px] pr-6 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
          current ? 'bg-sidebar-row-selected' : 'hover:bg-sidebar-row-hover',
        )}
      >
        <span
          aria-hidden="true"
          data-slot="rail-mark"
          className={cn(
            // Fill `--sidebar` on the current row, as in the drawer: the collapsed rail's selected
            // fill would vanish into the row's.
            'relative flex size-9 shrink-0 items-center justify-center rounded-[9px] border text-[12px] leading-none font-semibold',
            current ? 'border-soft-foreground bg-sidebar text-foreground' : 'border-border bg-muted text-muted-foreground',
          )}
        >
          {projectInitials(project.name)}
          <AttentionBadge signal={signal} ring={ring} />
        </span>
        <span className={cn('flex min-w-0 flex-1 flex-col gap-px', TEXT_IN)}>
          <span data-slot="rail-project-name" className={cn('truncate text-[13.5px] leading-[18px] font-semibold', current ? 'text-foreground' : 'text-muted-foreground')}>
            {project.name}
          </span>
          {/* Two parts at most: a third is cut mid-word at 232px. The accessible name keeps all four. */}
          <ProjectStateWords
            signal={signal}
            known={known}
            current={current}
            maxParts={2}
            slot="rail-project-state"
            className="h-4 gap-x-[4px] overflow-hidden text-xs leading-4 whitespace-nowrap"
          />
        </span>
      </RouterLink>
      {sort ? <RailGrip name={project.name} sort={sort} /> : null}
    </div>
  )
}

/**
 * The expanded row's reorder handle: a real `<button>` carrying dnd-kit's attributes, which is
 * what makes Space-lift / arrows-move / Space-drop work without a pointer. A SIBLING of the row's
 * link, never a child — a button inside a link is invalid. Positioned over the row's right edge
 * so the row's hover fill runs under it.
 *
 * Ink only on hover or focus where hovering exists, so a list of projects does not read as a list
 * of grab handles; always visible under `(hover: none)`, where neither will ever happen.
 */
function RailGrip({ name, sort }: { name: string; sort: RailSort }) {
  return (
    <button
      type="button"
      ref={sort.setActivatorNodeRef}
      data-slot="rail-project-grip"
      {...sort.attributes}
      aria-label={`Reorder ${name}, position ${sort.position} of ${sort.total}`}
      className={cn(
        'absolute top-1/2 right-0.5 flex h-10 w-5 -translate-y-1/2 cursor-grab touch-none items-center justify-center rounded text-soft-foreground opacity-0 outline-none transition-opacity hover:text-foreground motion-reduce:transition-none',
        'focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50',
        'group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100',
      )}
    >
      <GripVerticalIcon aria-hidden="true" className="size-3.5" />
    </button>
  )
}

/** The bottom group's shared look: a 36px icon square collapsed, a 36px labelled row expanded.
 *  The same element either way, so focus stays put when the toggle switches. */
function bottomItemClass(expanded: boolean) {
  return cn(
    'flex shrink-0 items-center rounded-[8px] text-soft-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
    expanded ? 'size-auto h-9 w-full justify-start gap-3 px-2.5 text-[13px] font-normal' : 'size-9 justify-center',
  )
}
/** The row label: `--muted-foreground` beside a `--soft-foreground` icon, as on the board. */
const BOTTOM_LABEL = cn('truncate text-muted-foreground group-hover:text-foreground', TEXT_IN)

/** A link in the bottom group. Active is the footer icons' selected fill (#617 01c). */
function RailLink({
  to,
  label,
  slot,
  active,
  expanded,
  children,
  ...trigger
}: {
  to: string
  label: string
  slot: string
  active: boolean
  expanded: boolean
  children: React.ReactNode
} & Omit<React.ComponentPropsWithRef<'a'>, 'children' | 'className' | 'href'>) {
  // `trigger`: the tooltip trigger's handlers, state and ref, when RailTip wraps the link.
  return (
    <RouterLink
      {...trigger}
      to={to}
      data-slot={slot}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      className={cn('group', bottomItemClass(expanded), active && FOOTER_ICON_ACTIVE_CLASS)}
    >
      {children}
      {expanded ? <span className={BOTTOM_LABEL}>{label}</span> : null}
    </RouterLink>
  )
}

/** A collapsed bottom item's name, shown at once on hover and on keyboard focus: the sidebar
 *  tabs' tooltip, not a native `title` that waits and never shows on focus
 *  (hearsay-tools/squawk#4947). Expanded, the row's label is on screen, so the content goes but
 *  the trigger stays: one element tree either way, so toggling the rail keeps keyboard focus. */
function RailTip({ label, expanded, children }: { label: string; expanded: boolean; children: React.ReactElement }) {
  // Controlled, refused while expanded, and reset whenever the rail toggles: with no content
  // mounted, Radix has no pointer-leave handler to close it, and a hover or focus left open would
  // show once the rail collapses.
  const [open, setOpen] = React.useState(false)
  const [openFor, setOpenFor] = React.useState(expanded)
  if (openFor !== expanded) {
    setOpenFor(expanded)
    setOpen(false)
  }
  return (
    <Tooltip open={open && !expanded} onOpenChange={(next) => setOpen(next && !expanded)}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      {expanded ? null : <TooltipContent side="right" sideOffset={8} style={{ pointerEvents: 'none' }}>{label}</TooltipContent>}
    </Tooltip>
  )
}

/** Whether this window has room for the expanded rail beside the sidebar. Live on resize. */
function useRoomToExpand(sidebarWidth: number): boolean {
  const [viewport, setViewport] = React.useState(() => window.innerWidth)
  React.useEffect(() => {
    const onResize = () => setViewport(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return railCanExpand(viewport, sidebarWidth)
}

/** The rail's column, held empty until the registry answers (#1255). The rail mounts on that
 *  answer, and the health-gated sidebar footer can mount first: a rail arriving later pushed the
 *  whole sidebar sideways under a pointer, so a click aimed at the Tools trigger landed on the
 *  rail's theme toggle. Same width rule as the rail, so the swap moves nothing. */
export function ProjectRailPlaceholder() {
  const sidebarWidth = React.useContext(ShellSidebarWidthContext)
  const roomToExpand = useRoomToExpand(sidebarWidth)
  const expanded = readStoredRailExpanded() && roomToExpand
  return (
    <div
      aria-hidden="true"
      data-slot="project-rail-placeholder"
      style={{ width: expanded ? PROJECT_RAIL_EXPANDED_WIDTH : PROJECT_RAIL_COLLAPSED_WIDTH }}
      className="hidden shrink-0 border-r border-border bg-background md:block"
    />
  )
}

export type ProjectRailProps = {
  /** Display order: registry order until the user reorders (`lib/project-order.ts`). */
  projects: readonly ProjectListEntry[]
  /** Null while the runs index has not loaded: every mark then says its activity is unknown
   *  rather than idle. A loaded index with no entry for a project is a project with no runs. */
  signals: ReadonlyMap<string, ProjectSignal> | null
  version: string | null
  /** Where selecting a project goes. Defaults to each project's home. */
  projectTarget?: (projectId: string) => ProjectSwitchTarget
  /** Called instead of the link's own navigation when `projectTarget(id).verify` is set. */
  onSwitchProject?: ((projectId: string) => void) | undefined
  onSelectProject?: ((projectId: string) => void) | undefined
  /** The workspace ui-state has loaded, so a reorder has something safe to write. */
  canReorder?: boolean
  /** Persist a new order. Absent, the rail is not sortable. */
  onReorder?: (ids: readonly string[]) => void
  /** False once health says the Activity feature is absent: the rail drops All activity
   *  (hearsay-tools/squawk#5313). Defaults to shown, as the shell's nav. */
  activityAvailable?: boolean | undefined
  /** Local and saved remote hosts from `GET /api/v1/hosts/projects` on the main server. */
  hostsData?: RailHostsData | undefined
}

const homeOf = (projectId: string): ProjectSwitchTarget => ({ href: String(scopeTo(projectId, '/')), verify: false })

/** The rail's app mark and name: a labelled block with the version when expanded, the bare mark
 *  with a tooltip when not. Reads the theme for the mark's variant, so it re-renders on a change. */
function RailIdentity({ expanded, resolvedTheme, version }: { expanded: boolean; resolvedTheme: string; version: string | null }) {
  const appLabel = version ? `Squawk v${version}` : 'Squawk'
  return expanded ? (
    <div data-slot="rail-identity" className="flex shrink-0 flex-col gap-0.5">
      <div className="flex h-[34px] items-center gap-[10px] px-0.5">
        <img src={`/cezarion-mark-${resolvedTheme}.svg`} alt="" aria-hidden="true" data-slot="rail-app-mark" className="size-[34px] shrink-0 rounded-[8px]" />
        <span className={cn('flex min-w-0 items-baseline gap-[10px] whitespace-nowrap', TEXT_IN)} aria-label={appLabel}>
          <span className="text-[15px] leading-none font-bold text-foreground">Squawk</span>
          {version ? <span data-slot="rail-version" title={`v${version}`} className="min-w-0 truncate text-xs leading-none text-soft-foreground">v{version}</span> : null}
        </span>
      </div>
      <div aria-hidden="true" className="h-px w-full bg-border" />
      <div className={cn('px-1 pt-2.5 pb-1 text-xs font-medium text-soft-foreground', TEXT_IN)}>Projects</div>
    </div>
  ) : (
    <div className="flex shrink-0 flex-col items-center gap-0.5">
      <img
        src={`/cezarion-mark-${resolvedTheme}.svg`}
        alt={appLabel}
        title={appLabel}
        data-slot="rail-app-mark"
        className="size-[34px] rounded-[9px]"
      />
      <div aria-hidden="true" className="mt-0.5 mb-1.5 h-px w-6 bg-border" />
    </div>
  )
}

/** The Add project trigger: a full-width labelled row when expanded, a compact icon square when
 *  not. One element tree in both widths, so toggling the rail keeps the menu and any dialog it
 *  opened, with what was typed in it. Collapsed, the bottom group's tooltip names it, not a native
 *  title that waits and never shows on focus; expanded, the label is on screen. */
function RailAddProject({ expanded }: { expanded: boolean }) {
  return (
    <TooltipProvider><RailTip label="Add project" expanded={expanded}>
      <AddProjectMenu
        origin="rail"
        icon={PlusIcon}
        side="right"
        tooltip={!expanded}
        {...(expanded ? {
          iconClassName: 'size-[15px] text-soft-foreground',
          iconFrameClassName: 'flex size-9 shrink-0 items-center justify-center rounded-[9px] border border-border',
          label: 'Add project',
          triggerClassName: 'h-[44px] w-full shrink-0 justify-start gap-[10px] rounded-[8px] px-[6px] text-[13px] font-normal text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-safe:[&>span:last-child]:rail-text-in',
        } : {
          iconClassName: 'size-[15px]',
          triggerClassName: 'shrink-0 rounded-[9px] border border-border text-soft-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        })}
      />
    </RailTip></TooltipProvider>
  )
}

/** Which workspace page the URL is, if any: each lights its own bottom-group link. */
type WorkspacePage = 'tasks' | 'activity' | 'settings' | null

/** The workspace page of a pathname: All tasks, All activity or Global settings. */
export function railWorkspacePage(pathname: string): WorkspacePage {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (clean === '/tasks') return 'tasks'
  if (clean === '/activity') return 'activity'
  if (clean === '/settings/global' || clean.startsWith('/settings/global/')) return 'settings'
  return null
}

/** The pinned bottom group: the expand toggle, All projects, All activity, global settings and
 *  the theme toggle. */
function RailBottom({ roomToExpand, expanded, toggle, railId, page, activity }: {
  roomToExpand: boolean
  /** False once health says the Activity feature is absent: All activity leaves (hearsay-tools/squawk#5313). */
  activity: boolean
  expanded: boolean
  toggle: () => void
  railId: string
  page: WorkspacePage
}) {
  const { theme } = useTheme()
  return (
    <TooltipProvider><div data-slot="rail-bottom" className={cn('flex shrink-0 flex-col gap-0.5 pt-2', expanded ? 'items-stretch' : 'items-center')}>
      {roomToExpand ? (
        // Hidden, not disabled, while the window cannot fit the expanded rail: a toggle that
        // does nothing would be a lie. The stored choice waits for the window to widen.
        <RailTip label="Expand projects" expanded={expanded}>
          <button
            type="button"
            data-slot="rail-expand-toggle"
            aria-expanded={expanded}
            aria-controls={railId}
            aria-label={expanded ? 'Collapse projects' : 'Expand projects'}
            onClick={toggle}
            className={cn('group', bottomItemClass(expanded))}
          >
            {expanded ? <PanelLeftCloseIcon className="size-4 shrink-0" aria-hidden="true" /> : <PanelLeftOpenIcon className="size-4 shrink-0" aria-hidden="true" />}
            {expanded ? <span className={BOTTOM_LABEL}>Collapse</span> : null}
          </button>
        </RailTip>
      ) : null}
      <RailTip label="All projects" expanded={expanded}>
        <RailLink to="/tasks" label="All projects" slot="rail-all-projects" active={page === 'tasks'} expanded={expanded}>
          <LayersIcon className="size-4 shrink-0" aria-hidden="true" />
        </RailLink>
      </RailTip>
      {activity ? (
        <RailTip label="All activity" expanded={expanded}>
          <RailLink to="/activity" label="All activity" slot="rail-all-activity" active={page === 'activity'} expanded={expanded}>
            <ActivityIcon className="size-4 shrink-0" aria-hidden="true" />
          </RailLink>
        </RailTip>
      ) : null}
      <RailTip label="Global settings" expanded={expanded}>
        <RailLink to="/settings/global/appearance" label="Global settings" slot="rail-global-settings" active={page === 'settings'} expanded={expanded}>
          <Settings2Icon className="size-4 shrink-0" aria-hidden="true" />
        </RailLink>
      </RailTip>
      <RailTip label={`Theme: ${theme}`} expanded={expanded}>
        <ThemeToggle
          showLabel={expanded}
          labelClassName={BOTTOM_LABEL}
          className={cn('group', bottomItemClass(expanded), '[&_svg]:size-4')}
        />
      </RailTip>
    </div></TooltipProvider>
  )
}

/** Capture focus before React removes the static rows during the sortable handover. */
function StaticRailProjects({ children, rememberFocus, restoreFocus }: {
  children: React.ReactNode; rememberFocus: () => void; restoreFocus: () => void
}) {
  React.useLayoutEffect(() => {
    restoreFocus()
    return rememberFocus
  }, [rememberFocus, restoreFocus])
  return <>{children}</>
}

export function ProjectRail({ projects, signals, version, projectTarget = homeOf, onSwitchProject, onSelectProject, canReorder = false, onReorder, hostsData, activityAvailable = true }: ProjectRailProps) {
  const { pathname } = useLocation()
  const { resolvedTheme } = useTheme()
  const sidebarWidth = React.useContext(ShellSidebarWidthContext)
  // The stored choice survives a window too narrow to honour it: widening restores it.
  const [storedExpanded, setStoredExpanded] = React.useState(readStoredRailExpanded)
  const roomToExpand = useRoomToExpand(sidebarWidth)
  const expanded = storedExpanded && roomToExpand
  const toggle = () => {
    const next = !expanded
    setStoredExpanded(next)
    writeStoredRailExpanded(next)
  }
  // The URL's own scope. Global routes (`/tasks`, `/activity`, `/tools`, `/settings/global`) carry
  // none, so no mark is current there: the bottom group's link is, or the sidebar footer's Tools.
  const currentProjectId = pathnameProjectId(pathname)
  const workspacePage = railWorkspacePage(pathname)
  const railId = React.useId()
  const projectsRef = React.useRef<HTMLDivElement>(null)
  const pendingFocus = React.useRef<{ link: HTMLAnchorElement; projectId: string } | null>(null)
  const rememberFocus = React.useCallback(() => {
    const link = document.activeElement
    if (!(link instanceof HTMLAnchorElement) || !projectsRef.current?.contains(link)) return
    const projectId = link.closest<HTMLElement>('[data-project-id]')?.dataset.projectId
    if (projectId) pendingFocus.current = { link, projectId }
  }, [])
  const restoreFocus = React.useCallback(() => {
    const previous = pendingFocus.current
    pendingFocus.current = null
    if (!previous || previous.link.isConnected || document.activeElement !== document.body) return
    const rows = projectsRef.current?.querySelectorAll<HTMLElement>('[data-project-id]') ?? []
    for (const row of rows) {
      if (row.dataset.projectId === previous.projectId) {
        row.querySelector<HTMLAnchorElement>('a')?.focus({ preventScroll: true })
        break
      }
    }
  }, [])
  const sortable = canReorder && onReorder !== undefined && projects.length > 1
  const renderProject = (project: ProjectListEntry, sort?: RailSort) => {
    const Row = expanded ? ExpandedProjectRow : ProjectMark
    return <Row key={project.id} project={project} signal={scopedSignal({ projects, signals }, { kind: 'project', projectId: project.id }) ?? undefined} known={signals !== null}
      current={project.id === currentProjectId} target={projectTarget(project.id)}
      onSwitchProject={onSwitchProject} onSelectProject={onSelectProject} sort={sort} />
  }
  const staticProjects = (
    <StaticRailProjects rememberFocus={rememberFocus} restoreFocus={restoreFocus}>
      {projects.map((project) => renderProject(project))}
    </StaticRailProjects>
  )

  const activeProjectsSection = (
    <>
      {sortable ? (
        <React.Suspense fallback={staticProjects}>
          <SortableRailProjects projects={projects} onReorder={onReorder} renderProject={renderProject} onReady={restoreFocus} />
        </React.Suspense>
      ) : staticProjects}
      <RailAddProject expanded={expanded} />
    </>
  )
  const hasRemoteHosts = hostsData !== undefined && hostsData.hosts.length > 0

  return (
    <nav
      id={railId}
      aria-label="Projects"
      data-slot="project-rail"
      data-expanded={expanded ? 'true' : 'false'}
      style={{ width: expanded ? PROJECT_RAIL_EXPANDED_WIDTH : PROJECT_RAIL_COLLAPSED_WIDTH }}
      // Outside the resizable sidebar width, and desktop only: below `md` the drawer is the nav.
      // The layout pushes: the column widens and the main area gives the width up.
      className={cn(
        'hidden shrink-0 flex-col overflow-hidden border-r border-border bg-background pt-3 pb-3.5 transition-[width] duration-[160ms] ease-out motion-reduce:transition-none md:flex',
        expanded ? 'items-stretch px-2.5' : 'items-center',
      )}
    >
      <RailIdentity expanded={expanded} resolvedTheme={resolvedTheme} version={version} />

      {/* The only part that scrolls, so the app mark and the bottom group stay pinned. */}
      <div
        ref={projectsRef}
        data-slot="rail-projects"
        className={cn(
          'flex min-h-0 w-full flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain [scrollbar-width:none]',
          expanded ? 'items-stretch' : 'items-center',
        )}
      >
        {hasRemoteHosts ? (
          <RailHostsContent hostsData={hostsData} expanded={expanded} activeSection={activeProjectsSection} />
        ) : (
          <>
            {activeProjectsSection}
            <RailHostsWarning warning={hostsData?.warning} expanded={expanded} />
          </>
        )}
      </div>

      <RailBottom roomToExpand={roomToExpand} expanded={expanded} toggle={toggle} railId={railId} page={workspacePage} activity={activityAvailable} />
    </nav>
  )
}
