import { Virtualizer, type VirtualizerHandle } from 'virtua'
import { useLayoutEffect, useState } from 'react'

import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionHeaderContext, useSessionHeaderSlots } from './session-header'
import { clearThreadScrollCaches, readThreadScroll, saveThreadScroll, saveThreadMeasurements } from './thread-scroll'
import { ThreadRows, useThreadScroll, type ReaderScrollEvent, type ThreadRow } from './thread-scroller'

const isCockpitE2e = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/lib/e2e-mode', () => ({ isCockpitE2e: () => isCockpitE2e() }))

beforeEach(() => {
  // virtua measures with a ResizeObserver; jsdom has none and never lays anything out.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0)
    return 1
  })
})

afterEach(() => {
  isCockpitE2e.mockReturnValue(false)
  delete window.__cezThreadScrollTo
  vi.useRealTimers()
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  clearThreadScrollCaches()
})

const rows = (count: number): ThreadRow[] =>
  Array.from({ length: count }, (_, index) => ({ key: `row-${index}`, node: <p>row {index}</p> }))

/** The part of virtua's handle the hook reads: where each row starts. */
const virtualHandle = (itemOffset: (index: number) => number): VirtualizerHandle =>
  ({ getItemOffset: itemOffset, findItemIndex: () => 0, scrollOffset: 0 }) as never

/** The mode is the caller's (threadRenderMode is pinned in thread-scroll.test.ts) — these
 *  tests pin what each mode RENDERS: the flat path keeps every row in the DOM; the virtua
 *  path hands the same wrappers to the virtualizer. */
describe('ThreadRows — the threshold-switched renderer', () => {
  const controls = () => renderHook(() => useThreadScroll('r1')).result.current

  it('flat mode renders every row', () => {
    render(<ThreadRows runId="r1" rows={rows(5)} mode="flat" controls={controls()} />)
    const region = document.querySelector('[data-slot="thread-rows"]')!
    expect(region.getAttribute('data-virtualized')).toBe('false')
    const rendered = document.querySelectorAll('[data-slot="thread-row"]')
    expect(rendered).toHaveLength(5)
  })

  it('virtual mode mounts the virtua container instead', () => {
    render(<ThreadRows runId="r1" rows={rows(400)} mode="virtual" controls={controls()} />)
    const region = document.querySelector('[data-slot="thread-rows"]')!
    expect(region.getAttribute('data-virtualized')).toBe('true')
    // jsdom gives virtua a 0-height viewport, so it mounts a window, not the full list —
    // the honest jsdom-visible half of "the DOM stays bounded" (the real-browser half is
    // thread-scroll.e2e.ts's).
    const rendered = document.querySelectorAll('[data-slot="thread-row"]')
    expect(rendered.length).toBeLessThan(400)
  })

  it('flat rows keep their content in render order', () => {
    render(<ThreadRows runId="r1" rows={rows(3)} mode="flat" controls={controls()} />)
    const texts = [...document.querySelectorAll('[data-slot="thread-row"]')].map((el) => el.textContent)
    expect(texts).toEqual(['row 0', 'row 1', 'row 2'])
  })
})

