/**
 * Shared rules for the phone shell's touch gestures (pull to refresh, edge and station swipes).
 *
 * A gesture does not start in a text field or a contenteditable: there a drag selects text or
 * moves the caret. It also does not start in a horizontal scroller: there a sideways drag scrolls
 * it. Both checks walk from the touch target up to the gesture's root, the root included.
 */

/** Claim a pan from its first move, but lock only once either axis reaches 10 px.
 *  Pull and swipe decide on the same move. A tie belongs to vertical scrolling. */
export function gestureAxis(dx: number, dy: number): { axis: 'x' | 'y'; locked: boolean } {
  const x = Math.abs(dx), y = Math.abs(dy)
  return { axis: x > y ? 'x' : 'y', locked: Math.max(x, y) >= 10 }
}

const TEXT_FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

function scrolls(overflow: string): boolean {
  return overflow === 'auto' || overflow === 'scroll'
}

/** True when a gesture that starts on `target` must be ignored. */
export function startsInIgnoredTarget(target: EventTarget | null, root: Element): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest(TEXT_FIELD)) return true
  for (let el: Element | null = target; el && root.contains(el); el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth && scrolls(getComputedStyle(el).overflowX)) return true
    if (el === root) break
  }
  return false
}

/** True when a vertical scroller between `target` and `root` (the root excluded) is not at its top:
 *  a downward drag there scrolls it, and is not a pull. */
export function startsInScrolledArea(target: EventTarget | null, root: Element): boolean {
  if (!(target instanceof Element)) return false
  for (let el: Element | null = target; el && el !== root && root.contains(el); el = el.parentElement) {
    if (el.scrollTop > 0 && scrolls(getComputedStyle(el).overflowY)) return true
  }
  return false
}

/** The release speed in px/ms over the last `windowMs` of `samples` (a coordinate and a time). */
export function releaseVelocity(samples: ReadonlyArray<{ at: number; t: number }>, last: { at: number; t: number }, windowMs = 100): number {
  const from = samples.find((sample) => last.t - sample.t <= windowMs && sample.t < last.t)
  return from ? (last.at - from.at) / (last.t - from.t) : 0
}

/** How long a gesture's click swallow outlives it: a touch tap's click lands within a frame or two. */
export const SUPPRESS_CLICK_MS = 300

/**
 * Swallow the click a gesture ends with, in the capture phase on `root`, for SUPPRESS_CLICK_MS.
 * A new touch or a key press ends it at once: a gesture the browser cancelled brings no click, and
 * the next tap is not part of it. Returns the release.
 */
export function swallowNextClick(root: Element): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const onClick = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    release()
  }
  const release = () => {
    clearTimeout(timer)
    root.removeEventListener('click', onClick, true)
    root.removeEventListener('touchstart', release, true)
    document.removeEventListener('keydown', release, true)
  }
  root.addEventListener('click', onClick, true)
  root.addEventListener('touchstart', release, { capture: true, passive: true })
  document.addEventListener('keydown', release, true)
  timer = setTimeout(release, SUPPRESS_CLICK_MS)
  return release
}

/** A short haptic when a gesture crosses its threshold. iOS Safari has no `navigator.vibrate`;
 *  where it exists it may still refuse. */
export function vibrate(): void {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  try {
    navigator.vibrate(10)
  } catch {
    // A haptic is decoration.
  }
}

/** One finger's gesture on `root`. `start` decides whether a fresh single-finger touch is a
 *  candidate; `move` gets the travel from where it started; `end` runs when its only finger lifts, with that `touchend`;
 *  `cancel` runs on a second finger (seen at its start, or at an end that leaves a finger down)
 *  or a browser cancel. */
export type TouchGesture = {
  start: (touch: { clientX: number; clientY: number }, event: TouchEvent) => boolean
  move: (dx: number, dy: number, touch: { clientX: number; clientY: number }, event: TouchEvent) => void
  end: (event: TouchEvent) => void
  cancel: () => void
}

/**
 * Listen for `gesture` on `root`: passive start, end and cancel, and a NON-passive move, so the
 * gesture may `preventDefault` a pan the browser would claim. Returns the release.
 */
export function bindTouchGesture(root: HTMLElement, gesture: TouchGesture): () => void {
  let origin: { x: number; y: number } | null = null
  const onStart = (event: TouchEvent) => {
    const touch = event.touches[0]
    if (event.touches.length !== 1 || !touch) {
      if (origin) gesture.cancel()
      origin = null
      return
    }
    origin = gesture.start(touch, event) ? { x: touch.clientX, y: touch.clientY } : null
  }
  const onMove = (event: TouchEvent) => {
    const touch = event.touches[0]
    if (!origin || !touch) return
    gesture.move(touch.clientX - origin.x, touch.clientY - origin.y, touch, event)
  }
  const onEnd = (event: TouchEvent) => {
    if (!origin) return
    origin = null
    // A finger left down means a second one landed, maybe outside the root where its start
    // never reached us: that is not this gesture's release.
    if (event.touches.length > 0) gesture.cancel()
    else gesture.end(event)
  }
  const onCancel = () => {
    if (origin) gesture.cancel()
    origin = null
  }
  // A second finger can land (and lift) outside the root, e.g. on the tab bar.
  const onExtraTouch = (event: TouchEvent) => {
    if (origin && event.touches.length > 1) onCancel()
  }
  document.addEventListener('touchstart', onExtraTouch, { capture: true, passive: true })
  root.addEventListener('touchstart', onStart, { passive: true })
  root.addEventListener('touchmove', onMove, { passive: false })
  root.addEventListener('touchend', onEnd, { passive: true })
  root.addEventListener('touchcancel', onCancel, { passive: true })
  return () => {
    document.removeEventListener('touchstart', onExtraTouch, true)
    root.removeEventListener('touchstart', onStart)
    root.removeEventListener('touchmove', onMove)
    root.removeEventListener('touchend', onEnd)
    root.removeEventListener('touchcancel', onCancel)
  }
}
