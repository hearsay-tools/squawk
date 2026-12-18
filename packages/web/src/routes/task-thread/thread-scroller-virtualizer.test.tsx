import { cleanup, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const virtualizerProbe = vi.hoisted(() => ({
  props: undefined as Record<string, unknown> | undefined,
  mounts: 0,
}))

vi.mock('virtua', async () => {
  const React = await vi.importActual<typeof import('react')>('react')

  const Virtualizer = React.forwardRef((props: Record<string, unknown>, ref) => {
    React.useEffect(() => {
      virtualizerProbe.mounts += 1
    }, [])
    virtualizerProbe.props = props
    React.useImperativeHandle(ref, () => ({
      cache: {} as never,
      scrollOffset: 0,
      scrollSize: 0,
      viewportSize: 0,
      findItemIndex: () => 0,
      getItemOffset: () => 0,
      getItemSize: () => 0,
      scrollToIndex: () => {},
      scrollTo: () => {},
      scrollBy: () => {},
    }), [])
    return React.createElement('div', null, props.children as React.ReactNode)
  })

  return { Virtualizer }
})

import { ThreadRows, useThreadScroll, type ThreadRow } from './thread-scroller'
import {
  clearThreadScrollCaches,
  saveThreadMeasurements,
} from './thread-scroll'

afterEach(() => {
  cleanup()
  clearThreadScrollCaches()
})

const rows = (count: number): ThreadRow[] =>
  Array.from({ length: count }, (_, index) => ({ key: `row-${index}`, node: <p>row {index}</p> }))

describe('virtualized history prepend', () => {
  beforeEach(() => {
    virtualizerProbe.props = undefined
    virtualizerProbe.mounts = 0
  })

  it('shifts measurements for history prepends, but not live appends', () => {
    const controls = renderHook(() => useThreadScroll('r1')).result.current

    const initial = rows(400)
    const tree = (items: ThreadRow[]) => (
      <main data-slot="main">
        <ThreadRows runId="r1" rows={items} mode="virtual" controls={controls} />
      </main>
    )
    const view = render(tree(initial))

    expect(virtualizerProbe.props?.shift).toBe(false)
    const older = [{ key: 'older', node: <p>older page</p> }, ...initial]
    view.rerender(tree(older))
    expect(virtualizerProbe.props?.shift).toBe(true)
    view.rerender(tree([...older, { key: 'new', node: <p>live tool</p> }]))
    expect(virtualizerProbe.props?.shift).toBe(false)
    // Removing from the end is ordinary forward sizing; evicting an older page shifts.
    view.rerender(tree(older))
    expect(virtualizerProbe.props?.shift).toBe(false)
    view.rerender(tree(initial))
    expect(virtualizerProbe.props?.shift).toBe(true)
    // History can arrive after a stable task prompt: this is a middle insertion,
    // so the prefix must keep its measured size rather than shifting the whole cache.
    view.rerender(tree([initial[0]!, { key: 'middle', node: <p>older page</p> }, ...initial.slice(1)]))
    expect(virtualizerProbe.props?.shift).toBe(false)
    view.rerender(tree([{ key: 'replacement', node: <p>different transcript</p> }]))
    expect(virtualizerProbe.props?.shift).toBe(false)
  })

  it('changes virtualizer ownership before rendering a cached destination thread', () => {
    const firstCache = { sizes: [48] } as never
    const destinationCache = { sizes: [72] } as never
    saveThreadMeasurements('run-a', { rows: 400, cache: firstCache })
    saveThreadMeasurements('run-b', { rows: 400, cache: destinationCache })
    const controls = renderHook(() => useThreadScroll('run-b')).result.current
    const tree = (runId: string) => (
      <main data-slot="main">
        <ThreadRows runId={runId} rows={rows(400)} mode="virtual" controls={controls} />
      </main>
    )
    const view = render(tree('run-a'))
    expect(virtualizerProbe.props?.cache).toBe(firstCache)

    view.rerender(tree('run-b'))

    expect(virtualizerProbe.props?.cache).toBe(destinationCache)
  })

  it('remounts Virtualizer with a fresh cache when rows are replaced by a disjoint page', () => {
    const controls = renderHook(() => useThreadScroll('r-disjoint')).result.current
    const tree = (items: ThreadRow[]) => (
      <main data-slot="main">
        <ThreadRows runId="r-disjoint" rows={items} mode="virtual" controls={controls} />
      </main>
    )
    const oldPages = Array.from({ length: 400 }, (_, index) => ({ key: `old-${index}`, node: <p>old {index}</p> }))
    const tailPage = Array.from({ length: 400 }, (_, index) => ({ key: `tail-${index}`, node: <p>tail {index}</p> }))
    const view = render(tree(oldPages))
    expect(virtualizerProbe.mounts).toBe(1)

    // Prepending an older page keeps the same Virtualizer instance mounted.
    view.rerender(tree([{ key: 'older-0', node: <p>older</p> }, ...oldPages]))
    expect(virtualizerProbe.mounts).toBe(1)

    // Disjoint replacement (jumping back to the pinned tail after eviction) resets Virtualizer.
    view.rerender(tree(tailPage))
    expect(virtualizerProbe.mounts).toBe(2)
    expect(virtualizerProbe.props?.cache).toBeUndefined()
  })
})
