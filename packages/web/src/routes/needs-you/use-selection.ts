import { useState } from 'react'

type Item = { key: string }
type Cursor<T> = { selected?: T | undefined; expired?: T; advance?: string }

function successor<T extends Item>(visible: T[], order: string[], key: string) {
  const remaining = visible.filter(item => item.key !== key)
  const index = order.indexOf(key)
  return remaining.find(item => order.indexOf(item.key) > index) ?? remaining[0]
}

/** Keep the last visible order: a live removal can arrive before the submit response. */
export function useSelection<T extends Item>(items: T[], desktop: boolean) {
  const [cursor, setCursor] = useState<Cursor<T>>(() => ({ selected: desktop ? items[0] : undefined }))
  const [removed, setRemoved] = useState<string[]>([])
  const visible = items.filter(item => !removed.includes(item.key))
  const [order, setOrder] = useState(() => visible.map(item => item.key))
  const open = visible.find(item => item.key === cursor.selected?.key)
  const stale = cursor.expired ?? (open ? undefined : cursor.selected)
  if (removed.some(key => !items.some(item => item.key === key))) {
    setRemoved(removed.filter(key => items.some(item => item.key === key)))
  }
  // Choose from this render's queue, not the snapshot held by an async handler.
  if (cursor.advance !== undefined) {
    setCursor({ selected: successor(visible, order, cursor.advance) })
  } else if (!stale && (order.length !== visible.length || visible.some((item, i) => order[i] !== item.key))) {
    if (desktop && !order.length && visible.length) setCursor({ selected: visible[0] })
    setOrder(visible.map(item => item.key))
  }
  function select(key: string) {
    setCursor({ selected: visible.find(item => item.key === key) })
  }
  // Each selection, including a collapse, owns a new cursor. A late response
  // can still remove its row, but must not move a newer selection.
  function settle(key: string, recurring: boolean, next: Cursor<T>) {
    if (!recurring) setRemoved(previous => [...previous, key])
    setCursor(current => current === cursor ? next : current)
  }
  return {
    open, stale, select, visible,
    resolve: (key: string, recurring = false) => settle(key, recurring, { advance: key }),
    expire: (item: T, recurring = false) => settle(item.key, recurring, { expired: item }),
  }
}
