import * as React from 'react'
import type { ReactNode } from 'react'
import { useLocation } from 'react-router'

import { SessionLayoutOwnerContext, StationPageContext, WorkspaceFlightCountContext, WorkspaceNavCountsContext } from '@/components/shell-contexts'
import type { RepoChip } from '@/lib/repo-chip'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { DesktopBar } from '@/components/desktop-bar'
import { MobileSheets } from '@/components/mobile-sheets'
import { MobileTopBar, PushedTopBar, useShellBack } from '@/components/mobile-top-bar'
import { groundGroups } from '@/components/ground-menu/ground-groups'
import type { ProjectSwitchPanelProps } from '@/components/project-switch/project-switch-panel'
import { getActiveHostId, getMainApiBaseUrl, localHostLabel, localWorkspace } from '@/lib/host-context'
import { pathnameProjectId } from '@/lib/project-router'
import { NewTaskPanel, type NewTaskPanelFormProps } from '@/components/new-task-panel'
import { MobileRunBarSlotContext } from '@/components/mobile-run-bar'
import { visibleNavItems, workspaceNavItems, type Navigation, type NavCounts } from '@/components/nav-items'
import { isTaskPathname, isTaskSessionPathname, shellRoute, taskPathnameId } from '@/lib/app-shell-route'
import { MobileTabBar } from '@/components/mobile-tab-bar'
import { ShellGestures } from '@/components/shell-gestures'
import { ThreadTaskList } from '@/components/thread-task-list'
import { useKeyboardOpen } from '@/lib/keyboard-inset'
import { useNewTaskPanelCovers } from '@/lib/new-task-panel'
import { useBarPanels } from '@/lib/use-bar-panels'
import { useIsDesktop } from '@/lib/use-desktop'
import { UpdateGuidanceDialog, type UpdateAccess } from '@/components/ground-menu/update-guidance'
import { mainRegionProps } from '@/components/app-shell-main-region'
import { groundWithoutTabs, phoneTabs } from '@/lib/phone-shell'
import { otherHostCounts, scopedSignal } from '@/lib/signal-scope'
import { otherWaitingTasks, type StationData } from '@/lib/station-data'
import { barPlace, elsewhereSignal, isTowerPage, type StationId } from '@/lib/station-model'
import { cn } from '@/lib/utils'

export type { RepoChip } from '@/lib/repo-chip'

