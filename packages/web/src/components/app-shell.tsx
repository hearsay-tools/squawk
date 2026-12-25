import { FolderIcon, PlusIcon, SearchIcon, ShieldCheckIcon } from '@/components/design-icons'

import * as React from 'react'
import type { ReactNode } from 'react'
import { useLocation } from 'react-router'

import { openCommandPalette } from '@/lib/command-palette-events'
import { SessionLayoutOwnerContext, ShellSidebarWidthContext, WorkspaceNavCountsContext } from '@/components/shell-contexts'
import type { RepoChip } from '@/lib/repo-chip'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { MobileSheets } from '@/components/mobile-sheets'
import { MobileTopBar, PushedTopBar, useShellBack } from '@/components/mobile-top-bar'
import { groundGroups } from '@/components/ground-menu/ground-groups'
import type { ProjectSwitchPanelProps } from '@/components/project-switch/project-switch-panel'
import { commandShortcutHint } from '@/lib/use-command-shortcut'
import { Link, pathnameProjectId } from '@/lib/project-router'
import { MobileRunBarSlotContext } from '@/components/mobile-run-bar'
import { SidebarViewTabs, sidebarViews } from '@/components/sidebar-view-tabs'
import { SidebarWorkspaceNav } from '@/components/sidebar-workspace-nav'
import { SidebarWorkspaceHeader } from '@/components/sidebar-project-header'
import { API_PREFIX, getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ProjectScopeContext, useProjectScope } from '@/api/project-scope-context'
import { VersionChip } from '@/components/version-chip'
import { Button } from '@/components/ui/button'
import { visibleNavItems, workspaceNavItems, type Navigation, type NavCounts, type NavItem } from '@/components/nav-items'
import { isTaskSessionPathname, shellRoute, taskPathnameId } from '@/lib/app-shell-route'
import { MobileTabBar } from '@/components/mobile-tab-bar'
import { ShellGestures } from '@/components/shell-gestures'
import { useKeyboardOpen } from '@/lib/keyboard-inset'
import { SIDEBAR_SELECTED_CLASS } from '@/components/nav-row-styles'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  SIDEBAR_WIDTH_STEP,
  clampSidebarWidth,
  readStoredSidebarWidth,
  writeStoredSidebarWidth,
} from '@/lib/sidebar-width'
import { useBarPanels } from '@/lib/use-bar-panels'
import { useIsDesktop } from '@/lib/use-desktop'
import { mainRegionProps } from '@/components/app-shell-main-region'
import { groundWithoutTabs, phoneTabs } from '@/lib/phone-shell'
import { scopedSignal, needsYouTabScope } from '@/lib/signal-scope'
import { otherWaitingTasks, type StationData } from '@/lib/station-data'
import { elsewhereSignal } from '@/lib/station-model'
import { cn } from '@/lib/utils'
// Moved to `components/shell-contexts` and `lib/repo-chip`; kept importable from here.
export { ShellSidebarWidthContext } from '@/components/shell-contexts'

// The one home of the add-project menu is its own file; it stays importable from here.
export { AddProjectMenu } from '@/components/add-project-menu'

export type { RepoChip } from '@/lib/repo-chip'

