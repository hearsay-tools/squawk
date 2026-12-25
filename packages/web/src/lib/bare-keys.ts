import * as React from 'react'

import { shouldTriggerKeyShortcut } from '@/lib/use-command-shortcut'

/**
 * Every bare key of the cockpit: a key that acts on the page with no modifier. One key has one
 * meaning on every page (`.ai/specs/2026-12-18-four-stations-shell.md` §9).
 */
export const BARE_KEYS = [
  { key: '1', action: 'station-1' },
  { key: '2', action: 'station-2' },
  { key: '3', action: 'station-3' },
  { key: '4', action: 'station-4' },
  { key: 'j', action: 'next-item' },
  { key: 'k', action: 'previous-item' },
  { key: '[', action: 'toggle-task-list' },
  { key: 'p', action: 'project-switch' },
  { key: 'c', action: 'new-task' },
] as const

export type BareKey = (typeof BARE_KEYS)[number]['key']
export type BareKeyAction = (typeof BARE_KEYS)[number]['action']

/** An overlay on its way out (`data-state="closed"`) no longer holds the keys. A listbox counts
 *  only as an open popup: some forms draw one in the page. */
const OPEN_OVERLAY = [
  ...['dialog', 'alertdialog', 'menu'].map((role) => `[role="${role}"]:not([data-state="closed"])`),
  '[role="listbox"][data-state="open"]',
].join(', ')

/** Is a menu, panel or dialog open? Its keys are its own: a menu finds an item by typing. */
export function isOverlayOpen(root: ParentNode = document): boolean {
  return root.querySelector(OPEN_OVERLAY) !== null
}

/** The action of a keydown, or null in a field, with a modifier, or while an overlay is open. */
export function bareKeyAction(event: KeyboardEvent): BareKeyAction | null {
  const entry = BARE_KEYS.find(({ key }) => shouldTriggerKeyShortcut(event, key))
  return entry && !event.defaultPrevented && !isOverlayOpen() ? entry.action : null
}

/** Handle some of the bare keys for the component's lifetime. */
export function useBareKeys(handlers: Partial<Record<BareKeyAction, () => void>>): void {
  const current = React.useRef(handlers)
  React.useLayoutEffect(() => {
    current.current = handlers
  })
  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const action = bareKeyAction(event)
      const handler = action === null ? undefined : current.current[action]
      if (!handler) return
      // The handler may move focus into a field, which would then receive this character.
      event.preventDefault()
      handler()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
