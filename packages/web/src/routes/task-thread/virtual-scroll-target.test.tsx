import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearThreadScrollCaches } from './thread-scroll'
import { ThreadRows, useThreadScroll, type ThreadRow } from './thread-scroller'

describe('useThreadScroll — a reader scroll after a programmatic one, with the real virtua handle', () => {
  const observers = new Map<Element, Set<ResizeObserverCallback>>()
  const resize = (target: Element, height: number) => {
    for (const callback of observers.get(target) ?? []) callback([{ target, contentRect: { height } } as never], {} as never)
  }
  beforeEach(() => {
    observers.clear()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(el: Element) { observers.set(el, (observers.get(el) ?? new Set()).add(this.callback)) }
      unobserve(el: Element) { observers.get(el)?.delete(this.callback) }
      disconnect() { for (const callbacks of observers.values()) callbacks.delete(this.callback) }
    })
    // Virtua ignores the size of an element without an offsetParent, and jsdom lays out nothing.
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(document.body)
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    clearThreadScrollCaches()
  })

  it.each([
    { from: 'the tail pin', act: (controls: ReturnType<typeof useThreadScroll>) => controls.restickIfStuck() },
    { from: 'the pending question', ask: true, act: (controls: ReturnType<typeof useThreadScroll>) => controls.restickIfStuck() },
    { from: 'a row jump', act: (controls: ReturnType<typeof useThreadScroll>) => controls.jumpToRow('row-200', 200) },
  ])('stays where the reader scrolled from $from while new rows are measured', async ({ act: scroll, ask }) => {
    const items: ThreadRow[] = Array.from({ length: 400 }, (_, index) => ({ key: `row-${index}`, node: <p>row {index}</p> }))
    if (ask) items[300] = { key: 'pending-ask:q1', node: <p>question</p> }
    const keys = items.map(row => row.key)
    let controls!: ReturnType<typeof useThreadScroll>
    function Thread() {
      controls = useThreadScroll('reader:main', { rowKeys: keys })
      return <main data-slot="main"><ThreadRows runId="reader" rows={items} mode="virtual" controls={controls} /></main>
    }
    render(<Thread />)
    const main = document.querySelector<HTMLElement>('[data-slot="main"]')!
    const content = document.querySelector<HTMLElement>('[data-slot="thread-rows"]')!
    Object.defineProperties(main, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => parseFloat((content.firstElementChild as HTMLElement).style.height) },
    })
    content.getBoundingClientRect = () => ({ top: -main.scrollTop }) as DOMRect
    await act(async () => {}) // Virtua observes the scroller in a microtask after the mount.
    await act(async () => { resize(main, 500) })
    await act(async () => { scroll(controls) })
    const programmatic = main.scrollTop
    expect(programmatic).toBeGreaterThan(5_000)

    const reader = programmatic - 2_000
    await act(async () => {
      fireEvent.wheel(main, { deltaY: -2_000 })
      main.scrollTop = reader
      fireEvent.scroll(main)
    })
    const inView = controls.virtualizerRef.current!.findItemIndex(reader + 250)
    await act(async () => { resize(document.querySelector(`[data-row-index="${inView}"]`)!.parentElement!, 90) })

    expect(controls.virtualizerRef.current!.getItemSize(inView)).toBe(90)
    expect(main.scrollTop).toBe(reader)
  })
})