export type AppShellProps = {
  /** The routed view. Renders into the one scrolling region. */
  children: ReactNode
  breadcrumb?: { project: string | null; page: string; branch?: string | null | undefined }
  /** Repo + branch for the brand chip. Null until Step 3.1/3.2 wires `/api/health` — the chip
   *  is simply absent rather than showing an invented repo name. */
  repo?: RepoChip | null | undefined
  /** Running Squawk version beside the wordmark. Null while health is unknown. */
  version?: string | null
  /** The npm registry's newer version, when the server's update check found one (#368). */
  latestVersion?: string | null
  /** Step 3.3's grouped task quick-list. */
  taskQuickList?: ReactNode
  sessionScope?: ReactNode
  /** Step 4.2's Tools dropdown trigger. */
  toolsMenu?: ReactNode
  /** Forge gating (R6 Step 1.1): `false` drops the GitHub nav item — see `visibleNavItems`.
   *  Defaults to shown so the presentational shell stays renderable alone; the container
   *  passes the health payload's truth. */
  forgeAvailable?: boolean
  navigation?: Navigation
  /** Show core rows after registry discovery. Hold the list below until health settles. */
  navPending?: 'registry' | 'health' | undefined
  /** Global chrome banner, rendered in its own row above the scroller. Absent renders nothing —
   *  the slot is generic and currently unused (the #391 skills promo it once held is gone,
   *  replaced by the opt-in Import panel on the Skills page). */
  banner?: ReactNode
  /** The registry and every project's signal, for the project switch and its elsewhere chip. Plain
   *  data rather than a slot: the shell reads no query itself. */
  mobileProjects?: MobileProjectNav | null | undefined
  projectHeader?: ReactNode
  /** Navigation belongs to the project displayed here, even on workspace routes. */
  sidebarProjectId?: string | undefined
  /** False when the server started with `--no-project` and has zero registered projects yet.
   *  Defaults to true so presentational mounts keep the project chrome. */
  hasProjects?: boolean | undefined
  projectCounts?: NavCounts | undefined
  workspaceCounts?: NavCounts | undefined
  /** The desktop project rail (#618): a 60px workspace-level column left of the sidebar. A slot
   *  because the rail reads the registry and the runs index, and this shell must keep rendering
   *  where no QueryClient is provided. Absent renders nothing; hidden below `md` by its own frame. */
  projectRail?: ReactNode
  /** `'false'` while viewing an offline remote host (marks held data as not live). */
  hostLive?: 'false' | undefined
  /** What the stations show of the routed scope. Undefined until the tasks load. */
  stationData?: StationData | undefined
  /** `useProjectSwitch` and the project order, for the project switch. */
  projectSwitch?: Pick<ProjectSwitchPanelProps, 'projectTarget' | 'onSwitchProject' | 'onReorder'> | undefined
  /** `toolsBlocker(…)`: why a task cannot start, for the Tools row of the Ground sheet. */
  toolsProblem?: string | null | undefined
}

/** The main transcript owns cached/tail arrival; every other routed surface uses shell-top. */
export function routeOwnsScrollArrival(pathname: string): boolean {
  return isTaskSessionPathname(pathname)
}

/**
 * What the shell's scroll reset keys on. On desktop a commit list and its selected commit share
 * one view (hearsay-tools/squawk#4378), so `/tasks/:id/commits[/:sha]` and `/git[/commits[/:sha]]`
 * each keep one scroll position while the selection changes. A phone opens a commit on a page of
 * its own, so every path keys alone there.
 */
export function scrollArrivalKey(pathname: string, desktop: boolean): string {
  if (!desktop) return pathname
  const list = pathname.replace(/\/commits\/[^/]+\/?$/, '/commits')
  return list.endsWith('/git/commits') ? list.slice(0, -'/commits'.length) : list
}

function shellNavCounts(
  currentProjectId: string | null,
  sidebarWorkspace: boolean,
  mobileProjects: AppShellProps['mobileProjects'],
  projectCounts: NavCounts | undefined,
  workspaceCounts: NavCounts | undefined,
) {
  const counts = sidebarWorkspace ? workspaceCounts : projectCounts
  if (counts) return counts
  const scope = needsYouTabScope(currentProjectId, sidebarWorkspace)
  return scope === null ? undefined : scopedSignal(mobileProjects, scope) ?? undefined
}

/** A shell without the router's project switch: a project opens its default page. */
const NO_PROJECT_SWITCH: NonNullable<AppShellProps['projectSwitch']> = {
  projectTarget: (projectId) => ({ href: `/p/${encodeURIComponent(projectId)}/needs-you`, verify: false }),
  onSwitchProject: () => {},
}

/** The project the phone bar names. Undefined on `/`, which goes to a project as soon as the
 *  registry names one. An address outside the registry keeps its own id, never another project's
 *  name. */
function barProject(projectId: string | null, nav: MobileProjectNav | null | undefined, repo: RepoChip | null): { id: string; name: string } | undefined {
  if (projectId === null) return undefined
  const listed = nav?.projects.find((project) => project.id === projectId)
  if (listed) return { id: projectId, name: listed.name }
  const registered = projectId !== 'default' && (nav?.projects.length ?? 0) > 0
  return { id: projectId, name: registered ? projectId : repo?.name ?? projectId }
}

/** What the bars and the sheets show below `md`. Without a project (`workspace`), the phone has the
 *  pages of the workspace: they are what there is to open. */
