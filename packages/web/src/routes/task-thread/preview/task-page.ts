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
export const SIDE_TABS = ['overview', 'changes', 'commits', 'files', 'preview'] as const
export type SideTab = (typeof SIDE_TABS)[number]
/** What the side pane shows when no usable side tab is saved. */
export const DEFAULT_SIDE_TAB: SideTab = 'changes'
/** A linked PR or issue (hearsay-tools/squawk#4727), or a report the task published
 *  (hearsay-tools/squawk#4744): a tab of the task, never a fixed tab. */
export type LinkedItemTab = 'pr' | 'issue' | 'report'
/** What the side pane can show: a side tab; Needs you while a card or standalone ask is open; or a linked item. Only a side tab is ever saved. */
export type PaneTab = SideTab | 'needs-you' | LinkedItemTab

/** The tab a task route names. `reader` is the full-screen reader of a worktree HTML file
 *  (`/tasks/:id/report?path=…`): not a tab, so it shows alone, with no header. */
export type TaskRouteTab = 'session' | PaneTab | 'reader'

/** The router's path is `/tasks/:id/...`, or `/p/:projectId/tasks/:id/...`; a host prefix is the
 *  router's basename. Anchored, so a project named `tasks` is not read as the task route. */
const TASK_ROUTE = /^(?:\/p\/[^/]+)?\/tasks\/[^/]+((?:\/[^/]*)*)$/i
const ROUTE_TABS: Record<string, TaskRouteTab> = {
  overview: 'overview',
  changes: 'changes',
  preview: 'preview',
  'needs-you': 'needs-you',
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

/** The tab of a `/tasks/:id/...` pathname, with or without the `/p/:projectId` prefix.
 *  `/report/:reportId` is a report's tab; `/report` alone is the reader. */
export function taskRouteTab(pathname: string): TaskRouteTab {
  const [first, second] = taskRouteSegments(pathname)
  const segment = first?.toLowerCase()
  if (segment === 'report' && second === undefined) return 'reader'
  return segment === undefined ? 'session' : (ROUTE_TABS[segment] ?? 'session')
}

export interface TaskPageInput {
  route: TaskRouteTab
  /** A marked history entry needs its live, in-memory visit. */
  visit?: 'live' | 'expired' | undefined
  /** `cez-side-pane` reads `on`. */
  sidePane: boolean
  /** `cez-side-tab` as stored: any string, or null. */
  savedSideTab: string | null
  /** The viewport is 1280 px or wider. */
  wide: boolean
  /** Preview can show: the run has a worktree and the host can preview. `undefined` while the run
   *  or the health payload loads. */
  preview: boolean | undefined
  /** The task has the artifact that `/tasks/:id/report/:reportId` names. `undefined` while
   *  cockpit items load, after a failed read, when a provider is truncated or incomplete, or
   *  when no artifact tab provider is loaded. */
  report: boolean | undefined
  /** An open card or standalone ask exists. `undefined` while the run loads. */
  needsYou: boolean | undefined
}

export interface TaskPage {
  /** The route's tab, after a redirect. */
  route: TaskRouteTab
  /** `/tasks/:id/preview` where Preview cannot show, `/tasks/:id/needs-you` with no open
   *  items, or a report the task does not have: go to `/tasks/:id`, replacing the entry. */
  redirect: boolean
  /** The left pane, or the whole page: Session or the routed view. */
  main: 'session' | 'route'
  /** The tab beside Session, or null when the side pane does not show. */
  side: PaneTab | null
  /** The side-pane switch at the end of the tab row. */
  switch: 'hidden' | 'off' | 'on'
  /** The saved side tab becomes this tab. */
  remember: SideTab | null
  /** Where Preview shows, if anywhere. `cez-preview-tasks` keeps only its target and width. */
  preview: 'main' | 'side' | null
}

const isSideTab = (tab: string | null): tab is SideTab => (SIDE_TABS as readonly (string | null)[]).includes(tab)
const isPaneTab = (tab: string | null): tab is PaneTab => tab === 'needs-you' || tab === 'pr' || tab === 'issue' || tab === 'report' || isSideTab(tab)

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

/** The route names an artifact the task does not have, by a fresh read that answered without
 *  it. The page goes to `/tasks/:id`, and a notice says the report is missing or deleted
 *  (hearsay-tools/squawk#4800). Never while items load, after a failed read, when any artifact
 *  group is truncated or incomplete, or with no artifact tab provider loaded: `report` is
 *  `undefined` then. */
export function reportMissing(input: Pick<TaskPageInput, 'route' | 'report'>): boolean {
  return input.route === 'report' && input.report === false
}

function shouldRedirect(input: TaskPageInput) {
  const expired = input.visit === 'expired' || (input.visit === 'live' && !input.wide)
  return expired || (input.route === 'preview' && input.preview === false)
    || (!input.visit && input.route === 'needs-you' && input.needsYou === false)
    || reportMissing(input)
}

/** What the page shows. See the spec's State restore table (`.ai/specs/2026-12-02-task-page-tabs-and-side-pane.md`). */
export function deriveTaskPage(input: TaskPageInput): TaskPage {
  const redirect = shouldRedirect(input)
  const temporary = input.visit === 'live' && !redirect
  const route: TaskRouteTab = redirect ? 'session' : temporary && input.route === 'reader' ? 'report' : input.route
  const routeSide = isPaneTab(route) ? route : null
  const sideable = route !== 'reader'
  const on = (temporary || input.sidePane) && input.wide && sideable
  const side = on ? (routeSide ?? usableSideTab(input.savedSideTab, input.preview)) : null
  const main = on || route === 'session' ? 'session' : 'route'
  return {
    route,
    redirect,
    main,
    side,
    switch: temporary ? 'on' : switchState(input, sideable),
    // Needs you and a linked item show in the side pane but never become the saved side tab.
    remember: !temporary && on && isSideTab(routeSide) ? routeSide : null,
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