export type AppShellProps = {
  /** The routed view. Renders into the one scrolling region. */
  children: ReactNode
  /** The open project as the health payload names it, until the registry does. */
  repo?: RepoChip | null | undefined
  /** The running Squawk version. Null while health is unknown. */
  version?: string | null
  /** The npm registry's newer version, when the server's update check found one (#368). */
  latestVersion?: string | null
  updateAccess?: UpdateAccess
  /** The project's tasks, for the list beside a thread. */
  taskList?: ReactNode
  /** `stationOfTask(…)` of the open task: the station a thread belongs to. Null while it loads. */
  taskStation?: StationId | null | undefined
  /** Forge gating (R6 Step 1.1): `false` drops the GitHub nav item — see `visibleNavItems`.
   *  Defaults to shown so the presentational shell stays renderable alone; the container
   *  passes the health payload's truth. */
  forgeAvailable?: boolean
  navigation?: Navigation
  /** Without the registry the shell does not know the scope: the bars then have no stations. */
  navPending?: 'registry' | 'health' | undefined
  /** Global chrome banner, rendered in its own row above the scroller. Absent renders nothing —
   *  the slot is generic and currently unused (the #391 skills promo it once held is gone,
   *  replaced by the opt-in Import panel on the Skills page). */
  banner?: ReactNode
  /** The registry and every project's signal, for the project switch and its elsewhere chip. Plain
   *  data rather than a slot: the shell reads no query itself. */
  mobileProjects?: MobileProjectNav | null | undefined
  /** False when the server started with `--no-project` and has zero registered projects yet.
   *  Defaults to true so presentational mounts keep the project chrome. */
  hasProjects?: boolean | undefined
  /** The counts beside the workspace pages in the list of global settings. */
  workspaceCounts?: NavCounts | undefined
  /** `'false'` while viewing an offline remote host (marks held data as not live). */
  hostLive?: 'false' | undefined
  /** What the stations show of the routed scope. Undefined until the tasks load. */
  stationData?: StationData | undefined
  /** The tasks of the routed scope could not be read: its counts are unknown, not zero. */
  countsUnread?: boolean | undefined
  /** `useProjectSwitch` and the project order, for the project switch. */
  projectSwitch?: Pick<ProjectSwitchPanelProps, 'projectTarget' | 'onSwitchProject' | 'onReorder'> | undefined
  /** `toolsBlocker(…)`: why a task cannot start, for the Tools row of the Ground menu. */
  toolsProblem?: string | null | undefined
  /** The form of the New task panel. Without it the shell has no panel. */
  newTaskForm?: React.ComponentType<NewTaskPanelFormProps> | undefined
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

/** A shell without the router's project switch: a project opens its default page. */
const NO_PROJECT_SWITCH: NonNullable<AppShellProps['projectSwitch']> = {
  projectTarget: (projectId) => ({ href: `/p/${encodeURIComponent(projectId)}/needs-you`, verify: false }),
  onSwitchProject: () => {},
}

/** The project the bars name. Undefined on `/`, which goes to a project as soon as the
 *  registry names one. An address outside the registry keeps its own id, never another project's
 *  name. */
function barProject(projectId: string | null, nav: MobileProjectNav | null | undefined, repo: RepoChip | null): { id: string; name: string } | undefined {
  if (projectId === null) return undefined
  const listed = nav?.projects.find((project) => project.id === projectId)
  if (listed) return { id: projectId, name: listed.name }
  const registered = projectId !== 'default' && (nav?.projects.length ?? 0) > 0
  return { id: projectId, name: registered ? projectId : repo?.name ?? projectId }
}

/** The workspace counts of the project signals, until the task index gives them. */
function needsYouOfWorkspace(nav: AppShellProps['mobileProjects']): NavCounts | undefined {
  return scopedSignal(nav, { kind: 'workspaceNeedsYou' }) ?? undefined
}

/** Null means that the switch represents the combined workspace, not a single server. */
function scopeHosts(projects: MobileProjectNav | null, combined: boolean) {
  const hostId = getActiveHostId()
  const hosts = projects?.hostsData?.hosts ?? []
  if (hostId !== null) {
    const label = hosts.find(({ id }) => id === hostId)?.label ?? hostId
    return { scopeHost: label, pushedHost: label }
  }
  const label = localHostLabel()
  // The phone's task bar needs a second row only when the server can vary.
  return { scopeHost: combined && hosts.length > 0 ? null : label, pushedHost: hosts.length ? label : null }
}

function barScope({ mobileProjects: projects = null, repo = null, hasProjects = true }: AppShellProps, pathname: string, search: string) {
  const currentProjectId = pathnameProjectId(pathname)
  const globalRoute = currentProjectId === null && pathname !== '/'
  const workspace = globalRoute || !hasProjects
  const local = workspace && localWorkspace(search)
  const { scopeHost, pushedHost } = scopeHosts(projects, workspace && !local)
  const project = workspace ? null : barProject(currentProjectId, projects, repo)
  return {
    currentProjectId: workspace ? null : currentProjectId, globalRoute, workspace, project, projects, local,
    scopeHost,
    pushedHost,
    scopeName: scopeHost === null ? 'All hosts' : workspace ? 'All projects' : project?.name ?? null,
    elsewhere: local ? null : elsewhereSignal(projects, project?.id ?? null),
  }
}

/** What the bars and their panels show of the scope. Without a project (`workspace`), the shell has
 *  the pages of the workspace: they are what there is to open. */
function shellNav(props: AppShellProps, pathname: string, search: string) {
  const { forgeAvailable = true, navigation, workspaceCounts, navPending, version = null, latestVersion = null, toolsProblem = null } = props
  const scope = barScope(props, pathname, search)
  const { workspace, globalRoute, project, projects } = scope
  const workspaceNavCounts = globalRoute ? workspaceCounts ?? needsYouOfWorkspace(projects) : undefined
  const projectItems = visibleNavItems({ forge: forgeAvailable, navigation })
  const workspaceItems = workspaceNavItems(navigation, workspaceNavCounts)
  const items = workspace ? workspaceItems : projectItems
  const tabs = phoneTabs(items)
  const ground = groundGroups({ project: project ?? null, projectItems, workspaceItems, pathname })
  return {
    ...scope, items, tabs, ground, workspaceNavCounts,
    barItems: navPending === 'registry' ? [] : items,
    about: { toolsProblem, version, latestVersion },
    routeItems: globalRoute ? workspaceItems : projectItems,
    groundOffTabs: groundWithoutTabs(ground, tabs),
  }
}

/** Starts each view at its top. The scroller is the shell's and persists across routes, so without
 *  this a deep scroll on one page carries into the next, most visibly on a phone. A layout effect:
 *  the reset lands before the new view paints. The main task transcript owns its arrival offset. A
 *  GitHub item is a page of its own (hearsay-tools/squawk#4417), so it starts at its top too. */
function useScrollArrival(mainRef: React.RefObject<HTMLElement | null>, pathname: string, desktop: boolean, gitRepositoryView: boolean): void {
  const routeOwnsArrival = routeOwnsScrollArrival(pathname)
  const scrollKey = scrollArrivalKey(pathname, desktop)
  React.useLayoutEffect(() => {
    if (routeOwnsArrival) return
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [mainRef, scrollKey, routeOwnsArrival, gitRepositoryView])
}

/** Bind the main URL on open, but do not mistake the first health answer for
 * a change of server. Once bound, even losing the answer ends the review. */
function useUpdateDialog({ version, updateAccess = 'unavailable' }: AppShellProps) {
  const base = getMainApiBaseUrl()
  const identity = updateAccess === 'pending' ? null : `${version}:${updateAccess}`
  const [review, setReview] = React.useState<{ base: string; identity: string | null } | null>(null)
  if (review && review.base !== base) setReview(null)
  else if (review && review.identity !== identity) setReview(review.identity === null ? { base, identity } : null)
  return {
    open: () => setReview({ base, identity }),
    dialog: review && <UpdateGuidanceDialog access={updateAccess} onClose={() => setReview(null)} />,
  }
}

/**
 * The cockpit's app shell: one bar, the task list beside a thread, and a single scrolling main region
 * (`.ai/specs/2026-12-18-four-stations-shell.md`).
 *
 * Layout contract:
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
 *    bar, bottom on the composer row (which stays mounted, so the home indicator always
 *    has its gutter even before Step R4 puts a composer in it).
 *  - Below `md` a top bar with the project switch, the tab bar and the two sheets of
 *    `MobileSheets` take the place of the desktop bar and its panels.
 */
export function AppShell(props: AppShellProps) {
  const {
    children, taskList, taskStation = null, navPending, banner, hasProjects = true,
    hostLive, stationData: baseData, countsUnread = false, projectSwitch = NO_PROJECT_SWITCH, newTaskForm,
  } = props
  const covered = useNewTaskPanelCovers()
  const { pathname, search } = useLocation()
  // The keyboard is up when the visual viewport shrank below the layout viewport — the same
  // source `--kb` is published from. A pinch-zoom also leaves the visual viewport shorter than
  // the layout one, so a real keyboard is the bottom inset that is both large and seen at scale ~1.
  const keyboardOpen = useKeyboardOpen()
  const nav = shellNav(props, pathname, search)
  const { activeTo, newTask, pushed, showTabBar, gitRepositoryView } = shellRoute(pathname, search, keyboardOpen, nav.routeItems)
  const panels = useBarPanels()
  const review = useUpdateDialog(props)
  const onReview = () => {
    panels.onOpenPanel(null)
    review.open()
  }
  const { openPanel, onOpenPanel } = panels
  const desktop = useIsDesktop()
  const [sessionLayoutOwned, setSessionLayoutOwned] = React.useState(false)
  // On the pushed task screen the routed `RunHeader` fills the top bar's slot through
  // `MobileRunBarSlotContext`.
  const [runBarSlot, setRunBarSlot] = React.useState<HTMLElement | null>(null)
  const mainRef = React.useRef<HTMLElement>(null)
  const shellRef = React.useRef<HTMLDivElement>(null)
  const goBack = useShellBack()
  useScrollArrival(mainRef, pathname, desktop, gitRepositoryView)

  const switchPanel = { nav: nav.projects, currentProjectId: nav.currentProjectId, ...projectSwitch }
  const [workspaceFlightCount, publishFlightCount] = React.useState<number>()
  const stationData = React.useMemo(() => {
    if (!nav.workspace || !baseData || workspaceFlightCount === undefined) return baseData
    return { ...baseData, counts: { ...baseData.counts, inMotion: workspaceFlightCount } }
  }, [nav.workspace, baseData, workspaceFlightCount])
  const stationContext = React.useMemo(() => ({
    data: stationData,
    unread: countsUnread,
    incomplete: countsUnread || Boolean(nav.projects?.unread?.length && (nav.workspace || nav.projects.unread.includes(nav.currentProjectId ?? ''))),
    scopeName: nav.scopeName,
    otherHosts: nav.local ? null : otherHostCounts(nav.projects, nav.workspace),
  }), [countsUnread, nav.currentProjectId, nav.scopeName, nav.local, nav.projects, nav.workspace, stationData])
  const tabBar = showTabBar && navPending !== 'registry' ? (
    <MobileTabBar
      tabs={nav.tabs} activeTo={activeTo} workspace={nav.workspace} data={stationData} unread={countsUnread}
      groundCurrent={nav.groundOffTabs.some((group) => group.current !== null)} groundOpen={openPanel === 'ground'} onOpenGround={(event) => onOpenPanel('ground', event.currentTarget)}
    />
  ) : null

  return (
    <div
      ref={shellRef}
      data-slot="app-shell"
      data-host-live={hostLive}
      className="flex h-dvh flex-col overflow-hidden bg-background text-foreground pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
    >
      {/* A covered page is out of use: no pointer, no Tab, no screen reader. */}
      <div className="contents" inert={covered}>
        {desktop ? (
          <DesktopBar
            project={nav.project} scopeHost={nav.scopeHost} items={nav.barItems} place={barPlace(pathname, nav.items, taskStation)} onTower={isTowerPage(pathname, nav.items)}
            data={stationData} unread={countsUnread} elsewhere={nav.elsewhere}
            canCreateTask={hasProjects} creatingTask={newTask}
            panels={panels} switchPanel={switchPanel} ground={{ groups: nav.ground, ...nav.about, onReview }}
          />
        ) : null}
      </div>
      <div className="flex min-h-0 flex-1">
        <div className="contents" inert={covered}>
          {desktop && taskList && isTaskPathname(pathname) ? <ThreadTaskList taskId={taskPathnameId(pathname)}>{taskList}</ThreadTaskList> : null}
          <div className="group/shell grid min-w-0 flex-1 grid-rows-[auto_auto_1fr_auto] overflow-hidden">
            {pushed ? (
              <PushedTopBar project={nav.project} scopeHost={nav.pushedHost} onSlot={setRunBarSlot} othersWaiting={keyboardOpen ? 0 : otherWaitingTasks(stationData, taskPathnameId(pathname))} />
            ) : (
              <MobileTopBar
                project={nav.project} scopeHost={nav.scopeHost} elsewhere={nav.elsewhere}
                openPanel={openPanel} onOpenPanel={onOpenPanel} canCreateTask={hasProjects} creatingTask={newTask}
              />
            )}

            {banner ? (
              <div data-slot="banner-slot" className="row-start-2">
                {banner}
              </div>
            ) : null}

            {/* Phone only: pull to refresh, station swipe and edge back. Before
                `<main>`, so the composer row stays its next sibling; the grid places both by row. */}
            <ShellGestures
              mainRef={mainRef} shellRef={shellRef} pushed={pushed} onBack={goBack}
              tabs={nav.tabs} activeTo={tabBar ? activeTo : null}
            />
            <main
              ref={mainRef}
              data-slot="main"
              {...mainRegionProps(pathname, search, sessionLayoutOwned)}
            >
              <SessionLayoutOwnerContext.Provider value={setSessionLayoutOwned}>
                <MobileRunBarSlotContext.Provider value={pushed ? runBarSlot : null}>
                  {/* Global settings lists the workspace pages with their counts. */}
                  <WorkspaceNavCountsContext.Provider value={nav.workspaceNavCounts}>
                    <StationPageContext.Provider value={stationContext}>
                      <WorkspaceFlightCountContext.Provider value={publishFlightCount}>
                        {children}
                      </WorkspaceFlightCountContext.Provider>
                    </StationPageContext.Provider>
                  </WorkspaceNavCountsContext.Provider>
                </MobileRunBarSlotContext.Provider>
              </SessionLayoutOwnerContext.Provider>
            </main>

            <ShellComposerRow tabBar={tabBar} />
          </div>
        </div>
        {newTaskForm ? <NewTaskPanel form={newTaskForm} main={mainRef} allProjects={nav.workspace} /> : null}
      </div>
      {review.dialog}
      <MobileSheets
        openPanel={openPanel} onOpenPanel={onOpenPanel} opener={panels.opener}
        projectSwitch={switchPanel} ground={{ groups: nav.groundOffTabs, ...nav.about, onReview }}
      />
    </div>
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
