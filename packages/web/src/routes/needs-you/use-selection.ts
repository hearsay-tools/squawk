import { useState } from 'react'
import { useBareKeys } from '@/lib/bare-keys'

type Item = { key: string }
/** `move`: the user chose this item. `advance`: it follows an item that was settled. */
type Focus = 'move' | 'advance'
type Cursor<T> = { selected?: T | undefined; expired?: T; advance?: string; focus?: Focus }

/** Nobody chose, settled or lost the open item yet. */
const isUntouched = <T,>({ focus, advance, expired }: Cursor<T>) => focus === undefined && advance === undefined && !expired

function successor<T extends Item>(visible: readonly T[], order: string[], key: string) {
  const remaining = visible.filter(item => item.key !== key)
  const index = order.indexOf(key)
  return remaining.find(item => order.indexOf(item.key) > index) ?? remaining[0]
}

/** Keeps the first item open while the list loads and the user did not act. Returns what ends that. */
function useFirstWhileLoading<T extends Item>(loaded: boolean, cursor: Cursor<T>, first: T | undefined, setCursor: (next: Cursor<T>) => void) {
  const [following, setFollowing] = useState(!loaded)
  if (following) {
    const untouched = isUntouched(cursor)
    if (loaded || !untouched) setFollowing(false)
    if (untouched && cursor.selected?.key !== first?.key) setCursor({ selected: first })
  }
  return () => setFollowing(false)
}

/** The open item of a list that changes under the user: the decisions of Tower, the unread results
 *  of Hangar. It keeps the last visible order while a write or live update removes the open item,
 *  and ignores late settles from an older selection.
 *
 *  `all` has the items that a filter hides too. An open item that is only hidden gives its place to
 *  the first item, without the focus. One that is not in `all` is `stale`.
 *
 *  Until the list has `loaded`, the open item is the first one, unless the user acted: chose an item,
 *  or used the open one (`hold`). */
export function useSelection<T extends Item>(items: readonly T[], scope: 'tower' | 'hangar', all: readonly T[] = items, loaded = true) {
  const [cursor, setCursor] = useState<Cursor<T>>(() => ({ selected: items[0] }))
  const [detailStale, setDetailStale] = useState(false)
  const [settled, setSettled] = useState<string[]>([])
  const [order, setOrder] = useState(() => items.map(item => item.key))
  const visible = items.filter(item => !settled.includes(item.key))
  const open = visible.find(item => item.key === cursor.selected?.key)
  const hidden = !cursor.expired && !open && all.some(item => item.key === cursor.selected?.key && !settled.includes(item.key))
  const hold = useFirstWhileLoading(loaded, cursor, visible[0], setCursor)
  const stale = cursor.expired ?? (open || hidden ? undefined : cursor.selected)
  if (settled.some(key => !all.some(item => item.key === key))) {
    setSettled(settled.filter(key => all.some(item => item.key === key)))
  }
  // Choose from this render's queue, not the snapshot held by an async handler.
  if (cursor.advance !== undefined) {
    setCursor({ selected: successor(visible, order, cursor.advance), focus: 'advance' })
  } else if (hidden) {
    setCursor({ selected: visible[0] })
  } else if (!stale && (order.length !== visible.length || visible.some((item, i) => order[i] !== item.key))) {
    if (!order.length && !open) setCursor({ selected: visible[0] })
    setOrder(visible.map(item => item.key))
  }
  const position = visible.findIndex(item => item.key === open?.key)
  const move = (item: T | undefined) => !stale && !detailStale && item ? () => setCursor({ selected: item, focus: 'move' }) : undefined
  useBareKeys({
    'next-item': move(visible[position + 1]),
    'previous-item': move(visible[position - 1]),
  }, scope)
  function select(key: string) {
    setCursor({ selected: visible.find(item => item.key === key), focus: 'move' })
  }
  // Each selection, including a collapse, owns a new cursor. A late response
  // can still remove its row, but must not move a newer selection.
  function settle(key: string, recurring: boolean, next: Cursor<T>) {
    if (!recurring) setSettled(previous => [...previous, key])
    setCursor(current => current === cursor ? next : current)
  }
  return {
    open, stale, setDetailStale, select, visible, position, focus: cursor.focus,
    /** The place in `items` of the open item, or the place that a stale one left. */
    at: stale ? items.filter(item => order.indexOf(item.key) < order.indexOf(stale.key)).length : items.findIndex(item => item.key === open?.key),
    settled,
    isSettled: (key: string) => settled.includes(key),
    /** The user works in the open item, so a list that still loads does not move it. */
    hold,
    resolve: (key: string, recurring = false) => settle(key, recurring, { advance: key }),
    expire: (item: T, recurring = false) => settle(item.key, recurring, { expired: item }),
    /** The write is undone, or a later read still has the item. */
    restore: (key: string) => setSettled(previous => previous.filter(item => item !== key)),
  }
}
