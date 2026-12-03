/*
 * What the task page shows (hearsay-tools/squawk#4695): one pure function derives it from the
 * route, the two saved side-pane values, the viewport and the run. No component masks the result.
 * The saved values belong to the browser you sit at, like the preview's stream quality, so no
 * config key and no `HSQ_*` flag. Storage that is absent, unreadable or hand-edited reads as off.
 */

/** `on`, or absent: the side pane shows beside Session from 1280 px. */
export const SIDE_PANE_STORAGE_KEY = 'cez-side-pane'
/** The side tab the side pane shows at `/tasks/:id`: a fixed tab that has a side-pane layout. */
export const SIDE_TAB_STORAGE_KEY = 'cez-side-tab'

/** The fixed tabs, which `cez-side-tab` can save: every one has a side-pane layout. */
export const SIDE_TABS = ['activity', 'changes', 'commits', 'files', 'preview'] as const
export type SideTab = (typeof SIDE_TABS)[number]
/** What the side pane shows when no usable side tab is saved. */
export const DEFAULT_SIDE_TAB: SideTab = 'changes'
/** A linked PR or issue: a tab of the task, never a fixed tab (hearsay-tools/squawk#4727). */
export type LinkedItemTab = 'pr' | 'issue'
/** What the side pane can show: a side tab; the open tab Question, which shows only while a
 *  question waits (hearsay-tools/squawk#4711); or a linked PR or issue (hearsay-tools/squawk#4727).
 *  Only a side tab is ever saved. */
export type PaneTab = SideTab | 'question' | LinkedItemTab

/** The tab a task route names. The report reader has no side-pane layout until slice 6. */
export type TaskRouteTab = 'session' | PaneTab | 'report'

/** The router's path is `/tasks/:id/...`, or `/p/:projectId/tasks/:id/...`; a host prefix is the
 *  router's basename. Anchored, so a project named `tasks` is not read as the task route. */
const TASK_ROUTE = /^(?:\/p\/[^/]+)?\/tasks\/[^/]+((?:\/[^/]*)*)$/i
const ROUTE_TABS: Record<string, TaskRouteTab> = {
  activity: 'activity',
  changes: 'changes',
  preview: 'preview',
  question: 'question',
  commits: 'commits',
  files: 'files',
  report: 'report',
  pr: 'pr',
  issue: 'issue',
}

/** The segments after the task id of a task route, without empty ones; none for another route. */
export function taskRouteSegments(pathname: string): string[] {
  const rest = TASK_ROUTE.exec(pathname)?.[1] ?? ''
  return rest.split('/').filter(segment => segment !== '')
}

/** The tab of a `/tasks/:id/...` pathname, with or without the `/p/:projectId` prefix. */
export function taskRouteTab(pathname: string): TaskRouteTab {
  const segment = taskRouteSegments(pathname)[0]?.toLowerCase()
  return segment === undefined ? 'session' : (ROUTE_TABS[segment] ?? 'session')
}

export interface TaskPageInput {
  route: TaskRouteTab
  /** `cez-side-pane` reads `on`. */
  sidePane: boolean
  /** `cez-side-tab` as stored: any string, or null. */
  savedSideTab: string | null
  /** The viewport is 1280 px or wider. */
  wide: boolean
  /** Preview can show: the run has a worktree and the host can preview. `undefined` while the run
   *  or the health payload loads. */
  preview: boolean | undefined
  /** A report is open (`?report=`). Until slice 6 it covers the right-hand pane. */
  report: boolean
  /** A question waits (`questionWaits`). `undefined` while the run loads. */
  question: boolean | undefined
}

export interface TaskPage {
  /** The route's tab, after a redirect. */
  route: TaskRouteTab
  /** `/tasks/:id/preview` where Preview cannot show, or `/tasks/:id/question` where no question
   *  waits: go to `/tasks/:id`, replacing the entry. */
  redirect: boolean
  /** The left pane, or the whole page: Session or the routed view. */
  main: 'session' | 'route'
  /** The tab beside Session, or null when the side pane does not show. */
  side: PaneTab | null
  /** The right-hand pane: the side tab, or the report that covers it until it closes. */
  pane: PaneTab | 'report' | null
  /** The side-pane switch at the end of the tab row. */
  switch: 'hidden' | 'off' | 'on'
  /** The saved side tab becomes this tab. */
  remember: SideTab | null
  /** Where Preview shows, if anywhere. `cez-preview-tasks` keeps only its target and width. */
  preview: 'main' | 'side' | null
}

const isSideTab = (tab: string | null): tab is SideTab => (SIDE_TABS as readonly (string | null)[]).includes(tab)
const isPaneTab = (tab: string | null): tab is PaneTab => tab === 'question' || tab === 'pr' || tab === 'issue' || isSideTab(tab)

/** The saved side tab where it can show; Changes for a tab this task cannot show or an unknown string. */
function usableSideTab(saved: string | null, preview: boolean | undefined): SideTab {
  if (!isSideTab(saved)) return DEFAULT_SIDE_TAB
  return saved === 'preview' && preview === false ? DEFAULT_SIDE_TAB : saved
}

function switchState(input: TaskPageInput, sideable: boolean): TaskPage['switch'] {
  if (!input.wide || !sideable) return 'hidden'
  return input.sidePane ? 'on' : 'off'
}

function previewPlace(side: PaneTab | null, main: TaskPage['main'], route: TaskRouteTab): TaskPage['preview'] {
  if (side === 'preview') return 'side'
  return main === 'route' && route === 'preview' ? 'main' : null
}

/** What the page shows. See the spec's State restore table (`.ai/specs/2026-12-02-task-page-tabs-and-side-pane.md`). */
export function deriveTaskPage(input: TaskPageInput): TaskPage {
  const redirect = (input.route === 'preview' && input.preview === false) || (input.route === 'question' && input.question === false)
  const route: TaskRouteTab = redirect ? 'session' : input.route
  const routeSide = isPaneTab(route) ? route : null
  const sideable = route === 'session' || routeSide !== null
  const on = input.sidePane && input.wide && sideable
  const side = on ? (routeSide ?? usableSideTab(input.savedSideTab, input.preview)) : null
  const main = on || route === 'session' ? 'session' : 'route'
  return {
    route,
    redirect,
    main,
    side,
    pane: input.report ? 'report' : side,
    switch: switchState(input, sideable),
    // Question and a linked PR or issue show in the side pane but never become the saved side tab.
    remember: on && isSideTab(routeSide) ? routeSide : null,
    preview: previewPlace(side, main, route),
  }
}

function readItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeItem(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    /* a private window keeps the choice for this visit only */
  }
}

export const readSidePane = (): boolean => readItem(SIDE_PANE_STORAGE_KEY) === 'on'
export const rememberSidePane = (on: boolean): void => writeItem(SIDE_PANE_STORAGE_KEY, on ? 'on' : null)
export const readSideTab = (): string | null => readItem(SIDE_TAB_STORAGE_KEY)
export const rememberSideTab = (tab: SideTab): void => writeItem(SIDE_TAB_STORAGE_KEY, tab)
