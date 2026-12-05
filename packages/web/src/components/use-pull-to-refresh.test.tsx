import { act, cleanup, render, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { touch, touchDrag } from '@/test/touch.testkit'
import { HOLD_PX, MAX_PX, MIN_REFRESH_MS, TRIGGER_PX, pullDistance, usePullToRefresh } from './use-pull-to-refresh'

function Main({ enabled = true, onRefresh }: { enabled?: boolean; onRefresh: () => Promise<unknown> }) {
  const scrollerRef = React.useRef<HTMLElement>(null)
  const pull = usePullToRefresh({ scrollerRef, enabled, onRefresh })
  return (
    <main ref={scrollerRef} data-testid="main" data-distance={pull.distance} data-phase={pull.phase} data-armed={String(pull.armed)}>
      <a href="#x" data-testid="link">link</a>
      <textarea data-testid="field" />
      <div data-testid="nested" style={{ overflowY: 'auto' }}><span data-testid="in-nested">deep</span></div>
      <div data-testid="wide" style={{ overflowX: 'scroll' }}><span data-testid="in-wide">wide</span></div>
    </main>
  )
}

const main = () => screen.getByTestId('main')
const state = () => ({ distance: Number(main().dataset.distance), phase: main().dataset.phase, armed: main().dataset.armed === 'true' })

let clock = 1_000_000
const advance = (ms: number) => {
  clock += ms
  vi.setSystemTime(clock)
}
function pull(target: Element, moves: Array<{ x: number; y: number }>, release = true): Event[] {
  let events: Event[] = []
  act(() => { events = touchDrag(target, { x: 100, y: 100 }, moves, { release, advance }) })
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

describe('pullDistance', () => {
  it('follows the finger 1:1 up to the trigger, then with resistance, capped', () => {
    expect(pullDistance(-20)).toBe(0)
    expect(pullDistance(40)).toBe(40)
    expect(pullDistance(TRIGGER_PX)).toBe(TRIGGER_PX)
    expect(pullDistance(TRIGGER_PX + 50)).toBeGreaterThan(TRIGGER_PX)
    expect(pullDistance(TRIGGER_PX + 50)).toBeLessThan(TRIGGER_PX + 50)
    expect(pullDistance(10_000)).toBe(MAX_PX)
  })
})

describe('usePullToRefresh', () => {
  it('claims the pan from the first downward move and refreshes when released past the trigger', async () => {
    let finish!: () => void
    const onRefresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve }))
    render(<Main onRefresh={onRefresh} />)
    const moves = pull(main(), [{ x: 100, y: 104 }, { x: 101, y: 140 }, { x: 101, y: 100 + TRIGGER_PX + 4 }], false)
    expect(moves.every((event) => event.defaultPrevented)).toBe(true)
    expect(state()).toEqual({ distance: pullDistance(TRIGGER_PX + 4), phase: 'pulling', armed: true })
    act(() => void touch(main(), 'touchend', []))
    expect(state()).toEqual({ distance: HOLD_PX, phase: 'refreshing', armed: true })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(onRefresh).toHaveBeenCalledTimes(1)
    // A new pull while one runs is not a second refresh.
    pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 200 }])
    expect(onRefresh).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(MIN_REFRESH_MS) })
    expect(state().phase).toBe('refreshing')
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(0) })
    expect(state()).toEqual({ distance: 0, phase: 'idle', armed: false })
  })

  it('holds the indicator for MIN_REFRESH_MS when the refresh is instant, and survives a failed one', async () => {
    const onRefresh = vi.fn(() => Promise.reject(new Error('offline')))
    render(<Main onRefresh={onRefresh} />)
    pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 250 }])
    await act(async () => { await vi.advanceTimersByTimeAsync(MIN_REFRESH_MS - 1) })
    expect(state().phase).toBe('refreshing')
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(state().phase).toBe('idle')
  })

  it('snaps back without a refresh when released short of the trigger', () => {
    const onRefresh = vi.fn(async () => {})
    render(<Main onRefresh={onRefresh} />)
    pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 100 + TRIGGER_PX - 4 }], false)
    expect(state()).toEqual({ distance: TRIGGER_PX - 4, phase: 'pulling', armed: false })
    act(() => void touch(main(), 'touchend', []))
    expect(state()).toEqual({ distance: 0, phase: 'idle', armed: false })
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('leaves a scroll alone: the scroller below its top, an upward move, a sideways move', () => {
    const onRefresh = vi.fn(async () => {})
    render(<Main onRefresh={onRefresh} />)
    main().scrollTop = 30
    const scrolled = pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 250 }])
    main().scrollTop = 0
    const upward = pull(main(), [{ x: 100, y: 96 }, { x: 100, y: 250 }])
    const sideways = pull(main(), [{ x: 120, y: 104 }, { x: 100, y: 250 }])
    for (const moves of [scrolled, upward, sideways]) expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('lets the finger give the move back to the browser above where it started', () => {
    render(<Main onRefresh={vi.fn(async () => {})} />)
    const moves = pull(main(), [{ x: 100, y: 130 }, { x: 100, y: 90 }], false)
    expect(moves.map((event) => event.defaultPrevented)).toEqual([true, false])
    expect(state()).toEqual({ distance: 0, phase: 'pulling', armed: false })
  })

  it.each(['field', 'in-nested', 'in-wide'])('ignores a pull that starts in %s', (id) => {
    const onRefresh = vi.fn(async () => {})
    render(<Main onRefresh={onRefresh} />)
    screen.getByTestId('nested').scrollTop = 40
    const wide = screen.getByTestId('wide')
    Object.defineProperty(wide, 'scrollWidth', { configurable: true, value: 800 })
    Object.defineProperty(wide, 'clientWidth', { configurable: true, value: 300 })
    const moves = pull(screen.getByTestId(id), [{ x: 100, y: 120 }, { x: 100, y: 250 }])
    expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('drops a pull when a second finger landed outside main: the first lift leaves a finger down', () => {
    const onRefresh = vi.fn(async () => {})
    render(<Main onRefresh={onRefresh} />)
    pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 100 + TRIGGER_PX + 20 }], false)
    expect(state().phase).toBe('pulling')
    // The second finger's start went to the header, so main hears only the first finger's end.
    act(() => void touch(main(), 'touchend', [{ x: 200, y: 20 }]))
    expect(state()).toEqual({ distance: 0, phase: 'idle', armed: false })
    expect(onRefresh).not.toHaveBeenCalled()
  })

  it('swallows the click a pull ends with', () => {
    const onClick = vi.fn()
    render(<Main onRefresh={vi.fn(async () => {})} />)
    main().addEventListener('click', onClick)
    const link = screen.getByTestId('link')
    pull(link, [{ x: 100, y: 120 }, { x: 100, y: 130 }])
    act(() => link.click())
    expect(onClick).not.toHaveBeenCalled()
    act(() => link.click())
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('does nothing while disabled', () => {
    const onRefresh = vi.fn(async () => {})
    render(<Main enabled={false} onRefresh={onRefresh} />)
    const moves = pull(main(), [{ x: 100, y: 120 }, { x: 100, y: 250 }])
    expect(moves.some((event) => event.defaultPrevented)).toBe(false)
    expect(onRefresh).not.toHaveBeenCalled()
  })
})
