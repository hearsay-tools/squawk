import * as React from 'react'

import { releaseVelocity, startsInIgnoredTarget, swallowNextClick, vibrate } from '@/components/gesture-guards'

/**
 * A rightward swipe that starts at the left edge of the phone shell. The shell uses it twice: on a
 * pushed screen it goes back, on a list screen it opens the nav drawer. Touch events only, no
 * dependency; the pattern of `use-swipe-to-archive.ts`.
 *
 *  - Only a touch that starts within EDGE_PX of the root's left edge is a candidate. The gesture
 *    stays still until the finger has travelled AXIS_LOCK_PX; a mostly vertical or a leftward
 *    first move drops it for good, so a scroll that starts at the edge is a scroll.
 *  - Once locked horizontal, the touch moves are `preventDefault`ed (the listener is not passive),
 *    so the browser does not also pan the page.
 *  - Released past COMMIT_PX, or flung right after FLING_MIN_PX, it fires `onSwipe`. Anything
 *    less snaps back.
 *  - The click a locked drag ends with is swallowed in the capture phase.
 *  - A touch that starts in a text field, a contenteditable or a horizontal scroller is ignored.
 */

export const EDGE_PX = 24
export const AXIS_LOCK_PX = 10
export const COMMIT_PX = 80
export const MAX_PX = 120
export const FLING_MIN_PX = 30
/** 0.5px/ms: a quick flick from the edge counts before it reaches COMMIT_PX. */
export const FLING_PX_PER_MS = 0.5

export type EdgeSwipeState = { offset: number; dragging: boolean; past: boolean }
const IDLE: EdgeSwipeState = { offset: 0, dragging: false, past: false }

type Gesture = { x0: number; y0: number; axis: 'x' | null; offset: number; samples: Array<{ at: number; t: number }> }

export function useEdgeSwipe({ rootRef, enabled, onSwipe }: {
  rootRef: React.RefObject<HTMLElement | null>
  enabled: boolean
  onSwipe: () => void
}): EdgeSwipeState {
  const [state, setState] = React.useState<EdgeSwipeState>(IDLE)
  const onSwipeRef = React.useRef(onSwipe)
  onSwipeRef.current = onSwipe

  React.useEffect(() => {
    const root = rootRef.current
    if (!enabled || !root) return
    let gesture: Gesture | null = null
    let pastNow = false
    let releaseSwallow: (() => void) | undefined

    const reset = () => {
      gesture = null
      pastNow = false
      setState(IDLE)
    }

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || !touch) {
        if (gesture?.axis === 'x') reset()
        else gesture = null
        return
      }
      if (touch.clientX - root.getBoundingClientRect().left > EDGE_PX) return
      if (startsInIgnoredTarget(event.target, root)) return
      gesture = { x0: touch.clientX, y0: touch.clientY, axis: null, offset: 0, samples: [{ at: touch.clientX, t: Date.now() }] }
    }

    const onTouchMove = (event: TouchEvent) => {
      const g = gesture
      const touch = event.touches[0]
      if (!g || !touch) return
      const dx = touch.clientX - g.x0
      const dy = touch.clientY - g.y0
      if (g.axis === null) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < AXIS_LOCK_PX) return
        if (dx <= Math.abs(dy)) {
          gesture = null
          return
        }
        g.axis = 'x'
      }
      if (event.cancelable) event.preventDefault()
      g.offset = Math.min(MAX_PX, Math.max(0, dx))
      const past = g.offset >= COMMIT_PX
      if (past && !pastNow) vibrate()
      pastNow = past
      g.samples.push({ at: touch.clientX, t: Date.now() })
      if (g.samples.length > 8) g.samples.shift()
      setState({ offset: g.offset, dragging: true, past })
    }

    const onTouchEnd = (event: TouchEvent) => {
      const g = gesture
      if (!g || event.touches.length > 0) return
      if (g.axis !== 'x') {
        gesture = null
        return
      }
      releaseSwallow?.()
      releaseSwallow = swallowNextClick(root)
      const lastSample = g.samples[g.samples.length - 1]!
      const velocity = releaseVelocity(g.samples, { at: lastSample.at, t: Date.now() })
      const commit = g.offset >= COMMIT_PX || (velocity >= FLING_PX_PER_MS && g.offset >= FLING_MIN_PX)
      reset()
      if (commit) onSwipeRef.current()
    }

    const onTouchCancel = () => {
      if (gesture?.axis === 'x') reset()
      else gesture = null
    }

    root.addEventListener('touchstart', onTouchStart, { passive: true })
    root.addEventListener('touchmove', onTouchMove, { passive: false })
    root.addEventListener('touchend', onTouchEnd, { passive: true })
    root.addEventListener('touchcancel', onTouchCancel, { passive: true })
    return () => {
      root.removeEventListener('touchstart', onTouchStart)
      root.removeEventListener('touchmove', onTouchMove)
      root.removeEventListener('touchend', onTouchEnd)
      root.removeEventListener('touchcancel', onTouchCancel)
      releaseSwallow?.()
      setState(IDLE)
    }
  }, [enabled, rootRef])

  return state
}
