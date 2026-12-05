import * as React from 'react'

/**
 * Swipe a bottom sheet down to close it, on the phone layout. Pointer events only, no
 * dependency; the same shape as `use-swipe-to-archive`.
 *
 *  - A drag starts on the sheet's top area (the grabber row, TOP_AREA_PX tall), or anywhere in
 *    the sheet while every scroller between the finger and the sheet is scrolled to its top.
 *    It never starts in a text field, a contenteditable, or a horizontal scroller.
 *  - The sheet stays still until the finger has travelled AXIS_LOCK_PX. A mostly horizontal or
 *    an upward first move gives the gesture up for good, so the content scrolls as usual.
 *  - Released past CLOSE_RATIO of the sheet's height, or on a downward fling, it closes;
 *    otherwise it snaps back over SNAP_MS (at once under reduced motion).
 *  - While the gesture may still pull the sheet down, the browser's own pan is cancelled on
 *    `touchmove`, so a sheet with a scroller does not lose the finger to `pointercancel`.
 *  - The click that ends a drag is swallowed in the capture phase, so a row link under the
 *    finger does not navigate.
 */

export const AXIS_LOCK_PX = 10
export const TOP_AREA_PX = 44
export const CLOSE_RATIO = 0.3
export const SNAP_MS = 200
/** 0.5px/ms: a quick flick down closes even when it is short. */
export const FLING_PX_PER_MS = 0.5
/** A fling must still move the sheet this far, so a jittery tap never closes it. */
export const FLING_MIN_PX = 24
/** Below the `md` breakpoint (768px): the phone layout. */
export const PHONE_QUERY = '(max-width: 767.98px)'
export const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'
const SUPPRESS_CLICK_MS = 300
const FLING_WINDOW_MS = 100

export const CLOSE_PHASES = ['idle', 'dragging', 'settling', 'closing'] as const
export type ClosePhase = (typeof CLOSE_PHASES)[number]

type CloseState = { offset: number; phase: ClosePhase }
const IDLE: CloseState = { offset: 0, phase: 'idle' }

type Gesture = {
  pointerId: number
  x0: number
  y0: number
  height: number
  axis: 'down' | 'other' | null
  samples: Array<{ y: number; t: number }>
}

const noopSubscribe = () => () => {}

