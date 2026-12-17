import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import type { TaskItemTab } from '@/lib/tasks-table'
import type { ItemTab, PluginTabRef } from './task-tab-groups'

/**
 * The most linked items the tab row shows inline, whatever its room (hearsay-tools/cezarion#692).
 * The desktop row also folds by its room (hearsay-tools/squawk#4799); the phone row scrolls, so
 * this count alone folds it.
 */
export const MAX_INLINE_ITEM_TABS = 3

/** One key per linked item: a plugin tab by group+id, an issue or PR by its number. */
export const itemKey = (tab: TaskItemTab | PluginTabRef) => (tab.kind === 'tab' ? `tab:${tab.groupId}:${tab.id}` : `${tab.kind}#${tab.number}`)
export const sameItemTab = (a: TaskItemTab | PluginTabRef, b: TaskItemTab | PluginTabRef) => itemKey(a) === itemKey(b)

/**
 * The item tabs split into what shows inline and what goes into the "+N" menu. The first `max`
 * show inline — unless the ACTIVE tab sits past them, in which case it takes the last inline slot
 * and the tab it displaced moves into the menu, so the tab the reader is on is always visible.
 */
export function visibleItemTabs<Tab extends ItemTab>(
  tabs: Tab[],
  active: TaskItemTab | PluginTabRef | null,
  max = MAX_INLINE_ITEM_TABS,
): { inline: Tab[]; overflow: Tab[] } {
  const activeIndex = active ? tabs.findIndex((tab) => sameItemTab(tab, active)) : -1
  if (tabs.length <= max || activeIndex < max) {
    return { inline: tabs.slice(0, max), overflow: tabs.slice(max) }
  }
  const inline = [...tabs.slice(0, Math.max(0, max - 1)), tabs[activeIndex]!]
  return { inline, overflow: tabs.filter((tab) => !inline.includes(tab)) }
}

/** The room the desktop tab row has, read from a render that shows every candidate item inline
 *  and the "+N" trigger. Widths are CSS px. */
export type TabRowRoom = {
  /** The row's own width. */
  available: number
  /** The flex gap between two parts of the row. */
  gap: number
  /** The parts that never fold: Session, Question, the fixed tabs, Preview and the switch. */
  fixed: readonly number[]
  /** The "+N" trigger. */
  more: number
  /** Each candidate item's width, by `itemKey`. */
  items: ReadonlyMap<string, number>
}

/** Rounding slack: rectangles are fractional, and a row that is short of room by less than this
 *  shows no visible overflow. */
const SLACK = 0.5

/**
 * How many linked items the row shows inline: the most, up to `cap`, whose row fits `room` on
 * one line, with the "+N" trigger when any item folds. The active item stays inline, so the
 * answer is at least 1 while one is active, even when that does not fit.
 */
export function fittingItemCount<Tab extends ItemTab>(
  tabs: Tab[],
  active: TaskItemTab | PluginTabRef | null,
  room: TabRowRoom,
  cap = MAX_INLINE_ITEM_TABS,
): number {
  const floor = active && tabs.some((tab) => sameItemTab(tab, active)) ? 1 : 0
  for (let max = Math.min(cap, tabs.length); max > floor; max -= 1) {
    if (rowWidth(tabs, active, room, max) <= room.available + SLACK) return max
  }
  return floor
}

function rowWidth<Tab extends ItemTab>(tabs: Tab[], active: TaskItemTab | PluginTabRef | null, room: TabRowRoom, max: number): number {
  const { inline, overflow } = visibleItemTabs(tabs, active, max)
  const parts = [...room.fixed, ...inline.map((tab) => room.items.get(itemKey(tab)) ?? 0), ...(overflow.length > 0 ? [room.more] : [])]
  return parts.reduce((sum, width) => sum + width, 0) + room.gap * Math.max(0, parts.length - 1)
}

/**
 * Reads the room from the row's children. The measuring render lays the row out as the fixed
 * parts in their places, the `inlineKeys` items in that order right before the "+N" trigger
 * (`[data-slot="run-tabs-more"]`), and the fixed parts after it. A row with no linked item has no
 * trigger: every part is fixed. Null when the row does not match that layout.
 */
export function readTabRowRoom(row: HTMLElement, inlineKeys: readonly string[]): TabRowRoom | null {
  const children = [...row.children] as HTMLElement[]
  const width = (element: HTMLElement) => element.getBoundingClientRect().width
  const gap = Number.parseFloat(getComputedStyle(row).columnGap)
  const base = { available: row.clientWidth, gap: Number.isFinite(gap) ? gap : 0 }
  const moreIndex = children.findIndex((child) => child.dataset.slot === 'run-tabs-more')
  if (moreIndex === -1 && inlineKeys.length === 0) return { ...base, fixed: children.map(width), more: 0, items: new Map() }
  if (moreIndex < inlineKeys.length) return null
  const firstItem = moreIndex - inlineKeys.length
  return {
    ...base,
    fixed: children.filter((_, index) => index < firstItem || index > moreIndex).map(width),
    more: width(children[moreIndex]!),
    items: new Map(inlineKeys.map((key, index) => [key, width(children[firstItem + index]!)])),
  }
}

