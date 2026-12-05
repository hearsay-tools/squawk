import * as React from 'react'

import { startsInIgnoredTarget, startsInScrolledArea, swallowNextClick, vibrate } from '@/components/gesture-guards'

/**
 * Pull down at the top of the shell's scroller to refresh. Touch events only, no dependency; the
 * pattern of `use-swipe-to-archive.ts`.
 *
 *  - A candidate touch starts while the scroller is at scrollTop 0, and not inside a nested
 *    scroller that is scrolled down.
 *  - iOS claims a vertical pan for the browser at its first move, so a downward first move is
 *    `preventDefault`ed at once (the move listener is not passive). Only that: an upward or a
 *    sideways first move drops the gesture and the browser scrolls as usual.
 *  - The indicator follows the finger 1:1 up to TRIGGER_PX, then with resistance up to MAX_PX.
 *    Released past TRIGGER_PX it calls `onRefresh` and holds at HOLD_PX until that settles (and
 *    at least MIN_REFRESH_MS, so the user sees it). Anything less snaps back.
 *  - The click a pull ends with is swallowed in the capture phase.
 *  - A touch that starts in a text field, a contenteditable or a horizontal scroller is ignored.
 */

export const AXIS_LOCK_PX = 10
export const TRIGGER_PX = 64
export const MAX_PX = 112
export const HOLD_PX = 48
/** Past TRIGGER_PX the indicator moves this fraction of the finger's travel. */
export const RESISTANCE = 0.4
export const MIN_REFRESH_MS = 400

export const PULL_PHASES = ['idle', 'pulling', 'refreshing'] as const
export type PullPhase = (typeof PULL_PHASES)[number]
export type PullState = { distance: number; phase: PullPhase; armed: boolean }
const IDLE: PullState = { distance: 0, phase: 'idle', armed: false }

/** The indicator's travel for a finger travel of `dy`. */
export function pullDistance(dy: number): number {
  if (dy <= 0) return 0
  if (dy <= TRIGGER_PX) return dy
  return Math.min(MAX_PX, TRIGGER_PX + (dy - TRIGGER_PX) * RESISTANCE)
}

type Gesture = { x0: number; y0: number; axis: 'y' | null; distance: number }

export function usePullToRefresh({ scrollerRef, enabled, onRefresh }: {
  scrollerRef: React.RefObject<HTMLElement | null>
  enabled: boolean
  onRefresh: () => Promise<unknown>
}): PullState {
  const [state, setState] = React.useState<PullState>(IDLE)
  const onRefreshRef = React.useRef(onRefresh)
  onRefreshRef.current = onRefresh
  const refreshing = React.useRef(false)

  React.useEffect(() => {
    const scroller = scrollerRef.current
    if (!enabled || !scroller) return
    let gesture: Gesture | null = null
    let armedNow = false
    let disposed = false
    let releaseSwallow: (() => void) | undefined

    const drop = () => {
      const pulled = gesture?.axis === 'y'
      gesture = null
      armedNow = false
      if (pulled) setState(IDLE)
    }

    const refresh = () => {
      refreshing.current = true
      setState({ distance: HOLD_PX, phase: 'refreshing', armed: true })
      const minimum = new Promise<void>((done) => setTimeout(done, MIN_REFRESH_MS))
      const work = Promise.resolve().then(() => onRefreshRef.current()).catch(() => {})
      void Promise.all([work, minimum]).then(() => {
        refreshing.current = false
        if (!disposed) setState(IDLE)
      })
    }

    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (event.touches.length !== 1 || !touch) {
        drop()
        return
      }
      if (refreshing.current || scroller.scrollTop > 0) return
      if (startsInIgnoredTarget(event.target, scroller) || startsInScrolledArea(event.target, scroller)) return
      gesture = { x0: touch.clientX, y0: touch.clientY, axis: null, distance: 0 }
    }

    const onTouchMove = (event: TouchEvent) => {
      const g = gesture
      const touch = event.touches[0]
      if (!g || !touch) return
      const dx = touch.clientX - g.x0
      const dy = touch.clientY - g.y0
      if (g.axis === null) {
        // Down and mostly vertical: keep the browser off this pan from the first move.
        if (dy <= 0 || Math.abs(dx) > dy) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) >= AXIS_LOCK_PX || dy < 0) gesture = null
          return
        }
        if (event.cancelable) event.preventDefault()
        if (dy < AXIS_LOCK_PX) return
        g.axis = 'y'
      }
      // Above where it started the finger pulls nothing, so the browser may have that move.
      if (dy > 0 && event.cancelable) event.preventDefault()
      g.distance = pullDistance(dy)
      const armed = g.distance >= TRIGGER_PX
      if (armed && !armedNow) vibrate()
      armedNow = armed
      setState({ distance: g.distance, phase: 'pulling', armed })
    }

    const onTouchEnd = (event: TouchEvent) => {
      const g = gesture
      if (!g || event.touches.length > 0) return
      gesture = null
      armedNow = false
      if (g.axis !== 'y') return
      releaseSwallow?.()
      releaseSwallow = swallowNextClick(scroller)
      if (g.distance >= TRIGGER_PX) refresh()
      else setState(IDLE)
    }

    scroller.addEventListener('touchstart', onTouchStart, { passive: true })
    scroller.addEventListener('touchmove', onTouchMove, { passive: false })
    scroller.addEventListener('touchend', onTouchEnd, { passive: true })
    scroller.addEventListener('touchcancel', drop, { passive: true })
    return () => {
      disposed = true
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('touchend', onTouchEnd)
      scroller.removeEventListener('touchcancel', drop)
      releaseSwallow?.()
      setState(IDLE)
    }
  }, [enabled, scrollerRef])

  return state
}