/** Whether a media query matches; false where `matchMedia` is missing. */
export function useMediaMatch(query: string): boolean {
  const subscribe = React.useCallback((listener: () => void) => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return noopSubscribe()
    const media = window.matchMedia(query)
    media.addEventListener?.('change', listener)
    return () => media.removeEventListener?.('change', listener)
  }, [query])
  const read = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false)
  return React.useSyncExternalStore(subscribe, read, () => false)
}

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/** Walk from the pressed element up to the sheet: may a pull-down start here? */
function canStartAt(target: Element, sheet: HTMLElement, inTopArea: boolean): boolean {
  if (target.closest(FIELD)) return false
  for (let el: Element | null = target; el && el !== sheet; el = el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    const style = getComputedStyle(el)
    if (/(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth) return false
    if (!inTopArea && /(auto|scroll)/.test(style.overflowY) && el.scrollTop > 0) return false
  }
  return true
}

export function useSwipeToClose({ enabled, onClose }: { enabled: boolean; onClose: () => void }) {
  const [state, setState] = React.useState<CloseState>(IDLE)
  const [node, setNode] = React.useState<HTMLElement | null>(null)
  const reducedMotion = useMediaMatch(REDUCED_MOTION_QUERY)
  const gesture = React.useRef<Gesture | null>(null)
  const settleTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const suppressClick = React.useRef(false)
  const suppressTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const stateRef = React.useRef(state)
  stateRef.current = state

  React.useEffect(() => () => {
    clearTimeout(settleTimer.current)
    clearTimeout(suppressTimer.current)
  }, [])

  /** A new sheet element (the sheet opened again) starts at rest. */
  const sheetRef = React.useCallback((next: HTMLElement | null) => {
    setNode(next)
    if (next) {
      gesture.current = null
      clearTimeout(settleTimer.current)
      setState(IDLE)
    }
  }, [])

  const lapseSwallow = () => {
    clearTimeout(suppressTimer.current)
    suppressTimer.current = setTimeout(() => {
      suppressClick.current = false
    }, SUPPRESS_CLICK_MS)
  }

  const snapBack = () => {
    clearTimeout(settleTimer.current)
    if (reducedMotion) {
      setState(IDLE)
      return
    }
    setState({ offset: 0, phase: 'settling' })
    settleTimer.current = setTimeout(() => setState(IDLE), SNAP_MS)
  }

  // The browser's pan would take the finger (and send `pointercancel`) once the content can
  // scroll; while the gesture can still pull the sheet down, cancel that pan.
  React.useEffect(() => {
    if (!node) return
    const onTouchMove = (event: TouchEvent) => {
      const g = gesture.current
      const touch = event.touches[0]
      if (!g || !touch || !event.cancelable) return
      if (g.axis === 'down' || (g.axis === null && touch.clientY > g.y0)) event.preventDefault()
    }
    node.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => node.removeEventListener('touchmove', onTouchMove)
  }, [node])

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    suppressClick.current = false
    gesture.current = null
    if (!enabled || stateRef.current.phase === 'closing') return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const sheet = node ?? event.currentTarget
    const box = sheet.getBoundingClientRect()
    const inTopArea = event.clientY - box.top <= TOP_AREA_PX
    if (!(event.target instanceof Element) || !canStartAt(event.target, sheet, inTopArea)) return
    clearTimeout(settleTimer.current)
    gesture.current = {
      pointerId: event.pointerId,
      x0: event.clientX,
      y0: event.clientY,
      height: box.height > 0 ? box.height : 320,
      axis: null,
      samples: [{ y: event.clientY, t: Date.now() }],
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    if (!g || event.pointerId !== g.pointerId || g.axis === 'other') return
    const dx = event.clientX - g.x0
    const dy = event.clientY - g.y0
    if (g.axis === null) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < AXIS_LOCK_PX) return
      g.axis = dy > 0 && dy >= Math.abs(dx) ? 'down' : 'other'
      if (g.axis === 'other') return
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } catch {
        // An already-released pointer: the moves still arrive while the finger is on the sheet.
      }
      suppressClick.current = true
      clearTimeout(suppressTimer.current)
    }
    g.samples.push({ y: event.clientY, t: Date.now() })
    if (g.samples.length > 8) g.samples.shift()
    setState({ offset: Math.max(0, dy), phase: 'dragging' })
  }

  const onPointerUp = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    if (!g || event.pointerId !== g.pointerId) return
    gesture.current = null
    if (g.axis !== 'down') return
    lapseSwallow()
    const offset = Math.max(0, event.clientY - g.y0)
    const now = Date.now()
    const from = g.samples.find((sample) => now - sample.t <= FLING_WINDOW_MS && sample.t < now)
    const velocity = from ? (event.clientY - from.y) / (now - from.t) : 0
    if (offset >= CLOSE_RATIO * g.height || (velocity >= FLING_PX_PER_MS && offset >= FLING_MIN_PX)) {
      setState({ offset, phase: 'closing' })
      onCloseRef.current()
    } else {
      snapBack()
    }
  }

  const onPointerCancel = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    if (!g || event.pointerId !== g.pointerId) return
    gesture.current = null
    if (g.axis !== 'down') return
    lapseSwallow()
    snapBack()
  }

  const onKeyDownCapture = () => {
    suppressClick.current = false
  }

  const onClickCapture = (event: React.MouseEvent<HTMLElement>) => {
    if (!suppressClick.current) return
    suppressClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  const style: React.CSSProperties = {}
  if (state.offset > 0) style.transform = `translate3d(0, ${state.offset}px, 0)`
  if (state.phase === 'dragging') style.transition = 'none'
  else if (state.phase === 'settling') style.transition = `transform ${SNAP_MS}ms ease-out`

  return {
    offset: state.offset,
    phase: state.phase,
    sheetRef,
    style,
    bind: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture, onKeyDownCapture },
  }
}
