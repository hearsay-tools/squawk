import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAgeNow, useNow } from '@/lib/use-now'

const isCockpitE2e = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/e2e-mode', () => ({ isCockpitE2e: () => isCockpitE2e() }))

function Probe({ intervalMs }: { intervalMs: number }) {
  return <output>{useNow(intervalMs)}</output>
}

function AgeProbe({ since }: { since: string | undefined }) {
  return <output>{useAgeNow(since)}</output>
}

const shown = () => Number(screen.getByRole('status').textContent)

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  isCockpitE2e.mockReturnValue(false)
  cleanup()
  vi.useRealTimers()
})

describe('useNow', () => {
  it('starts at the current time and re-renders each tick', () => {
    vi.setSystemTime(1_000_000)
    render(<Probe intervalMs={30_000} />)
    expect(shown()).toBe(1_000_000)

    act(() => vi.advanceTimersByTime(30_000))
    expect(shown()).toBe(1_030_000)

    // Between ticks nothing moves — the hook is a slow clock, not a per-render Date.now().
    act(() => vi.advanceTimersByTime(15_000))
    expect(shown()).toBe(1_030_000)
  })

  it('does not start an interval in e2e mode', () => {
    isCockpitE2e.mockReturnValue(true)
    vi.setSystemTime(1_000_000)
    render(<Probe intervalMs={30_000} />)
    expect(shown()).toBe(1_000_000)
    act(() => vi.advanceTimersByTime(60_000))
    expect(shown()).toBe(1_000_000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops ticking after unmount', () => {
    render(<Probe intervalMs={30_000} />)
    cleanup()
    // An orphaned interval would warn about setState on an unmounted component and leak.
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('useAgeNow', () => {
  const at = (ms: number) => new Date(ms).toISOString()

  it('ticks on each second of the age in the first minute, then on each minute', () => {
    vi.setSystemTime(1_056_400)
    render(<AgeProbe since={at(1_000_000)} />)
    expect(shown()).toBe(1_056_400)
    act(() => vi.advanceTimersByTime(600))
    expect(shown()).toBe(1_057_000)
    act(() => vi.advanceTimersByTime(3_000))
    expect(shown()).toBe(1_060_000)
    act(() => vi.advanceTimersByTime(59_999))
    expect(shown()).toBe(1_060_000)
    act(() => vi.advanceTimersByTime(1))
    expect(shown()).toBe(1_120_000)
  })

  it('reads the time again and moves its ticks when the start changes', () => {
    vi.setSystemTime(1_120_000)
    const view = render(<AgeProbe since={at(1_000_000)} />)
    act(() => vi.advanceTimersByTime(40_000))
    expect(shown()).toBe(1_120_000)
    view.rerender(<AgeProbe since={at(1_150_500)} />)
    expect(shown()).toBe(1_160_000)
    act(() => vi.advanceTimersByTime(500))
    expect(shown()).toBe(1_160_500)
  })

  it('shows a change at once when it passed between the render and the effect', () => {
    vi.setSystemTime(1_059_900)
    const SlowSibling = () => { vi.setSystemTime(1_060_100); return null }
    render(<><AgeProbe since={at(1_000_000)} /><SlowSibling /></>)
    expect(shown()).toBe(1_059_900)
    act(() => vi.advanceTimersByTime(0))
    expect(shown()).toBe(1_060_100)
  })

  it.each([undefined, 'unknown'])('starts no timer for the start %s', (since) => {
    render(<AgeProbe since={since} />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the first sample in e2e mode when the start changes', () => {
    isCockpitE2e.mockReturnValue(true)
    vi.setSystemTime(1_000_000)
    const view = render(<AgeProbe since={at(900_000)} />)
    vi.setSystemTime(1_020_000)
    view.rerender(<AgeProbe since={at(950_000)} />)
    expect(shown()).toBe(1_000_000)
  })

  it('starts no timer in e2e mode, and leaves none after unmount', () => {
    isCockpitE2e.mockReturnValue(true)
    const pinned = render(<AgeProbe since={at(0)} />)
    expect(vi.getTimerCount()).toBe(0)
    pinned.unmount()
    isCockpitE2e.mockReturnValue(false)
    const live = render(<AgeProbe since={at(0)} />)
    expect(vi.getTimerCount()).toBe(1)
    live.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})
