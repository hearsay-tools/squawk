// @vitest-environment jsdom -- uses Testing Library renderHook
import { cleanup, renderHook, fireEvent, act } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useSelection } from './use-selection'

afterEach(cleanup)

const rows: { key: string }[] = ['a', 'b', 'c'].map(key => ({ key }))

it('keeps the active row on updates, advances locally and wraps after the last row', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'tower'), { initialProps: rows })
  expect(result.current.open?.key).toBe('a')
  act(() => result.current.resolve('a'))
  expect(result.current.open?.key).toBe('b')
  rerender(rows.slice(1))
  act(() => result.current.resolve('c'))
  expect(result.current.open?.key).toBe('b')
  rerender(rows.slice(1, 2))
  act(() => result.current.resolve('b'))
  expect(result.current.open).toBeUndefined()
})

it('opens the first row at every width and keeps a stale selection until the user moves on', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'tower'), { initialProps: rows })
  expect(result.current.open?.key).toBe('a')
  rerender(rows.slice(1))
  expect(result.current.stale?.key).toBe('a')
  expect(result.current.open).toBeUndefined()
  act(() => result.current.select('b'))
  expect(result.current.stale).toBeUndefined()
  expect(result.current.open?.key).toBe('b')
})

it('advances even when a live update beats the submit callback', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'tower'), { initialProps: rows })
  act(() => result.current.select('b'))
  rerender([rows[0]!, rows[2]!])
  act(() => result.current.resolve('b'))
  expect(result.current.open?.key).toBe('c')
})

it('prevents a second submit when detail expires before the list refreshes', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  act(() => result.current.expire(rows[0]!))
  expect(result.current.visible.map(item => item.key)).toEqual(['b', 'c'])
  expect(result.current.stale?.key).toBe('a')
  act(() => result.current.select(''))
  expect(result.current.open).toBeUndefined()
  expect(result.current.stale).toBeUndefined()
})

it('advances without hiding a recurring permission key when the list skips the gap', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  act(() => result.current.resolve('a', true))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.visible).toEqual(rows)
})

it('opens the first arrival after an empty read but respects collapse', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'tower'), { initialProps: rows.slice(0, 0) })
  rerender(rows.slice(0, 1))
  expect(result.current.open?.key).toBe('a')
  act(() => result.current.select(''))
  rerender(rows)
  expect(result.current.open).toBeUndefined()
})

it('keeps a newer selection or collapse when an earlier submission finishes', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  const first = result.current
  act(() => result.current.select('c'))
  act(() => first.resolve('a'))
  expect(result.current.visible.map(item => item.key)).toEqual(['b', 'c'])
  expect(result.current.open?.key).toBe('c')
  const second = result.current
  act(() => result.current.select(''))
  act(() => second.resolve('b'))
  expect(result.current.open).toBeUndefined()
})

it('advances a delayed completion using the current queue, not a removed successor', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'tower'), { initialProps: rows })
  const submit = result.current.resolve
  rerender([rows[0]!, rows[2]!])
  act(() => submit('a'))
  expect(result.current.open?.key).toBe('c')
  expect(result.current.stale).toBeUndefined()
})

it('does not replace the current decision with an earlier expiry notice', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  const previous = result.current
  act(() => result.current.select('b'))
  act(() => previous.expire(rows[0]!))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.stale).toBeUndefined()
})

it('moves with J and K and keeps that move when an earlier write finishes', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  expect(result.current.focus).toBeUndefined()
  const pending = result.current
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(result.current.open?.key).toBe('b')
  expect(result.current.focus).toBe('move')
  act(() => pending.resolve('a'))
  expect(result.current.open?.key).toBe('b')
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(result.current.open?.key).toBe('b')
})

it('gives the place of a hidden item to the first one in view, without the focus', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'hangar', rows), { initialProps: rows })
  act(() => result.current.select('b'))
  rerender([rows[2]!])
  expect(result.current.open?.key).toBe('c')
  expect(result.current.stale).toBeUndefined()
  expect(result.current.focus).toBeUndefined()
  rerender([])
  expect(result.current.open).toBeUndefined()
  expect(result.current.stale).toBeUndefined()
  rerender(rows)
  expect(result.current.open?.key).toBe('a')
  expect(result.current.focus).toBeUndefined()
})

it('keeps a settled item in its place without a second action until the list drops it', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'hangar'), { initialProps: rows })
  act(() => result.current.resolve('a'))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.at).toBe(1)
  expect(result.current.isSettled('a')).toBe(true)
  fireEvent.keyDown(document.body, { key: 'k' })
  act(() => result.current.select('a'))
  expect(result.current.open).toBeUndefined()
  act(() => result.current.restore('a'))
  act(() => result.current.select('a'))
  expect(result.current.open?.key).toBe('a')
  rerender(rows.slice(1))
  expect(result.current.stale?.key).toBe('a')
})

it('keeps the place of a stale item while others arrive above it', () => {
  const { result, rerender } = renderHook(items => useSelection(items, 'hangar'), { initialProps: rows })
  act(() => result.current.select('b'))
  rerender([{ key: 'new' }, rows[0]!, rows[2]!])
  expect(result.current.stale?.key).toBe('b')
  expect(result.current.at).toBe(2)
})

it('keeps a stale notice still on J and K', () => {
  const { result } = renderHook(() => useSelection(rows, 'tower'))
  act(() => result.current.expire(rows[0]!))
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(result.current.stale?.key).toBe('a')
  expect(result.current.open).toBeUndefined()
})

it('follows the first item while parts of the list load, until the user acts', () => {
  const [late, later, arrival] = ['late', 'later', 'arrival'].map(key => ({ key }))
  const load = () => renderHook(({ items, loaded }) => useSelection(items, 'tower', items, loaded), { initialProps: { items: rows, loaded: false } })
  const { result, rerender } = load()
  expect(result.current.open).toBe(rows[0])
  rerender({ items: [late!, ...rows], loaded: false })
  expect([result.current.open, result.current.focus]).toEqual([late, undefined])
  rerender({ items: [later!, late!, ...rows], loaded: true })
  expect(result.current.open).toBe(later)
  // An arrival after the load keeps the open one.
  rerender({ items: [arrival!, later!, late!, ...rows], loaded: true })
  expect(result.current.open).toBe(later)

  for (const act_ of ['select', 'hold'] as const) {
    const view = load()
    act(() => act_ === 'select' ? view.result.current.select(rows[1]!.key) : view.result.current.hold())
    const chosen = view.result.current.open
    view.rerender({ items: [late!, ...rows], loaded: true })
    expect(view.result.current.open).toBe(chosen)
  }
})
