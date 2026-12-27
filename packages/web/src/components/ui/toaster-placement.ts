import { useLayoutEffect, useState, type CSSProperties } from 'react'

import { viewportInsets, watchViewportInsets } from '@/lib/keyboard-inset'
import { useIsDesktop } from '@/lib/use-desktop'

const GAP = 12
const HEADER = '[data-slot="mobile-top-bar"]'
const FOOTERS = '[data-slot="mobile-tab-bar"], [data-slot="thread-dock"], [data-slot="review-strip"], [data-slot="settings-save-bar"]'
// SheetContent marks only bottom sheets this way, even when callers override data-slot.
const BOTTOM_SHEET = '[data-swipe-phase]'

function visible(node: HTMLElement) {
  const style = getComputedStyle(node)
  return !node.hidden && style.visibility !== 'hidden' && style.display !== 'none'
}

// Radix sets closed before the slide out. A retained, inactive sheet is not an obstruction.
function closingWithMotion(sheet: HTMLElement) {
  return sheet.dataset.state === 'closed' && sheet.getAnimations?.().some((animation) =>
    'animationName' in animation && animation.playState === 'running')
}

function occupiesTopBand(sheet: HTMLElement) {
  if (!visible(sheet)) return false
  return sheet.dataset.state === 'open' || closingWithMotion(sheet)
}

function boxes(doc: Document, selector: string): DOMRect[] {
  return [...doc.querySelectorAll<HTMLElement>(selector)]
    .filter(selector === BOTTOM_SHEET ? occupiesTopBand : visible)
    .map((node) => node.getBoundingClientRect())
    .filter((box) => box.width > 0 && box.height > 0 && box.bottom > 0)
}

type PhonePlacement = CSSProperties & { '--toast-room': string }

/** Chrome can already include the safe area or move above the keyboard. Count each inset once. */
export function measurePhoneToastPlacement(doc: Document, win: Window): PhonePlacement {
  const viewport = viewportInsets(win)
  const above = Math.max(viewport.top, ...boxes(doc, HEADER).map((box) => box.bottom)) + GAP
  const top = `max(${above}px, var(--toast-safe-top))`
  const sheet = boxes(doc, BOTTOM_SHEET).length > 0
  const covered = sheet ? [] : boxes(doc, FOOTERS).map((box) => win.innerHeight - box.top)
  const below = Math.max(viewport.bottom, ...covered) + GAP
  const bottom = `max(${below}px, var(--toast-safe-bottom))`
  const room = `${win.innerHeight}px - ${top} - ${bottom}`
  return {
    ...(sheet ? { top } : { bottom }),
    // Leave at least half the clear band for sheet controls, even for a stack of actions.
    '--toast-room': sheet ? `calc((${room}) / 2)` : `calc(${room})`,
    maxHeight: 'var(--toast-room)',
  }
}

// A sheet can outlive the stack (including when the last toast expires mid-swipe).
// Track only our override. The caller still owns maxHeight and its swipe transform.
type SheetCap = { limit: string; previous: string; maxHeight: string; classes: string; release?: (() => void) | undefined }
const caps = new WeakMap<HTMLElement, SheetCap>()

function detachRelease(sheet: HTMLElement, old: SheetCap | undefined) {
  if (!old?.release) return
  sheet.removeEventListener('animationend', old.release)
  sheet.removeEventListener('animationcancel', old.release)
  old.release = undefined
}

function clearCap(sheet: HTMLElement, old: SheetCap | undefined) {
  if (!old) return
  detachRelease(sheet, old)
  if (old.limit === sheet.style.maxBlockSize) sheet.style.maxBlockSize = old.previous
  caps.delete(sheet)
}

function unchangedCap(
  sheet: HTMLElement,
  old: { limit: string; previous: string; maxHeight: string; classes: string } | undefined,
  edge: number,
  limit: string,
) {
  return Boolean(old && edge && old.limit === limit && old.maxHeight === sheet.style.maxHeight && old.classes === sheet.className)
}