function phoneNav({ workspace, currentProjectId, mobileProjects, repo, projectItems, workspaceItems, pathname }: {
  workspace: boolean
  currentProjectId: string | null
  mobileProjects: AppShellProps['mobileProjects']
  repo: RepoChip | null
  projectItems: NavItem[]
  workspaceItems: NavItem[]
  pathname: string
}) {
  const nav = mobileProjects ?? null
  const project = workspace ? null : barProject(currentProjectId, nav, repo)
  const tabs = phoneTabs(workspace ? workspaceItems : projectItems)
  return {
    workspace, nav, project, tabs,
    currentProjectId: workspace ? null : currentProjectId,
    elsewhere: elsewhereSignal(nav, project?.id ?? null),
    ground: groundWithoutTabs(groundGroups({ project: project ?? null, projectItems, workspaceItems, pathname }), tabs),
  }
}

/**
 * The cockpit's app shell: a fixed sidebar plus a single scrolling main region.
 *
 * Layout contract (spec, "App shell & navigation"):
 *  - `h-dvh` (never `100vh` — that ignores mobile browser chrome and clips the composer).
 *  - The main column is a `auto auto 1fr auto` grid — top bar / banner / scroller / composer
 *    dock. Rows are placed explicitly (`row-start-*`) so hiding the mobile bar at `md`, or
 *    passing no `banner`, leaves that row empty instead of promoting the scroller into the
 *    `auto` row and collapsing it.
 *  - The banner is a peer row of the scroller, never a child of it: routed views own
 *    `sticky top-0` headers (at both `z-10` and `z-20`), so a banner sticking to the same edge
 *    inside `main` would tie with them in the stacking order and be painted over. Its own row
 *    keeps it visible while the view scrolls under it, with no z-index coupling to any route.
 *  - `overflow-hidden` here and on `body` means the document never scrolls; only the main
 *    region does, with `overscroll-contain` so a thread at its end doesn't rubber-band the page.
 *  - Safe-area insets are the shell's job, not each view's: left/right on the root, top on the
 *    mobile bar, bottom on the composer row (which stays mounted, so the home indicator always
 *    has its gutter even before Step R4 puts a composer in it).
 *  - Below `md` the sidebar is gone. A top bar with the project switch, the tab bar and the two
 *    sheets of `MobileSheets` take its place.
 */
