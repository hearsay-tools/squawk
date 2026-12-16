import type { CockpitScreen } from '@open-mercato/cezar-api-client/contract/cockpit-items'

export function matchScreen(path: string, scope: CockpitScreen['scope'], screens: readonly CockpitScreen[] = []) {
  // Decode like React Router without turning escaped slashes into route boundaries.
  try {
    path = path.split('/').map(segment => decodeURIComponent(segment).replaceAll('/', '%2F')).join('/')
  } catch {
    // React Router also keeps a malformed pathname unchanged.
  }
  let best: CockpitScreen | undefined
  for (const screen of screens) {
    if (screen.scope !== scope || (best && best.route.length >= screen.route.length)) continue
    if (path === screen.route || path.startsWith(`${screen.route}/`)) best = screen
  }
  return best
}
