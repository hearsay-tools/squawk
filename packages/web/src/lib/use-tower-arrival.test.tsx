import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { TowerDecision } from '@/lib/station-model'
import { GLOW_MS, NOTE_MS, useTowerArrival } from '@/lib/use-tower-arrival'

beforeEach(() => { vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 12) }) })
afterEach(() => { cleanup(); vi.useRealTimers() })

const ask = (key: string): TowerDecision => ({ key, task: key, title: key, kind: 'Question', since: '2026-12-25T12:00:00.000Z', askedAt: '2026-12-25T12:00:00.000Z' })
type Watch = Parameters<typeof useTowerArrival>[0]
const watching = (keys: string[] | undefined, over: Partial<Watch> = {}): Watch => ({ scope: 'x', decisions: keys?.map(ask), onTower: false, ...over })

function watch(initial: Watch) {
  const hook = renderHook(useTowerArrival, { initialProps: initial })
  return {
    see: hook.rerender,
    pass: (ms: number) => { act(() => { vi.advanceTimersByTime(ms) }) },
    now: () => ({ note: hook.result.current.note?.key ?? null, glowing: hook.result.current.glowing }),
  }
}
const QUIET = { note: null, glowing: false }

describe('useTowerArrival', () => {
  it('announces an arrival for 6 s and glows for 2 s', () => {
    const tower = watch(watching(['a']))
    expect(tower.now()).toEqual(QUIET)
    tower.see(watching(['a', 'b']))
    expect(tower.now()).toEqual({ note: 'b', glowing: true })
    tower.pass(GLOW_MS)
    expect(tower.now()).toEqual({ note: 'b', glowing: false })
    tower.pass(NOTE_MS - GLOW_MS - 1)
    expect(tower.now().note).toBe('b')
    tower.pass(1)
    expect(tower.now()).toEqual(QUIET)
  })

  it('replaces the note on a second arrival, starts its 6 s again and lets the glow end on time', () => {
    const tower = watch(watching([]))
    tower.see(watching(['a']))
    tower.pass(GLOW_MS - 1)
    tower.see(watching(['a', 'b']))
    expect(tower.now()).toEqual({ note: 'b', glowing: true })
    tower.pass(1)
    expect(tower.now().glowing).toBe(false)
    tower.pass(NOTE_MS - 2)
    expect(tower.now().note).toBe('b')
    tower.pass(1)
    expect(tower.now().note).toBeNull()
  })

  it('glows again for an arrival after the glow ended', () => {
    const tower = watch(watching([]))
    tower.see(watching(['a']))
    tower.pass(GLOW_MS)
    tower.see(watching(['a', 'b']))
    expect(tower.now()).toEqual({ note: 'b', glowing: true })
  })

  it('stays quiet on the first load, on Tower, after a scope change and on a fall', () => {
    const tower = watch(watching(undefined))
    tower.see(watching(['a']))
    expect(tower.now()).toEqual(QUIET)
    tower.see(watching(['a', 'b'], { onTower: true }))
    expect(tower.now()).toEqual(QUIET)
    tower.see(watching(['a', 'b']))
    expect(tower.now()).toEqual(QUIET)
    tower.see(watching(['a', 'b', 'c'], { scope: null }))
    expect(tower.now()).toEqual(QUIET)
    tower.see(watching(['a'], { scope: null }))
    expect(tower.now()).toEqual(QUIET)
  })

  it('does not count the first load of another scope as an arrival when it comes late', () => {
    const tower = watch(watching(['a']))
    tower.see(watching(undefined, { scope: 'y' }))
    tower.see(watching(['b', 'c'], { scope: 'y' }))
    expect(tower.now()).toEqual(QUIET)
  })

  it('still sees an arrival when the counts of one scope load again', () => {
    const tower = watch(watching(['a']))
    tower.see(watching(undefined))
    tower.see(watching(['a', 'b']))
    expect(tower.now().note).toBe('b')
  })

  it.each([
    ['the user opens Tower', watching(['a'], { onTower: true })],
    ['the user changes the project', watching(['a'], { scope: 'y' })],
  ])('ends the note and the glow when %s', (_, next) => {
    const tower = watch(watching([]))
    tower.see(watching(['a']))
    tower.see(next)
    expect(tower.now()).toEqual(QUIET)
  })

  it('ends the note when its decision is answered, and keeps it when another one is', () => {
    const tower = watch(watching(['a']))
    tower.see(watching(['a', 'b']))
    tower.see(watching(['b']))
    expect(tower.now().note).toBe('b')
    tower.see(watching([]))
    expect(tower.now().note).toBeNull()
  })
})