export function AppShell({
  children,
  breadcrumb,
  repo = null,
  version = null,
  latestVersion = null,
  taskQuickList,
  sessionScope,
  toolsMenu,
  forgeAvailable = true,
  navigation,
  navPending,
  banner,
  mobileProjects,
  projectHeader,
  sidebarProjectId,
  hasProjects = true,
  projectCounts,
  workspaceCounts,
  projectRail,
  hostLive,
  stationData,
  projectSwitch = NO_PROJECT_SWITCH,
  toolsProblem = null,
}: AppShellProps) {
  const { pathname, search } = useLocation()
  // The keyboard is up when the visual viewport shrank below the layout viewport — the same
  // source `--kb` is published from. A pinch-zoom also leaves the visual viewport shorter than
  // the layout one, so a real keyboard is the bottom inset that is both large and seen at scale ~1.
  const keyboardOpen = useKeyboardOpen()
  const currentProjectId = pathnameProjectId(pathname)
  const sidebarWorkspace = currentProjectId === null && pathname !== '/'
  const counts = shellNavCounts(currentProjectId, sidebarWorkspace, mobileProjects, projectCounts, workspaceCounts)
  const workspaceNavCounts = sidebarWorkspace ? counts : undefined
  const projectItems = visibleNavItems({ forge: forgeAvailable, navigation, ...counts })
  const workspaceItems = workspaceNavItems(navigation, workspaceNavCounts)
  const { activeTo, current: activeItem, newTask, pushed, showTabBar, gitRepositoryView } = shellRoute(pathname, search, keyboardOpen, sidebarWorkspace ? workspaceItems : projectItems)
  const { openPanel, onOpenPanel } = useBarPanels()
  const [sessionLayoutOwned, setSessionLayoutOwned] = React.useState(false)
  // On the pushed task screen the routed `RunHeader` fills the top bar's slot through
  // `MobileRunBarSlotContext`.
  const [runBarSlot, setRunBarSlot] = React.useState<HTMLElement | null>(null)
  const mainRef = React.useRef<HTMLElement>(null)
  const shellRef = React.useRef<HTMLDivElement>(null)
  const goBack = useShellBack()
  const routeOwnsArrival = routeOwnsScrollArrival(pathname)
  const scrollKey = scrollArrivalKey(pathname, useIsDesktop())

  // The scroller PERSISTS across routes (it is the shell's, not the view's), so without this
  // a deep scroll on one page carries into the next — most visibly on mobile, where Tasks or
  // GitHub opened mid-list. Layout effect: the reset lands before the new view paints. The main
  // task transcript owns its arrival offset. A GitHub item is a page of its own
  // (hearsay-tools/squawk#4417), so opening it from a scrolled list starts at its top too.
  React.useLayoutEffect(() => {
    if (routeOwnsArrival) return
    const main = mainRef.current
    if (main) main.scrollTop = 0
  }, [scrollKey, routeOwnsArrival, gitRepositoryView])

  // The running and newest versions, as the footer chip and the Ground sheet show them.
  const release: ReleaseInfo = { version, latestVersion }
  const scopedRepo = currentProjectId === null ? null : repo
  const phone = phoneNav({ workspace: sidebarWorkspace || !hasProjects, currentProjectId, mobileProjects, repo, projectItems, workspaceItems, pathname })
  const tabBar = showTabBar && navPending !== 'registry' ? (
    <MobileTabBar
      tabs={phone.tabs} activeTo={activeTo} workspace={phone.workspace} data={stationData}
      groundCurrent={phone.ground.some((group) => group.current !== null)} groundOpen={openPanel === 'ground'} onOpenGround={() => onOpenPanel('ground')}
    />
  ) : null

  return (
    <div
      ref={shellRef}
      data-slot="app-shell"
      data-host-live={hostLive}
      className="flex h-dvh overflow-hidden bg-background text-foreground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
    >
      <WorkspaceNavCountsContext.Provider value={workspaceNavCounts}>
        <DesktopSidebar
          projectRail={projectRail}
          activeTo={activeTo}
          items={projectItems}
          navigation={navigation}
          repo={repo}
          release={release}
          taskQuickList={taskQuickList}
          sessionScope={sessionScope}
          toolsMenu={toolsMenu}
          projectHeader={projectHeader}
          sidebarProjectId={sidebarProjectId}
          hasProjects={hasProjects}
          workspace={sidebarWorkspace}
          navPending={navPending}
        />
      </WorkspaceNavCountsContext.Provider>
      <div className="group/shell grid min-w-0 flex-1 grid-rows-[auto_auto_1fr_auto] overflow-hidden">
        {pushed ? (
          <PushedTopBar onSlot={setRunBarSlot} othersWaiting={keyboardOpen ? 0 : otherWaitingTasks(stationData, taskPathnameId(pathname))} />
        ) : (
          <MobileTopBar
            project={phone.project} elsewhere={phone.elsewhere}
            openPanel={openPanel} onOpenPanel={onOpenPanel} canCreateTask={hasProjects} creatingTask={newTask}
          />
        )}
        <DesktopBreadcrumb breadcrumb={breadcrumb} repo={scopedRepo} label={activeItem?.label} />

        {banner ? (
          <div data-slot="banner-slot" className="row-start-2">
            {banner}
          </div>
        ) : null}

        {/* Phone only: pull to refresh, and the left-edge swipe back. Before
            `<main>`, so the composer row stays its next sibling; the grid places both by row. */}
        <ShellGestures mainRef={mainRef} shellRef={shellRef} pushed={pushed} onBack={goBack} />
        <main
          ref={mainRef}
          data-slot="main"
          {...mainRegionProps(pathname, search, sessionLayoutOwned)}
        >
          <SessionLayoutOwnerContext.Provider value={setSessionLayoutOwned}>
            <MobileRunBarSlotContext.Provider value={pushed ? runBarSlot : null}>
              {/* Global settings lists the workspace pages with the sidebar's counts. */}
              <WorkspaceNavCountsContext.Provider value={workspaceNavCounts}>{children}</WorkspaceNavCountsContext.Provider>
            </MobileRunBarSlotContext.Provider>
          </SessionLayoutOwnerContext.Provider>
        </main>

        <ShellComposerRow tabBar={tabBar} />
      </div>
      <MobileSheets
        openPanel={openPanel} onOpenPanel={onOpenPanel}
        projectSwitch={{ nav: phone.nav, currentProjectId: phone.currentProjectId, ...projectSwitch }}
        ground={{ groups: phone.ground, toolsProblem, version, latestVersion }}
      />
    </div>
  )
}

