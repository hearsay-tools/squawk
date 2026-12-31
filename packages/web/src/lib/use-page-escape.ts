import * as React from 'react'

import { isOverlayOpen } from '@/lib/bare-keys'
import { isEditableTarget } from '@/lib/use-command-shortcut'
import { unsavedInputBlocksKey } from '@/lib/unsaved-input'

interface PageEscape {
  /** Null while Escape has nothing to do on this page. */
  onEscape: (() => void) | null
  /** Text typed here survives the action, so Escape acts from its fields too. */
  keepsText?: string
}

const isFreeEscape = (event: KeyboardEvent) => event.key === 'Escape' && !event.defaultPrevented && !event.repeat && !event.isComposing
  && !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)

const typesElsewhere = (target: EventTarget | null, keepsText: string | undefined) => isEditableTarget(target)
  && !(keepsText !== undefined && target instanceof Element && target.closest(keepsText))

/**
 * The Escape of a page. It never takes an Escape that something else used: a menu, a panel or a
 * dialog that it closes, or a field with focus. With unsaved input nothing happens, and a notice
 * says why.
 */
export function usePageEscape(options: PageEscape): void {
  const current = React.useRef(options)
  React.useLayoutEffect(() => { current.current = options })
  React.useEffect(() => {
    // Before any other listener: one that closes an overlay does not always prevent the default, and
    // the overlay can be gone when the event arrives here.
    let overlay = false
    const before = (event: KeyboardEvent) => {
      if (event.key === 'Escape') overlay = isOverlayOpen()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const { onEscape, keepsText } = current.current
      if (!onEscape || overlay || !isFreeEscape(event) || typesElsewhere(event.target, keepsText)) return
      if (!unsavedInputBlocksKey()) onEscape()
    }
    window.addEventListener('keydown', before, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', before, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])
}
