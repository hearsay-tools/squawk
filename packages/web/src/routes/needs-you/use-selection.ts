import { useState } from 'react'

type Item = { key: string }

/** Keep the last visible order: a live removal can arrive before the submit response. */
export function useSelection<T extends Item>(items: T[], desktop: boolean) {
  const [selected, setSelected] = useState(() => desktop ? items[0] : undefined)
  const [removed, setRemoved] = useState<string[]>([])
  const [expired, setExpired] = useState<T>()
  const visible = items.filter(item => !removed.includes(item.key))
  const [order, setOrder] = useState(() => visible.map(item => item.key))
  const open = visible.find(item => item.key === selected?.key)
  const stale = expired ?? (open ? undefined : selected)
  if (removed.some(key => !items.some(item => item.key === key))) {
    setRemoved(removed.filter(key => items.some(item => item.key === key)))
  }
  if (!stale && (order.length !== visible.length || visible.some((item, i) => order[i] !== item.key))) {
    if (desktop && !order.length && visible.length) setSelected(visible[0])
    setOrder(visible.map(item => item.key))
  }
  function select(key: string) {
    setExpired(undefined)
    setSelected(visible.find(item => item.key === key))
  }
  function resolve(key: string, recurring = false) {
    const remaining = visible.filter(item => item.key !== key)
    const index = order.indexOf(key)
    const next = remaining.find(item => order.indexOf(item.key) > index) ?? remaining[0]
    if (!recurring) setRemoved(previous => [...previous, key])
    setExpired(undefined)
    setSelected(next)
  }
  return { open, stale, select, resolve, visible, expire: (item: T, recurring = false) => {
    setExpired(item)
    setSelected(undefined)
    if (!recurring) setRemoved(previous => [...previous, item.key])
  } }
}
