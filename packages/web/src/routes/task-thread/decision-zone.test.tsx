import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePendingAskFold } from './decision-zone'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function stubPhone(phone: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: !phone, addEventListener: () => {}, removeEventListener: () => {} }))
}

/** A viewport the test resizes: listeners hear the change like a real media query's. */
function resizableViewport(phone: boolean) {
  const query = { matches: !phone, listeners: new Set<() => void>(),
    addEventListener: (_: string, listener: () => void) => { query.listeners.add(listener) },
    removeEventListener: (_: string, listener: () => void) => { query.listeners.delete(listener) } }
  vi.stubGlobal('matchMedia', () => query)
  return (next: boolean) => act(() => { query.matches = !next; for (const listener of query.listeners) listener() })
}

describe('usePendingAskFold (hearsay-tools/squawk#4584)', () => {
  it('starts each question folded on a phone, and keeps a tapped open for that question', () => {
    stubPhone(true)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold('run-1', ask), { initialProps: { ask: { id: 'first-1' } as { id: string } | undefined } })
    expect(result.current).toMatchObject({ phone: true, folded: true })
    act(() => result.current.setFolded(false))
    expect(result.current.folded).toBe(false)
    rerender({ ask: { id: 'first-1' } })
    expect(result.current.folded).toBe(false)
    rerender({ ask: { id: 'second-1' } })
    expect(result.current.folded).toBe(true)
    rerender({ ask: undefined })
    expect(result.current.folded).toBe(false)
  })

  it('keeps the fold of a question that comes back after a history reload', () => {
    stubPhone(true)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold('run-1', ask), { initialProps: { ask: undefined as { id: string } | undefined } })
    expect(result.current.folded).toBe(false)
    rerender({ ask: { id: 'only-2' } })
    expect(result.current.folded).toBe(true)
    act(() => result.current.open())
    rerender({ ask: undefined })
    rerender({ ask: { id: 'only-2' } })
    expect(result.current.folded).toBe(false)
  })

  it('keeps the fold when Session remounts while history reloads', () => {
    stubPhone(true)
    const first = renderHook(() => usePendingAskFold('run-1', { id: 'remount' }))
    expect(first.result.current.folded).toBe(true)
    act(() => first.result.current.open())
    first.unmount()
    expect(renderHook(() => usePendingAskFold('run-1', { id: 'remount' })).result.current.folded).toBe(false)
  })

  it('keeps two runs apart when their question ids match', () => {
    stubPhone(true)
    const first = renderHook(() => usePendingAskFold('run-a', { id: 'codex-1' }))
    act(() => first.result.current.open())
    expect(first.result.current.folded).toBe(false)
    const other = renderHook(() => usePendingAskFold('run-b', { id: 'codex-1' }))
    expect(other.result.current.folded).toBe(true)
    act(() => other.result.current.setFolded(false))
    act(() => first.result.current.setFolded(true))
    expect(renderHook(() => usePendingAskFold('run-b', { id: 'codex-1' })).result.current.folded).toBe(false)
  })

  it('decides the fold when a question arrives: a resize does not change it', () => {
    const resize = resizableViewport(true)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold('run-1', ask), { initialProps: { ask: { id: 'first-3' } } })
    expect(result.current.folded).toBe(true)
    resize(false)
    expect(result.current).toMatchObject({ phone: false, folded: true })
    act(() => result.current.open())
    resize(true)
    expect(result.current).toMatchObject({ phone: true, folded: false })
    resize(false)
    rerender({ ask: { id: 'second-3' } })
    expect(result.current.folded).toBe(false)
    resize(true)
    expect(result.current.folded).toBe(false)
    rerender({ ask: { id: 'third-3' } })
    expect(result.current.folded).toBe(true)
  })

  it('open() opens a folded question at once', () => {
    stubPhone(true)
    const { result } = renderHook(() => usePendingAskFold('run-1', { id: 'only-4' }))
    act(() => result.current.setFolded(true))
    act(() => result.current.open())
    expect(result.current.folded).toBe(false)
  })

  it('folds on desktop too, and opens on open() or when a new question arrives', () => {
    stubPhone(false)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold('run-1', ask), { initialProps: { ask: { id: 'first-5' } as { id: string } | undefined } })
    expect(result.current).toMatchObject({ phone: false, folded: false })
    act(() => result.current.setFolded(true))
    expect(result.current).toMatchObject({ phone: false, folded: true })
    act(() => result.current.open())
    expect(result.current.folded).toBe(false)
    act(() => result.current.setFolded(true))
    rerender({ ask: { id: 'second-5' } })
    expect(result.current.folded).toBe(false)
  })
})