type Fit = { layout: string; width: number; max: number; fits: boolean }

/** The width the row's parts take on one line: their boxes and the gaps between them. */
function partsWidth(row: HTMLElement): number {
  const parts = [...row.children]
  const gap = Number.parseFloat(getComputedStyle(row).columnGap)
  const boxes = parts.reduce((sum, part) => sum + part.getBoundingClientRect().width, 0)
  return boxes + (Number.isFinite(gap) ? gap : 0) * Math.max(0, parts.length - 1)
}

/**
 * How many linked items the desktop tab row shows inline, so the row stays on one line
 * (hearsay-tools/squawk#4799). `layout` names everything else that changes a part's width (the
 * active tab, Preview, Question, the counts, the switch); a new value measures again.
 *
 * A measure is one render with every candidate item inline and the "+N" trigger, read in a layout
 * effect, then the folded render; both commit before the browser paints, so no frame shows the
 * row on two lines or past its end. A resize measures again: React renders synchronously inside
 * the ResizeObserver callback, which runs before paint. So does a part that changes width while the
 * row keeps its own (a status glyph or a web font that loads, a shorter Preview label): the
 * folded row's parts width is kept and compared. Without layout (jsdom: zero width) the count rule
 * alone applies.
 *
 * `scrolls`: the row does not fit even with every item folded but the active one (a narrow
 * desktop with the sidebar open). It then scrolls sideways, as the phone row does, so no tab is
 * cut off.
 */
export function useItemTabFit<Tab extends ItemTab>(
  row: RefObject<HTMLElement | null>,
  tabs: Tab[],
  active: TaskItemTab | PluginTabRef | null,
  layout: string,
  enabled: boolean,
): { max: number; measuring: boolean; scrolls: boolean } {
  const key = `${tabs.map((tab) => (tab.kind === 'tab' ? `${itemKey(tab)}:${tab.title}` : itemKey(tab))).join(',')}|${active ? itemKey(active) : ''}|${layout}`
  const [fit, setFit] = useState<Fit | null>(null)
  const fitRef = useRef(fit)
  fitRef.current = fit
  const measuring = enabled && fit?.layout !== key

  useLayoutEffect(() => {
    const element = row.current
    if (!measuring || !element) return
    const inlineKeys = visibleItemTabs(tabs, active, MAX_INLINE_ITEM_TABS).inline.map(itemKey)
    const room = element.clientWidth > 0 ? readTabRowRoom(element, inlineKeys) : null
    const max = room ? fittingItemCount(tabs, active, room) : MAX_INLINE_ITEM_TABS
    const fits = room === null || rowWidth(tabs, active, room, max) <= room.available + SLACK
    setFit({ layout: key, width: element.clientWidth, max, fits })
  })

  const observer = useRef<ResizeObserver | null>(null)
  /** The folded row's parts width, read on the first render after the measure that set `fit`. */
  const folded = useRef<{ fit: Fit | null; width: number }>({ fit: null, width: 0 })
  useLayoutEffect(() => {
    const element = row.current
    if (!enabled || !element || typeof ResizeObserver === 'undefined') return
    const instance = new ResizeObserver(() => {
      const current = fitRef.current
      if (!current) return
      const resized = element.clientWidth !== current.width
      if (resized || Math.abs(partsWidth(element) - folded.current.width) > SLACK) flushSync(() => setFit(null))
    })
    observer.current = instance
    instance.observe(element)
    return () => {
      instance.disconnect()
      observer.current = null
    }
  }, [enabled, row])
  // Each part is watched while it is in the row: one that mounts later (an item that unfolds,
  // Preview once health loads) joins, and one a measure or a fold removed leaves.
  const watched = useRef(new Set<Element>())
  useLayoutEffect(() => {
    const element = row.current
    const instance = observer.current
    if (!element || !instance) return
    const parts = new Set(element.children)
    for (const part of watched.current) if (!parts.has(part)) instance.unobserve(part)
    for (const part of parts) instance.observe(part)
    watched.current = parts
  })
  // The first render after a measure keeps the folded width. A later render that changes a part's
  // width (Preview's servers) measures again before paint; the observer covers changes outside
  // React (a status glyph, a web font).
  useLayoutEffect(() => {
    const element = row.current
    if (!enabled || !element || measuring || !fit) return
    const width = partsWidth(element)
    if (folded.current.fit !== fit) folded.current = { fit, width }
    else if (Math.abs(width - folded.current.width) > SLACK) setFit(null)
  })

  const settled = enabled && !measuring && fit !== null
  return { max: settled ? fit.max : MAX_INLINE_ITEM_TABS, measuring, scrolls: settled && !fit.fits }
}
