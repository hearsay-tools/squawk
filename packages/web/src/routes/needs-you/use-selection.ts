import { useState } from 'react'
import { useBareKeys } from '@/lib/bare-keys'

type Item = { key: string; failed?: boolean }
type Cursor<T> = { selected?: T | undefined; expired?: T; advance?: string; focus?: boolean }

function successor<T extends Item>(visible: T[], order: string[], key: string) {
  const remaining = visible.filter(item => item.key !== key)
  const index = order.indexOf(key)
  return remaining.find(item => order.indexOf(item.key) > index) ?? remaining[0]
}

/** Keep the last visible order: a live removal can arrive before the submit response. */
export function useSelection<T extends Item>(items: T[]) {
  const [cursor, setCursor] = useState<Cursor<T>>(() => ({ selected: items.find(item => !item.failed) }))
  const [detailStale, setDetailStale] = useState(false)
  const [removed, setRemoved] = useState<string[]>([])
  const visible = items.filter(item => !removed.includes(item.key))
  const decisions = visible.filter(item => !item.failed)
  const [order, setOrder] = useState(() => decisions.map(item => item.key))
  const open = visible.find(item => item.key === cursor.selected?.key)
  const stale = cursor.expired ?? (open ? undefined : cursor.selected)
  if (removed.some(key => !items.some(item => item.key === key))) {
    setRemoved(removed.filter(key => items.some(item => item.key === key)))
  }
  // Choose from this render's queue, not the snapshot held by an async handler.
  if (cursor.advance !== undefined) {
    setCursor({ selected: successor(decisions, order, cursor.advance), focus: true })
  } else if (!stale && (order.length !== decisions.length || decisions.some((item, i) => order[i] !== item.key))) {
    if (!order.length && decisions.length && !open) setCursor({ selected: decisions[0] })
    setOrder(decisions.map(item => item.key))
  }
  const position = decisions.findIndex(item => item.key === open?.key)
  const move = (item: T | undefined) => !stale && !detailStale && item ? () => setCursor({ selected: item, focus: true }) : undefined
  useBareKeys({
    'next-item': move(decisions[position + 1]),
    'previous-item': move(decisions[position - 1]),
  }, 'tower')
  function select(key: string) {
    setCursor({ selected: visible.find(item => item.key === key), focus: true })
  }
  // Each selection, including a collapse, owns a new cursor. A late response
  // can still remove its row, but must not move a newer selection.
  function settle(key: string, recurring: boolean, next: Cursor<T>) {
    if (!recurring) setRemoved(previous => [...previous, key])
    setCursor(current => current === cursor ? next : current)
  }
  return {
    open, stale, setDetailStale, select, visible, decisions, position, focus: cursor.focus,
    resolve: (key: string, recurring = false) => settle(key, recurring, { advance: key }),
    expire: (item: T, recurring = false) => settle(item.key, recurring, { expired: item }),
  }
}

/** Shared cursor for result lists that keep one open frame while the backing query changes. */
export function useSelectionCursor<T extends { key: string }>(items: readonly T[], scope: 'hangar') {
  const [selectedKey, setSelectedKey] = useState<string | undefined>(() => items[0]?.key)
  const [focus, setFocus] = useState(false)
  const current = items.find(item => item.key === selectedKey)
  const position = current ? items.indexOf(current) : -1
  const select = (key: string) => {
    if (!items.some(item => item.key === key)) return
    setSelectedKey(key)
    setFocus(true)
  }
  const move = (offset: number) => {
    if (position < 0) return
    const item = items[position + offset]
    if (item) select(item.key)
  }
  useBareKeys({ 'next-item': () => move(1), 'previous-item': () => move(-1) }, scope)
  return { open: current, position, focus, select, move }
}
