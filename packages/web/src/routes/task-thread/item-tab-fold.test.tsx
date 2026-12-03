import { act, cleanup, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskItemTab } from '@/lib/tasks-table'
import { fittingItemCount, itemKey, readTabRowRoom, useItemTabFit, visibleItemTabs, type TabRowRoom } from './item-tab-fold'
import type { ItemTab } from './run-header'

const t = (kind: 'issue' | 'pr', number: number): TaskItemTab => ({ kind, number })
const five = [t('pr', 1), t('pr', 2), t('pr', 3), t('pr', 4), t('issue', 5)]
const three = five.slice(0, 3)

describe('visibleItemTabs', () => {
  it('keeps the first three inline and the rest in the overflow', () => {
    expect(visibleItemTabs(five, null)).toEqual({ inline: five.slice(0, 3), overflow: five.slice(3) })
  })

  it('moves an active overflow tab into the last inline slot', () => {
    expect(visibleItemTabs(five, t('issue', 5))).toEqual({
      inline: [five[0], five[1], five[4]],
      overflow: [five[2], five[3]],
    })
    // An active tab already inline changes nothing.
    expect(visibleItemTabs(five, t('pr', 2))).toEqual({ inline: five.slice(0, 3), overflow: five.slice(3) })
    // With one slot, the active tab takes it.
    expect(visibleItemTabs(three, t('pr', 3), 1)).toEqual({ inline: [three[2]], overflow: three.slice(0, 2) })
  })
})

describe('fittingItemCount', () => {
  // Fixed parts 400 px, gap 4, items 80 px each, "+N" 30 px.
  const room = (available: number, tabs: TaskItemTab[] = five): TabRowRoom => ({
    available,
    gap: 4,
    fixed: [100, 100, 100, 100],
    more: 30,
    items: new Map(tabs.map((tab) => [itemKey(tab), 80])),
  })
  // The fixed parts with their gaps: 4 × 100 + 3 × 4.
  const fixed = 412

  it('shows every item that fits, up to the count rule', () => {
    expect(fittingItemCount(three, null, room(fixed + 3 * 84))).toBe(3)
    expect(fittingItemCount(five, null, room(5000))).toBe(3)
  })

  it('folds the items that do not fit and leaves room for the "+N" trigger', () => {
    // Two items and the trigger: 412 + 2 × 84 + 34 = 614.
    expect(fittingItemCount(three, null, room(614))).toBe(2)
    expect(fittingItemCount(three, null, room(613))).toBe(1)
    // Nothing fits beside the trigger.
    expect(fittingItemCount(three, null, room(fixed))).toBe(0)
  })

  it('keeps the active item inline, even without room for it', () => {
    expect(fittingItemCount(three, t('pr', 3), room(fixed + 84 + 34))).toBe(1)
    expect(visibleItemTabs(three, t('pr', 3), 1).inline).toEqual([t('pr', 3)])
    expect(fittingItemCount(three, t('pr', 3), room(fixed))).toBe(1)
  })
})

/**
 * A stand-in for the tab row: fixed parts, the inline items, the "+N" trigger (always while
 * measuring), then the switch. jsdom has no layout: each element reports its `data-width` and
 * the row its `data-room`.
 */
function Row({ tabs, active, room, enabled = true, changes = 100, renders }: { tabs: ItemTab[]; active: TaskItemTab | null; room: number; enabled?: boolean; changes?: number; renders: string[] }) {
  const ref = useRef<HTMLDivElement>(null)
  const fit = useItemTabFit(ref, tabs, active, 'layout', enabled)
  const { inline, overflow } = visibleItemTabs(tabs, active, fit.max)
  renders.push(fit.measuring ? 'measure' : `${inline.length}+${overflow.length}${fit.scrolls ? ' scrolls' : ''}`)
  return (
    <div ref={ref} data-testid="row" data-room={room}>
      <span data-width={100}>Session</span>
      <span data-width={changes}>Changes</span>
      {inline.map((tab) => <span key={itemKey(tab)} data-item={itemKey(tab)} data-width={80}>{itemKey(tab)}</span>)}
      {overflow.length > 0 || (fit.measuring && tabs.length > 0) ? <button type="button" data-slot="run-tabs-more" data-width={30}>+{overflow.length}</button> : null}
      <span data-width={50}>Switch</span>
    </div>
  )
}