/** The desktop page header (`md` up): project / page, and the branch at the right. */
function DesktopBreadcrumb({ breadcrumb, repo, label }: {
  breadcrumb: AppShellProps['breadcrumb']
  /** The project fallback. Null on a global route, which names no project and no branch. */
  repo: RepoChip | null
  /** The active nav item's label: the page when the route names none. */
  label: string | undefined
}) {
  const project = breadcrumb?.project ?? repo?.name
  const branch = breadcrumb?.branch ?? repo?.branch
  return (
    <header data-slot="desktop-breadcrumb" className="row-start-1 hidden h-16 min-w-0 items-center gap-3 border-b border-border px-9 text-[13px] text-muted-foreground md:flex">
      <FolderIcon aria-hidden="true" className="size-4 shrink-0" />
      {project ? <><span className="truncate font-medium text-foreground">{project}</span><span aria-hidden="true">/</span></> : null}
      <span className="min-w-0 truncate">{breadcrumb?.page ?? label ?? 'Squawk'}</span>
      {branch ? <span className="ml-auto flex shrink-0 items-center gap-2 text-xs">{/* The one teal left beside the sidebar, deliberately (#617 01c): the header's ShieldCheck
          sits outside the sidebar list and waits for the brand accent's own review. */}<ShieldCheckIcon aria-hidden="true" className="size-4 text-accent-text" />{branch}</span> : null}
    </header>
  )
}

/**
 * Row 4 of the main column. It reserves whichever obstruction is taller: the home indicator or
 * the visual keyboard inset published as --kb. The real thread composer remains in document flow
 * inside main; shrinking that viewport keeps it reachable without an overlay. On a list screen
 * below `md` it also carries the tab bar.
 */
function ShellComposerRow({ tabBar }: { tabBar: ReactNode }) {
  return (
    <div
      data-slot="composer-row"
      // On a list screen below `md` the row IS the tab bar's surface, so the inset padding
      // sits under the bar on the bar's own fill. `md:` sheds all of it: the desktop row stays
      // the empty gutter it was.
      className={cn(
        'row-start-4 pb-[max(env(safe-area-inset-bottom),var(--kb,0px))]',
        tabBar && 'relative max-md:border-t max-md:border-border max-md:bg-sidebar',
      )}
    >
      {tabBar ? <div className="md:hidden">{tabBar}</div> : null}
    </div>
  )
}

/** The running version and the newer one the server's boot check found, if any. */
type ReleaseInfo = { version: string | null; latestVersion: string | null }

type NavProps = {
  navigation: Navigation
  activeTo: string | null
  items: NavItem[]
  repo: RepoChip | null
  release: ReleaseInfo
  taskQuickList?: ReactNode
  sessionScope?: ReactNode
  toolsMenu?: ReactNode
  projectHeader?: ReactNode
  /** Navigation belongs to the project displayed here, even on workspace routes. */
  sidebarProjectId?: string | undefined
  /** False when the server started with `--no-project` and has zero registered projects yet.
   *  Defaults to true so presentational mounts keep the project chrome. */
  hasProjects?: boolean | undefined
  /** A global route: the sidebar names the workspace and lists workspace pages, not a project's views. */
  workspace?: boolean | undefined
  navPending?: AppShellProps['navPending']
}

/**
 * The desktop columns, from `md` up: the project rail, then the resizable sidebar.
 * The sidebar's width is state here because nothing else reads it: the sidebar draws it, and the
 * rail reads it through `ShellSidebarWidthContext`.
 */
