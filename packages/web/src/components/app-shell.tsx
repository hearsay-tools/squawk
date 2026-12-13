import { ChevronDownIcon, FolderIcon, LayersIcon, MenuIcon, PlusIcon, SearchIcon, ShieldCheckIcon } from '@/components/design-icons'

import { ChevronLeftIcon } from 'lucide-react'
import * as React from 'react'
import type { ReactNode } from 'react'
import { useLocation, useNavigationType } from 'react-router'

import { openCommandPalette } from '@/lib/command-palette-events'
import { SessionLayoutOwnerContext, ShellSidebarWidthContext, SidebarNavigateContext } from '@/components/shell-contexts'
import type { RepoChip } from '@/lib/repo-chip'
import { DrawerGlobal, DrawerIdentity, DrawerProjects, MenuButtonBadge, menuButtonLabel, type DrawerTools, type MobileProjectNav } from '@/components/mobile-projects'
import { projectInitials, type ProjectSignal } from '@/lib/project-signal'
import { commandShortcutHint } from '@/lib/use-command-shortcut'
import { Link, pathnameProjectId, stripProjectPrefix, useNavigate } from '@/lib/project-router'
import { MobileRunBarSlotContext } from '@/components/mobile-run-bar'
import { StatusDot } from '@/components/status-dot'
import { SidebarViewTabs, sidebarViews } from '@/components/sidebar-view-tabs'
import { SidebarWorkspaceNav } from '@/components/sidebar-workspace-nav'
import { SidebarWorkspaceHeader } from '@/components/sidebar-project-header'
import { API_PREFIX, getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ProjectScopeContext, useProjectScope } from '@/api/project-scope-context'
import { isNewerVersion } from '@open-mercato/cezar-api-client/contract/version'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { pushedRouteList, visibleNavItems, type NavItem } from '@/components/nav-items'
import { isTaskSessionPathname, isToolsPathname, shellRoute } from '@/lib/app-shell-route'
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
import { useIsDesktop } from '@/lib/use-desktop'
import { mainRegionProps } from '@/components/app-shell-main-region'
import { scopedSignal, tasksTabScope } from '@/lib/signal-scope'
import { cn } from '@/lib/utils'
/** Tailwind's `md`. The drawer is the `<md` affordance, so this must stay in step with the
 *  `md:hidden` / `md:flex` classes below — they are the same breakpoint expressed twice, once
 *  for CSS and once for the state machine. */
const DESKTOP_MEDIA_QUERY = '(min-width: 768px)'

