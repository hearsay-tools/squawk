// @vitest-environment jsdom -- uses Testing Library renderHook
import { cleanup, renderHook, fireEvent, act } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useSelection } from './use-selection'

afterEach(cleanup)

const rows: { key: string; failed?: boolean }[] = ['a', 'b', 'c'].map(key => ({ key }))

it('keeps the active row on updates, advances locally and wraps after the last row', () => {
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: rows })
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
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: rows })
  expect(result.current.open?.key).toBe('a')
  rerender(rows.slice(1))
  expect(result.current.stale?.key).toBe('a')
  expect(result.current.open).toBeUndefined()
  act(() => result.current.select('b'))
  expect(result.current.stale).toBeUndefined()
  expect(result.current.open?.key).toBe('b')
})

it('advances even when a live update beats the submit callback', () => {
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: rows })
  act(() => result.current.select('b'))
  rerender([rows[0]!, rows[2]!])
  act(() => result.current.resolve('b'))
  expect(result.current.open?.key).toBe('c')
})

it('prevents a second submit when detail expires before the list refreshes', () => {
  const { result } = renderHook(() => useSelection(rows))
  act(() => result.current.expire(rows[0]!))
  expect(result.current.visible.map(item => item.key)).toEqual(['b', 'c'])
  expect(result.current.stale?.key).toBe('a')
  act(() => result.current.select(''))
  expect(result.current.open).toBeUndefined()
  expect(result.current.stale).toBeUndefined()
})

it('advances without hiding a recurring permission key when the list skips the gap', () => {
  const { result } = renderHook(() => useSelection(rows))
  act(() => result.current.resolve('a', true))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.visible).toEqual(rows)
})

it('opens the first arrival after an empty read but respects collapse', () => {
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: rows.slice(0, 0) })
  rerender(rows.slice(0, 1))
  expect(result.current.open?.key).toBe('a')
  act(() => result.current.select(''))
  rerender(rows)
  expect(result.current.open).toBeUndefined()
})

it('keeps a newer selection or collapse when an earlier submission finishes', () => {
  const { result } = renderHook(() => useSelection(rows))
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
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: rows })
  const submit = result.current.resolve
  rerender([rows[0]!, rows[2]!])
  act(() => submit('a'))
  expect(result.current.open?.key).toBe('c')
  expect(result.current.stale).toBeUndefined()
})

it('does not replace the current decision with an earlier expiry notice', () => {
  const { result } = renderHook(() => useSelection(rows))
  const previous = result.current
  act(() => result.current.select('b'))
  act(() => previous.expire(rows[0]!))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.stale).toBeUndefined()
})


it('never selects failures on arrival, on a key press or after the final answer', () => {
  const failed = { key: 'failed', failed: true }
  const { result, rerender } = renderHook(items => useSelection(items), { initialProps: [failed] as typeof rows })
  expect(result.current.open).toBeUndefined()
  rerender([failed, ...rows])
  expect(result.current.open?.key).toBe('a')
  expect(result.current.focus).toBeFalsy()
  const pending = result.current
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(result.current.open?.key).toBe('b')
  expect(result.current.focus).toBe(true)
  act(() => pending.resolve('a'))
  expect(result.current.open?.key).toBe('b')
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(result.current.open?.key).toBe('b')
  act(() => result.current.resolve('b'))
  act(() => result.current.resolve('c'))
  expect(result.current.open).toBeUndefined()
  expect(result.current.visible).toEqual([failed])
})

it('keeps a stale notice still on J and K', () => {
  const { result } = renderHook(() => useSelection(rows))
  act(() => result.current.expire(rows[0]!))
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(result.current.stale?.key).toBe('a')
  expect(result.current.open).toBeUndefined()
})
