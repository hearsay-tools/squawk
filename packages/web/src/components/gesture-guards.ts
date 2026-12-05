/**
 * Shared rules for the phone shell's touch gestures (pull to refresh, edge swipe).
 *
 * A gesture does not start in a text field or a contenteditable: there a drag selects text or
 * moves the caret. It also does not start in a horizontal scroller: there a sideways drag scrolls
 * it. Both checks walk from the touch target up to the gesture's root, the root included.
 */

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
 * Returns the release.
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
  }
  root.addEventListener('click', onClick, true)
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
