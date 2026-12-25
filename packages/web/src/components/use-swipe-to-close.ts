import * as React from 'react'

/**
 * Swipe a bottom sheet down to close it, on the phone layout. Pointer events only, no
 * dependency; the same shape as `use-swipe-to-archive`.
 *
 *  - A drag starts on the sheet's top area (the grabber row, TOP_AREA_PX tall), or anywhere in
 *    the sheet while every scroller between the finger and the sheet is scrolled to its top.
 *    It never starts in a text field, a contenteditable, or a horizontal scroller, and it gives
 *    way to a row that is dragged inside the sheet (`data-dragging`). A press in a dialog, menu
 *    or popover that opened from the sheet starts none: React sends the events of a portal here.
 *  - The sheet stays still until the finger has travelled AXIS_LOCK_PX. A mostly horizontal or
 *    an upward first move gives the gesture up for good, so the content scrolls as usual.
 *  - Released past CLOSE_RATIO of the sheet's height, or on a downward fling, it closes;
 *    otherwise it snaps back over SNAP_MS. Under reduced motion the sheet does not move with
 *    the finger and does not animate; the pull still closes it.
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
  if (!sheet.contains(target) || target.closest(FIELD)) return false
  // The sheet itself counts: a sheet that scrolls its own content is a scroller too.
  for (let el: Element | null = target; el; el = el === sheet ? null : el.parentElement) {
    if (!(el instanceof HTMLElement)) continue
    const style = getComputedStyle(el)
    if (/(auto|scroll)/.test(style.overflowX) && el.scrollWidth > el.clientWidth) return false
    if (!inTopArea && /(auto|scroll)/.test(style.overflowY) && el.scrollTop > 0) return false
  }
  return true
}

export function useSwipeToClose({ enabled, open, onClose }: {
  enabled: boolean
  /** Whether the sheet is open. A close request the parent declines leaves it open. */
  open: boolean
  onClose: () => void
}) {
  const [state, setState] = React.useState<CloseState>(IDLE)
  const [node, setNode] = React.useState<HTMLElement | null>(null)
  const reducedMotion = useMediaMatch(REDUCED_MOTION_QUERY)
  const gesture = React.useRef<Gesture | null>(null)
  const settleTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** Clicks before this time end a pull and are swallowed; Infinity while a pull is held. */
  const swallowUntil = React.useRef(0)
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose
  const stateRef = React.useRef(state)
  stateRef.current = state

  React.useEffect(() => () => clearTimeout(settleTimer.current), [])

  /** A new sheet element (the sheet opened again) starts at rest. */
  const sheetRef = React.useCallback((next: HTMLElement | null) => {
    setNode(next)
    if (next) {
      gesture.current = null
      clearTimeout(settleTimer.current)
      setState(IDLE)
    }
  }, [])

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

  // The parent declined the close request (the sheet is still open): return to rest. The
  // request and the parent's answer commit in the same render, so this never fires on a close.
  const declined = state.phase === 'closing' && open
  React.useEffect(() => {
    if (declined) snapBack()
  })

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    // A second finger never replaces the pull of the first.
    if (gesture.current && gesture.current.pointerId !== event.pointerId) return
    swallowUntil.current = 0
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
      samples: [{ y: event.clientY, t: event.timeStamp }],
    }
  }

  /** A row is dragged inside the sheet. A mouse can lock the axis before the row's drag starts, so
   *  every move and the release ask again. */
  const rowDragged = () => Boolean(node?.querySelector('[data-dragging]'))

  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    if (g?.pointerId !== event.pointerId || g.axis === 'other') return
    if (rowDragged()) {
      if (g.axis === 'down') snapBack()
      g.axis = 'other'
      swallowUntil.current = 0
      return
    }
    const dy = event.clientY - g.y0
    if (g.axis === null) {
      g.axis = lockAxis(event.clientX - g.x0, dy)
      if (g.axis !== 'down') return
      holdPointer(event)
      swallowUntil.current = Infinity
    }
    g.samples.push({ y: event.clientY, t: event.timeStamp })
    if (g.samples.length > 8) g.samples.shift()
    setState({ offset: Math.max(0, dy), phase: 'dragging' })
  }

  /** Pointer up or cancel: a cancelled pull always snaps back; a released one may close. */
  const endGesture = (event: React.PointerEvent<HTMLElement>, released: boolean) => {
    const g = gesture.current
    if (g?.pointerId !== event.pointerId) return
    gesture.current = null
    if (g.axis !== 'down') return
    swallowUntil.current = Date.now() + SUPPRESS_CLICK_MS
    const offset = Math.max(0, event.clientY - g.y0)
    if (released && !rowDragged() && shouldClose(g, offset, event.clientY, event.timeStamp)) {
      setState({ offset, phase: 'closing' })
      onCloseRef.current()
    } else {
      snapBack()
    }
  }

  return {
    offset: state.offset,
    phase: state.phase,
    sheetRef,
    // Under reduced motion the sheet does not follow the finger; the pull still closes it.
    style: reducedMotion ? {} : sheetStyle(state),
    bind: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (event: React.PointerEvent<HTMLElement>) => endGesture(event, true),
      onPointerCancel: (event: React.PointerEvent<HTMLElement>) => endGesture(event, false),
      // A keyboard activation is never the end of a pull.
      onKeyDownCapture: () => {
        swallowUntil.current = 0
      },
      onClickCapture: (event: React.MouseEvent<HTMLElement>) => {
        if (Date.now() > swallowUntil.current) return
        swallowUntil.current = 0
        event.preventDefault()
        event.stopPropagation()
      },
    },
  }
}

/** Null until the finger has travelled AXIS_LOCK_PX; then a mostly downward move is a pull. */
function lockAxis(dx: number, dy: number): Gesture['axis'] {
  if (Math.hypot(dx, dy) < AXIS_LOCK_PX) return null
  return dy > 0 && dy >= Math.abs(dx) ? 'down' : 'other'
}

/** Keep the moves when the finger leaves the sheet. A pointer the browser already released
 *  throws; its moves still arrive while the finger is over the sheet. */
function holdPointer(event: React.PointerEvent<HTMLElement>) {
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId)
  } catch {
    // Nothing to hold.
  }
}

/** Past CLOSE_RATIO of the height, or a downward fling over the last FLING_WINDOW_MS. Speed is
 *  read from the events' own input times, so a busy main thread never slows a real flick. */
function shouldClose(g: Gesture, offset: number, y: number, now: number): boolean {
  if (offset >= CLOSE_RATIO * g.height) return true
  const from = g.samples.find((sample) => now - sample.t <= FLING_WINDOW_MS && sample.t < now)
  if (!from || offset < FLING_MIN_PX) return false
  return (y - from.y) / (now - from.t) >= FLING_PX_PER_MS
}

function sheetStyle(state: CloseState): React.CSSProperties {
  const style: React.CSSProperties = {}
  if (state.offset > 0) style.transform = `translate3d(0, ${state.offset}px, 0)`
  if (state.phase === 'dragging') style.transition = 'none'
  else if (state.phase === 'settling') style.transition = `transform ${SNAP_MS}ms ease-out`
  return style
}
