import { act, cleanup, render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { touch, touchDrag } from '@/test/touch.testkit'
import { COMMIT_PX, EDGE_PX, MAX_PX, useEdgeSwipe } from './use-edge-swipe'

function Shell({ enabled = true, onSwipe }: { enabled?: boolean; onSwipe: () => void }) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const swipe = useEdgeSwipe({ rootRef, enabled, onSwipe })
  return (
    <div ref={rootRef} data-testid="root" data-offset={swipe.offset} data-dragging={String(swipe.dragging)} data-past={String(swipe.past)}>
      <a href="#x" data-testid="link">link</a>
      <input data-testid="field" />
      <div contentEditable suppressContentEditableWarning data-testid="editable">text</div>
      <div data-testid="scroller" style={{ overflowX: 'auto' }}><span data-testid="in-scroller">wide</span></div>
    </div>
  )
}

const root = () => screen.getByTestId('root')
const state = () => ({ offset: Number(root().dataset.offset), dragging: root().dataset.dragging === 'true', past: root().dataset.past === 'true' })

let clock = 1_000_000
const advance = (ms: number) => {
  clock += ms
  vi.setSystemTime(clock)
}
function drag(target: Element, moves: Array<{ x: number; y: number; ms?: number }>, options: { release?: boolean; from?: { x: number; y: number } } = {}): Event[] {
  let events: Event[] = []
  act(() => { events = touchDrag(target, options.from ?? { x: 4, y: 300 }, moves, { release: options.release ?? true, advance }) })
  return events
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(clock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('useEdgeSwipe', () => {
  it('follows the finger from the left edge and fires past COMMIT_PX on release', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    const moves = drag(root(), [{ x: 20, y: 302, ms: 100 }, { x: 60, y: 304, ms: 100 }], { release: false })
    expect(state()).toEqual({ offset: 56, dragging: true, past: false })
    expect(moves.every((event) => event.defaultPrevented)).toBe(true)
    act(() => {
      advance(100)
      touch(root(), 'touchmove', [{ x: 4 + COMMIT_PX + 10, y: 304 }])
      touch(root(), 'touchend', [])
    })
    expect(onSwipe).toHaveBeenCalledTimes(1)
    expect(state()).toEqual({ offset: 0, dragging: false, past: false })
  })

  it('caps the travel at MAX_PX and marks it past', () => {
    render(<Shell onSwipe={vi.fn()} />)
    drag(root(), [{ x: 30, y: 300 }, { x: 400, y: 300 }], { release: false })
    expect(state()).toEqual({ offset: MAX_PX, dragging: true, past: true })
  })

  it('ignores a touch that starts away from the edge', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    const moves = drag(root(), [{ x: 80, y: 300 }, { x: 200, y: 300 }], { from: { x: EDGE_PX + 1, y: 300 } })
    expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onSwipe).not.toHaveBeenCalled()
  })

  it('drops a mostly vertical or a leftward first move, and leaves it to the browser', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    const vertical = drag(root(), [{ x: 10, y: 300 }, { x: 10, y: 320 }, { x: 150, y: 330 }])
    expect(vertical.some((event) => event.defaultPrevented)).toBe(false)
    const leftward = drag(root(), [{ x: -10, y: 300 }, { x: 150, y: 300 }], { from: { x: 20, y: 300 } })
    expect(leftward.some((event) => event.defaultPrevented)).toBe(false)
    expect(onSwipe).not.toHaveBeenCalled()
    expect(state().dragging).toBe(false)
  })

  it('snaps back from a slow short drag, and fires on a short fling', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    drag(root(), [{ x: 24, y: 300, ms: 200 }, { x: 44, y: 300, ms: 200 }])
    expect(onSwipe).not.toHaveBeenCalled()
    expect(state()).toEqual({ offset: 0, dragging: false, past: false })
    drag(root(), [{ x: 20, y: 300, ms: 16 }, { x: 50, y: 300, ms: 16 }])
    expect(onSwipe).toHaveBeenCalledTimes(1)
  })

  it('swallows the click a drag ends with, and only that one', () => {
    const onClick = vi.fn()
    render(<Shell onSwipe={vi.fn()} />)
    root().addEventListener('click', onClick)
    const link = screen.getByTestId('link')
    drag(link, [{ x: 30, y: 300 }, { x: 40, y: 300 }])
    act(() => link.click())
    expect(onClick).not.toHaveBeenCalled()
    act(() => link.click())
    expect(onClick).toHaveBeenCalledTimes(1)
    // A late click (past the swallow window) is not part of the gesture.
    drag(link, [{ x: 30, y: 300 }, { x: 40, y: 300 }])
    advance(400)
    act(() => void vi.advanceTimersByTime(400))
    act(() => link.click())
    expect(onClick).toHaveBeenCalledTimes(2)
  })

  it('ends the click swallow at the next touch: a cancelled drag brings no click', () => {
    const onClick = vi.fn()
    render(<Shell onSwipe={vi.fn()} />)
    root().addEventListener('click', onClick)
    const link = screen.getByTestId('link')
    drag(link, [{ x: 30, y: 300 }, { x: 40, y: 300 }])
    act(() => void touch(link, 'touchstart', [{ x: 200, y: 300 }]))
    act(() => link.click())
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it.each(['field', 'editable', 'in-scroller'])('ignores a touch that starts in %s', (id) => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    const scroller = screen.getByTestId('scroller')
    Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 300 })
    const moves = drag(screen.getByTestId(id), [{ x: 30, y: 300 }, { x: 200, y: 300 }])
    expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onSwipe).not.toHaveBeenCalled()
  })

  it('does nothing while disabled', () => {
    const onSwipe = vi.fn()
    render(<Shell enabled={false} onSwipe={onSwipe} />)
    const moves = drag(root(), [{ x: 30, y: 300 }, { x: 200, y: 300 }])
    expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onSwipe).not.toHaveBeenCalled()
  })

  it('lets go when a second finger lands or the browser cancels the touch', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    drag(root(), [{ x: 30, y: 300 }, { x: 150, y: 300 }], { release: false })
    act(() => void touch(root(), 'touchstart', [{ x: 150, y: 300 }, { x: 200, y: 400 }]))
    expect(state().dragging).toBe(false)
    act(() => void touch(root(), 'touchend', []))
    drag(root(), [{ x: 30, y: 300 }, { x: 150, y: 300 }], { release: false })
    act(() => void touch(root(), 'touchcancel', []))
    expect(state().dragging).toBe(false)
    act(() => void touch(root(), 'touchend', []))
    expect(onSwipe).not.toHaveBeenCalled()
  })
})

describe('useEdgeSwipe at a notched edge', () => {
  it('counts a touch in the root\'s left padding (the safe-area inset) as at the edge', () => {
    const onSwipe = vi.fn()
    render(<Shell onSwipe={onSwipe} />)
    root().style.paddingLeft = '47px'
    drag(root(), [{ x: 40 + 30, y: 300 }, { x: 40 + COMMIT_PX + 20, y: 300 }], { from: { x: 47 + EDGE_PX, y: 300 } })
    drag(root(), [{ x: 40 + 30, y: 300 }, { x: 40 + COMMIT_PX + 20, y: 300 }], { from: { x: 47 + EDGE_PX + 1, y: 300 } })
    expect(onSwipe).toHaveBeenCalledTimes(1)
  })
})
