import { useLayoutEffect, useRef, type FocusEvent } from 'react'
import type { GithubItem } from '@open-mercato/cezar-api-client'
import { useBareKeys } from '@/lib/bare-keys'
import type { GithubListPaging } from './github-paging'
import type { GithubCrossStateSearch } from './use-github-search'

const ROW = '[data-slot="gh-row"]'
const MORE = '[data-slot="gh-load-more"]'

type Place = { element: Element; index: number; more: boolean }

/** A button in a row occupies the same place as its link. The paging stop remembers how
 * many rows preceded it, even if the next page moves or removes the button. */
function placeOf(element: Element, order: GithubItem[], end: number): Place | null {
  if (element.closest(MORE)) return { element, index: end, more: true }
  const row = element.closest('[data-slot="gh-row-shell"]')?.querySelector<HTMLElement>(ROW)
  if (!row) return null
  const index = order.findIndex(item => item.number === Number(row.dataset.number) && item.kind === row.dataset.kind)
  return index < 0 ? null : { element, index, more: false }
}

function destination(place: Place | null, direction: number, length: number, end: number, more: boolean) {
  if (!place) return direction > 0 ? 0 : length - 1
  // A refresh removed the focused row: its successor now occupies its old index.
  const gap = place.more || !place.element.isConnected
  const next = gap && direction > 0 ? place.index : place.index + direction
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
export function useGithubRowKeys(search: GithubCrossStateSearch, recent: GithubItem[], paging: GithubListPaging) {
  const root = useRef<HTMLDivElement>(null)
  const last = useRef<Place | null>(null)
  const pending = useRef<(() => void) | undefined>(undefined)
  const order = [...search.items, ...search.searchHits, ...recent]
  const end = search.items.length
  const onFocusCapture = (event: FocusEvent) => { last.current = placeOf(event.target, order, end) }
  useLayoutEffect(() => () => pending.current?.(), [])

  function move(direction: number) {
    const columns = root.current!
    const active = document.activeElement
    const previous = last.current
    const lost = active === document.body && previous && !previous.element.isConnected
    const stopped = previous?.element === active && previous.more
    const place = lost || stopped ? previous : active && placeOf(active, order, end)
    const next = destination(place, direction, order.length, end, paging.moreOnSide)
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
