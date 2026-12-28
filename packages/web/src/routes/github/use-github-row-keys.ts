import { useLayoutEffect, useRef, type FocusEvent } from 'react'
import type { GithubItem } from '@open-mercato/cezar-api-client'
import { useBareKeys } from '@/lib/bare-keys'
import type { GithubListPaging } from './github-paging'
import type { GithubCrossStateSearch } from './use-github-search'

const ROW = '[data-slot="gh-row"]'
const MORE = '[data-slot="gh-load-more"]'

type Place = { item: GithubItem; index: number } | { more: Element; index: number }

function rowAt(order: GithubItem[], index: number): Place | null {
  const item = order[index]
  return item ? { item, index } : null
}

/** A button in a row occupies the same place as its link. The paging stop remembers how
 * many rows preceded it, even if the next page moves or removes the button. */
function placeOf(element: Element, order: GithubItem[], end: number): Place | null {
  if (element.closest(MORE)) return { more: element, index: end }
  const row = element.closest('[data-slot="gh-row-shell"]')?.querySelector<HTMLElement>(ROW)
  if (!row) return null
  const index = order.findIndex(item => item.number === Number(row.dataset.number) && item.kind === row.dataset.kind)
  return rowAt(order, index)
}

function currentPlace(previous: Place | null | undefined, order: GithubItem[], end: number, returnUrl: string | null) {
  const active = document.activeElement
  if (active === document.body) {
    // Back mounts a new list. Until the user focuses another control, resume at the returned row.
    if (previous === undefined) return rowAt(order, order.findIndex(item => item.url === returnUrl))
    return previous
  }
  if (previous && 'more' in previous && previous.more === active) return previous
  return active && placeOf(active, order, end)
}

function destination(place: Place | null, direction: number, order: GithubItem[], end: number, more: boolean) {
  const length = order.length
  if (!place) return direction > 0 ? 0 : length - 1
  // Scrolling can unmount a row without deleting the item. Only a deleted item or a paging stop
  // leaves a gap, where the successor now occupies the old index.
  const index = 'item' in place ? order.findIndex(item => item.kind === place.item.kind && item.number === place.item.number) : -1
  const next = index >= 0 ? index + direction : place.index + Math.min(0, direction)
  if (more && next === end && direction > 0) return 'more'
  return Math.min(length - 1, Math.max(0, next))
}

function reveal(target: HTMLElement) {
  target.scrollIntoView({ block: 'nearest' })
  target.focus({ preventScroll: true })
}

/** Virtua first mounts an unmeasured row hidden. Wait for its measurement, not a fixed
 * number of frames. A later interaction or leaving this list cancels the focus request. */
function focusRow(root: HTMLElement, item: GithubItem, scroll: () => void) {
  const focus = () => {
    const link = root.querySelector<HTMLElement>(`${ROW}[data-kind="${item.kind}"][data-number="${item.number}"]`)
    if (!link || link.checkVisibility?.({ visibilityProperty: true }) === false) return false
    reveal(link)
    return true
  }
  if (focus()) return
  const observer = new MutationObserver(() => { if (focus()) cancel() })
  const events = new AbortController()
  function cancel() {
    observer.disconnect()
    events.abort()
  }
  const options = { capture: true, signal: events.signal }
  document.addEventListener('keydown', event => { if (!event.repeat) cancel() }, options)
  document.addEventListener('pointerdown', cancel, options)
  document.addEventListener('focusin', cancel, options)
  window.addEventListener('blur', cancel, { signal: events.signal })
  observer.observe(root, { subtree: true, childList: true, attributeFilter: ['style'] })
  scroll()
  return cancel
}

/** No selection: Enter belongs to the focused link or button. Only the list page owns J/K. */
export function useGithubRowKeys(search: GithubCrossStateSearch, recent: GithubItem[], paging: GithubListPaging, returnUrl: string | null) {
  const root = useRef<HTMLDivElement>(null)
  const last = useRef<Place | null | undefined>(undefined)
  const pending = useRef<(() => void) | undefined>(undefined)
  const order = [...search.items, ...search.searchHits, ...recent]
  const end = search.items.length
  const onFocusCapture = (event: FocusEvent) => { last.current = placeOf(event.target, order, end) }
  useLayoutEffect(() => () => pending.current?.(), [])

  function move(direction: number) {
    const columns = root.current!
    const place = currentPlace(last.current, order, end, returnUrl)
    const next = destination(place, direction, order, end, paging.moreOnSide)
    if (next === 'more') {
      const stop = columns.querySelector<HTMLElement>(MORE)!
      reveal(stop.querySelector('button') ?? stop)
    } else {
      const item = order[next]
      if (item) pending.current = focusRow(columns, item, () => paging.virtualizer.current?.scrollToIndex(next))
    }
  }
  useBareKeys({ 'next-item': () => move(1), 'previous-item': () => move(-1) }, 'intake')
  return { ref: root, onFocusCapture }
}
