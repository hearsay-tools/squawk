import * as React from 'react'

export type ToastPlacement =
  | { kind: 'desktop'; top: 64 }
  | { kind: 'phone-top'; top: number }
  | { kind: 'phone-bottom'; bottom: number }

const PHONE_BREAKPOINT = 768
const PHONE_TOP = 66
const TOAST_GAP = 12
const BOTTOM_OBSTACLES = '[data-slot="mobile-tab-bar"], [data-slot="thread-dock"], [data-slot="review-strip"]'
const SHEETS = '[data-slot$="-sheet"], [data-slot="sheet-content"]'

function visibleBox(element: Element): DOMRect | null {
  if (element.getAttribute('data-state') === 'closed' || element.getAttribute('aria-hidden') === 'true') return null
  const box = element.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0) return null
  return box
}

function visualViewportBottom(win: Window): number {
  const viewport = win.visualViewport
  if (!viewport) return win.innerHeight
  return Math.min(win.innerHeight, viewport.height + viewport.offsetTop)
}

/** Measure the clear edge below a phone toast from the controls that are actually painted. */
export function measurePhoneToastPlacement(doc: Document, win: Window): ToastPlacement {
  if (win.innerWidth >= PHONE_BREAKPOINT) return { kind: 'desktop', top: 64 }

  const sheet = [...doc.querySelectorAll(SHEETS)]
    .map(visibleBox)
    .find((box) => box !== null)
  if (sheet) {
    const header = [...doc.querySelectorAll('[data-slot="mobile-top-bar"]')]
      .map(visibleBox)
      .find((box) => box !== null)
    const viewportTop = win.visualViewport?.offsetTop ?? 0
    return { kind: 'phone-top', top: Math.max(PHONE_TOP, (header?.bottom ?? PHONE_TOP) + TOAST_GAP, viewportTop + TOAST_GAP) }
  }

  const obstacleTop = [...doc.querySelectorAll(BOTTOM_OBSTACLES)]
    .map(visibleBox)
    .filter((box): box is DOMRect => box !== null)
    .reduce((top, box) => Math.min(top, box.top), Number.POSITIVE_INFINITY)
  const clearEdge = Math.min(obstacleTop, visualViewportBottom(win))
  return { kind: 'phone-bottom', bottom: Math.max(16, win.innerHeight - clearEdge + TOAST_GAP) }
}

function placementStyle(placement: ToastPlacement): React.CSSProperties {
  if (placement.kind === 'desktop') return { top: `calc(${placement.top}px + env(safe-area-inset-top))` }
  if (placement.kind === 'phone-top') return { top: `calc(${placement.top}px + env(safe-area-inset-top))` }
  return { bottom: `calc(${placement.bottom}px + env(safe-area-inset-bottom))` }
}

/** Track responsive chrome and layout changes while a toast is mounted. */
export function useToastPlacement(current: readonly unknown[]): { placement: ToastPlacement; style: React.CSSProperties } {
  const [placement, setPlacement] = React.useState<ToastPlacement>(() =>
    typeof window === 'undefined' ? { kind: 'desktop', top: 64 } : measurePhoneToastPlacement(document, window),
  )

  React.useLayoutEffect(() => {
    if (current.length === 0) return
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const next = measurePhoneToastPlacement(document, window)
        setPlacement((previous) =>
          previous.kind === next.kind &&
          ('top' in previous ? previous.top === (next as { top: number }).top : previous.bottom === (next as { bottom: number }).bottom)
            ? previous
            : next,
        )
      })
    }
    update()
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    resize?.observe(document.documentElement)
    resize?.observe(document.body)
    for (const element of document.querySelectorAll(BOTTOM_OBSTACLES)) resize?.observe(element)
    const mutation = typeof MutationObserver === 'undefined' ? null : new MutationObserver(update)
    mutation?.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-state', 'style'] })
    window.addEventListener('resize', update)
    window.visualViewport?.addEventListener('resize', update)
    window.visualViewport?.addEventListener('scroll', update)
    return () => {
      cancelAnimationFrame(frame)
      resize?.disconnect()
      mutation?.disconnect()
      window.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('resize', update)
      window.visualViewport?.removeEventListener('scroll', update)
    }
  }, [current.length])

  return { placement, style: placementStyle(placement) }
}