function watchClosingRelease(sheet: HTMLElement, cap: SheetCap) {
  if (cap.release) return
  const release = () => {
    const current = caps.get(sheet)
    if (current !== cap || closingWithMotion(sheet)) return
    fitSheetBelowToast(sheet, null)
  }
  cap.release = release
  sheet.addEventListener('animationend', release)
  sheet.addEventListener('animationcancel', release)
}

/** Measure the untransformed sheet, not its slide-in or swipe offset. Temporarily restore the
 *  natural limit only when inputs change, never in response to our own ResizeObserver echo. */
export function fitSheetBelowToast(sheet: HTMLElement, stack: HTMLElement | null) {
  if (sheet.dataset.swipePhase !== 'idle') return
  const closing = closingWithMotion(sheet)
  if (stack && !occupiesTopBand(sheet)) stack = null
  const { style, className } = sheet
  const old = caps.get(sheet)
  // Keep the measured cap through a visible CSS exit. Reduced motion has no running
  // animation, so it reaches the cleanup path immediately.
  if (!stack?.style.top && old && closing) {
    watchClosingRelease(sheet, old)
    return
  }
  if (stack?.style.top) detachRelease(sheet, old)
  if (!old && !stack?.style.top) return
  const bottom = parseFloat(getComputedStyle(sheet).bottom) || 0
  const edge = stack?.style.top ? stack.getBoundingClientRect().bottom + GAP : 0
  const room = Math.max(0, Math.floor(window.innerHeight - bottom - edge))
  const limit = `${room}px`
  if (unchangedCap(sheet, old, edge, limit)) return
  clearCap(sheet, old)
  if (!edge || sheet.offsetHeight <= room) return
  caps.set(sheet, { limit, previous: style.maxBlockSize, maxHeight: style.maxHeight, classes: className })
  style.maxBlockSize = limit
}

function fitMountedSheets(stack: HTMLElement | null) {
  for (const sheet of document.querySelectorAll<HTMLElement>(BOTTOM_SHEET))
    fitSheetBelowToast(sheet, stack)
}

/** While a toast is visible, follow both resizes and replacement of shell controls on navigation. */
export function useToastPlacement(): CSSProperties | undefined {
  const desktop = useIsDesktop()
  const [style, setStyle] = useState<PhonePlacement>()
  useLayoutEffect(() => {
    if (desktop) return
    const stack = document.querySelector<HTMLElement>('[data-slot="toaster"]')
    const measure = () => {
      const next = measurePhoneToastPlacement(document, window)
      fitMountedSheets(next.top ? stack : null)
      setStyle((old) => old?.top === next.top && old?.bottom === next.bottom &&
        old?.['--toast-room'] === next['--toast-room'] ? old : next)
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
    const changes = new MutationObserver(schedule)
    const observe = () => {
      changes.disconnect()
      resize?.disconnect()
      if (stack) resize?.observe(stack)
      for (const node of document.querySelectorAll(`${HEADER}, ${FOOTERS}, ${BOTTOM_SHEET}`)) {
        resize?.observe(node)
        changes.observe(node, { attributeFilter: ['class', 'style', 'hidden', 'data-state', 'data-swipe-phase'] })
      }
      schedule()
    }
    const mutation = new MutationObserver(observe)
    mutation.observe(document.body, { childList: true, subtree: true })
    observe()
    const events = ['animationstart', 'animationend', 'animationcancel', 'scroll']
    for (const event of events) document.addEventListener(event, schedule, true)
    window.addEventListener('resize', schedule)
    const stop = watchViewportInsets(window, measure)
    return () => {
      stop()
      cancelAnimationFrame(frame)
      resize?.disconnect()
      mutation.disconnect()
      changes.disconnect()
      for (const event of events) document.removeEventListener(event, schedule, true)
      window.removeEventListener('resize', schedule)
      fitMountedSheets(null)
    }
  }, [desktop])
  // A changed header or viewport pan can move the stack without resizing it.
  useLayoutEffect(() => {
    if (!desktop && style?.top) fitMountedSheets(document.querySelector('[data-slot="toaster"]'))
  }, [desktop, style])
  return desktop ? undefined : style
}
