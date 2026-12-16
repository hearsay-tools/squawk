import { renderHook, act } from '@testing-library/react'
import { expect, it } from 'vitest'
import { useSelection } from './use-selection'

const rows = ['a', 'b', 'c'].map(key => ({ key }))

it('keeps the active row on updates, advances locally and wraps after the last row', () => {
  const { result, rerender } = renderHook(items => useSelection(items, true), { initialProps: rows })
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

it('starts collapsed on phones and keeps a stale selection until the user moves on', () => {
  const { result, rerender } = renderHook(items => useSelection(items, false), { initialProps: rows })
  expect(result.current.open).toBeUndefined()
  act(() => result.current.select('a'))
  rerender(rows.slice(1))
  expect(result.current.stale?.key).toBe('a')
  expect(result.current.open).toBeUndefined()
  act(() => result.current.select('b'))
  expect(result.current.stale).toBeUndefined()
  expect(result.current.open?.key).toBe('b')
})

it('advances even when a live update beats the submit callback', () => {
  const { result, rerender } = renderHook(items => useSelection(items, true), { initialProps: rows })
  act(() => result.current.select('b'))
  rerender([rows[0]!, rows[2]!])
  act(() => result.current.resolve('b'))
  expect(result.current.open?.key).toBe('c')
})

it('prevents a second submit when detail expires before the list refreshes', () => {
  const { result } = renderHook(() => useSelection(rows, true))
  act(() => result.current.expire(rows[0]!))
  expect(result.current.visible.map(item => item.key)).toEqual(['b', 'c'])
  expect(result.current.stale?.key).toBe('a')
  act(() => result.current.select(''))
  expect(result.current.open).toBeUndefined()
  expect(result.current.stale).toBeUndefined()
})

it('advances without hiding a recurring permission key when the list skips the gap', () => {
  const { result } = renderHook(() => useSelection(rows, true))
  act(() => result.current.resolve('a', true))
  expect(result.current.open?.key).toBe('b')
  expect(result.current.visible).toEqual(rows)
})

it('opens the first desktop arrival after an empty read but respects collapse', () => {
  const { result, rerender } = renderHook(items => useSelection(items, true), { initialProps: rows.slice(0, 0) })
  rerender(rows.slice(0, 1))
  expect(result.current.open?.key).toBe('a')
  act(() => result.current.select(''))
  rerender(rows)
  expect(result.current.open).toBeUndefined()
})
