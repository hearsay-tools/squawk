import * as React from 'react'
import { useLocation, useNavigationType } from 'react-router'

import type { BarPanel } from '@/components/station-bar/station-bar'
import { pathnameProjectId, stripProjectPrefix } from '@/lib/project-router'

/** Opens a panel, or closes the open one with null. `opener` is the control that was pressed, and
 *  gets the focus back; a key has none. */
export type OpenBarPanel = (panel: BarPanel | null, opener?: HTMLElement | null) => void

/** Which panel of the bar is open: one at most. A navigation closes it. A page that writes its own
 *  state to the address (a list writes its search text a moment after the last key) does not. */
export function useBarPanels(): { openPanel: BarPanel | null; onOpenPanel: OpenBarPanel; opener: React.RefObject<HTMLElement | null> } {
  const { key, pathname } = useLocation()
  const navigationType = useNavigationType()
  const [opened, setOpened] = React.useState<{ panel: BarPanel; at: string; pathname: string } | null>(null)
  // Kept after the panel closes: the focus goes back to it then.
  const opener = React.useRef<HTMLElement | null>(null)
  let current = opened
  if (opened && opened.at !== key) {
    const samePage = navigationType === 'REPLACE' && (opened.pathname === pathname || isCanonicalRewrite(opened.pathname, pathname))
    current = samePage ? { ...opened, at: key, pathname } : null
    // Back restores an earlier key, so a panel left there would open again.
    setOpened(current)
  }
  const onOpenPanel = React.useCallback<OpenBarPanel>((panel, from = null) => {
    if (panel) opener.current = from
    setOpened(panel && { panel, at: key, pathname })
  }, [key, pathname])
  return { openPanel: current?.panel ?? null, onOpenPanel, opener }
}

/** Gives the focus back to the control that opened a panel, or to `fallback` when a key opened it or
 *  the control is gone (a chip whose count fell to zero). */
export function returnFocus(opener: React.RefObject<HTMLElement | null> | undefined, fallback: HTMLElement | null | undefined): void {
  const control = opener?.current
  ;(control?.isConnected ? control : fallback)?.focus()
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
