import { useContext, useEffect } from 'react'
import { useLocation } from 'react-router'

import { useSwitchHost } from '@/components/use-project-switch'

import { useProjects } from '@/api/queries'
import { rememberedPageAvailability, useCockpitScreens, useSettingsSections, useNavigationItems } from '@/lib/capabilities'
import { resumeProjectSwitch } from '@/lib/project-switch'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import {
  locationToSave,
  parsedLastLocation,
  readStoredLastLocation,
  readStoredProjectLocation,
  sameLastLocation,
  writeStoredLastLocation,
  writeStoredProjectLocation,
} from '@/lib/last-location'

/**
 * Remembers settled project-scoped navigation for the next exact-bare-root launch, in THIS
 * browser's localStorage (`lib/last-location.ts`).
 *
 * This controller lives once beside the routed tree: global settings and legacy paths are
 * ignored by `locationToSave`, while valid registered project URLs are mirrored to storage as
 * they settle. Storing it per browser is the point — the workspace file gave every client one
 * shared answer, so a phone browsing one project moved where the desktop's next launch landed.
 *
 * Each project also keeps its own latest page (`cez-project-locations`), which the rail and the
 * palette read when switching projects.
 *
 * A page whose bundled feature is not known to be available (before health answers, or
 * without the feature) is not filed: it would send the next launch or switch to Not Found, and it
 * must not replace the good page already remembered.
 *
 * The write is synchronous and local, so there is no debounce and no in-flight ordering to
 * protect: a redirect chain simply overwrites its own intermediate values, and the last
 * navigation wins because it runs last.
 */
export function LastLocationController(): null {
  const location = useLocation()
  const projects = useProjects()
  const matchRoute = useContext(ProjectRouteMatcherContext)
  if (matchRoute === null) throw new Error('LastLocationController needs a ProjectRouteMatcherContext provider (App provides matchProjectRoute)')
  const navigation = useNavigationItems()
  const screens = useCockpitScreens()
  const settings = useSettingsSections()
  // Lives as long as the app, so a project switch still pending after the palette unmounts is
  // cancelled by the next navigation.
  useSwitchHost()
  useEffect(() => resumeProjectSwitch(navigation, screens, settings), [navigation, screens, settings])

  useEffect(() => {
    // A timed-out switch is not an explicit home visit, even after health recovers.
    if (location.state?.projectSwitchFallback === true) return
    const next = locationToSave(location, projects.data)
    if (next === null) return
    const route = matchRoute(next.pathname, screens, settings)
    if (rememberedPageAvailability(route, navigation) !== 'available') return
    const last = readStoredLastLocation()
    const project = readStoredProjectLocation(next.projectId)
    // A failed launch or a switch before health answers can send us home temporarily.
    // Do not file that fallback over either remembered plugin page.
    if (route?.pattern === '/' && navigation === undefined && [last, project].some(stored => {
      const page = parsedLastLocation(stored)
      if (!page) return false
      const saved = matchRoute(page.pathname, screens, settings)
      return !saved || saved.navigationPage
    })) return
    // Cheap, but not free: skipping the equal write keeps a re-render storm off the disk-backed
    // storage, and keeps the stored JSON byte-identical across a reload.
    if (!sameLastLocation(last, next)) writeStoredLastLocation(next)
    // The same settled page, filed under its own project so a switch back can return to it.
    if (!sameLastLocation(project, next)) writeStoredProjectLocation(next)
  }, [
    location.state,
    location.hash,
    location.pathname,
    location.search,
    projects.data,
    matchRoute,
    screens,
    settings,
    navigation,
  ])

  return null
}
