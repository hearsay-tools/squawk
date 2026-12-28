import * as React from 'react'

import { bindTouchGesture, gestureAxis, releaseVelocity, startsInIgnoredTarget, swallowNextClick, vibrate } from '@/components/gesture-guards'

/** Edge back and station changes share one horizontal drag, release and click rule. */
export const EDGE_PX = 24
export const COMMIT_PX = 80
export const MAX_PX = 120
export const FLING_MIN_PX = 30
/** 0.5px/ms: a quick flick counts before it reaches COMMIT_PX. */
export const FLING_PX_PER_MS = 0.5

export type EdgeSwipeState = { offset: number; dragging: boolean; past: boolean }
const IDLE: EdgeSwipeState = { offset: 0, dragging: false, past: false }

type Gesture = { direction: 1 | -1 | null; offset: number; samples: Array<{ at: number; t: number }> }

/** The root's content-box left edge. A touch in its left padding (the shell's safe-area inset, on
 *  a notched phone in landscape) is at the edge too. */
function contentLeft(root: HTMLElement): number {
  return root.getBoundingClientRect().left + (Number.parseFloat(getComputedStyle(root).paddingLeft) || 0)
}

export function useEdgeSwipe({ rootRef, enabled, onSwipe }: {
  rootRef: React.RefObject<HTMLElement | null>
  enabled: boolean
  onSwipe: () => void
}): EdgeSwipeState {
  return useHorizontalSwipe({ rootRef, enabled, startsAt: atEdge, left: false, right: true, onSwipe })
}

const atEdge = (root: HTMLElement, x: number) => x <= contentLeft(root) + EDGE_PX

/** Lock direction on the first horizontal move. Reversing can undo the swipe, not open the
 *  other side. The offset is signed; the fling speed is measured toward that side. */
export function useHorizontalSwipe({ rootRef, enabled, startsAt, left, right, onSwipe, page }: {
  rootRef: React.RefObject<HTMLElement | null>
  enabled: boolean
  startsAt: (root: HTMLElement, x: number) => boolean
  left: boolean
  right: boolean
  onSwipe: (direction: 1 | -1) => void
  page?: string
}): EdgeSwipeState {
  const [state, setState] = React.useState<EdgeSwipeState>(IDLE)
  const onSwipeRef = React.useRef(onSwipe)
  onSwipeRef.current = onSwipe

  // Navigation changes the candidates, but must not release the click guard on the same main.
  const swallow = React.useRef<(() => void) | undefined>(undefined)
  React.useEffect(() => () => swallow.current?.(), [])
  React.useEffect(() => {
    const root = rootRef.current
    if (!enabled || !root) return
    let gesture: Gesture | null = null
    let pastNow = false

    const reset = () => {
      const dragged = gesture?.direction
      gesture = null
      pastNow = false
      if (dragged) setState(IDLE)
    }

    const release = bindTouchGesture(root, {
      start: (touch, event) => {
        gesture = null
        if (!startsAt(root, touch.clientX)) return false
        if (startsInIgnoredTarget(event.target, root)) return false
        gesture = { direction: null, offset: 0, samples: [{ at: touch.clientX, t: event.timeStamp }] }
        return true
      },
      move: (dx, dy, touch, event) => {
        const g = gesture
        if (!g) return
        if (g.direction === null) {
          const { axis, locked } = gestureAxis(dx, dy)
          const canSwipe = axis === 'x' && (dx < 0 ? left : right)
          if (!locked) {
            // The browser can take the pan before the page starts to move.
            if (canSwipe && event.cancelable) event.preventDefault()
            return
          }
          if (!canSwipe) {
            gesture = null
            return
          }
          g.direction = dx < 0 ? -1 : 1
        }
        if (event.cancelable) event.preventDefault()
        g.offset = Math.min(MAX_PX, Math.max(0, dx * g.direction))
        const past = g.offset >= COMMIT_PX
        if (past && !pastNow) vibrate()
        pastNow = past
        g.samples.push({ at: touch.clientX, t: event.timeStamp })
        if (g.samples.length > 8) g.samples.shift()
        setState({ offset: g.offset * g.direction, dragging: true, past })
      },
      end: (event) => {
        const g = gesture
        if (!g?.direction) {
          gesture = null
          return
        }
        swallow.current?.()
        swallow.current = swallowNextClick(root)
        const lastSample = g.samples[g.samples.length - 1]!
        const velocity = g.direction * releaseVelocity(g.samples, { at: lastSample.at, t: event.timeStamp })
        const commit = g.offset >= COMMIT_PX || (velocity >= FLING_PX_PER_MS && g.offset >= FLING_MIN_PX)
        reset()
        if (commit) onSwipeRef.current(g.direction)
      },
      cancel: reset,
    })
    return () => {
      release()
      setState(IDLE)
    }
  }, [enabled, rootRef, startsAt, left, right, page])

  return state
}