describe('useThreadScroll — outside a shell scroller (jsdom, tests, storybook-ish hosts)', () => {
  it('observes transcript, header, and dock growth that can move the live tail', () => {
    const observed: Element[] = []
    vi.stubGlobal('ResizeObserver', class {
      observe(element: Element) { observed.push(element) }
      disconnect() {}
    })
    const Harness = () => {
      const controls = useThreadScroll('r1')
      return (
        <main data-slot="main">
          <header data-slot="run-header" />
          <section data-route="task-thread">
            <div data-slot="thread-rows" ref={controls.attachContent} />
            <footer data-slot="thread-dock" />
          </section>
        </main>
      )
    }

    render(<Harness />)

    expect(observed.map((element) => element.getAttribute('data-slot'))).toEqual([
      'thread-rows',
      'thread-dock',
      'run-header',
    ])
  })

  it('follows a header above the route that mounts late and then grows, but never moves a reader', () => {
    const observers = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(element: Element) { observers.set(element, this.callback) }
      disconnect() { for (const [element, callback] of observers) if (callback === this.callback) observers.delete(element) }
    })
    const Transcript = () => {
      const controls = useThreadScroll('late-header')
      return (
        <section data-route="task-thread">
          <div data-slot="thread-transcript"><div data-slot="thread-rows" ref={controls.attachContent} /></div>
        </section>
      )
    }
    const Layout = ({ header }: { header: boolean }) => {
      const slots = useSessionHeaderSlots()
      return (
        <main data-slot="main">
          <SessionHeaderContext.Provider value={slots.value}>
            {header && <header data-slot="run-header"><span ref={slots.register.mobile} /></header>}
            <Transcript />
          </SessionHeaderContext.Provider>
        </main>
      )
    }
    const { rerender } = render(<Layout header={false} />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="thread-transcript"]')!
    let height = 500
    Object.defineProperties(scroller, { clientHeight: { get: () => height }, scrollHeight: { value: 2000 } })
    const resize = (slot: string) => {
      const notify = observers.get(document.querySelector(`[data-slot="${slot}"]`)!)
      expect(notify).toBeDefined()
      act(() => notify!())
    }
    resize('thread-rows')
    expect(scroller.scrollTop).toBe(1500)

    // The header takes its height from the transcript, whose rows keep their size.
    rerender(<Layout header />)
    height = 456
    resize('run-header')
    expect(scroller.scrollTop).toBe(1544)

    fireEvent.wheel(scroller, { deltaY: -500 })
    scroller.scrollTop = 1000
    fireEvent.scroll(scroller)
    height = 412
    resize('run-header')
    expect(scroller.scrollTop).toBe(1000)
  })

  it('does not follow the task header from a panel transcript', () => {
    const observed: Element[] = []
    vi.stubGlobal('ResizeObserver', class {
      observe(element: Element) { observed.push(element) }
      disconnect() {}
    })
    const Harness = () => {
      const controls = useThreadScroll('panel', { surface: 'panel' })
      return (
        <main data-slot="main">
          <header data-slot="run-header" />
          <div data-slot="transcript-viewport"><div data-slot="thread-rows" ref={controls.attachContent} /></div>
        </main>
      )
    }
    render(<Harness />)
    expect(observed.map((element) => element.getAttribute('data-slot'))).toEqual(['thread-rows'])
  })

  it('observes footer content instead of the jump row when the review dock grows', () => {
    const observed: Element[] = []
    let resize!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe(element: Element) { observed.push(element) }
      disconnect() {}
    })
    const Harness = () => {
      const controls = useThreadScroll('review-layout')
      return (
        <main data-slot="main">
          <section data-route="task-thread">
            <div data-slot="thread-rows" ref={controls.attachContent} />
            <footer data-slot="thread-dock">
              {controls.pillVisible && <div data-slot="thread-jump">Jump to latest</div>}
              <div data-slot="thread-footer-content" />
            </footer>
          </section>
        </main>
      )
    }
    render(<Harness />)
    const main = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(main, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } })
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1500)

    // Browser find/focus scrolls without wheel intent. Mounting the jump row must
    // not feed back into the pin; the footer's composer/question still can resize.
    main.scrollTop = 500
    fireEvent.scroll(main)
    expect(document.querySelector('[data-slot="thread-jump"]')).not.toBeNull()
    const dock = document.querySelector('[data-slot="thread-dock"]')!
    const footer = document.querySelector('[data-slot="thread-footer-content"]')!
    if (observed.includes(dock)) act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(500)
    expect(observed).toContain(footer)
    expect(observed).not.toContain(dock)
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1500)
  })

  it('updates the jump button on layout changes without a scroll event', () => {
    let resize!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const main = document.createElement('main')
    main.dataset.slot = 'main'
    let height = 2000
    Object.defineProperties(main, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => height },
    })
    const content = document.createElement('div')
    main.append(content)
    document.body.append(main)
    const { result } = renderHook(() => useThreadScroll('layout-tail'))
    act(() => result.current.attachContent(content))
    expect(main.scrollTop).toBe(1500)
    expect(result.current.pillVisible).toBe(false)

    // Late tail content pins without relying on the browser to emit scroll.
    height = 2400
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1900)
    expect(result.current.pillVisible).toBe(false)

    fireEvent.wheel(main, { deltaY: -500 })
    main.scrollTop = 1000
    fireEvent.scroll(main)
    expect(result.current.pillVisible).toBe(true)
    // A folded diff puts the tail back in view without scrolling.
    height = 1550
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1000)
    expect(result.current.pillVisible).toBe(false)

    height = 2400
    act(() => resize([], {} as ResizeObserver))
    expect(result.current.pillVisible).toBe(true)
    act(() => result.current.restickIfStuck())
    expect(main.scrollTop).toBe(1000)
  })

  it('opens a pending ask at its heading below the sticky tabs and keeps it there on growth', () => {
    let grow!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { grow = callback }
      observe() {}
      disconnect() {}
    })
    const main = document.createElement('main')
    main.dataset.slot = 'main'
    Object.defineProperties(main, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } })
    const header = document.createElement('header')
    header.dataset.slot = 'run-header'
    header.style.position = 'sticky'
    header.getBoundingClientRect = () => ({ height: 60 }) as DOMRect
    const content = document.createElement('div')
    const card = document.createElement('div')
    Object.assign(card.dataset, { slot: 'ask-card', pinned: 'true', resolved: 'false' })
    let cardTop = 1000
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    card.getBoundingClientRect = () => ({ top: cardTop - main.scrollTop }) as DOMRect
    content.append(card)
    main.append(header, content)
    document.body.append(main)
    const hook = renderHook(() => useThreadScroll('pending-heading'))
    act(() => hook.result.current.attachContent(content))
    expect(main.scrollTop).toBe(928)
    cardTop += 100
    act(() => grow([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1028)
    fireEvent.wheel(main, { deltaY: -100 })
    cardTop += 100
    act(() => grow([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1028)
  })

  it('follows the real bottom, not the pending ask, once the reader scrolls back to the tail', async () => {
    let grow!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { grow = callback }
      observe() {}
      disconnect() {}
    })
    const main = document.createElement('main')
    main.dataset.slot = 'main'
    Object.defineProperties(main, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } })
    const content = document.createElement('div')
    const card = document.createElement('div')
    Object.assign(card.dataset, { slot: 'ask-card', pinned: 'true', resolved: 'false' })
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    card.getBoundingClientRect = () => ({ top: 1000 - main.scrollTop }) as DOMRect
    content.append(card)
    main.append(content)
    document.body.append(main)
    const hook = renderHook(() => useThreadScroll('pending-tail'))
    act(() => hook.result.current.attachContent(content))
    expect(main.scrollTop).toBe(988)
    // The reader leaves the question, then wheels down to the real tail and pins there.
    fireEvent.wheel(main, { deltaY: -100 })
    main.scrollTop = 500
    fireEvent.scroll(main)
    fireEvent.wheel(main, { deltaY: 100 })
    main.scrollTop = 1500
    fireEvent.scroll(main)
    // Activity opening (or the pill leaving) resizes the dock: the reader stays at the tail.
    act(() => grow([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1500)
    // The pill's jump lands on the question again.
    await act(async () => { hook.result.current.jumpToLatest() })
    expect(main.scrollTop).toBe(988)
  })

  it('releases the pending ask pin on a first downward gesture until the reader reaches the real tail', () => {
    let grow!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { grow = callback }
      observe() {}
      disconnect() {}
    })
    const main = document.createElement('main')
    main.dataset.slot = 'main'
    Object.defineProperties(main, { clientHeight: { value: 500 }, scrollHeight: { value: 2000 } })
    const content = document.createElement('div')
    const card = document.createElement('div')
    Object.assign(card.dataset, { slot: 'ask-card', pinned: 'true', resolved: 'false' })
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    card.getBoundingClientRect = () => ({ top: 1000 - main.scrollTop }) as DOMRect
    content.append(card)
    main.append(content)
    document.body.append(main)
    const hook = renderHook(() => useThreadScroll('pending-direct-down'))
    act(() => hook.result.current.attachContent(content))
    expect(main.scrollTop).toBe(988)
    // The reader reads down through a long question, still above the physical tail.
    fireEvent.wheel(main, { deltaY: 100 })
    main.scrollTop = 1200
    fireEvent.scroll(main)
    // A dock or content resize keeps the reader in the question.
    act(() => grow([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1200)
    // Reaching the physical tail re-pins there.
    fireEvent.wheel(main, { deltaY: 100 })
    main.scrollTop = 1500
    fireEvent.scroll(main)
    main.scrollTop = 1400
    act(() => grow([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1500)
  })

  it('keeps jump-to-latest intent when refreshing history remounts the transcript', async () => {
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1_000 },
    })
    scroller.scrollTo = vi.fn()
    const content = document.createElement('div')
    scroller.append(content)
    saveThreadScroll('refreshing-run', { top: 120, atBottom: false })
    let refreshed!: () => void
    const refresh = new Promise<void>((resolve) => { refreshed = resolve })
    const before = renderHook(() => useThreadScroll('refreshing-run', { onJumpToLatest: () => refresh }))
    act(() => before.result.current.attachContent(content))
    expect(scroller.scrollTop).toBe(120)
    act(() => before.result.current.jumpToLatest())
    // A late scroll event before the history reset unmounts must not overwrite tail intent.
    scroller.scrollTop = 240
    fireEvent.scroll(scroller)
    before.unmount()
    const after = renderHook(() => useThreadScroll('refreshing-run'))
    act(() => after.result.current.attachContent(content))
    expect(scroller.scrollTop).toBe(600)
    await act(async () => { refreshed(); await refresh })
    after.unmount()
    scroller.remove()
  })

  it('keeps atBottom memory when jumpToLatest lands on a pinned pending ask above the tail', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 500, configurable: true },
      scrollHeight: { value: 2_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    const content = document.createElement('div')
    const card = document.createElement('div')
    Object.assign(card.dataset, { slot: 'ask-card', pinned: 'true', resolved: 'false' })
    card.getBoundingClientRect = () => ({ top: 1_000 - scroller.scrollTop }) as DOMRect
    content.append(card)
    scroller.append(content)
    document.body.append(scroller)

    const hook = renderHook(() => useThreadScroll('jump-pending-ask', { onJumpToLatest: () => Promise.resolve() }))
    act(() => hook.result.current.attachContent(content))
    fireEvent.wheel(scroller, { deltaY: -100 })
    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    expect(readThreadScroll('jump-pending-ask')).toEqual({ top: 200, atBottom: false })

    act(() => { hook.result.current.jumpToLatest() })
    await act(async () => { await Promise.resolve() })
    expect(frames).toHaveLength(1)

    // Frame 1 and frame 2 pin to the pending ask heading (988, away from the physical bottom 1500).
    act(() => { frames.shift()?.(0) })
    act(() => { frames.shift()?.(0) })
    expect(scroller.scrollTop).toBe(988)

    // The scroll event emitted by the final pin() must not overwrite saved tail intent.
    fireEvent.scroll(scroller)
    expect(readThreadScroll('jump-pending-ask')).toEqual({ top: 1_500, atBottom: true })

    // After the subsequent frame clears the guard, ordinary reader scrolling saves normally again.
    expect(frames).toHaveLength(1)
    act(() => { frames.shift()?.(0) })
    fireEvent.wheel(scroller, { deltaY: -100 })
    scroller.scrollTop = 700
    fireEvent.scroll(scroller)
    expect(readThreadScroll('jump-pending-ask')).toEqual({ top: 700, atBottom: false })

    hook.unmount()
    scroller.remove()
  })

  it.each([false, true])('jumps to a correlated message without repinning to the tail (virtual: %s)', (virtual) => {
    const { result } = renderHook(() => useThreadScroll('correlation'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'request-row'
    row.getBoundingClientRect = () => ({ top: -1200 } as DOMRect)
    content.append(row)
    scroller.append(content)
    document.body.append(scroller)
    act(() => result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    if (virtual) result.current.virtualizerRef.current = virtualHandle(index => index * 100)
    act(() => result.current.jumpToRow('request-row', 3))
    expect(scroller.scrollTop).toBe(virtual ? 300 : 400)
    expect(result.current.pillVisible).toBe(true)
    expect(document.activeElement).toBe(row)
    act(() => result.current.restickIfStuck())
    expect(scroller.scrollTop).toBe(virtual ? 300 : 400)
    scroller.remove()
  })

  it('restores a report viewport and its memory before late card focus', async () => {
    const { result } = renderHook(() => useThreadScroll('report-restore'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
    const content = document.createElement('div')
    scroller.append(content)
    document.body.append(scroller)
    act(() => result.current.attachContent(content))
    result.current.virtualizerRef.current = virtualHandle(() => 1600)
    act(() => result.current.jumpToRow('report', 20, row => row.querySelector('button'), 740))
    expect(scroller.scrollTop).toBe(740)
    expect(readThreadScroll('report-restore')).toEqual({ top: 740, atBottom: false })
    const row = document.createElement('div')
    row.dataset.rowKey = 'report'
    const button = document.createElement('button')
    row.append(button)
    await act(async () => {
      content.append(row)
    })
    act(() => result.current.restickIfStuck())
    expect(scroller.scrollTop).toBe(740)
    expect(document.activeElement).toBe(button)
    expect(readThreadScroll('report-restore')).toEqual({ top: 740, atBottom: false })
    scroller.remove()
  })

  it('focuses the focus target inside the jumped-to row (#1495)', () => {
    const { result } = renderHook(() => useThreadScroll('focus-target'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.rowKey = 'b'
    const target = document.createElement('button')
    row.append(target)
    content.append(row)
    scroller.append(content)
    document.body.append(scroller)
    act(() => result.current.attachContent(content))
    act(() => result.current.jumpToRow('b', 1, (found) => found.querySelector('button')))
    expect(document.activeElement).toBe(target)
    scroller.remove()
  })

  it('keeps a jumped-to message below sticky header chrome', () => {
    const { result } = renderHook(() => useThreadScroll('sticky'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
    const header = document.createElement('header')
    header.dataset.slot = 'run-header'
    header.style.position = 'sticky'
    header.getBoundingClientRect = () => ({ height: 150 } as DOMRect)
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.rowKey = 'request'
    row.getBoundingClientRect = () => ({ top: -1200 } as DOMRect)
    content.append(row)
    scroller.append(header, content)
    act(() => result.current.attachContent(content))
    act(() => result.current.jumpToRow('request', 0))
    expect(scroller.scrollTop).toBeLessThanOrEqual(250)
  })

  it('waits for an unmeasured virtual row to become focusable', async () => {
    const { result } = renderHook(() => useThreadScroll('unmeasured'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    const content = document.createElement('div')
    scroller.append(content)
    document.body.append(scroller)
    act(() => result.current.attachContent(content))
    result.current.virtualizerRef.current = virtualHandle(() => 0)
    act(() => result.current.jumpToRow('request', 0))
    const row = document.createElement('div')
    row.dataset.rowKey = 'request'
    row.style.visibility = 'hidden'
    await act(async () => { content.append(row) })
    expect(document.activeElement).not.toBe(row)
    await act(async () => { row.style.visibility = 'visible' })
    expect(document.activeElement).toBe(row)
    scroller.remove()
  })

  it('keeps a virtual row\'s focus target in view after virtua settles the row offset (hearsay-tools/squawk#4434)', async () => {
    const { result } = renderHook(() => useThreadScroll('settle'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    let scrollTop = 0
    Object.defineProperty(scroller, 'scrollTop', { get: () => scrollTop, set: (top: number) => { scrollTop = top } })
    Object.defineProperties(scroller, { clientHeight: { value: 900 }, scrollHeight: { value: 20_000 } })
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: 900, height: 900 } as DOMRect)
    const content = document.createElement('div')
    scroller.append(content)
    document.body.append(scroller)
    act(() => result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scrollTop } as DOMRect)
    // The row start is first an estimate, then its measured offset.
    let rowOffset = 4550
    result.current.virtualizerRef.current = virtualHandle(() => rowOffset)
    const row = document.createElement('div')
    row.dataset.rowKey = 'origin'
    row.getBoundingClientRect = () => ({ top: rowOffset - scrollTop, bottom: rowOffset + 2000 - scrollTop, height: 2000 } as DOMRect)
    const marker = document.createElement('span')
    marker.tabIndex = -1
    marker.getBoundingClientRect = () => ({ top: rowOffset + 1950 - scrollTop, bottom: rowOffset + 1970 - scrollTop, height: 20 } as DOMRect)
    row.append(marker)
    act(() => result.current.jumpToRow('origin', 7, () => marker))
    // The row mounts measured, before the held row start is applied again: at that moment
    // the marker reads in view against the stale scroll offset.
    rowOffset = 3000
    await act(async () => { content.append(row) })
    const rect = marker.getBoundingClientRect()
    expect(document.activeElement).toBe(marker)
    expect(rect.top).toBeGreaterThanOrEqual(0)
    expect(rect.bottom).toBeLessThanOrEqual(900)
    scroller.remove()
  })

  it('does not retain pointer down-intent after a correlation jump near the tail', () => {
    const { result } = renderHook(() => useThreadScroll('pointer-jump'))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.rowKey = 'reply'
    row.getBoundingClientRect = () => ({ top: 1470 } as DOMRect)
    content.append(row)
    scroller.append(content)
    act(() => result.current.attachContent(content))
    scroller.scrollTop = 100
    fireEvent.pointerDown(content)
    act(() => result.current.jumpToRow('reply', 0))
    fireEvent.scroll(scroller)
    act(() => result.current.restickIfStuck())
    expect(scroller.scrollTop).toBe(1570)
  })

  it('exposes an e2e scroll seam that unpins and uses the product offset', () => {
    isCockpitE2e.mockReturnValue(true)
    const Harness = () => {
      const controls = useThreadScroll('r1')
      return (
        <main data-slot="main">
          <div ref={controls.attachContent} />
        </main>
      )
    }
    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(scroller, {
      scrollTop: { value: 900, writable: true, configurable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: 1_300 },
    })
    expect(typeof window.__cezThreadScrollTo).toBe('function')
    act(() => window.__cezThreadScrollTo?.(0))
    expect(scroller.scrollTop).toBe(0)
  })

  it('attaches without a [data-slot=main] ancestor and stays inert', () => {
    const { result } = renderHook(() => useThreadScroll('r1'))
    const el = document.createElement('div')
    // No scroller to find — the controls must not throw, now or on use.
    act(() => result.current.attachContent(el))
    expect(result.current.scrollElRef.current).toBeNull()
    result.current.jumpToLatest()
    result.current.restickIfStuck()
    expect(result.current.pillVisible).toBe(false)
  })

  it('consumes one multi-event wheel gesture even when the page request settles quickly', async () => {
    vi.useFakeTimers()
    const onLoadOlder = vi.fn().mockResolvedValue(undefined)
    const Harness = () => {
      const controls = useThreadScroll('r1', { onLoadOlder })
      return <main data-slot="main"><div ref={controls.attachContent} /></main>
    }
    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(scroller, {
      scrollTop: { value: 0, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: 1_000 },
    })

    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -80 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    act(() => vi.advanceTimersByTime(181))
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
  })

  it('prefetches in the upper approach zone and loads without a 180ms pause during continuous upward wheel scrolling', async () => {
    const onLoadOlder = vi.fn().mockResolvedValue(undefined)
    const onPrefetchOlder = vi.fn()
    const Harness = () => {
      const controls = useThreadScroll('r-continuous', { onLoadOlder, onPrefetchOlder })
      return <main data-slot="main"><div ref={controls.attachContent} /></main>
    }
    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(scroller, {
      scrollTop: { value: 3_000, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: 6_000 },
    })

    // Start scrolling up far from the boundary, enter the prefetch zone, then cross into the boundary in one continuous gesture.
    fireEvent.wheel(scroller, { deltaY: -120 })
    expect(onPrefetchOlder).not.toHaveBeenCalled()
    expect(onLoadOlder).not.toHaveBeenCalled()

    scroller.scrollTop = 1_500
    fireEvent.scroll(scroller)
    fireEvent.wheel(scroller, { deltaY: -120 })
    expect(onPrefetchOlder).toHaveBeenCalled()
    expect(onLoadOlder).not.toHaveBeenCalled()

    scroller.scrollTop = 200
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    // Once the prepended page shifts scrollTop back outside the boundary, continuing to scroll up re-arms loading immediately.
    scroller.scrollTop = 2_000
    fireEvent.scroll(scroller)
    scroller.scrollTop = 200
    await act(async () => {
      fireEvent.wheel(scroller, { deltaY: -120 })
      await Promise.resolve()
    })
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
  })

  it('preserves an active scrollbar drag when history callbacks change identity across fetches', async () => {
    const loads: Array<() => void> = []
    const loadCalls: number[] = []
    const prefetchCalls: number[] = []
    let version = 0
    const makeCallbacks = () => {
      const currentVersion = ++version
      return {
        onLoadOlder: () => new Promise<void>((resolve) => {
          loadCalls.push(currentVersion)
          loads.push(resolve)
        }),
        onPrefetchOlder: () => {
          prefetchCalls.push(currentVersion)
        },
      }
    }
    const Harness = ({ callbacks }: { callbacks: ReturnType<typeof makeCallbacks> }) => {
      const controls = useThreadScroll('r-pointer-drag', callbacks)
      return <main data-slot="main"><div ref={controls.attachContent} /></main>
    }
    const view = render(<Harness callbacks={makeCallbacks()} />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    Object.defineProperties(scroller, {
      scrollTop: { value: 3_000, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: 6_000 },
    })

    // Hold the scrollbar and drag upward into the first history boundary.
    fireEvent.pointerDown(scroller, { button: 0 })
    scroller.scrollTop = 1_500
    fireEvent.scroll(scroller)
    expect(prefetchCalls).toEqual([1])

    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    expect(loadCalls).toEqual([1])

    // Simulate isFetchingOlder toggling true then false (new callback identities) while pointer stays down.
    view.rerender(<Harness callbacks={makeCallbacks()} />)
    await act(async () => {
      loads.shift()!()
      await Promise.resolve()
    })
    view.rerender(<Harness callbacks={makeCallbacks()} />)

    // Prepended page shifts scrollTop away from the boundary; keep dragging upward without releasing pointer.
    scroller.scrollTop = 2_000
    fireEvent.scroll(scroller)
    scroller.scrollTop = 1_400
    fireEvent.scroll(scroller)
    expect(prefetchCalls).toEqual([1, 3])

    scroller.scrollTop = 200
    fireEvent.scroll(scroller)
    expect(loadCalls).toEqual([1, 3])
    fireEvent.pointerUp(window)

    // Wheel and key gestures after callback swaps also call the latest prefetch callback.
    scroller.scrollTop = 1_400
    fireEvent.wheel(scroller, { deltaY: -120 })
    fireEvent.keyDown(scroller, { key: 'PageUp' })
    expect(prefetchCalls).toEqual([1, 3, 3, 3])
  })

  it('does not re-pin to the live tail after an explicit older-page load', async () => {
    let resize: (() => void) | undefined
    class TestResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        resize = () => callback([], this as unknown as ResizeObserver)
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver)

    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    let loadOlder: (() => void) | undefined
    const Harness = () => {
      const controls = useThreadScroll('r1', { onLoadOlder })
      loadOlder = controls.loadOlder
      return (
        <main
          ref={(element) => {
            if (element && !Object.hasOwn(element, 'scrollTop')) {
              Object.defineProperties(element, {
                scrollTop: { value: 600, writable: true, configurable: true },
                clientHeight: { value: 400, configurable: true },
                scrollHeight: { value: 1_000, configurable: true },
              })
            }
          }}
          data-slot="main"
        >
          <div ref={controls.attachContent} />
        </main>
      )
    }

    render(<Harness />)
    const scroller = document.querySelector<HTMLElement>('[data-slot="main"]')!
    scroller.scrollTop = 0
    act(() => loadOlder?.())
    expect(onLoadOlder).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveLoad()
      await Promise.resolve()
    })
    act(() => resize?.())

    expect(scroller.scrollTop).toBe(0)
  })

  it('does not restore a history anchor on fetch settlement — only after committed rowKeys', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => { while (frames.length) frames.shift()?.(0) })
    expect(scroller.scrollTop).toBe(80)

    act(() => hook.rerender({ rowKeys: ['task', 'older', 'turn-seq-2777:user'] }))
    expect(scroller.scrollTop).toBe(320)
    hook.unmount()
    scroller.remove()
  })

  it.each([
    { scenario: 'unique entry', oldSibling: 'other', newSibling: 'other', target: 'entry-2', index: 1 },
    { scenario: 'duplicate before', oldSibling: 'entry-2', newSibling: 'other', target: 'entry-2' },
    { scenario: 'duplicate after', oldSibling: 'other', newSibling: 'entry-2', target: 'entry-2' },
    { scenario: 'missing entry', oldSibling: 'other', newSibling: 'other', target: undefined },
  ])('restores a changed history key by entry or height: $scenario', async ({ oldSibling, newSibling, target, index }) => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'group:before'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys, rowIdentities }: { rowKeys: string[]; rowIdentities: (string | undefined)[] }) =>
        useThreadScroll('hist-identity', { onLoadOlder, rowKeys, rowIdentities }),
      { initialProps: { rowKeys: ['group:before', 'survivor'], rowIdentities: ['entry-2', oldSibling] as (string | undefined)[] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    await act(async () => { resolveLoad(); await Promise.resolve() })
    Object.defineProperty(scroller, 'scrollHeight', { value: 1_300 })
    act(() => hook.rerender({
      rowKeys: ['older', 'group:after', 'survivor'],
      rowIdentities: ['entry-1', target, newSibling],
    }))
    expect(scroller.scrollTop).toBe(index === undefined ? 380 : index * 200 - 80)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a stale history anchor after a failed older-page load when live rows arrive', async () => {
    let rejectLoad!: (error: Error) => void
    const onLoadOlder = vi.fn(() => new Promise<void>((_, reject) => { rejectLoad = reject }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    await act(async () => {
      rejectLoad(new Error('history failed'))
      await Promise.resolve()
    })
    act(() => hook.rerender({ rowKeys: ['task', 'turn-seq-2777:user', 'turn-seq-2778:assistant'] }))
    expect(scroller.scrollTop).toBe(80)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a stale history anchor after a no-op older-page load when live rows arrive', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.rerender({ rowKeys: ['task', 'turn-seq-2777:user', 'turn-seq-2778:assistant'] }))
    expect(scroller.scrollTop).toBe(80)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a previous task\'s history anchor after navigating away mid-load', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ viewKey, rowKeys }: { viewKey: string; rowKeys: string[] }) =>
        useThreadScroll(viewKey, { onLoadOlder, rowKeys }),
      { initialProps: { viewKey: 'run-a:main', rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    act(() => hook.rerender({ viewKey: 'run-b:main', rowKeys: ['task', 'other'] }))
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.rerender({ viewKey: 'run-b:main', rowKeys: ['task', 'older', 'turn-seq-2777:user'] }))
    expect(scroller.scrollTop).toBe(600)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a history anchor if the reader jumps away before the page commits', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.result.current.jumpToLatest())
    act(() => hook.rerender({ rowKeys: ['task', 'older', 'turn-seq-2777:user'] }))
    expect(scroller.scrollTop).toBe(600)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a history anchor after navigating away and back to the same task mid-load', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ viewKey, rowKeys }: { viewKey: string; rowKeys: string[] }) =>
        useThreadScroll(viewKey, { onLoadOlder, rowKeys }),
      { initialProps: { viewKey: 'run-a:main', rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    act(() => hook.rerender({ viewKey: 'run-b:main', rowKeys: ['task', 'other'] }))
    act(() => hook.rerender({ viewKey: 'run-a:main', rowKeys: ['task', 'turn-seq-2777:user'] }))
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.rerender({ viewKey: 'run-a:main', rowKeys: ['task', 'older', 'turn-seq-2777:user'] }))
    expect(scroller.scrollTop).toBe(600)
    hook.unmount()
    scroller.remove()
  })

  it('does not restore a history anchor if the reader moves toward the tail before the fetch settles', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'turn-seq-2777:user'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    act(() => { fireEvent.wheel(scroller, { deltaY: 120 }) })
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.rerender({ rowKeys: ['task', 'older', 'turn-seq-2777:user'] }))
    expect(scroller.scrollTop).toBe(80)
    hook.unmount()
    scroller.remove()
  })

  it('releases the older-page lock when a superseded in-flight request settles', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-run', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['task', 'turn-seq-2777:user'] } },
    )
    act(() => hook.result.current.attachContent(content))
    scroller.scrollTop = 80

    act(() => hook.result.current.loadOlder())
    expect(onLoadOlder).toHaveBeenCalledTimes(1)
    act(() => { fireEvent.wheel(scroller, { deltaY: 120 }) })
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.result.current.loadOlder())
    expect(onLoadOlder).toHaveBeenCalledTimes(2)
    hook.unmount()
    scroller.remove()
  })

  it('unsticks on slow sub-pixel upward touchmove steps so growth does not snap back to the tail', () => {
    let resize!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const main = document.createElement('main')
    main.dataset.slot = 'main'
    let height = 2_000
    Object.defineProperties(main, {
      clientHeight: { value: 500 },
      scrollHeight: { get: () => height },
    })
    const content = document.createElement('div')
    main.append(content)
    document.body.append(main)
    const { result } = renderHook(() => useThreadScroll('slow-touch'))
    act(() => result.current.attachContent(content))
    expect(main.scrollTop).toBe(1_500)

    // Slow finger drag down (scrolling content up) with 0.5px steps (e.g. 120Hz mobile display).
    fireEvent.touchStart(main, { touches: [{ clientY: 200 }] })
    for (let step = 1; step <= 4; step += 1) {
      fireEvent.touchMove(main, { touches: [{ clientY: 200 + step * 0.5 }] })
    }
    fireEvent.touchEnd(main)
    main.scrollTop = 1_200
    fireEvent.scroll(main)

    height = 2_300
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1_200)
    act(() => result.current.restickIfStuck())
    expect(main.scrollTop).toBe(1_200)

    // touchend/touchcancel resets lastTouchY so a follow-up touchmove does not diff against the prior gesture.
    fireEvent.touchStart(main, { touches: [{ clientY: 200 }] })
    fireEvent.touchCancel(main)
    fireEvent.touchMove(main, { touches: [{ clientY: 100 }] })
    main.scrollTop = 1_780
    fireEvent.scroll(main)
    height = 2_500
    act(() => resize([], {} as ResizeObserver))
    expect(main.scrollTop).toBe(1_780)
    main.remove()
  })

  it.each(['touch', 'wheel'] as const)(
    'preserves and refreshes the history anchor across continuing upward %s frames while loadOlder is in flight',
    async (input) => {
      let resolveLoad!: () => void
      const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
      const scroller = document.createElement('main')
      scroller.dataset.slot = 'main'
      Object.defineProperties(scroller, {
        clientHeight: { value: 400, configurable: true },
        scrollHeight: { value: 1_000, configurable: true },
      })
      scroller.getBoundingClientRect = () => ({
        top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
      })
      const content = document.createElement('div')
      const topRow = document.createElement('div')
      topRow.dataset.slot = 'thread-row'
      topRow.dataset.rowKey = 'row-1'
      const initialRow = document.createElement('div')
      initialRow.dataset.slot = 'thread-row'
      initialRow.dataset.rowKey = 'row-2'
      let scrolledFurtherUp = false
      topRow.getBoundingClientRect = () => ({
        top: scrolledFurtherUp ? 25 : -120, bottom: scrolledFurtherUp ? 105 : -40,
        left: 0, right: 800, width: 800, height: 80, x: 0, y: scrolledFurtherUp ? 25 : -120, toJSON() {},
      })
      initialRow.getBoundingClientRect = () => ({
        top: scrolledFurtherUp ? 105 : 40, bottom: scrolledFurtherUp ? 185 : 120,
        left: 0, right: 800, width: 800, height: 80, x: 0, y: scrolledFurtherUp ? 105 : 40, toJSON() {},
      })
      content.append(topRow, initialRow)
      scroller.append(content)
      const hook = renderHook(
        ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll(`hist-${input}`, { onLoadOlder, rowKeys }),
        { initialProps: { rowKeys: ['row-1', 'row-2'] } },
      )
      act(() => hook.result.current.attachContent(content))
      content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
      hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
      scroller.scrollTop = 200
      fireEvent.scroll(scroller)

      // Frame 1 triggers loadOlder() at row-2.
      if (input === 'touch') {
        fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] })
        fireEvent.touchMove(scroller, { touches: [{ clientY: 220 }] })
      } else {
        fireEvent.wheel(scroller, { deltaY: -120 })
      }
      expect(onLoadOlder).toHaveBeenCalledTimes(1)

      // Frame 2 continues upward to row-1 while loadOlder() is still in flight.
      scrolledFurtherUp = true
      scroller.scrollTop = 60
      if (input === 'touch') {
        fireEvent.touchMove(scroller, { touches: [{ clientY: 260 }] })
        fireEvent.touchEnd(scroller)
      } else {
        fireEvent.wheel(scroller, { deltaY: -120 })
      }
      fireEvent.scroll(scroller)

      await act(async () => { resolveLoad(); await Promise.resolve() })
      act(() => hook.rerender({ rowKeys: ['older-1', 'older-2', 'row-1', 'row-2'] }))
      expect(scroller.scrollTop).toBe(375)
      hook.unmount()
      scroller.remove()
    },
  )

  it('cancels in-flight history anchor restoration on a downward touchmove', async () => {
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'row-1'
    row.getBoundingClientRect = () => ({
      top: 80, bottom: 160, left: 0, right: 800, width: 800, height: 80, x: 0, y: 80, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('hist-touch-down', { onLoadOlder, rowKeys }),
      { initialProps: { rowKeys: ['row-1'] } },
    )
    act(() => hook.result.current.attachContent(content))
    content.getBoundingClientRect = () => ({ top: -scroller.scrollTop }) as DOMRect
    hook.result.current.virtualizerRef.current = virtualHandle(index => index * 200)
    scroller.scrollTop = 80
    fireEvent.scroll(scroller)

    act(() => hook.result.current.loadOlder())
    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] })
    fireEvent.touchMove(scroller, { touches: [{ clientY: 160 }] })
    fireEvent.touchEnd(scroller)
    await act(async () => { resolveLoad(); await Promise.resolve() })
    act(() => hook.rerender({ rowKeys: ['older', 'row-1'] }))
    expect(scroller.scrollTop).toBe(80)
    hook.unmount()
    scroller.remove()
  })

  it.each(['row-1', 'regrouped'])('re-aligns a flat-mode history anchor after content-visibility layout settles: %s', async (key) => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    let resolveLoad!: () => void
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => { resolveLoad = resolve }))
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    let scrollHeight = 1_000
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { get: () => scrollHeight, configurable: true },
    })
    scroller.getBoundingClientRect = () => ({
      top: 0, bottom: 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: 0, toJSON() {},
    })
    const content = document.createElement('div')
    const row = document.createElement('div')
    row.dataset.slot = 'thread-row'
    row.dataset.rowKey = 'row-1'
    let rowDocTop = 80
    row.getBoundingClientRect = () => ({
      top: rowDocTop - scroller.scrollTop, bottom: rowDocTop + 80 - scroller.scrollTop,
      left: 0, right: 800, width: 800, height: 80, x: 0, y: rowDocTop - scroller.scrollTop, toJSON() {},
    })
    content.append(row)
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('flat-settle', {
        onLoadOlder, rowKeys, rowIdentities: rowKeys.map(k => k === 'older-1' ? 'older' : 'entry-1'),
      }),
      { initialProps: { rowKeys: ['row-1'] } },
    )
    act(() => hook.result.current.attachContent(content))
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)

    act(() => hook.result.current.loadOlder())
    await act(async () => { resolveLoad(); await Promise.resolve() })
    // Prepend pushes row-1 down by estimated 2000px initially.
    scrollHeight = 3_000
    rowDocTop = 2_080
    row.dataset.rowKey = key
    act(() => hook.rerender({ rowKeys: ['older-1', key] }))
    expect(scroller.scrollTop).toBe(2_000)

    // After jumping to scrollTop=2000, newly visible prepended rows settle 24px shorter than their intrinsic estimate.
    rowDocTop = 2_056
    act(() => { frames.shift()?.(0) })
    expect(scroller.scrollTop).toBe(1_976)
    expect(row.getBoundingClientRect().top).toBe(80)
    act(() => { frames.shift()?.(0) })
    hook.unmount()
    scroller.remove()
  })
})