// Moved to `components/shell-contexts` and `lib/repo-chip`; kept importable from here.
export { ShellSidebarWidthContext, useSidebarNavigate } from '@/components/shell-contexts'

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
  /** View-specific desktop navigation; unconverted views fall back to the task list. */
  sidebarList?: ReactNode
  /** Step 3.3's grouped task quick-list. */
  taskQuickList?: ReactNode
  sessionScope?: ReactNode
  /** Step 4.2's Tools dropdown trigger. */
  toolsMenu?: ReactNode
  /** Forge gating (R6 Step 1.1): `false` drops the GitHub nav item — see `visibleNavItems`.
   *  Defaults to shown so the presentational shell stays renderable alone; the container
   *  passes the health payload's truth. */
  forgeAvailable?: boolean
  /** Automations gating (#801): `false` drops the Automations nav item — GitHub automations are
   *  on unless `CEZ_AUTOMATIONS=0`. Defaults to shown for the same reason as `forgeAvailable`;
   *  the container passes the health payload's truth. */
  automationsAvailable?: boolean
  /** Reports gating (hearsay-tools/squawk#4570): `false` drops the Reports nav item when the
   *  bundled reports feature is absent. Defaults to shown so presentational mounts and loading
   *  states match a default install. */
  reportsAvailable?: boolean
  /** Activity gating (hearsay-tools/squawk#5313): `false` drops the Activity nav item and tab when
   *  the bundled Activity feature is absent. Defaults to shown, as `reportsAvailable`. */
  activityAvailable?: boolean
  /** True until the server has said which views exist (see `SidebarViewTabs`): the view rows, the
   *  phone tab bar and the sidebar list below the rows wait, so they commit together. */
  navPending?: boolean
  /** Global chrome banner, rendered in its own row above the scroller. Absent renders nothing —
   *  the slot is generic and currently unused (the #391 skills promo it once held is gone,
   *  replaced by the opt-in Import panel on the Skills page). */
  banner?: ReactNode
  /** The registry and every project's signal, for the phone's menu button and drawer (#620). Plain
   *  data rather than a slot: the shell reads no query itself. Absent renders no project UI. */
  mobileProjects?: MobileProjectNav | null | undefined
  projectHeader?: ReactNode
  /** Navigation belongs to the project displayed here, even on workspace routes. */
  sidebarProjectId?: string | undefined
  /** False when the server started with `--no-project` and has zero registered projects yet.
   *  Defaults to true so presentational mounts keep the project chrome. */
  hasProjects?: boolean | undefined
  needsYou?: boolean | undefined
  /** The desktop project rail (#618): a 60px workspace-level column left of the sidebar. A slot
   *  because the rail reads the registry and the runs index, and this shell must keep rendering
   *  where no QueryClient is provided. Absent renders nothing; hidden below `md` by its own frame. */
  projectRail?: ReactNode
  /** `'false'` while viewing an offline remote host (marks held data as not live). */
  hostLive?: 'false' | undefined
  /** The phone drawer's Tools row (#621): amber dot and forge note, derived from health by the
   *  container. Null/absent renders no row, as `toolsMenu` renders no trigger without health. */
  toolsStatus?: DrawerTools | null | undefined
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

/** The nav item that owns the route, unless its feature is absent: an absent feature's route
 *  renders Not Found, which no nav item owns. */
