import type { CockpitScreen } from '@open-mercato/cezar-api-client/contract/cockpit-items'

export function matchScreen(path: string, scope: CockpitScreen['scope'], screens: readonly CockpitScreen[] = []) {
  let best: CockpitScreen | undefined
  for (const screen of screens) {
    if (screen.scope !== scope || (best && best.route.length >= screen.route.length)) continue
    if (path === screen.route || path.startsWith(`${screen.route}/`)) best = screen
  }
  return best
}
