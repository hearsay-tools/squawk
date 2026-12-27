import { useState } from 'react'
import { useBareKeys } from '@/lib/bare-keys'

type Item = { key: string; failed?: boolean }
type Cursor<T> = { selected?: T | undefined; expired?: T; advance?: string; focus?: boolean }

function successor<T extends Item>(visible: T[], order: string[], key: string) {
  const remaining = visible.filter(item => item.key !== key)
  const index = order.indexOf(key)
  return remaining.find(item => order.indexOf(item.key) > index) ?? remaining[0]
}

/** Shared cursor state for Tower and Hangar. It keeps the last visible order while a write or
 * live update removes the selected item, and ignores late settles from an older selection. */
export function useSelectionCursorState<T extends Item>(
  items: readonly T[],
  selectable: (item: T) => boolean = () => true,
  scope: 'tower' | 'hangar',
) {
  const eligible = items.filter(selectable)
  const [cursor, setCursor] = useState<Cursor<T>>(() => ({ selected: eligible[0] }))
  const [detailStale, setDetailStale] = useState(false)
  const [removed, setRemoved] = useState<string[]>([])
  const [order, setOrder] = useState(() => eligible.map(item => item.key))
  const visible = items.filter(item => !removed.includes(item.key))
  const decisions = visible.filter(selectable)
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
  }, scope)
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

/** Tower selection: failed rows without an open card are not decisions. */
export function useSelection<T extends Item>(items: T[]) {
  return useSelectionCursorState(items, item => !item.failed, 'tower')
}
