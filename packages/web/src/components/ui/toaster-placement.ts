import { useLayoutEffect, useState, type CSSProperties } from 'react'

import { viewportInsets, watchViewportInsets } from '@/lib/keyboard-inset'
import { useIsDesktop } from '@/lib/use-desktop'

const GAP = 12
const HEADER = '[data-slot="mobile-top-bar"]'
const FOOTERS = '[data-slot="mobile-tab-bar"], [data-slot="thread-dock"], [data-slot="review-strip"]'
// SheetContent marks only bottom sheets this way, even when callers override data-slot.
const BOTTOM_SHEET = '[data-swipe-phase][data-state="open"]'

function boxes(doc: Document, selector: string): DOMRect[] {
  return [...doc.querySelectorAll(selector)]
    .map((node) => node.getBoundingClientRect())
    .filter((box) => box.width > 0 && box.height > 0 && box.bottom > 0)
}

/** Chrome can already include the safe area or move above the keyboard. Count each inset once. */
export function measurePhoneToastPlacement(doc: Document, win: Window): CSSProperties {
  const viewport = viewportInsets(win)
  if (boxes(doc, BOTTOM_SHEET).length) {
    const top = Math.max(viewport.top, ...boxes(doc, HEADER).map((box) => box.bottom)) + GAP
    return { top: `max(${top}px, var(--toast-safe-top))` }
  }
  const covered = boxes(doc, FOOTERS).map((box) => win.innerHeight - box.top)
  const bottom = Math.max(viewport.bottom, ...covered) + GAP
  return { bottom: `max(${bottom}px, var(--toast-safe-bottom))` }
}

/** While a toast is visible, follow both resizes and replacement of shell controls on navigation. */
export function useToastPlacement(visible: boolean): CSSProperties | undefined {
  const desktop = useIsDesktop()
  const [style, setStyle] = useState<CSSProperties>()
  useLayoutEffect(() => {
    if (!visible || desktop) return
    const measure = () => {
      const next = measurePhoneToastPlacement(document, window)
      setStyle((old) => old?.top === next.top && old?.bottom === next.bottom ? old : next)
    }
    let frame = 0
    const schedule = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        measure()
      })
    }
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    const observe = () => {
      resize?.disconnect()
      for (const node of document.querySelectorAll(`${HEADER}, ${FOOTERS}, ${BOTTOM_SHEET}`)) resize?.observe(node)
      schedule()
    }
    const mutation = new MutationObserver(observe)
    mutation.observe(document.body, { childList: true, subtree: true, attributeFilter: ['data-state'] })
    observe()
    window.addEventListener('resize', schedule)
    const stop = watchViewportInsets(window, measure)
    return () => {
      stop()
      cancelAnimationFrame(frame)
      resize?.disconnect()
      mutation.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [desktop, visible])
  return desktop ? undefined : style
}