function DesktopSidebar({ projectRail, ...nav }: NavProps & { projectRail?: ReactNode }) {
  // The desktop column's width (#788). Read once, lazily, from `localStorage` — it is a
  // browser-local preference like the theme, so there is nothing to fetch and nothing to wait
  // for, and the first paint is already the user's width rather than a default that jumps.
  const [sidebarWidth, setSidebarWidth] = React.useState(readStoredSidebarWidth)
  const changeSidebarWidth = React.useCallback((next: number) => {
    const width = clampSidebarWidth(next)
    setSidebarWidth(width)
    // Persist on every change rather than on drag end: a drag is a stream of small writes to one
    // key, which localStorage is fine with, and it means a tab closed mid-drag still remembers.
    writeStoredSidebarWidth(width)
  }, [])
  return (
    <>
      {/* Outside the resizable sidebar: SidebarResize only ever changes the aside's width. */}
      <ShellSidebarWidthContext.Provider value={sidebarWidth}>{projectRail}</ShellSidebarWidthContext.Provider>
      <Sidebar {...nav} width={sidebarWidth} onWidthChange={changeSidebarWidth} />
    </>
  )
}

/**
 * The desktop frame, from `md` up — 232px by default and draggable up to 420px (#788).
 *
 * The width is the user's, not the layout's: the sidebar is the app's primary navigation and its
 * rows carry task names, so the right column width depends on the screen someone is sitting at.
 * It lives in `localStorage` rather than in the workspace config for exactly that reason — see
 * `lib/sidebar-width.ts`.
 *
 * An inline `width` rather than a Tailwind class because the value is a number from state, and
 * the class is left off entirely below `md`, where `hidden` takes the element out of flow and the
 * phone bars take over.
 */
function Sidebar({ width, onWidthChange, ...props }: NavProps & SidebarResize) {
  return (
    <aside
      data-slot="sidebar"
      style={{ width }}
      className="relative hidden shrink-0 flex-col border-r border-border bg-sidebar md:flex"
    >
      <SidebarContent {...props} />
      <SidebarResizeHandle width={width} onWidthChange={onWidthChange} />
    </aside>
  )
}

type SidebarResize = {
  width: number
  onWidthChange: (width: number) => void
}

/**
 * The drag handle on the sidebar's right border (#788).
 *
 * A `separator` with `aria-orientation="vertical"` — the ARIA window-splitter pattern — which is
 * the one role that is BOTH focusable and carries a value range, so the same affordance serves a
 * pointer and a keyboard. Arrow keys step it, Home/End go to the bounds, and a double-click puts
 * it back to the default, which is the cheap way out of a width you dragged by accident.
 *
 * Pointer capture rather than window listeners: the drag must survive the pointer leaving a 5px
 * hit area (it will, immediately, on any real drag), and capture is how the browser keeps
 * delivering the moves to this element without us installing and remembering to remove global
 * handlers. `touch-none` stops a touch-drag from scrolling the page instead of resizing — the
 * handle is `md`-only, but `md` includes touch laptops and tablets.
 *
 * Rendered inside the `<aside>` and absolutely positioned over its border, so it inherits the
 * column's height without a second element having to track it.
 */
function SidebarResizeHandle({ width, onWidthChange }: SidebarResize) {
  // The width the drag started from, plus the pointer x it started at. Refs, not state: they
  // change on every pointermove and nothing renders from them.
  const origin = React.useRef<{ x: number; width: number } | null>(null)

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    // Primary button only — a right-click on the border must not start a resize.
    if (event.button !== 0) return
    origin.current = { x: event.clientX, width }
    event.currentTarget.setPointerCapture(event.pointerId)
    // Without this the drag selects the sidebar's text as it passes over it.
    event.preventDefault()
    // …but preventing the default also suppresses the focus the press would have given a
    // `tabIndex=0` element, which would leave someone who grabbed the handle with a mouse unable
    // to fine-tune with the arrow keys immediately afterwards. Focus it explicitly instead.
    event.currentTarget.focus()
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = origin.current
    if (!start) return
    onWidthChange(clampSidebarWidth(start.width + (event.clientX - start.x)))
  }

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!origin.current) return
    origin.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === 'ArrowLeft'
        ? width - SIDEBAR_WIDTH_STEP
        : event.key === 'ArrowRight'
          ? width + SIDEBAR_WIDTH_STEP
          : event.key === 'Home'
            ? MIN_SIDEBAR_WIDTH
            : event.key === 'End'
              ? MAX_SIDEBAR_WIDTH
              : null
    if (next === null) return
    // Only for the keys we handled: Tab, Escape and the rest stay the browser's.
    event.preventDefault()
    onWidthChange(clampSidebarWidth(next))
  }

  return (
    <div
      data-slot="sidebar-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      aria-valuenow={width}
      aria-valuemin={MIN_SIDEBAR_WIDTH}
      aria-valuemax={MAX_SIDEBAR_WIDTH}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidthChange(DEFAULT_SIDEBAR_WIDTH)}
      title="Drag to resize the sidebar — double-click to reset"
      // A 5px grab strip straddling the border, invisible until you reach for it. `touch-none`
      // is load-bearing rather than decorative: without it a touch drag is claimed by the
      // browser's own panning and scrolls the page instead of resizing the column.
      className="absolute inset-y-0 -right-[2px] z-20 w-[5px] cursor-col-resize touch-none bg-transparent transition-colors hover:bg-[var(--composer-border)] focus-visible:bg-[var(--composer-border)] focus-visible:outline-none"
    />
  )
}

