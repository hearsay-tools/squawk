import { createContext, useCallback, useContext, useEffect, useMemo } from 'react'
import {
  createPath,
  Link as RouterLink,
  matchPath,
  NavLink as RouterNavLink,
  UNSAFE_NavigationContext,
  useLocation,
  useNavigate as useRouterNavigate,
  type LinkProps,
  type NavigateFunction,
  type NavigateOptions,
  type NavigateProps,
  type NavLinkProps,
  type To,
} from 'react-router'

import { useProjectScope } from '@/api/project-scope-context'
import { hostPrefixedHref, localWorkspace, workspaceStationPath } from './host-context'

/**
 * Scope-aware navigation (multi-project spec, step 3.2): every cockpit route lives under
 * `/p/:projectId/`, but link call sites keep writing the flat paths they always wrote
 * (`to="/new"`, `navigate('/tasks/'+id)`). The wrappers below prefix those targets with the
 * ACTIVE project on the way out, so links stay inside the project the user is looking at.
 *
 * Swapping an import from 'react-router' to this module is the whole migration for a call
 * site — props and semantics are unchanged. Kept mechanical on purpose.
 *
 * The active project comes from `ProjectScopeContext` first (authoritative inside the routed
 * tree) and falls back to the URL's own `/p/:projectId` prefix — the app shell renders OUTSIDE
 * the routes (app.tsx wraps `AppRoutes` in the shell), so its nav has no provider above it but
 * still must generate scoped links. Workspace pages can link to the boot alias.
 */

/** `/p/<id>` at the start of a pathname. One segment, nothing else — `/proxy` must not match. */
const PROJECT_PREFIX_RE = /^\/p\/([^/]+)(?=\/|$)/

/** The project id a pathname is scoped to, or null outside a project. */
export function pathnameProjectId(pathname: string): string | null {
  const id = PROJECT_PREFIX_RE.exec(pathname)?.[1]
  return id === undefined ? null : decodeURIComponent(id)
}

/**
 * The flat, project-relative pathname — `/p/cezar/git/commits` → `/git/commits`. What the
 * nav's area matching (`activeNavPath`) and route-shaped `matchPath` patterns compare against;
 * they reason about the route map, which is project-agnostic.
 */
export function stripProjectPrefix(pathname: string): string {
  const match = PROJECT_PREFIX_RE.exec(pathname)
  if (!match) return pathname
  const rest = pathname.slice(match[0].length)
  return rest === '' ? '/' : rest
}

// Workspace pages share some names with project pages. Only project-exclusive targets
// need the boot alias there; workspace settings and plugin paths must stay unprefixed.
export const WorkspaceProjectContext = createContext<string | null>(null)

