import * as React from 'react'
import { useLocation, useNavigate } from 'react-router'

import { useHealth, useProjects } from '@/api/queries'
import { pushedRouteList } from '@/components/nav-items'
import { useIsDesktop } from '@/lib/use-desktop'
import { githubRepoBase } from '@/lib/tasks-table'
import { useCockpitScreens, useSettingsSections, useNavigationItems } from '@/lib/capabilities'
import { readStoredProjectLocation } from '@/lib/last-location'
import { pathnameProjectId, scopeTo } from '@/lib/project-router'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import {
  projectSwitchTarget,
  reportSwitchHost,
  supersedeProjectSwitch,
  switchToProject,
  type ProjectSwitchTarget,
} from '@/lib/project-switch'
import { stationOfPathname, stationPathIn } from '@/lib/station-model'

/** Tells the app-lifetime switch controller where the router is now. Layout effect: a location
 *  change must cancel a pending switch before any later click can run. */
export function useSwitchHost(): void {
  const navigate = useNavigate()
  const location = useLocation()
  React.useLayoutEffect(() => {
    reportSwitchHost(`${location.key}|${location.pathname}${location.search}${location.hash}`, navigate)
  }, [navigate, location.key, location.pathname, location.search, location.hash])
}

/**
 * The one behind every "switch to project X" control (the rail, expanded and collapsed, and the
 * ⌘K Projects group). From a station it opens the same station of X (`stationPathIn`); from any
 * other page, X's remembered page, or X's home.
 *
 * `target` is synchronous and feeds a link's `href`. `go` is the click: it confirms an entity
 * page still exists before landing on it, and drops its navigation if the user went somewhere
 * else (or switched again) while the answer was in flight.
 */
export function useProjectSwitch(): {
  target: (projectId: string) => ProjectSwitchTarget
  go: (projectId: string) => Promise<void>
} {
  const matchRoute = React.useContext(ProjectRouteMatcherContext)
  if (matchRoute === null) throw new Error('useProjectSwitch needs a ProjectRouteMatcherContext provider (App provides matchProjectRoute)')
  const listForDetail = useIsDesktop() ? undefined : pushedRouteList
  const registry = useProjects().data
  const health = useHealth().data
  const navigation = useNavigationItems()
  const screens = useCockpitScreens()
  const settings = useSettingsSections()
  // `useProjectRepoBase`, for a project other than the routed one.
  const repoBaseOf = React.useCallback(
    (projectId: string) =>
      registry?.projects.find((project) => project.id === projectId)?.repoUrl ??
      (projectId === (health?.bootProject ?? registry?.bootProject) ? githubRepoBase(health?.repo?.remote) : undefined),
    [registry, health],
  )
  useSwitchHost()
  const navigate = useNavigate()
  const { pathname, search, hash } = useLocation()
  const currentProjectId = pathnameProjectId(pathname)
  const currentHref = `${pathname}${search}${hash}`
  const station = stationOfPathname(pathname)
  const stationHref = React.useCallback(
    (projectId: string) => station && String(scopeTo(projectId, stationPathIn(station, registry?.projects.find((project) => project.id === projectId) ?? null))),
    [registry, station],
  )

  // The page you are on IS the current project's latest page. Storage lags it by one effect
  // (the controller files a page after the render that shows it), so the current mark and a
  // new-tab click on it read the location, never the store.
  const target = React.useCallback(
    (projectId: string): ProjectSwitchTarget => {
      const href = projectId === currentProjectId ? currentHref : stationHref(projectId)
      return href !== null
        ? { href, verify: false }
        : projectSwitchTarget(projectId, readStoredProjectLocation(projectId), { registry, matchRoute, screens, settings, navigation, listForDetail })
    },
    [registry, matchRoute, screens, settings, navigation, listForDetail, currentProjectId, currentHref, stationHref],
  )
  const go = React.useCallback(
    async (projectId: string) => {
      if (projectId === currentProjectId) return supersedeProjectSwitch()
      const href = stationHref(projectId)
      if (href !== null) {
        supersedeProjectSwitch()
        return navigate(href)
      }
      await switchToProject(projectId, readStoredProjectLocation(projectId), { registry, repoBaseOf, matchRoute, screens, settings, navigation, listForDetail })
    },
    [registry, repoBaseOf, matchRoute, screens, settings, navigation, listForDetail, currentProjectId, stationHref, navigate],
  )
  return { target, go }
}