describe('useThreadScroll — jump to latest', () => {
  function attachScroller(options: Parameters<typeof useThreadScroll>[1] = {}) {
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    const scrollTo = vi.fn()
    scroller.scrollTo = scrollTo
    const content = document.createElement('div')
    scroller.append(content)
    const hook = renderHook(() => useThreadScroll('jump-run', options))
    act(() => hook.result.current.attachContent(content))
    scroller.scrollTop = 80
    return { scroller, scrollTo, hook }
  }

  it('keeps the assistant row at the top when reflow exposes a fraction of the preceding message', () => {
    let resize!: ResizeObserverCallback
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const { scroller, hook } = attachScroller({ rowKeys: ['user', 'assistant'] })
    const content = scroller.firstElementChild!
    let boundary = 275
    const findItemIndex = (top: number) => top < boundary ? 0 : 1
    hook.result.current.virtualizerRef.current = { ...virtualHandle(index => index * boundary), findItemIndex }
    fireEvent.wheel(scroller, { deltaY: -120 })
    scroller.scrollTop = boundary
    fireEvent.scroll(scroller)

    // The column narrows before virtua measures the taller row.
    Object.defineProperty(content, 'clientWidth', { value: 612, configurable: true })
    act(() => resize([], {} as ResizeObserver))
    expect(scroller.scrollTop).toBe(275)

    // The row grows by 22.390625 CSS px; the browser applies a 22 px scroll.
    boundary = 297.390625
    scroller.scrollTop = 297
    act(() => resize([], {} as ResizeObserver))
    expect(scroller.scrollTop).toBeGreaterThanOrEqual(boundary)
    expect(scroller.scrollTop - boundary).toBeLessThan(1)

    // A reader who scrolls back onto the preceding row owns that position.
    scroller.scrollTop = 297
    fireEvent.scroll(scroller)
    Object.defineProperty(content, 'clientWidth', { value: 620 })
    act(() => resize([], {} as ResizeObserver))
    expect(scroller.scrollTop).toBe(297)
  })

  it('pins the viewport through the programmatic offset path, not native smooth scroll', async () => {
    const { scroller, scrollTo, hook } = attachScroller()

    await act(async () => {
      hook.result.current.jumpToLatest()
      await Promise.resolve()
    })

    expect(scrollTo).not.toHaveBeenCalled()
    expect(scroller.scrollTop).toBe(600)
    hook.unmount()
    scroller.remove()
  })

  it('focuses a target that mounts after the jump (#1495)', async () => {
    const { scroller, hook } = attachScroller()
    document.body.append(scroller)
    await act(async () => {
      hook.result.current.jumpToLatest((root) => root.querySelector<HTMLElement>('[data-testid="late"]'))
      await Promise.resolve()
    })
    const late = document.createElement('button')
    late.dataset.testid = 'late'
    await act(async () => { scroller.append(late) })
    expect(document.activeElement).toBe(late)
    hook.unmount()
    scroller.remove()
  })

  it('a jump settling after a task change never focuses the new task (#1495)', async () => {
    let settle: () => void = () => {}
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 1_000 } })
    const content = document.createElement('div')
    scroller.append(content)
    document.body.append(scroller)
    const hook = renderHook(({ viewKey }) => useThreadScroll(viewKey, {
      onJumpToLatest: () => new Promise<void>((resolve) => { settle = resolve }),
    }), { initialProps: { viewKey: 'task-a:main' } })
    act(() => hook.result.current.attachContent(content))
    act(() => { hook.result.current.jumpToLatest((root) => root.querySelector<HTMLElement>('[data-testid="answer"]')) })
    hook.rerender({ viewKey: 'task-b:main' })
    const answer = document.createElement('button')
    answer.dataset.testid = 'answer'
    content.append(answer)
    await act(async () => { settle(); await Promise.resolve() })
    expect(document.activeElement).not.toBe(answer)
    hook.unmount()
    scroller.remove()
  })

  it('a jump settling after its thread unmounts focuses only a remount of the same task (#1495)', async () => {
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, { clientHeight: { value: 400 }, scrollHeight: { value: 1_000 } })
    document.body.append(scroller)
    const mount = (viewKey: string, onJumpToLatest?: () => Promise<void>) => {
      const content = document.createElement('div')
      scroller.append(content)
      const hook = renderHook(() => useThreadScroll(viewKey, onJumpToLatest ? { onJumpToLatest } : {}))
      act(() => hook.result.current.attachContent(content))
      return { hook, content }
    }
    const answer = (content: HTMLElement) => {
      const button = document.createElement('button')
      button.dataset.testid = 'answer'
      content.append(button)
      return button
    }
    const target = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-testid="answer"]')
    for (const next of ['task-b:main', 'task-a:main']) {
      let settle: () => void = () => {}
      const a = mount('task-a:main', () => new Promise<void>((resolve) => { settle = resolve }))
      act(() => { a.hook.result.current.jumpToLatest(target) })
      // The history reset unmounts the thread; the destination mounts in the same shell.
      a.hook.unmount()
      a.content.remove()
      const b = mount(next)
      const button = answer(b.content)
      await act(async () => { settle(); await Promise.resolve() })
      if (next === 'task-a:main') expect(document.activeElement).toBe(button)
      else expect(document.activeElement).not.toBe(button)
      b.hook.unmount()
      b.content.remove()
      ;(document.activeElement as HTMLElement | null)?.blur()
    }
    scroller.remove()
  })

  it('a focus target that returns false cancels the late focus (#1495)', async () => {
    const { scroller, hook } = attachScroller()
    document.body.append(scroller)
    let cancelled = false
    const target = vi.fn((root: HTMLElement) => cancelled ? false : root.querySelector<HTMLElement>('[data-testid="late"]'))
    await act(async () => {
      hook.result.current.jumpToLatest(target)
      await Promise.resolve()
    })
    cancelled = true
    await act(async () => { scroller.append(document.createElement('span')) })
    const calls = target.mock.calls.length
    cancelled = false
    const late = document.createElement('button')
    late.dataset.testid = 'late'
    await act(async () => { scroller.append(late) })
    expect(document.activeElement).not.toBe(late)
    expect(target).toHaveBeenCalledTimes(calls)
    hook.unmount()
    scroller.remove()
  })

  it('a wheel-up gesture drops a pending focus target (#1495)', async () => {
    const { scroller, hook } = attachScroller()
    document.body.append(scroller)
    await act(async () => {
      hook.result.current.jumpToLatest((root) => root.querySelector<HTMLElement>('[data-testid="late"]'))
      await Promise.resolve()
    })
    fireEvent.wheel(scroller, { deltaY: -10 })
    const late = document.createElement('button')
    late.dataset.testid = 'late'
    await act(async () => { scroller.append(late) })
    expect(document.activeElement).not.toBe(late)
    hook.unmount()
    scroller.remove()
  })

  it('re-pins after the refreshed tail grows past the first animation frame', async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    const { scroller, hook } = attachScroller({ onJumpToLatest: () => Promise.resolve() })

    act(() => { hook.result.current.jumpToLatest() })
    await act(async () => { await Promise.resolve() })
    expect(frames).toHaveLength(1)

    act(() => { frames.shift()?.(0) })
    expect(scroller.scrollTop).toBe(600)

    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 2_400 })
    expect(frames).toHaveLength(1)
    act(() => { frames.shift()?.(0) })
    expect(scroller.scrollTop).toBe(2_000)

    hook.unmount()
    scroller.remove()
  })

  it('does not steal a restored offset when the row list changes', () => {
    saveThreadScroll('jump-run', { top: 220, atBottom: false })
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      clientHeight: { value: 400, configurable: true },
      scrollHeight: { value: 1_000, configurable: true },
    })
    const content = document.createElement('div')
    scroller.append(content)
    const hook = renderHook(
      ({ rowKeys }: { rowKeys: string[] }) => useThreadScroll('jump-run', { rowKeys }),
      { initialProps: { rowKeys: ['older', 'mid'] } },
    )
    act(() => hook.result.current.attachContent(content))
    expect(scroller.scrollTop).toBe(220)

    act(() => hook.rerender({ rowKeys: ['older', 'mid', 'live'] }))
    expect(scroller.scrollTop).toBe(220)
    hook.unmount()
  })

  it('gives virtua the new offset when it pins a virtualized thread', async () => {
    const { scroller, scrollTo, hook } = attachScroller()
    document.body.append(scroller)
    const offsets: number[] = []
    scroller.addEventListener('scroll', () => offsets.push(scroller.scrollTop))
    hook.result.current.virtualizerRef.current = virtualHandle(() => 0)

    await act(async () => {
      hook.result.current.jumpToLatest()
      await Promise.resolve()
    })

    expect(scrollTo).not.toHaveBeenCalled()
    expect(scroller.scrollTop).toBe(600)
    expect(offsets).toContain(600)
    hook.unmount()
    scroller.remove()
  })
})

