import * as React from 'react'
import { useLocation, useNavigationType } from 'react-router'

import type { BarPanel } from '@/components/station-bar/station-bar'
import { pathnameProjectId, stripProjectPrefix } from '@/lib/project-router'

/** Which panel of the bar is open: one at most. A navigation closes it. A page that writes its own
 *  state to the address (a list writes its search text a moment after the last key) does not. */
export function useBarPanels(): { openPanel: BarPanel | null; onOpenPanel: (panel: BarPanel | null) => void } {
  const { key, pathname } = useLocation()
  const navigationType = useNavigationType()
  const [opened, setOpened] = React.useState<{ panel: BarPanel; at: string; pathname: string } | null>(null)
  let current = opened
  if (opened && opened.at !== key) {
    const samePage = navigationType === 'REPLACE' && (opened.pathname === pathname || isCanonicalRewrite(opened.pathname, pathname))
    current = samePage ? { ...opened, at: key, pathname } : null
    // Back restores an earlier key, so a panel left there would open again.
    setOpened(current)
  }
  const onOpenPanel = React.useCallback((panel: BarPanel | null) => setOpened(panel && { panel, at: key, pathname }), [key, pathname])
  return { openPanel: current?.panel ?? null, onOpenPanel }
}

/**
 * Two rewrites give the page its canonical address while the user stays on it, so a panel opened
 * before one stays open (hearsay-tools/cezarion#1129):
 *  - `/p/default/<rest>` to `/p/<boot>/<rest>`, once the registry names the boot project;
 *  - `/p/<id>/` to `/p/<id>/needs-you`, the project's default page (hearsay-tools/squawk#5453).
 */
function isCanonicalRewrite(previous: string, next: string): boolean {
  const [previousId, nextId] = [pathnameProjectId(previous), pathnameProjectId(next)]
  if (previousId === null || nextId === null) return false
  const [previousRest, nextRest] = [stripProjectPrefix(previous), stripProjectPrefix(next)]
  const bootAlias = previousId === 'default' && nextId !== 'default'
  if (bootAlias && previousRest === nextRest) return true
  return (bootAlias || previousId === nextId) && previousRest === '/' && nextRest === '/needs-you'
}
