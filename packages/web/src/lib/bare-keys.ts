import * as React from 'react'

import { shouldTriggerKeyShortcut } from '@/lib/use-command-shortcut'
import { unsavedInputBlocksKey } from '@/lib/unsaved-input'

/**
 * Every bare key of the cockpit: a key that acts on the page with no modifier. One key has one
 * meaning on every page (`.ai/specs/2026-12-18-four-stations-shell.md` §9). A key that `leaves` the
 * page does nothing while the page has unsaved input, as Escape does, and a notice says why. New task
 * opens beside the page. Where it leaves the page, its handler asks the same (command-palette.tsx).
 */
export const BARE_KEYS = [
  { key: '1', action: 'station-1', leaves: true },
  { key: '2', action: 'station-2', leaves: true },
  { key: '3', action: 'station-3', leaves: true },
  { key: '4', action: 'station-4', leaves: true },
  { key: 'j', action: 'next-item', leaves: true },
  { key: 'k', action: 'previous-item', leaves: true },
  { key: 'e', action: 'archive-result', leaves: false },
  { key: '[', action: 'toggle-task-list', leaves: false },
  { key: ']', action: 'toggle-task-facts', leaves: false },
  { key: 'p', action: 'project-switch', leaves: false },
  { key: 'c', action: 'new-task', leaves: false },
] as const

type BareKeyEntry = (typeof BARE_KEYS)[number]
export type BareKey = (typeof BARE_KEYS)[number]['key']
export type BareKeyAction = (typeof BARE_KEYS)[number]['action']

/** An overlay on its way out (`data-state="closed"`) no longer holds the keys. A listbox counts
 *  only as an open popup: some forms draw one in the page. */
const OPEN_OVERLAY = [
  ...['dialog', 'alertdialog', 'menu'].map((role) => `[role="${role}"]:not([data-state="closed"])`),
  '[role="listbox"][data-state="open"]',
].join(', ')

/** Is a menu, panel or dialog open, other than those in `except`? Its keys are its own: a menu finds
 *  an item by typing. The New task panel beside the page is a region, not an overlay. */
export function isOverlayOpen(root: ParentNode = document, ...except: (Element | null)[]): boolean {
  return [...root.querySelectorAll(OPEN_OVERLAY)].some((overlay) => !except.includes(overlay))
}

/** The other keys act on the page, and the user is not on the page here. */
const inNewTaskPanel = (target: EventTarget | null) => target instanceof Element && target.closest('[data-slot="new-task-panel"]') !== null

/** The bare key of a keydown, or null in a field, with a modifier, or while an overlay is open. */
function bareKey(event: KeyboardEvent): BareKeyEntry | null {
  const entry = BARE_KEYS.find(({ key }) => shouldTriggerKeyShortcut(event, key))
  if (!entry || event.defaultPrevented || isOverlayOpen()) return null
  return entry.action === 'new-task' || !inNewTaskPanel(event.target) ? entry : null
}

/** Handle some of the bare keys for the component's lifetime. A key that has nowhere to go now gets
 *  no handler: it stays silent, also while the page has unsaved input. */
export function useBareKeys(handlers: { [Action in BareKeyAction]?: (() => void) | undefined }, scope?: 'tower' | 'hangar' | 'intake' | 'flight'): void {
  const current = React.useRef(handlers)
  React.useLayoutEffect(() => {
    current.current = handlers
  })
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const entry = bareKey(event)
      const handler = entry ? current.current[entry.action] : undefined
      if (!entry || !handler) return
      // The handler may move focus into a field, which would then receive this character.
      event.preventDefault()
      const keepsDraft = scope !== undefined && (entry.action === 'next-item' || entry.action === 'previous-item')
      if (!entry.leaves || keepsDraft || !unsavedInputBlocksKey()) handler()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [scope])
}