export const PROJECT_ONLY = /^\/(?:new|tasks|skills|workflows|git|github|settings(?!\/global(?:[/?#]|$)))(?:[/?#]|$)/i

function scopePathname(projectId: string, pathname: string): string {
  // Relative targets resolve against the current (already scoped) location; `/p/…` targets are
  // explicit cross-project links. Both pass through untouched.
  if (!pathname.startsWith('/')) return pathname
  if (pathname === '/p' || pathname.startsWith('/p/')) return pathname
  return `/p/${encodeURIComponent(projectId)}${pathname}`
}

/** Prefix a navigation target with a project scope. */
export function scopeTo(projectId: string | null, to: To, workspaceProject: string | null = null): To {
  const path = typeof to === 'string' ? to : to.pathname
  const scope = projectId ?? (path && PROJECT_ONLY.test(path) ? workspaceProject : null)
  if (scope === null) return to
  if (typeof to === 'string') {
    // A string target may carry search/hash (`/skills?skill=x`) — prefixing preserves them.
    return scopePathname(scope, to)
  }
  if (to.pathname === undefined) return to
  return { ...to, pathname: scopePathname(scope, to.pathname) }
}

/**
 * The scope every wrapper prefixes with: context when provided, else the URL's own prefix.
 *
 * Exported because links are not the only thing that needs the active project. Components outside
 * `<ProjectScopeProvider>` (such as the app shell) have no context scope yet still observe
 * `/p/:projectId/` routes, so the URL fallback is what answers there.
 */
export function useActiveProjectId(): string | null {
  const { projectId } = useProjectScope()
  const { pathname } = useLocation()
  return projectId ?? pathnameProjectId(pathname)
}

/** The step-3.2 helper: turn a flat route target into one scoped to the active project. */
export function useProjectPath(): (to: To) => To {
  const projectId = useActiveProjectId()
  const workspaceProject = useContext(WorkspaceProjectContext)
  const { search } = useLocation()
  const local = projectId === null && localWorkspace(search)
  return useCallback((to: To) => {
    const path = scopeTo(projectId, to, workspaceProject)
    return typeof path === 'string' ? workspaceStationPath(path, local) : path
  }, [projectId, workspaceProject, local])
}

/** Is `to` the address that is open now? A key that goes there has nowhere to go. */
export function useIsOpen(): (to: string) => boolean {
  const { pathname, search } = useLocation()
  const toScoped = useProjectPath()
  return (to) => toScoped(to) === pathname + search
}

/** The current path without any `/p/:projectId` prefix. */
export function useProjectPathname(): string {
  const { pathname } = useLocation()
  return useMemo(() => stripProjectPrefix(pathname), [pathname])
}

/** `matchPath` against the flat route map, ignoring any `/p/:projectId` prefix. */
export function useProjectMatch(pattern: string): ReturnType<typeof matchPath> {
  const { pathname } = useLocation()
  return useMemo(() => matchPath(pattern, stripProjectPrefix(pathname)), [pattern, pathname])
}

type AnyLinkProps = LinkProps & { ref?: React.Ref<HTMLAnchorElement> }

/** The address of a page of `hostId` in this browser. The page of another host is a new load. */
export function hostPageHref(hostId: string, to: To): string {
  return hostPrefixedHref(hostId, typeof to === 'string' ? to : createPath(to))
}

/**
 * `react-router`'s `Link`, for a target that already names its project. In a part that belongs to
 * another host (a decision of it on Tower) the target is that host's page, so it is a full page load.
 */
export function HostLink({ to, ...props }: AnyLinkProps) {
  const { hostId } = useProjectScope()
  if (hostId === undefined) return <RouterLink {...props} to={to} />
  const { reloadDocument: _r, replace: _p, state: _s, preventScrollReset: _c, relative: _l, viewTransition: _v, discover: _d, prefetch: _f, ...anchor } =
    props as typeof props & { prefetch?: unknown }
  return <a {...anchor} href={hostPageHref(hostId, to)} />
}

/** Drop-in `react-router` `Link` that keeps the target inside the active project. */
export function Link({ to, ...props }: AnyLinkProps) {
  const toScoped = useProjectPath()
  return <HostLink {...props} to={toScoped(to)} />
}

/** Drop-in `NavLink` — the scoped `to` also keeps its own active matching correct. */
export function NavLink({ to, ...props }: NavLinkProps & { ref?: React.Ref<HTMLAnchorElement> }) {
  const toScoped = useProjectPath()
  return <RouterNavLink {...props} to={toScoped(to)} />
}

/**
 * The in-tree redirect: react-router's `Navigate` that yields to a navigation already made.
 *
 * A redirect runs in a passive effect, after its route commits. React Router writes a link click
 * to history at once but commits it in a transition, so a redirect can commit for a location the
 * history has already left (hearsay-tools/squawk#5503: `/p/<id>/` → `/needs-you` replaced the
 * user's click to `/new`). The redirect fires only while the history entry it rendered for is
 * still the current one. Every in-tree redirect, and a plugin's `Navigate`, goes through it.
 */
export function Redirect({ to, replace = false, state, relative = 'route' }: NavigateProps) {
  const navigate = useRouterNavigate()
  const { key } = useLocation()
  const { navigator } = useContext(UNSAFE_NavigationContext)
  const target = JSON.stringify(to)
  useEffect(() => {
    // Browser and memory histories expose their current entry; a navigator without one is trusted.
    const current = (navigator as { location?: { key: string } }).location
    if (current !== undefined && current.key !== key) return
    navigate(JSON.parse(target) as To, { replace, state, relative })
  }, [navigate, navigator, key, target, replace, state, relative])
  return null
}

/** Drop-in `Navigate` for in-tree redirects (`/settings/skills` → `/skills` and friends). */
export function Navigate({ to, ...props }: NavigateProps) {
  const toScoped = useProjectPath()
  return <Redirect {...props} to={toScoped(to)} />
}

/** Drop-in `useNavigate`. Deltas (`navigate(-1)`) pass through; targets get scoped. */
export function useNavigate(): NavigateFunction {
  const navigate = useRouterNavigate()
  const toScoped = useProjectPath()
  return useMemo<NavigateFunction>(() => {
    return ((to: To | number, options?: NavigateOptions) =>
      typeof to === 'number' ? navigate(to) : navigate(toScoped(to), options)) as NavigateFunction
  }, [navigate, toScoped])
}
