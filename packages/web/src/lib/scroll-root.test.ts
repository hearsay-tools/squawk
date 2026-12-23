// @vitest-environment jsdom -- uses document
import { afterEach, expect, it, vi } from 'vitest'

import { observeLayoutShift } from './scroll-root'

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

/** A ResizeObserver stand-in that records what it watches and lets the test fire it. */
function stubResizeObserver() {
  const observed: Element[] = []
  const callbacks: Array<() => void> = []
  const disconnect = vi.fn()
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { callbacks.push(callback) }
    observe(node: Element) { observed.push(node) }
    disconnect = disconnect
  })
  return { observed, fire: () => callbacks.forEach((callback) => callback()), disconnect }
}

it('watches the element and every element up to its scroller, so content above that grows moves it (hearsay-tools/squawk#4852)', () => {
  const resize = stubResizeObserver()
  const scroller = document.createElement('main')
  const workbench = document.createElement('div')
  const list = document.createElement('div')
  workbench.append(list)
  scroller.append(workbench)
  document.body.append(scroller)
  const onShift = vi.fn()

  const stop = observeLayoutShift(list, scroller, onShift)
  expect(resize.observed).toEqual([list, workbench])

  resize.fire()
  expect(onShift).toHaveBeenCalledTimes(1)
  stop()
  expect(resize.disconnect).toHaveBeenCalledTimes(1)
})

it('does nothing without an element or a ResizeObserver', () => {
  vi.stubGlobal('ResizeObserver', undefined)
  const onShift = vi.fn()
  observeLayoutShift(document.createElement('div'), null, onShift)()
  observeLayoutShift(null, null, onShift)()
  expect(onShift).not.toHaveBeenCalled()
})
