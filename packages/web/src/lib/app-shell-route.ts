import { matchPath } from 'react-router'

import { activeNavItem, isPushedRoute, type NavItem } from '@/components/nav-items'
import { PROJECT_ONLY, pathnameProjectId, stripProjectPrefix } from '@/lib/project-router'

/** True when `pathname` matches a task's Session route (`/p/:projectId/tasks/:id`),
 *  using React Router's own matcher so case differences and extra trailing slashes agree with routing. */
export function isTaskSessionPathname(pathname: string): boolean {
  return matchPath({ path: '/p/:projectId/tasks/:id', end: true }, pathname) !== null
}

/** True when `pathname` is Workspace Tools (`/tools`), by React Router's own matcher, so a trailing
 *  slash or a case difference agrees with routing. The one `/tools` rule for every surface. */
export function isToolsPathname(pathname: string): boolean {
  return matchPath({ path: '/tools', end: true }, pathname) !== null
}

/** True when `pathname` is any tab of a task (`/p/:projectId/tasks/:id/*`). */
export function isTaskPathname(pathname: string): boolean {
  return taskPathnameId(pathname) !== null
}

/** The task whose tab `pathname` is, or null. Decoded, as `useParams` gives it to the task screen. */
export function taskPathnameId(pathname: string): string | null {
  const id = matchPath({ path: '/p/:projectId/tasks/:id/*', end: false }, pathname)?.params.id ?? null
  try {
    return id && decodeURIComponent(id)
  } catch {
    return id // The router keeps a malformed address as it is.
  }
}

/** The app shell's route-dependent choices: which nav item is active and which mobile chrome shows. */
export type ShellRoute = {
  /** The nav path to mark as current. `/new` is its own, so the New task button lights up. */
  activeTo: string | null
  /** The nav item that owns the route; the mobile title and the breadcrumb's page come from it. */
  current: NavItem | null
  /** The URL's own scope, as on the rail: global routes carry none, so every project is "elsewhere". */
  currentProjectId: string | null
  /** The New task screen. */
  newTask: boolean
  /** A pushed screen (a task, a GitHub issue or pull request): its top bar carries back and the routed view's title and actions. */
  pushed: boolean
  /** Whether the mobile tab bar shows. */
  showTabBar: boolean
  /** Git's repository view, which shares its pathname with Git's phone index. */
  gitRepositoryView: boolean
}

/** Derive the shell's route-dependent choices from the URL and the keyboard state. Pure. */
export function shellRoute(pathname: string, search: string, keyboardOpen: boolean, items?: readonly NavItem[]): ShellRoute {
  // The nav's area rules reason about the flat route map — strip any `/p/:projectId` prefix
  // (multi-project spec, step 3.2) so `/p/cezar/git/commits` still lights Git.
  const areaPathname = PROJECT_ONLY.test(pathname) ? '' : stripProjectPrefix(pathname)
  const newTask = areaPathname === '/new'
  const pushed = isPushedRoute(areaPathname)
  const current = activeNavItem(areaPathname, items)
  return {
    activeTo: newTask ? '/new' : current?.to ?? null,
    current,
    currentProjectId: pathnameProjectId(pathname),
    newTask,
    pushed,
    // The tab bar belongs to list screens (#621): an opened task is a pushed screen whose composer
    // owns the bottom edge, and so is a GitHub item, whose hand-off row ends the page. While the
    // keyboard is up it would only eat the room a composer needs. Git's section screens keep it, as every other view's sub-page does
    // (hearsay-tools/squawk#4915); their Back to Git sits above the title.
    showTabBar: !pushed && !keyboardOpen,
    // Git's phone index and its repository share ONE pathname (`/git` vs `/git?view=repo`), so the
    // shell's pathname-only scroll reset misses that switch. A boolean, so unrelated search
    // changes do not reset anything.
    gitRepositoryView: areaPathname === '/git' && new URLSearchParams(search).get('view') === 'repo',
  }
}