/** Navigation inside the sidebar belongs to the project displayed there. */
function SidebarNavigationScope({ projectId, children }: {
  projectId?: string | undefined
  children: React.ReactNode
}) {
  const inheritedScope = useProjectScope()
  // Context only: the routed view owns the mutable API scope. Sidebar queries bind their
  // endpoints explicitly; links and row navigation share this displayed project's identity.
  const scope = projectId === undefined ? inheritedScope : {
    projectId,
    apiBase: `${getApiBaseUrl()}${API_PREFIX}/p/${encodeURIComponent(projectId)}`,
  }
  return <ProjectScopeContext.Provider value={scope}>{children}</ProjectScopeContext.Provider>
}

/**
 * Everything inside the sidebar: brand lockup, New task CTA, nav, quick-list, footer. Framed by
 * `Sidebar`, desktop only since #621.
 */
function SidebarContent({
  navigation,
  activeTo,
  items,
  repo,
  release,
  taskQuickList,
  sessionScope,
  toolsMenu,
  projectHeader,
  sidebarProjectId,
  hasProjects = true,
  workspace,
  navPending,
}: NavProps) {
  const views = sidebarViews(hasProjects && !workspace, navPending === 'registry')
  return (
    <SidebarNavigationScope projectId={sidebarProjectId}><div
      data-slot="sidebar-content"
      // `@container/sidebar` (#788): the sidebar is no longer one fixed width, so what its rows
      // can afford to paint is a question about THIS column, not about the viewport. Everything
      // inside that is droppable metadata — the quick-list's diff pair today — hides itself with
      // an `@min-[…]/sidebar:` query and returns when the user drags the column wider.
      className={'@container/sidebar flex min-h-0 flex-1 flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]'}
    >
      <div data-slot="sidebar-header" className="shrink-0">
        {workspace ? <SidebarWorkspaceHeader /> : projectHeader ?? (repo ? <div className="px-[14px] pt-[14px] pb-2.5"><div className="truncate text-sm font-semibold">{repo.name}</div><div className="truncate font-mono text-xs text-soft-foreground">{repo.branch}</div></div> : !hasProjects ? <div className="px-[14px] pt-[14px] pb-2.5"><div className="truncate text-[14px] font-semibold text-foreground">Workspace</div><div className="truncate text-xs text-soft-foreground">No projects yet</div></div> : null)}
      </div>

      {/* The board's Actions frame: 12px sides, 8px between Search and New task, both 32px. */}
      <div data-slot="sidebar-actions" className="flex flex-col gap-2 px-3">
        <CommandPaletteHint />
        {hasProjects ? (
          /* On /new it wears a selected nav item's fill and ink (#617 01c); its hover is the rows'. */
          // The selected fill alone is a step from the rest fill, so the current page also takes the
          // current mark's soft-foreground edge (the rail's and the header's), as an inset ring that
          // moves nothing (hearsay-tools/squawk#4884).
          <Button asChild variant="ghost" size="sm" className={cn("relative rounded-[7px] bg-muted w-full min-w-0 justify-start gap-2 px-2.5 text-[12.5px] font-medium text-foreground hover:bg-sidebar-row-hover hover:text-foreground", activeTo === "/new" && cn(SIDEBAR_SELECTED_CLASS, 'inset-ring inset-ring-soft-foreground'))}>
            {/* A Router Link since R4 Step 1.1: the React /new composer is real, so deliberate
                New task affordances stay inside the SPA. Full document loads of /new land on
                the shell like any route (static-ui.ts). */}
            {/* `data-sidebar-item`, not `data-slot`: Slot would let it replace the Button's
                `data-slot="button"`. */}
            <Link to="/new" data-sidebar-item="new-task" aria-current={activeTo === '/new' ? 'page' : undefined}>
              <PlusIcon className="size-[15px]" aria-hidden="true" />
              New task
              {/* Decorative: the `c`-to-create accelerator is registered in the command palette.
                  (⌘N is also bound there, but most browsers reserve ⌘N for a new window, so the
                  chip advertises the one that always works.) */}
              <kbd
                aria-hidden="true"
                className="sr-only"
              >
                C
              </kbd>
            </Link>
          </Button>
        ) : null}
      </div>

      {sessionScope ? <div className="shrink-0 px-3 pt-2">{sessionScope}</div> : null}
      {/* A global route has no project views: the rail switches projects (hearsay-tools/squawk#4947). */}
      {views === 'shown' ? <SidebarViewTabs items={items} activeTo={activeTo} /> : null}
      <div data-slot="project-task-navigation" className={'min-h-0 flex-1 overflow-y-auto overscroll-contain p-3'}>
          {/* A global route lists the workspace pages, never one project's tasks (hearsay-tools/squawk#4913). */}
          {views !== 'none' && navPending ? null : (hasProjects ? (workspace ? <SidebarWorkspaceNav navigation={navigation} /> : <div data-slot="task-quick-list">{taskQuickList}</div>) : (
            <div data-slot="sidebar-empty-projects" className="px-2 py-4 text-xs text-soft-foreground">
              Add a repository from the main view or project rail to see its tasks here.
            </div>
          ))}
      </div>

      {/* The workspace nav lists Tools, so its footer does not repeat it. */}
      <SidebarFooter toolsMenu={workspace && hasProjects ? null : toolsMenu} release={release} />
    </div></SidebarNavigationScope>
  )
}