describe('useItemTabFit', () => {
  let observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = []
  beforeEach(() => {
    observers = []
    vi.stubGlobal('ResizeObserver', class {
      callback: ResizeObserverCallback
      targets = new Set<Element>()
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback
        observers.push(this)
      }
      observe(target: Element) { this.targets.add(target) }
      unobserve(target: Element) { this.targets.delete(target) }
      disconnect() { this.targets.clear() }
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: Number(this.dataset.width ?? 0) } as DOMRect
    })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return Number(this.dataset.room ?? 0)
    })
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return [...this.children].reduce((sum, child) => sum + Number((child as HTMLElement).dataset.width ?? 0), 0)
    })
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const inlineItems = (container: HTMLElement) => [...container.querySelectorAll('[data-item]')].map((item) => item.getAttribute('data-item'))
  const more = (container: HTMLElement) => container.querySelector('[data-slot="run-tabs-more"]')?.textContent ?? null

  it('shows every item on a row with room, without the trigger', () => {
    const renders: string[] = []
    // 100 + 100 + 3 × 80 + 50 = 490, with no gap.
    const { container } = render(<Row tabs={three} active={null} room={490} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(more(container)).toBeNull()
    expect(renders).toEqual(['measure', '3+0'])
  })

  it('folds what does not fit into "+N" and keeps the active item inline', () => {
    const renders: string[] = []
    // Room for one item and the trigger: 250 + 80 + 30 = 360.
    const { container, rerender } = render(<Row tabs={three} active={null} room={360} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1'])
    expect(more(container)).toBe('+2')
    rerender(<Row tabs={three} active={t('pr', 3)} room={360} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#3'])
    expect(more(container)).toBe('+2')
  })

  it('folds again when the row is resized', () => {
    const renders: string[] = []
    const { container, getByTestId } = render(<Row tabs={three} active={null} room={360} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1'])
    getByTestId('row').dataset.room = '490'
    act(() => observers.at(-1)!.callback([], observers.at(-1) as unknown as ResizeObserver))
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(more(container)).toBeNull()
    getByTestId('row').dataset.room = '440'
    act(() => observers.at(-1)!.callback([], observers.at(-1) as unknown as ResizeObserver))
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2'])
    expect(more(container)).toBe('+1')
  })

  it('folds again when a part grows past the row end', () => {
    const renders: string[] = []
    const { container } = render(<Row tabs={three} active={null} room={490} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    for (const item of container.querySelectorAll<HTMLElement>('[data-item]')) item.dataset.width = '90'
    renders.length = 0
    act(() => observers.at(-1)!.callback([], observers.at(-1) as unknown as ResizeObserver))
    // The measure reads the new widths: two items, 90 each, and the trigger, 30, fit in 490.
    expect(renders[0]).toBe('measure')
    expect(more(container)).toBe('+1')
  })

  it('scrolls when the row does not fit even with the active item alone', () => {
    const renders: string[] = []
    // Fixed 250, the active item 80 and the trigger 30 need 360; the row has 300.
    const { container } = render(<Row tabs={three} active={t('pr', 3)} room={300} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#3'])
    expect(more(container)).toBe('+2')
    expect(renders.at(-1)).toBe('1+2 scrolls')
  })

  it('measures a row with no linked item, and scrolls when its fixed parts do not fit', () => {
    const renders: string[] = []
    const { container, rerender } = render(<Row tabs={[]} active={null} room={250} renders={renders} />)
    expect(more(container)).toBeNull()
    expect(renders).toEqual(['measure', '0+0'])
    rerender(<Row tabs={[]} active={t('pr', 9)} room={249} renders={renders} />)
    expect(renders.at(-1)).toBe('0+0 scrolls')
  })

  it('folds again when a render changes a part while the row keeps its width', () => {
    const renders: string[] = []
    // 440: the trigger and two items fit, all three do not (490).
    const { container, rerender } = render(<Row tabs={three} active={null} room={440} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2'])
    // A shorter part (Preview's servers in the real row): Changes takes 50, so all three fit.
    rerender(<Row tabs={three} active={null} room={440} changes={50} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(more(container)).toBeNull()
    // A longer one: Changes takes 150, so one item and the trigger fit (250 + 80 + 50 + 30 = 410).
    rerender(<Row tabs={three} active={null} room={440} changes={150} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1'])
    expect(more(container)).toBe('+2')
  })

  it('unfolds when a part shrinks outside React while the row keeps its width', () => {
    const renders: string[] = []
    const { container } = render(<Row tabs={three} active={null} room={440} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2'])
    // A web font that loads: Changes takes 50 instead of 100, so all three fit in 440.
    container.querySelector<HTMLElement>('[data-width="100"]:nth-child(2)')!.dataset.width = '50'
    act(() => observers.at(-1)!.callback([], observers.at(-1) as unknown as ResizeObserver))
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(more(container)).toBeNull()
  })

  it('stops watching the parts a measure or a fold removed', () => {
    const renders: string[] = []
    const { getByTestId } = render(<Row tabs={three} active={null} room={360} renders={renders} />)
    const row = getByTestId('row')
    const { targets } = observers.at(-1)!
    expect(row.children).toHaveLength(5)
    expect([...targets]).toEqual(expect.arrayContaining([row, ...row.children]))
    expect(targets.size).toBe(row.children.length + 1)
  })

  it('keeps the count rule without layout or off desktop', () => {
    const renders: string[] = []
    const { container, rerender } = render(<Row tabs={five} active={null} room={0} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(more(container)).toBe('+2')
    renders.length = 0
    rerender(<Row tabs={five} active={null} room={200} enabled={false} renders={renders} />)
    expect(inlineItems(container)).toEqual(['pr#1', 'pr#2', 'pr#3'])
    expect(renders).toEqual(['3+2'])
  })
})

describe('readTabRowRoom', () => {
  it('reads the fixed parts, the items before the trigger and the trigger', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { width: Number(this.dataset.width ?? 0) } as DOMRect
    })
    const row = document.createElement('div')
    row.innerHTML = '<a data-width="10"></a><a data-width="20"></a><a data-width="30"></a><button data-slot="run-tabs-more" data-width="5"></button><span data-width="40"></span>'
    const room = readTabRowRoom(row, ['pr#1'])
    expect(room?.fixed).toEqual([10, 20, 40])
    expect(room?.more).toBe(5)
    expect([...room!.items]).toEqual([['pr#1', 30]])
    // No linked item: every part is fixed.
    const plain = document.createElement('div')
    plain.innerHTML = '<a data-width="10"></a><span data-width="40"></span>'
    expect(readTabRowRoom(plain, [])).toMatchObject({ fixed: [10, 40], more: 0, items: new Map() })
    expect(readTabRowRoom(plain, ['pr#1'])).toBeNull()
    vi.restoreAllMocks()
  })
})