describe('useThreadScroll — route arrival (#761)', () => {
  function ArrivalHarness({ viewKey }: { viewKey: string }) {
    const controls = useThreadScroll(viewKey)
    return (
      <main
        ref={(element) => {
          if (element) {
            Object.defineProperties(element, {
              scrollTop: { value: element.scrollTop, writable: true, configurable: true },
              clientHeight: { value: 500, configurable: true },
              scrollHeight: { value: 2_000, configurable: true },
            })
          }
        }}
        data-slot="main"
      >
        <div ref={controls.attachContent} />
      </main>
    )
  }

  it('restores an away-from-tail destination before passive effects observe it', () => {
    saveThreadScroll('run-a:main', { top: 640, atBottom: false })

    render(<ArrivalHarness viewKey="run-a:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(640)
  })

  it('lands a live-tail destination at the bottom before passive effects observe it', () => {
    saveThreadScroll('run-b:main', { top: 120, atBottom: true })

    render(<ArrivalHarness viewKey="run-b:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(1_500)
  })

  it('re-applies the destination owner when the task id changes in place', () => {
    saveThreadScroll('run-a:main', { top: 640, atBottom: false })
    saveThreadScroll('run-b:main', { top: 920, atBottom: false })
    const view = render(<ArrivalHarness viewKey="run-a:main" />)

    view.rerender(<ArrivalHarness viewKey="run-b:main" />)

    expect((document.querySelector('[data-slot="main"]') as HTMLElement).scrollTop).toBe(920)
  })
})

describe('#795 compatible measurement replay with the real virtua handle', () => {
  function seed(runId = 'revisit:main', atBottom = false, itemSize = 180) {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    const full = rows(400)
    let seedHandle: VirtualizerHandle | null = null
    const tree = render(<Virtualizer itemSize={itemSize} ref={handle => { seedHandle = handle }}>{full.map(row => <div key={row.key}>{row.node}</div>)}</Virtualizer>)
    const snapshot = seedHandle!.cache
    tree.unmount()
    saveThreadMeasurements(runId, { rows: 400, cache: snapshot, rowKeys: full.map(row => row.key) })
    saveThreadScroll(runId, { top: 9000, atBottom })
    return full
  }
  function replay(initial: ThreadRow[], initialKey = 'revisit:main') {
    let current: ReturnType<typeof useThreadScroll>
    function Replay({ items, viewKey }: { items: ThreadRow[]; viewKey: string }) {
      const controls = useThreadScroll(viewKey, { rowKeys: items.map(row => row.key), onLoadOlder: async () => {} })
      current = controls
      return <main data-slot="main"><ThreadRows runId={viewKey} rows={items} mode="virtual" controls={controls} /></main>
    }
    const view = render(<Replay items={initial} viewKey={initialKey} />)
    Object.defineProperties(document.querySelector('[data-slot="main"]')!, {
      scrollTop: { value: 9000, writable: true, configurable: true },
      clientHeight: { value: 500, configurable: true }, scrollHeight: { value: 100000, configurable: true },
    })
    return { ...view, controls: () => current!, main: () => document.querySelector('[data-slot="main"]')!,
      commit: (items: ThreadRow[], viewKey = initialKey) => view.rerender(<Replay items={items} viewKey={viewKey} />) }
  }

  it('restores saved item geometry when a partial virtual replay reaches its original list', () => {
    // Removing deferred adoption leaves item 123 at the fresh estimate, not 180px.
    const full = seed(), view = replay(full.slice(0, 350))
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    expect(view.controls().virtualizerRef.current!.getItemOffset(123)).toBe(22140)
  })

  function scrollbar(main: Element, side: 'left' | 'right' = 'right') {
    const element = main as HTMLElement
    element.style.border = '2px solid'
    element.getBoundingClientRect = () => ({ left: 100, right: 420, top: 50, bottom: 554, width: 320, height: 504 } as DOMRect)
    Object.defineProperties(element, {
      offsetWidth: { value: 320, configurable: true },
      clientWidth: { value: 300, configurable: true },
      clientLeft: { value: side === 'left' ? 18 : 2, configurable: true },
      clientTop: { value: 2, configurable: true },
    })
    return side === 'left' ? 110 : 410
  }
  function pointerDown(node: Element, clientX: number, pointerType = 'mouse', button = 0) {
    const event = new MouseEvent('pointerdown', { bubbles: true, clientX, clientY: 100, button })
    Object.defineProperty(event, 'pointerType', { value: pointerType })
    fireEvent(node, event)
  }

  it.each(['row', 'button', 'selection', 'viewport', 'touch'])(
    'keeps delayed measurement adoption after a %s press', target => {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main()
      scrollbar(main)
      const node = target === 'viewport' || target === 'touch' ? main : document.createElement(target === 'button' ? 'button' : 'span')
      if (node !== main) main.querySelector('[data-slot="thread-rows"]')!.append(node)
      act(() => {
        pointerDown(node, target === 'touch' ? 410 : 150, target === 'touch' ? 'touch' : 'mouse')
        if (target === 'selection') {
          // Selection can autoscroll; it is not a native scrollbar grab.
          main.scrollTop = 8000
          fireEvent.scroll(main)
        }
        fireEvent.pointerUp(window)
      })
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(true)
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
      expect(view.controls().virtualizerRef.current!.getItemOffset(123)).toBe(22140)
    },
  )

  it.each(['left', 'right'] as const)('cancels delayed adoption on the %s scrollbar, including at the tail', side => {
    for (const top of [9000, 99500]) {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main() as HTMLElement
      const x = scrollbar(main, side)
      main.scrollTop = top
      pointerDown(main, x)
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(false)
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
      view.unmount()
      clearThreadScrollCaches()
    }
  })

  it.each(['border', 'secondary button', 'horizontal gutter', 'no overflow'])(
    'keeps delayed adoption for a %s pointer action', target => {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main() as HTMLElement
      const x = scrollbar(main)
      if (target === 'no overflow') Object.defineProperty(main, 'scrollHeight', { value: 500, configurable: true })
      const event = new MouseEvent('pointerdown', {
        bubbles: true, clientX: target === 'border' ? 419 : x,
        clientY: target === 'horizontal gutter' ? 553 : 100,
        button: target === 'secondary button' ? 2 : 0,
      })
      fireEvent(main, event)
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(true)
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    },
  )

  function overlayScrollbar(main: Element) {
    scrollbar(main)
    Object.defineProperties(main, {
      clientWidth: { value: 316, configurable: true },
      clientLeft: { value: 2, configurable: true },
    })
  }

  it.each(['up', 'down'])(
    'cancels delayed adoption after a held overlay scrollbar moves %s', direction => {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main() as HTMLElement
      overlayScrollbar(main)
      pointerDown(main, 414)
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(true)
      act(() => {
        main.scrollTop = direction === 'up' ? 8000 : 10000
        fireEvent.scroll(main)
      })
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(false)
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
      expect(main.scrollTop).toBe(direction === 'up' ? 8000 : 10000)
    },
  )

  it('keeps cancelled overlay geometry on detach instead of reviving the original candidate', () => {
    const full = seed(), view = replay(full.slice(0, 350)), main = view.main() as HTMLElement
    overlayScrollbar(main)
    pointerDown(main, 414)
    act(() => { main.scrollTop = 8000; fireEvent.scroll(main) })
    view.unmount()
    const returned = replay(full)
    expect(returned.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it.each(['no movement', 'pointerup', 'pointercancel', 'content selection', 'touch press', 'secondary button'])(
    'keeps delayed overlay restoration after %s', scenario => {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main() as HTMLElement
      overlayScrollbar(main)
      const node = scenario === 'content selection' ? main.querySelector('[data-slot="thread-rows"]')! : main
      pointerDown(node, 414, scenario === 'touch press' ? 'touch' : 'mouse', scenario === 'secondary button' ? 2 : 0)
      act(() => {
        if (scenario === 'pointerup' || scenario === 'pointercancel') fireEvent(window, new Event(scenario))
        if (scenario !== 'no movement') main.scrollTop = 8000
        fireEvent.scroll(main)
      })
      expect(view.controls().ownsMeasurementRestore('revisit:main')).toBe(true)
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    },
  )

  it('unpins an overlay drag up from the tail before subsequent growth', () => {
    const main = document.createElement('main'), content = document.createElement('div')
    main.dataset.slot = 'main'
    main.append(content)
    document.body.append(main)
    Object.defineProperties(main, {
      clientHeight: { value: 500, configurable: true }, scrollHeight: { value: 100000, configurable: true },
    })
    const hook = renderHook(() => useThreadScroll('overlay-tail'))
    act(() => hook.result.current.attachContent(content))
    expect(main.scrollTop).toBe(99500)
    overlayScrollbar(main)
    pointerDown(main, 414)
    act(() => { main.scrollTop = 99000; fireEvent.scroll(main); hook.result.current.restickIfStuck() })
    expect(main.scrollTop).toBe(99000)
    hook.unmount()
    main.remove()
  })

  it('keeps the complete candidate on detach after pressing transcript content', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    fireEvent.pointerDown(view.main().querySelector('[data-slot="thread-rows"]')!)
    view.unmount()
    const returned = replay(full)
    expect(returned.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
  })

  it('keeps the original complete candidate when leaving during a partial restore', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    view.unmount()
    // A partial detach must not replace the saved full cache needed on the next return.
    const returned = replay(full)
    expect(returned.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
  })

  it.each(['wheel up', 'wheel down', 'touch up', 'touch down', 'key up', 'key down', 'scrollbar', 'Jump', 'row jump', 'history'])(
    'does not replace reader geometry after %s cancels the original arrival', async intent => {
      const full = seed(), view = replay(full.slice(0, 350)), main = view.main()
      if (intent.startsWith('wheel')) fireEvent.wheel(main, { deltaY: intent.endsWith('up') ? -120 : 120 })
      else if (intent.startsWith('touch')) {
        fireEvent.touchStart(main, { touches: [{ clientY: 100 }] })
        fireEvent.touchMove(main, { touches: [{ clientY: intent.endsWith('up') ? 120 : 80 }] })
      } else if (intent.startsWith('key')) fireEvent.keyDown(main, { key: intent.endsWith('up') ? 'ArrowUp' : 'ArrowDown' })
      else if (intent === 'scrollbar') pointerDown(main, scrollbar(main))
      else await act(async () => {
        if (intent === 'Jump') view.controls().jumpToLatest()
        else if (intent === 'row jump') view.controls().jumpToRow('row-120', 120)
        else view.controls().loadOlder()
      })
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
    },
  )

  it('keeps native pixel reach separate from user cancellation', () => {
    const callbacks: Array<{ callback: ResizeObserverCallback; elements: Element[] }> = []
    vi.stubGlobal('ResizeObserver', class {
      private entry: { callback: ResizeObserverCallback; elements: Element[] }
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, elements: [] }; callbacks.push(this.entry) }
      observe(element: Element) { this.entry.elements.push(element) }
      unobserve() {}
      disconnect() {}
    })
    const full = seed(), view = replay(full.slice(0, 350)), main = view.main()
    Object.defineProperties(main, { scrollHeight: { value: 20000, configurable: true }, clientHeight: { value: 500, configurable: true } })
    act(() => {
      for (const entry of callbacks) if (entry.elements.some(el => el.getAttribute('data-slot') === 'thread-rows')) {
        entry.callback([], {} as ResizeObserver)
      }
      fireEvent.scroll(main)
    })
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
  })

  it('keeps the original scroll memory when a fresh prefix reaches its pixel before leaving again', () => {
    const callbacks: Array<{ callback: ResizeObserverCallback; elements: Element[] }> = []
    vi.stubGlobal('ResizeObserver', class {
      private entry: { callback: ResizeObserverCallback; elements: Element[] }
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, elements: [] }; callbacks.push(this.entry) }
      observe(element: Element) { this.entry.elements.push(element) }
      unobserve() {}
      disconnect() {}
    })
    const full = seed(), view = replay(full.slice(0, 350)), main = view.main()
    // Native estimates can put the saved pixel at the prefix tail without user intent.
    Object.defineProperties(main, { scrollHeight: { value: 9500, configurable: true }, clientHeight: { value: 500, configurable: true } })
    act(() => {
      for (const entry of callbacks) if (entry.elements.some(el => el.getAttribute('data-slot') === 'thread-rows')) {
        entry.callback([], {} as ResizeObserver)
      }
      fireEvent.scroll(main)
    })
    expect(readThreadScroll('revisit:main')).toEqual({ top: 9000, atBottom: false })
    view.unmount()
    const returned = replay(full)
    expect(returned.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    expect(readThreadScroll('revisit:main')).toEqual({ top: 9000, atBottom: false })
  })

  it('keeps saving native scroll corrections after an immediate compatible arrival', () => {
    const callbacks: Array<{ callback: ResizeObserverCallback; elements: Element[] }> = []
    vi.stubGlobal('ResizeObserver', class {
      private entry: { callback: ResizeObserverCallback; elements: Element[] }
      constructor(callback: ResizeObserverCallback) { this.entry = { callback, elements: [] }; callbacks.push(this.entry) }
      observe(element: Element) { this.entry.elements.push(element) }
      unobserve() {}
      disconnect() {}
    })
    const full = seed(), view = replay(full), main = view.main() as HTMLElement
    act(() => {
      for (const entry of callbacks) if (entry.elements.some(el => el.getAttribute('data-slot') === 'thread-rows')) {
        entry.callback([], {} as ResizeObserver)
      }
      main.scrollTop = 9600
      fireEvent.scroll(main)
    })
    expect(readThreadScroll('revisit:main')).toEqual({ top: 9600, atBottom: false })
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
  })

  it('rejects a same-count different list and never adopts it on a later matching commit', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    view.commit(full.map((row, index) => index === 350 ? { ...row, key: 'different-history' } : row))
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it('abandons an incompatible prepend/eviction prefix before the count catches up', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    view.commit([{ key: 'older', node: <p>older page</p> }, ...full.slice(0, 349)])
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it('adopts only once and preserves the native child through repeated commits and append/prepend/eviction', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    view.commit(full)
    const adopted = view.controls().virtualizerRef.current!
    expect(adopted.getItemSize(123)).toBe(180)
    view.commit([...full])
    view.commit([...full, { key: 'live', node: <p>live message</p> }])
    view.commit([{ key: 'older', node: <p>older history</p> }, ...full])
    view.commit(full)
    // A second child remount discards its current measurements and native scroll owner.
    expect(view.controls().virtualizerRef.current).toBe(adopted)
    expect(adopted.getItemSize(123)).toBe(180)
  })

  it('never applies the smaller saved snapshot if replay appends beyond its original count', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    view.commit([...full, { key: 'live', node: <p>live message</p> }])
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it('uses an immediate compatible cache but keeps that geometry through repeated commits and append/prepend/eviction', () => {
    const full = seed(), view = replay(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    view.commit([...full])
    view.commit([...full, { key: 'live', node: <p>live message</p> }])
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    view.commit([{ key: 'older', node: <p>older history</p> }, ...full])
    expect(view.controls().virtualizerRef.current!.getItemSize(124)).toBe(180)
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
  })

  it('does not adopt delayed measurements for a reader arriving at the live tail', () => {
    const full = seed('revisit:main', true), view = replay(full.slice(0, 350))
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it('cannot import another run/view candidate after navigation', () => {
    const full = seed(), view = replay(full.slice(0, 350))
    saveThreadScroll('other:panel', { top: 4000, atBottom: false })
    view.commit(full.slice(0, 350), 'other:panel')
    view.commit(full, 'other:panel')
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })

  it('retains the departing candidate through partial A → B → full A on a reused route hook', () => {
    const full = seed()
    seed('other:main', false, 260)
    const view = replay(full.slice(0, 350))
    view.commit(full.slice(0, 350), 'other:main')
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(260)
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(180)
    expect(view.controls().virtualizerRef.current!.getItemOffset(123)).toBe(22140)
    view.commit(full, 'other:main')
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).toBe(260)
  })

  it.each(['wheel', 'Jump'])(
    'saves the cancelled departure normally after %s before partial A → B → full A', async intent => {
      const full = seed(), view = replay(full.slice(0, 350))
      if (intent === 'wheel') fireEvent.wheel(view.main(), { deltaY: -120 })
      else await act(async () => { view.controls().jumpToLatest() })
      view.commit(full.slice(0, 350), 'other:main')
      view.commit(full)
      expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
    },
  )

  it('keeps fresh geometry without a saved candidate or before the exact full count', () => {
    vi.stubGlobal('requestAnimationFrame', () => 1)
    const full = rows(400), view = replay(full.slice(0, 350))
    view.commit(full)
    expect(view.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
    view.unmount()
    clearThreadScrollCaches()
    seed()
    const partial = replay(full.slice(0, 350))
    partial.commit(full.slice(0, 399))
    expect(partial.controls().virtualizerRef.current!.getItemSize(123)).not.toBe(180)
  })
})

// hearsay-tools/cezarion#1601: Session activity folds while the reader scrolls up and restores on
// the way down. Only the reader's own movement counts, so a pinned replay never folds it.
describe('useThreadScroll — reader scroll signals (#1601)', () => {
  function readerScroller(scrollHeight = 2_000) {
    const scroller = document.createElement('main')
    scroller.dataset.slot = 'main'
    Object.defineProperties(scroller, {
      // Arrival pins to the tail, with room to read up and down away from it.
      scrollTop: { value: 0, writable: true },
      clientHeight: { value: 400 },
      scrollHeight: { value: scrollHeight },
    })
    const content = document.createElement('div')
    scroller.append(content)
    const hook = renderHook(() => useThreadScroll('reader-run'))
    act(() => hook.result.current.attachContent(content))
    const events: ReaderScrollEvent[] = []
    const unsubscribe = hook.result.current.subscribeReaderScroll((event) => events.push(event))
    const moveTo = (top: number) => {
      scroller.scrollTop = top
      fireEvent.scroll(scroller)
    }
    return { scroller, hook, events, unsubscribe, moveTo }
  }

  it('reports an upward reader scroll with its distance from the bottom', () => {
    const { scroller, events, moveTo } = readerScroller()
    fireEvent.wheel(scroller, { deltaY: -120 })
    moveTo(1480)
    expect(events).toEqual([{ direction: 'up', distanceFromBottom: 120 }])
  })

  it('ignores virtualizer compensation opposite to the latest wheel gesture', () => {
    const { scroller, events, moveTo } = readerScroller(4_000)
    fireEvent.wheel(scroller, { deltaY: -120 })
    moveTo(600)
    expect(events.map((event) => event.direction)).toEqual(['up'])
    moveTo(630)
    expect(events.map((event) => event.direction)).toEqual(['up'])
  })

  it('ignores movement without a reader gesture', () => {
    const { events, moveTo } = readerScroller()
    moveTo(1300)
    moveTo(1600)
    expect(events).toEqual([])
  })

  it('reports a direction only after it has travelled past the slop, and restarts on a reversal', () => {
    const { scroller, events, moveTo } = readerScroller()
    fireEvent.wheel(scroller, { deltaY: -10 })
    moveTo(1590)
    expect(events).toEqual([])
    moveTo(1000)
    expect(events.map((event) => event.direction)).toEqual(['up'])
    fireEvent.wheel(scroller, { deltaY: 10 })
    moveTo(1010)
    moveTo(1020)
    expect(events).toHaveLength(1)
    // The reversal restarts the count: 10 px back up is still inside the slop.
    fireEvent.wheel(scroller, { deltaY: -10 })
    moveTo(1010)
    expect(events).toHaveLength(1)
    moveTo(990)
    expect(events.map((event) => event.direction)).toEqual(['up', 'up'])
  })

  it('reports down, then tail, when the reader scrolls back to the live tail', () => {
    const { scroller, events, moveTo } = readerScroller()
    fireEvent.wheel(scroller, { deltaY: -200 })
    moveTo(1400)
    fireEvent.wheel(scroller, { deltaY: 200 })
    moveTo(1600)
    expect(events.map((event) => event.direction)).toEqual(['up', 'down', 'tail'])
  })

  it('measures the tail after Activity restores so its resize does not move the reader again', () => {
    const resizeCallbacks: ResizeObserverCallback[] = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback) }
      observe() {}
      disconnect() {}
    })
    function ReadingThread() {
      const [open, setOpen] = useState(true)
      const controls = useThreadScroll('restoring-activity')
      useLayoutEffect(() => controls.subscribeReaderScroll(event => {
        setOpen(event.direction !== 'up')
      }), [controls.subscribeReaderScroll])
      return <main data-slot="main" ref={element => {
        if (!element) return
        Object.defineProperties(element, {
          clientHeight: { configurable: true, value: 400 },
          scrollHeight: { configurable: true, get: () =>
            element.querySelector('[data-slot="thread-dock"]')?.getAttribute('data-open') === 'true' ? 2180 : 2000 },
        })
      }}>
        <div data-route="task-thread">
          <div ref={controls.attachContent} />
          <div data-slot="thread-dock" data-open={open} />
        </div>
      </main>
    }
    render(<ReadingThread />)
    const main = document.querySelector<HTMLElement>('[data-slot="main"]')!
    fireEvent.wheel(main, { deltaY: -600 })
    main.scrollTop = 1000
    fireEvent.scroll(main)
    expect(main.scrollHeight).toBe(2000)

    fireEvent.wheel(main, { deltaY: 600 })
    main.scrollTop = 1600 // The folded footer's bottom; restoration adds another 180 px.
    fireEvent.scroll(main)
    expect(main.scrollHeight).toBe(2180)
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver)
    })
    expect(main.scrollTop).toBe(1600)
  })

  it('reports tail for Jump to latest', async () => {
    const { scroller, hook, events, moveTo } = readerScroller()
    fireEvent.wheel(scroller, { deltaY: -200 })
    moveTo(1400)
    await act(async () => {
      hook.result.current.jumpToLatest()
      await Promise.resolve()
    })
    expect(events.at(-1)).toEqual({ direction: 'tail' })
  })

  it('stops reporting after unsubscribe', () => {
    const { scroller, events, unsubscribe, moveTo } = readerScroller()
    unsubscribe()
    fireEvent.wheel(scroller, { deltaY: -120 })
    moveTo(1480)
    expect(events).toEqual([])
  })
})