/** The board's footer: a 44px bar, 12px sides, Tools at the left, version at the right. */
function SidebarFooter({ toolsMenu, release }: Pick<NavProps, 'toolsMenu' | 'release'>) {
  return (
    <div data-slot="sidebar-footer" className="shrink-0">
      <div data-slot="sidebar-footer-controls" className="flex h-tap items-center justify-between gap-1 border-t border-border px-3">
        <div data-slot="tools-menu" className="shrink-0">{toolsMenu}</div>
        <div className="flex min-w-0 items-center gap-1" data-slot="version-action">
          {release.version ? <VersionChip version={release.version} latestVersion={release.latestVersion} /> : null}
        </div>
      </div>
    </div>
  )
}

/**
 * The ⌘K discoverability affordance (Step 4.3): the footer's first row, shaped like a search
 * input — magnifier, a muted `Search…` label, the chord parked on the right. It was a chip
 * cut from the version chip's cloth until #702, where the footer's five chips overflowed the
 * narrow column; giving search the whole line is what makes the remaining controls fit on one
 * row, and it reads as the launcher it is rather than as a keyboard-shortcut footnote.
 *
 * Still a button, not an input: there is no search *here*: clicking opens the palette through
 * the same programmatic seam anything else would, and the palette owns the real input.
 *
 * No `aria-label`: the visible `Search…` already names it, and an override that merely drops
 * the ellipsis would make the accessible name diverge from the label a speech user reads
 * aloud (WCAG 2.5.3). The chord rides `commandShortcutHint` so the kbd shows Ctrl+K off Apple
 * hardware, per the spec's platform-symbol rule.
 */
function CommandPaletteHint() {
  return (
    <button
      type="button"
      data-slot="command-palette-hint"
      title="Search — command palette (⌘K / Ctrl+K)"
      onClick={() => openCommandPalette()}
      className="flex h-[32px] max-md:min-h-tap w-full items-center gap-2 rounded-[7px] border border-border bg-background px-2.5 text-left text-[12.5px] font-normal text-soft-foreground transition-colors hover:border-border hover:text-foreground"
    >
      <SearchIcon className="size-[14px] shrink-0" aria-hidden="true" />
      <span className="truncate">Search…</span>
      <kbd
        aria-hidden="true"
        className="ml-auto shrink-0 font-sans text-xs font-normal text-soft-foreground"
      >
        {commandShortcutHint('k')}
      </kbd>
    </button>
  )
}
