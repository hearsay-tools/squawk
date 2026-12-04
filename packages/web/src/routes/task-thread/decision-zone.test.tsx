import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePendingAskFold } from './decision-zone'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function stubPhone(phone: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: !phone, addEventListener: () => {}, removeEventListener: () => {} }))
}

describe('usePendingAskFold (hearsay-tools/squawk#4584)', () => {
  it('folds one question on a phone, and a new question arrives open', () => {
    stubPhone(true)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold(ask), { initialProps: { ask: { id: 'first' } as { id: string } | undefined } })
    expect(result.current).toMatchObject({ phone: true, folded: false })
    act(() => result.current.setFolded(true))
    expect(result.current.folded).toBe(true)
    rerender({ ask: { id: 'second' } })
    expect(result.current.folded).toBe(false)
    rerender({ ask: undefined })
    expect(result.current.folded).toBe(false)
  })

  it('open() opens a folded question at once', () => {
    stubPhone(true)
    const { result } = renderHook(() => usePendingAskFold({ id: 'only' }))
    act(() => result.current.setFolded(true))
    act(() => result.current.open())
    expect(result.current.folded).toBe(false)
  })

  it('folds on desktop too, and opens on open() or when a new question arrives', () => {
    stubPhone(false)
    const { result, rerender } = renderHook(({ ask }) => usePendingAskFold(ask), { initialProps: { ask: { id: 'first' } as { id: string } | undefined } })
    expect(result.current).toMatchObject({ phone: false, folded: false })
    act(() => result.current.setFolded(true))
    expect(result.current).toMatchObject({ phone: false, folded: true })
    act(() => result.current.open())
    expect(result.current.folded).toBe(false)
    act(() => result.current.setFolded(true))
    rerender({ ask: { id: 'second' } })
    expect(result.current.folded).toBe(false)
  })
})