function gatedActiveItem(current: NavItem | null, items: readonly NavItem[]): NavItem | null {
  return current && (current.reports || current.activity) && !items.includes(current) ? null : current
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
 *  - Below `md` the sidebar is gone and its content moves, unchanged, into an overlay drawer
 *    (`MobileNavDrawer`). Same components, only the framing changes.
 */
export function AppShell({
  children,
  breadcrumb,
  repo = null,
  version = null,
  latestVersion = null,
  sidebarList,
  taskQuickList,
  sessionScope,
  toolsMenu,
  forgeAvailable = true,
  automationsAvailable = true,
  reportsAvailable = true,
  activityAvailable = true,
  navPending = false,
  banner,
  mobileProjects,
  projectHeader,
  sidebarProjectId,
  hasProjects = true,
  needsYou,
  projectRail,
  hostLive,
  toolsStatus,
}: AppShellProps) {
  const { pathname, search } = useLocation()
  // The keyboard is up when the visual viewport shrank below the layout viewport — the same
  // source `--kb` is published from. A pinch-zoom also leaves the visual viewport shorter than
  // the layout one, so a real keyboard is the bottom inset that is both large and seen at scale ~1.
  const keyboardOpen = useKeyboardOpen()
  const { activeTo, current, currentProjectId, pushed, showTabBar, gitRepositoryView } = shellRoute(pathname, search, keyboardOpen)
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [sessionLayoutOwned, setSessionLayoutOwned] = React.useState(false)
  // On the pushed task screen the routed `RunHeader` fills the top bar's slot through
  // `MobileRunBarSlotContext`.
  const [runBarSlot, setRunBarSlot] = React.useState<HTMLElement | null>(null)
  const mobileNavTrigger = React.useRef<HTMLButtonElement | null>(null)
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

  // Close on route change. Without this the drawer survives the navigation it triggered and sits
  // on top of the view the user just asked for — and back/forward and the ⌘K palette (Step 4.3)
  // navigate without going through the drawer's own links at all.
  //
  // One pathname change is not a navigation: `/p/default/…` is rewritten in place (a REPLACE) to
  // `/p/<boot>/…` once the registry names the boot project (`ProjectScopeRoute`). The shell and
  // its drawer already render the boot project from health before that, so a drawer opened in the
  // gap shows the same view after it and must stay open. hearsay-tools/cezarion#1129: on a slow
  // registry answer the rewrite closed a drawer the user had just opened.
  const navigationType = useNavigationType()
  const menuPathname = React.useRef(pathname)
  React.useEffect(() => {
    const previous = menuPathname.current
    menuPathname.current = pathname
    if (previous === pathname) return
    if (navigationType === 'REPLACE' && isBootAliasResolution(previous, pathname)) return
    setMenuOpen(false)
  }, [pathname, navigationType])

  // The drawer must not outlive its breakpoint: widening past `md` reveals the real sidebar, and
  // an open drawer would leave a focus-trapping modal over an already-visible nav.
  React.useEffect(() => {
    const query = window.matchMedia?.(DESKTOP_MEDIA_QUERY)
    if (!query) return
    if (query.matches) setMenuOpen(false)
    const onChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMenuOpen(false)
    }
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  const items = visibleNavItems({
    forge: forgeAvailable,
    automations: automationsAvailable,
    reports: reportsAvailable,
    activity: activityAvailable,
  })
  const activeItem = gatedActiveItem(current, items)
  // The running and newest versions, as the footer chip and the drawer identity row show them.
  const release: ReleaseInfo = { version, latestVersion }
  const scopedRepo = currentProjectId === null ? null : repo
  const workspaceScope = mobileWorkspaceScope(pathname, currentProjectId, breadcrumb, activityAvailable)
  const sidebarWorkspace = isDesktopWorkspaceRoute(pathname, currentProjectId)

  return (
    // The Sheet root renders no DOM of its own — it is the context that lets the top bar's menu
    // button be a real SheetTrigger while the open state stays ours to close on navigation.
    <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
      <div
        ref={shellRef}
        data-slot="app-shell"
        data-host-live={hostLive}
        className="flex h-dvh overflow-hidden bg-background text-foreground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
      >
        <DesktopSidebar
          projectRail={projectRail}
          activeTo={activeTo}
          items={items}
          repo={repo}
          release={release}
          sidebarList={sidebarList}
          taskQuickList={taskQuickList}
          sessionScope={sessionScope}
          toolsMenu={toolsMenu}
          projectHeader={projectHeader}
          sidebarProjectId={sidebarProjectId}
          hasProjects={hasProjects}
          needsYou={needsYou}
          workspace={sidebarWorkspace}
          navPending={navPending}
        />
        {/* The drawer leaves a visible dismissal strip beside the shared navigation. */}
        <MobileNavDrawer release={release} taskQuickList={taskQuickList} sidebarProjectId={sidebarProjectId} mobileProjects={mobileProjects} currentProjectId={currentProjectId} toolsStatus={toolsStatus} onNavigate={() => setMenuOpen(false)} onCloseAutoFocus={(event) => {
          // Both mobile controls open the same drawer. Restore the actual opener, rather
          // than Radix's single trigger ref (which otherwise points at the last mount).
          if (mobileNavTrigger.current?.isConnected) {
            event.preventDefault()
            mobileNavTrigger.current.focus()
          }
        }} />

        <div className="group/shell grid min-w-0 flex-1 grid-rows-[auto_auto_1fr_auto] overflow-hidden">
          <MobileTopBar label={activeItem?.label} pushed={pushed ? { onSlot: setRunBarSlot } : null} repo={scopedRepo} workspace={workspaceScope} elsewhere={scopedSignal(mobileProjects, { kind: 'drawer', except: currentProjectId })} onTrigger={(button) => { mobileNavTrigger.current = button }} />
          <DesktopBreadcrumb breadcrumb={breadcrumb} repo={scopedRepo} label={activeItem?.label} />

          {banner ? (
            <div data-slot="banner-slot" className="row-start-2">
              {banner}
            </div>
          ) : null}

          {/* Phone only: pull to refresh, and the left-edge swipe (back or the drawer). Before
              `<main>`, so the composer row stays its next sibling; the grid places both by row. */}
          <ShellGestures mainRef={mainRef} shellRef={shellRef} pushed={pushed} menuOpen={menuOpen} onOpenMenu={() => setMenuOpen(true)} onBack={goBack} />
          <main
            ref={mainRef}
            data-slot="main"
            {...mainRegionProps(pathname, search, sessionLayoutOwned)}
          >
            <SessionLayoutOwnerContext.Provider value={setSessionLayoutOwned}>
              <MobileRunBarSlotContext.Provider value={pushed ? runBarSlot : null}>
                {children}
              </MobileRunBarSlotContext.Provider>
            </SessionLayoutOwnerContext.Provider>
          </main>

          <ShellComposerRow showTabBar={showTabBar && hasProjects && !navPending} items={items} activeTo={activeTo} mobileProjects={mobileProjects} currentProjectId={currentProjectId} workspace={sidebarWorkspace} repo={repo} />
        </div>
      </div>
    </Sheet>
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
function ShellComposerRow({ showTabBar, items, activeTo, mobileProjects, currentProjectId, workspace, repo }: {
  showTabBar: boolean
  items: NavItem[]
  activeTo: string | null
  mobileProjects?: MobileProjectNav | null | undefined
  currentProjectId: string | null
  /** A global route: Tasks counts and opens the whole workspace. */
  workspace: boolean
  repo: RepoChip | null
}) {
  // The badge counts exactly the list the tab opens: its project, or All tasks on a global route.
  const scope = tasksTabScope(currentProjectId, workspace)
  const signal = scope === null ? undefined : (scopedSignal(mobileProjects, scope) ?? undefined)
  return (
    <div
      data-slot="composer-row"
      // On a list screen below `md` the row IS the tab bar's surface, so the inset padding
      // sits under the bar on the bar's own fill. `md:` sheds all of it: the desktop row stays
      // the empty gutter it was.
      className={cn(
        'row-start-4 pb-[max(env(safe-area-inset-bottom),var(--kb,0px))]',
        showTabBar && 'relative max-md:border-t max-md:border-border max-md:bg-sidebar',
      )}
    >
      {showTabBar ? (
        <div className="md:hidden">
          <MobileTabBar
            items={items}
            activeTo={activeTo}
            signal={signal}
            workspace={workspace}
            projectName={mobileProjects?.projects.find((project) => project.id === currentProjectId)?.name ?? repo?.name ?? null}
          />
        </div>
      ) : null}
    </div>
  )
}

/** The running version and the newer one the server's boot check found, if any. */
type ReleaseInfo = { version: string | null; latestVersion: string | null }

type NavProps = {
  activeTo: string | null
  items: NavItem[]
  repo: RepoChip | null
  release: ReleaseInfo
  sidebarList?: ReactNode
  taskQuickList?: ReactNode
  sessionScope?: ReactNode
  toolsMenu?: ReactNode
  projectHeader?: ReactNode
  /** Navigation belongs to the project displayed here, even on workspace routes. */
  sidebarProjectId?: string | undefined
  /** False when the server started with `--no-project` and has zero registered projects yet.
   *  Defaults to true so presentational mounts keep the project chrome. */
  hasProjects?: boolean | undefined
  needsYou?: boolean | undefined
  /** A global route: the sidebar names the workspace and lists workspace pages, not a project's views. */
  workspace?: boolean | undefined
  navPending?: boolean | undefined
}

/** True on a global route (`/tasks`, `/activity`, `/tools`, `/settings/global/*`): the desktop
 *  sidebar names the workspace (hearsay-tools/squawk#4881) and offers no project's views, since the
 *  rail beside it already switches projects (hearsay-tools/squawk#4947). */
function isDesktopWorkspaceRoute(pathname: string, currentProjectId: string | null): boolean {
  return currentProjectId === null && globalRouteFallbackLabel(pathname) !== null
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
 * drawer (a fixed 232px) is the sidebar instead.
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

/**
 * The `<md` drawer: projects and their current task sections (#811). Views live in the tab bar and
 * its More sheet, New task on the floating button and search
 * in the top bar, so the desktop `SidebarContent` is no longer rendered here. The three things
 * only it carried got new homes: Tools is a row in `DrawerGlobal`, the version is in the
 * identity row, and the project menu is the `…` on the current project.
 *
 * Radix's Dialog (via the Sheet primitive) supplies the parts that are easy to get wrong by hand:
 * `role="dialog"`, the accessible name, the focus trap, the Escape handler, the backdrop's
 * dismiss-on-tap, and `aria-hidden` on everything outside the portal — which is how it delivers
 * modality (it does not set `aria-modal`; `hideOthers` is the stronger guarantee).
 */
function MobileNavDrawer({
  onNavigate, onCloseAutoFocus, mobileProjects, currentProjectId, toolsStatus,
  release, taskQuickList, sidebarProjectId,
}: Pick<NavProps, 'sidebarProjectId' | 'taskQuickList' | 'release'> & {
  onNavigate: () => void
  onCloseAutoFocus?: React.ComponentProps<typeof SheetContent>['onCloseAutoFocus']
  mobileProjects?: MobileProjectNav | null | undefined
  currentProjectId: string | null
  toolsStatus?: DrawerTools | null | undefined
}) {
  return (
    <SheetContent
      side="left"
      data-slot="mobile-nav-drawer"
      onCloseAutoFocus={onCloseAutoFocus}
      overlayClassName="bg-[var(--nav-scrim)]"
      showCloseButton={false}
      // Same width and surface token as the desktop sidebar, and no padding of its own — its
      // rows bring their own. `sm:max-w-none` sheds the primitive's sheet width cap.
      className="w-[calc(100%-68px)] max-w-[334px] gap-0 border-border bg-sidebar p-0 sm:max-w-[334px] md:hidden"
      // Nav needs no prose description, and Radix warns when it cannot find the one it links to.
      aria-describedby={undefined}
    >
      {/* The dialog's accessible name. Visually redundant with the identity row below. */}
      <SheetTitle className="sr-only">Navigation</SheetTitle>
      <DrawerIdentity version={release.version} latestVersion={release.latestVersion} />
      {/* One scroll: Projects, then the workspace links. The safe-area insets are the identity
          row's and the global rows', so the content between them takes none of its own. */}
      <div data-slot="drawer-scroll" className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
        {mobileProjects ? <DrawerProjects nav={mobileProjects} currentProjectId={currentProjectId} onNavigate={onNavigate} /> : null}
        {taskQuickList ? <SidebarNavigationScope projectId={sidebarProjectId} onNavigate={onNavigate}>
          <div data-slot="drawer-tasks" className="border-t border-border px-[8px] py-[8px]">{taskQuickList}</div>
        </SidebarNavigationScope> : null}
      </div>
      <DrawerGlobal onNavigate={onNavigate} tools={toolsStatus} />
    </SheetContent>
  )
}

/** `/p/default/<rest>` resolving to `/p/<boot>/<rest>`: the same view under its canonical id. */
function isBootAliasResolution(previous: string, next: string): boolean {
  return pathnameProjectId(previous) === 'default' &&
    pathnameProjectId(next) !== null && pathnameProjectId(next) !== 'default' &&
    stripProjectPrefix(previous) === stripProjectPrefix(next)
}

/** Displayed-project navigation is shared by the desktop sidebar and the mobile task list. */
function SidebarNavigationScope({ projectId, onNavigate, children }: {
  projectId?: string | undefined
  onNavigate?: (() => void) | undefined
  children: React.ReactNode
}) {
  const inheritedScope = useProjectScope()
  // Context only: the routed view owns the mutable API scope. Sidebar queries bind their
  // endpoints explicitly; links and row navigation share this displayed project's identity.
  const scope = projectId === undefined ? inheritedScope : {
    projectId,
    apiBase: `${getApiBaseUrl()}${API_PREFIX}/p/${encodeURIComponent(projectId)}`,
  }
  return <ProjectScopeContext.Provider value={scope}>
    <SidebarNavigateContext.Provider value={onNavigate}>{children}</SidebarNavigateContext.Provider>
  </ProjectScopeContext.Provider>
}

/**
 * Everything inside the sidebar: brand lockup, New task CTA, nav, quick-list, footer. Framed by
 * `Sidebar`, desktop only since #621. The phone drawer reuses the task list (#811).
 */
function SidebarContent({
  activeTo,
  items,
  repo,
  release,
  sidebarList,
  taskQuickList,
  sessionScope,
  toolsMenu,
  projectHeader,
  sidebarProjectId,
  hasProjects = true,
  needsYou,
  workspace,
  navPending,
  onNavigate,
}: NavProps & {
  /** Fires on any in-drawer navigation. The route-change effect already closes the drawer for
   *  every *changed* route; this also covers re-clicking the active item (per the spec, Tasks
   *  navigates home even when already active), which changes no pathname at all. */
  onNavigate?: (() => void) | undefined
}) {
  const views = sidebarViews(hasProjects && !workspace, navPending)
  return (
    <SidebarNavigationScope projectId={sidebarProjectId} onNavigate={onNavigate}><div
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
            <Link to="/new" onClick={onNavigate} data-sidebar-item="new-task" aria-current={activeTo === '/new' ? 'page' : undefined}>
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
      {views === 'shown' ? <SidebarViewTabs items={items} activeTo={activeTo} needsYou={needsYou} onNavigate={onNavigate} /> : null}
      <div data-slot="project-task-navigation" className={'min-h-0 flex-1 overflow-y-auto overscroll-contain p-3'}>
        <SidebarNavigateContext.Provider value={onNavigate}>
          {/* A global route lists the workspace pages, never one project's tasks (hearsay-tools/squawk#4913). */}
          {views === 'pending' ? null : sidebarList ?? (hasProjects ? (workspace ? <SidebarWorkspaceNav onNavigate={onNavigate} activity={items.some((item) => item.to === '/activity')} /> : <div data-slot="task-quick-list">{taskQuickList}</div>) : (
            <div data-slot="sidebar-empty-projects" className="px-2 py-4 text-xs text-soft-foreground">
              Add a repository from the main view or project rail to see its tasks here.
            </div>
          ))}
        </SidebarNavigateContext.Provider>
      </div>

      {/* The workspace nav lists Tools, so its footer does not repeat it. */}
      <SidebarFooter toolsMenu={workspace && hasProjects && !sidebarList ? null : toolsMenu} release={release} />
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

/**
 * The header's `v{version}` chip. A numeric newer release gets a quiet pending dot.
 *
 * The chip yields to the fixed 44px action when a nightly version is long. The full string
 * remains in the DOM for assistive tech and in `title` for pointer readers when it truncates.
 */
function VersionChip({ version, latestVersion }: { version: string; latestVersion: string | null }) {
  const updateAvailable = Boolean(latestVersion && isNewerVersion(latestVersion, version))
  return (
    <span
      data-slot="version-chip"
      data-update-available={updateAvailable ? 'true' : undefined}
      title={updateAvailable ? `v${version} — update available: v${latestVersion}` : `v${version}`}
      className="flex min-w-0 items-center gap-1 font-mono text-xs text-soft-foreground"
    >
      {updateAvailable ? <StatusDot tone="pending" className="size-[5px] shrink-0" /> : null}
      <span className="truncate">v{version}</span>
    </span>
  )
}

type MobileWorkspaceScopeInfo = {
  scope: string
  page: string
}

/** Fallback page labels for direct `<AppShell>` mounts on global routes without `breadcrumb`. */
function globalRouteFallbackLabel(pathname: string): string | null {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (clean === '/tasks') return 'All tasks'
  if (clean === '/activity') return 'Activity'
  if (isToolsPathname(clean)) return 'Tools'
  if (clean === '/settings/global' || clean.startsWith('/settings/global/')) return 'Settings'
  return null
}

/** Resolve the mobile top bar's workspace scope on global routes (`currentProjectId === null`). */
function mobileWorkspaceScope(
  pathname: string,
  currentProjectId: string | null,
  breadcrumb: AppShellProps['breadcrumb'],
  activity = true,
): MobileWorkspaceScopeInfo | null {
  if (currentProjectId !== null) return null
  if (breadcrumb?.project) return { scope: breadcrumb.project, page: breadcrumb.page }
  const fallback = globalRouteFallbackLabel(pathname)
  if (!fallback) return null
  // Without the Activity feature `/activity` renders Not Found, as the container's breadcrumb says.
  return { scope: 'Workspace', page: fallback === 'Activity' && !activity ? 'Not found' : fallback }
}

/** Workspace scope trigger for global routes in `MobileTopBar`: opens `MobileNavDrawer` like the project picker. */
function MobileWorkspaceScopeButton({ workspace, onTrigger }: {
  workspace: MobileWorkspaceScopeInfo
  onTrigger: (button: HTMLButtonElement) => void
}) {
  return (
    <SheetTrigger asChild>
      <button
        type="button"
        data-slot="mobile-workspace-scope"
        aria-label={`Switch project: ${workspace.scope} · ${workspace.page}`}
        onClick={(event) => onTrigger(event.currentTarget)}
        className="flex h-tap min-w-0 flex-1 items-center justify-start gap-[10px] rounded-md text-start focus-visible:outline-2 focus-visible:outline-ring active:bg-muted/60"
      >
        <span aria-hidden="true" className="flex size-[28px] shrink-0 items-center justify-center rounded-[8px] border border-border bg-muted text-foreground">
          <LayersIcon className="size-[15px]" />
        </span>
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-[15px] leading-tight font-semibold text-foreground">{workspace.scope}</span>
          <span data-slot="mobile-route-title" className="truncate text-xs leading-tight text-soft-foreground">{workspace.page}</span>
        </span>
        <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-soft-foreground" />
      </button>
    </SheetTrigger>
  )
}

/** Mobile chrome (<md): the sidebar's replacement. Its menu button and scope control open `MobileNavDrawer`. */
function MobileTopBar({ label, pushed, repo, workspace, elsewhere, onTrigger }: {
  label: string | undefined
  /** Non-null on a pushed screen (a task, a GitHub item): the bar swaps its project chrome for back / title /
   *  actions. `onSlot` receives the element the routed view portals its content into. */
  pushed: { onSlot: (slot: HTMLElement | null) => void } | null
  repo: RepoChip | null
  /** Global workspace scope on unscoped routes (`/tasks`, `/activity`, `/tools`, `/settings/global/*`). */
  workspace: MobileWorkspaceScopeInfo | null
  /** The other projects' four counts summed; null while activity is unknown. */
  elsewhere: ProjectSignal | null
  onTrigger: (button: HTMLButtonElement) => void
}) {
  if (pushed) return <PushedTopBar onSlot={pushed.onSlot} />
  const routeTitle = label && label !== 'Squawk' ? label : null
  return (
    <header
      data-slot="mobile-top-bar"
      // `min-w-0`: a grid item sizes its column to its min-content by default, and a long project name
      // (nowrap) would widen the whole shell past the phone. The name truncates instead.
      className="row-start-1 min-w-0 border-b border-border bg-card pt-[env(safe-area-inset-top)] md:hidden"
    >
      <div className="flex h-[56px] min-w-0 items-center gap-[8px] px-[8px]">
        {/* A real SheetTrigger rather than an onClick that flips our state: it is what registers
            the button as the dialog's trigger, which is what Radix restores focus to on close —
            with a bare onClick, closing the drawer drops focus on <body>. It also carries the
            aria-haspopup / aria-expanded / aria-controls wiring for free. */}
        <SheetTrigger asChild>
          <Button
            variant="ghost"
            aria-label={menuButtonLabel(elsewhere)}
            onClick={(event) => onTrigger(event.currentTarget)}
            // 44 wide, and 44 tall on touch (the touch-target floor), down from 64: the icon at
            // the left and the other projects' badge right against its edge, so the badge reads as
            // the icon's and no longer floats toward the project avatar (hearsay-tools/squawk#4945).
            className="w-[44px] shrink-0 justify-start rounded-md p-0 pl-[4px] text-foreground"
          >
            <span data-slot="mobile-menu-icon" className="relative flex">
              <MenuIcon className="size-[20px]" aria-hidden="true" />
              <MenuButtonBadge elsewhere={elsewhere} />
            </span>
          </Button>
        </SheetTrigger>
        {workspace ? (
          <MobileWorkspaceScopeButton workspace={workspace} onTrigger={onTrigger} />
        ) : repo ? (
          <SheetTrigger asChild>
            {/* No count, ever: a signal beside the project name would read as that project's. */}
            <button type="button" data-slot="mobile-project-picker" aria-label={`Switch project: ${repo.name}`}
              onClick={(event) => onTrigger(event.currentTarget)}
              className="flex h-[44px] min-w-0 flex-1 items-center justify-start gap-[10px] rounded-md text-left focus-visible:outline-2 focus-visible:outline-ring">
              <span aria-hidden="true" className="flex size-[28px] shrink-0 items-center justify-center rounded-[8px] border border-soft-foreground bg-sidebar-row-selected text-xs leading-none font-semibold text-foreground">
                {projectInitials(repo.name)}
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="truncate text-[15px] leading-tight font-semibold text-foreground">{repo.name}</span>
                {repo.branch ? <span className="truncate font-mono text-xs leading-tight text-soft-foreground">{repo.branch}</span> : null}
              </span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0 text-soft-foreground" />
            </button>
          </SheetTrigger>
        ) : null}
        {workspace ? null : routeTitle ? (
          // Beside a project the page title is redundant with the view itself, so it stays for
          // screen readers only; with no project it is the bar's label.
          <span data-slot="mobile-route-title" className={cn('truncate text-[15px] font-semibold text-foreground', repo ? 'sr-only' : 'min-w-0 flex-1 pl-[8px]')}>
            {routeTitle}
          </span>
        ) : repo ? null : <span className="flex-1" />}
        <Button
          variant="ghost"
          aria-label="Search"
          data-slot="mobile-search"
          onClick={() => openCommandPalette()}
          size="icon"
          className="ml-auto shrink-0 p-0 text-foreground"
        >
          <SearchIcon className="size-[19px]" aria-hidden="true" />
        </Button>
      </div>
    </header>
  )
}

/**
 * Back from a pushed screen, for its Back button and its edge swipe.
 *
 * Back returns to where the user came from when the app has in-app history (react-router's
 * `history.state.idx` counts entries pushed by this session), and falls to the screen's own list
 * (Tasks, or the GitHub list of an issue or a pull request) when the screen was opened cold — a
 * deep link or a reload — where `navigate(-1)` would leave the app.
 */
function useShellBack(): () => void {
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  return () => {
    const idx = (window.history.state as { idx?: unknown } | null)?.idx
    if (typeof idx === 'number' && idx > 0) navigate(-1)
    else navigate(pushedRouteList(pathname, search) ?? '/')
  }
}

/** The pushed screen's bar: back, then whatever the routed view publishes into the slot (a task's
 *  title, state line and run actions, a GitHub item's title and its hand-off — see
 *  `mobile-run-bar.tsx`). */
function PushedTopBar({ onSlot }: { onSlot: (slot: HTMLElement | null) => void }) {
  const goBack = useShellBack()
  return (
    <header
      data-slot="mobile-top-bar"
      data-mode="task"
      className="row-start-1 min-w-0 border-b border-border bg-card pt-[env(safe-area-inset-top)] md:hidden"
    >
      {/* At least 56px: a two-line title and its status pill grow the bar and keep 8px above and below. */}
      <div className="flex min-h-[56px] min-w-0 items-center gap-[4px] px-[8px] py-2">
        <Button
          variant="ghost"
          aria-label="Back"
          data-slot="mobile-back"
          onClick={goBack}
          size="icon"
          className="shrink-0 p-0 text-foreground"
        >
          <ChevronLeftIcon className="size-[22px]" aria-hidden="true" />
        </Button>
        {/* The routed view's portal target; empty while the run loads. */}
        <div data-slot="mobile-run-bar" ref={onSlot} className="flex min-w-0 flex-1 items-center gap-[4px]" />
      </div>
    </header>
  )
}
