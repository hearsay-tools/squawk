import { createContext, useContext, useEffect, useRef, useState, type RefObject } from 'react'

/** The controls a phone shows at rest. Chrome focuses a button on press, so focusing one of these
 *  must not unfold the composer between the press and the click: the tap would miss. */
const REST_CONTROLS = '[data-slot="composer-submit-row"], [data-slot="composer-dictation"], [data-folded]'
/** A popup a control inside the composer opened: a picker menu renders in a portal on `body`. */
const POPUP = '[role="menu"], [role="listbox"], [role="dialog"]'

/** Whether the composer around a control rests now: a host control (the engine summary) folds back with it. */
export const ComposerRestContext = createContext(false)

export function useComposerAtRest(): boolean {
  return useContext(ComposerRestContext)
}

function isRestControl(target: Element): boolean {
  return target.closest(REST_CONTROLS) !== null
}

/** Inside the composer, or inside a popup that a control inside it controls (`aria-controls`). */
export function composerOwns(root: Element, target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (root.contains(target)) return true
  const popup = target.closest(POPUP)
  if (popup === null || popup.id === '') return false
  return [...root.querySelectorAll('[aria-controls]')].some((control) => control.getAttribute('aria-controls')?.split(' ').includes(popup.id))
}

/**
 * Whether someone is using the phone composer (hearsay-tools/squawk#4583). `:focus-within` cannot
 * decide it: a picker menu renders in a portal outside the composer, and an iPhone does not focus a
 * tapped button, so the field's blur would fold the composer under the finger before the click.
 * Native document listeners decide it from the DOM, because Radix moves focus into a menu while
 * React commits, when React reports no focus event.
 *
 * Focus on the field, an attach button, a picker or its menu starts the use, and so does a press
 * on one of them: a phone can leave the focus in the field after a press outside, so a second
 * press on the field brings no focus event. That press counts at its click, after the tap.
 * A press or focus outside ends the use, and so does the field losing focus to nothing (the soft
 * keyboard closed).
 */
export function useComposerEngaged(enabled: boolean, rootRef: RefObject<HTMLElement | null>): boolean {
  const [engaged, setEngaged] = useState(false)
  // A press inside holds the use until its click: an iPhone moves focus at the emulated
  // mousedown, after pointerup, so the field's blur arrives while the tap is still underway.
  const pressing = useRef(false)

  useEffect(() => {
    if (!enabled) return
    const owns = (target: EventTarget | null) => rootRef.current !== null && composerOwns(rootRef.current, target)
    const onPointerDown = (event: Event) => {
      pressing.current = owns(event.target)
      if (!pressing.current) setEngaged(false)
    }
    const onFocusIn = (event: Event) => {
      if (!owns(event.target)) setEngaged(false)
      else if (!isRestControl(event.target as Element)) setEngaged(true)
    }
    const onFocusOut = (event: FocusEvent) => {
      const root = rootRef.current
      if (root?.contains(event.target as Node) && event.relatedTarget === null && !pressing.current) setEngaged(false)
    }
    const release = () => {
      pressing.current = false
    }
    const onClick = (event: Event) => {
      release()
      if (owns(event.target) && !isRestControl(event.target as Element)) setEngaged(true)
    }
    // Phone mode can start (a resize below 768 px) while the field already holds the focus.
    const focused = document.activeElement
    if (owns(focused) && !isRestControl(focused as Element)) setEngaged(true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    document.addEventListener('focusout', onFocusOut, true)
    document.addEventListener('click', onClick, true)
    document.addEventListener('pointercancel', release, true)
    return () => {
      setEngaged(false)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('pointercancel', release, true)
    }
  }, [enabled, rootRef])

  return enabled && engaged
}
