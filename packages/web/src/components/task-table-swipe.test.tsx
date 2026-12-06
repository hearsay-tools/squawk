import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { projectRunToTaskModel, type TaskRowModel } from '@/lib/task-model'
import { guardSwipeStart, swipeStartIgnored } from './run-row-actions'
import { TaskTable, type TaskTableDensity } from './task-table'
import { resetSwipeStore, useSwipeToArchive } from './use-swipe-to-archive'

/**
 * The sidebar row's swipe to archive (hearsay-tools/squawk#780 §7) on the phone task card that Project Tasks and All
 * tasks render below `md`. The gesture itself is pinned in use-swipe-to-archive.test.tsx; this
 * pins which cards swipe, what a swipe calls, and where a swipe may not start.
 */

const NOW = Date.parse('2026-11-27T10:15:00.000Z')
const WIDTH = 320
let clock = NOW
const advance = (ms: number) => {
  clock += ms
  vi.setSystemTime(clock)
}

beforeEach(() => {
  clock = NOW
  // Only the clock: the archive promises below still settle on real microtasks.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(clock)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    width: WIDTH, height: 107, top: 0, left: 0, right: WIDTH, bottom: 107, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect)
})

afterEach(() => {
  cleanup()
  resetSwipeStore()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeRun(over: Partial<RunSummary> = {}): RunSummary {
  return {
    id: 'fin',
    title: 'Cursor fix',
    status: RUN_STATUS.done,
    createdAt: '2026-11-27T10:00:00.000Z',
    startedAt: '2026-11-27T10:00:00.000Z',
    archived: false,
    workflow: 'quick-task',
    workflowLabel: 'quick-task',
    runner: 'claude',
    tokensUsed: 0,
    ...over,
  }
}

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>
}

function renderCards(
  runs: RunSummary[],
  onSwipeArchive?: (item: TaskRowModel) => Promise<unknown>,
  density: TaskTableDensity = 'card',
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const items = runs.map((run) => projectRunToTaskModel({ run, now: NOW }))
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TaskTable items={items} density={density} now={NOW} liveUsageSource="snapshot" onSwipeArchive={onSwipeArchive} />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const card = (id: string) => document.querySelector<HTMLElement>(`[data-slot="task-card"][data-run-id="${id}"]`)!
const surface = (id: string) => card(id).closest<HTMLElement>('[data-slot="task-row-swipe"][data-swipe="on"]')
const action = (id: string) => surface(id)?.querySelector<HTMLElement>('[data-slot="task-row-swipe-action"]') ?? null
const location = () => document.querySelector('[data-testid="location"]')!.textContent

/** A deliberate drag (300ms a step, never a fling) from `from` on the card `id`. */
function swipe(id: string, dx: number, { release = true, from = card(id) as Element } = {}) {
  const el = card(id)
  fireEvent.pointerDown(from, { pointerId: 1, clientX: 300, clientY: 40, button: 0 })
  for (const x of [300 + Math.sign(dx) * 12, 300 + dx]) {
    advance(300)
    fireEvent.pointerMove(el, { pointerId: 1, clientX: x, clientY: 40 })
  }
  advance(300)
  if (release) fireEvent.pointerUp(el, { pointerId: 1, clientX: 300 + dx, clientY: 40 })
}

describe('phone task card swipe to archive', () => {
  it('wraps only finished, unarchived cards in a pan-y swipe surface', () => {
    renderCards(
      [
        makeRun({ id: 'fin' }),
        makeRun({ id: 'failed', status: RUN_STATUS.failed }),
        makeRun({ id: 'live', status: RUN_STATUS.running }),
        makeRun({ id: 'ask', status: RUN_STATUS.waiting }),
        makeRun({ id: 'old', archived: true }),
        makeRun({ id: 'worker', delegation: { role: 'worker', parentRunId: 'p' } as RunSummary['delegation'] }),
      ],
      vi.fn(async () => true),
    )
    expect(surface('fin')!.className).toContain('touch-pan-y')
    expect(surface('fin')!.className).toContain('touch-pinch-zoom')
    expect(surface('failed')).not.toBeNull()
    for (const id of ['live', 'ask', 'old', 'worker']) expect(surface(id)).toBeNull()
    expect(action('fin')).toBeNull()
  })

  it('renders no swipe without a handler, nor on the desktop table', () => {
    renderCards([makeRun({ id: 'fin' })])
    expect(surface('fin')).toBeNull()
    cleanup()
    renderCards([makeRun({ id: 'fin' })], vi.fn(async () => true), 'table')
    expect(document.querySelector('[data-slot="task-row-swipe"]')).toBeNull()
  })

  it('parks a short swipe on the Archive action without opening the task; tapping it archives', () => {
    const onSwipeArchive = vi.fn(async (_item: TaskRowModel) => true)
    renderCards([makeRun()], onSwipeArchive)
    swipe('fin', -50)
    fireEvent.click(card('fin'))
    expect(location()).toBe('/')
    expect(card('fin').style.transform).toBe('translateX(-88px)')
    const button = action('fin')!.querySelector('button')!
    expect(button.getAttribute('aria-label')).toBe('Archive Cursor fix')
    fireEvent.click(button)
    expect(onSwipeArchive).toHaveBeenCalledOnce()
    expect(onSwipeArchive.mock.calls[0]![0]).toMatchObject({ runId: 'fin' })
    expect(location()).toBe('/')
  })

  it('snaps back when the archive from a tap on the parked action fails', async () => {
    renderCards([makeRun()], vi.fn(async () => false))
    swipe('fin', -50)
    await act(async () => fireEvent.click(action('fin')!.querySelector('button')!))
    expect(surface('fin')!.dataset.phase).toBe('idle')
    expect(card('fin').style.transform).toBe('')
  })

  it('archives on release past the commit point, and snaps back when the archive fails', async () => {
    let settle: (archived: boolean) => void = () => {}
    const onSwipeArchive = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve }))
    renderCards([makeRun()], onSwipeArchive)
    swipe('fin', -250, { release: false })
    expect(action('fin')!.dataset.past).toBe('true')
    expect(action('fin')!.textContent).toContain('Release to archive')
    fireEvent.pointerUp(card('fin'), { pointerId: 1, clientX: 50, clientY: 40 })
    expect(onSwipeArchive).toHaveBeenCalledOnce()
    expect(surface('fin')!.dataset.phase).toBe('committing')
    await act(async () => settle(false))
    expect(surface('fin')!.dataset.phase).toBe('idle')
    expect(card('fin').style.transform).toBe('')
  })

  it('moves 1:1 under the finger and animates the snap only for motion-safe users', () => {
    renderCards([makeRun()], vi.fn(async () => true))
    expect(card('fin').className).toContain('motion-safe:transition-transform')
    expect(card('fin').className.split(' ')).not.toContain('transition-transform')
    expect(card('fin').className).toContain('select-none')
    swipe('fin', -50, { release: false })
    expect(card('fin').className).not.toContain('transition-transform')
  })

  it('never moves on a vertical drag', () => {
    renderCards([makeRun()], vi.fn(async () => true))
    const el = card('fin')
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 300, clientY: 40, button: 0 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 296, clientY: 80 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 250, clientY: 120 })
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 250, clientY: 120 })
    expect(el.style.transform).toBe('')
  })

  it('ignores a drag that starts in a horizontal scroller inside the card', () => {
    renderCards([makeRun()], vi.fn(async () => true))
    const scroller = card('fin').querySelector<HTMLElement>('[data-slot="mobile-task-meta"]')!
    scroller.style.overflowX = 'auto'
    Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 600 })
    Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 300 })
    swipe('fin', -250, { from: scroller })
    expect(surface('fin')!.dataset.phase).toBe('idle')
    expect(card('fin').style.transform).toBe('')
  })
})

describe('guardSwipeStart', () => {
  function Guarded({ onClick }: { onClick: () => void }) {
    const swipe = useSwipeToArchive({ id: 'g', enabled: true, onArchive: vi.fn() })
    return (
      <div ref={swipe.surfaceRef}>
        <div data-testid="g" {...guardSwipeStart(swipe.bind)} onClick={onClick}>
          <input data-testid="field" />
        </div>
      </div>
    )
  }

  it('lets a tap in an ignored field through right after a drag, though it opens no gesture', () => {
    const onClick = vi.fn()
    const { getByTestId } = render(<Guarded onClick={onClick} />)
    const row = getByTestId('g')
    fireEvent.pointerDown(row, { pointerId: 1, clientX: 300, clientY: 40, button: 0 })
    fireEvent.pointerMove(row, { pointerId: 1, clientX: 285, clientY: 40 })
    fireEvent.pointerUp(row, { pointerId: 1, clientX: 285, clientY: 40 })
    const field = getByTestId('field')
    fireEvent.pointerDown(field, { pointerId: 2, clientX: 100, clientY: 40, button: 0 })
    fireEvent.pointerMove(field, { pointerId: 2, clientX: 60, clientY: 40 })
    expect(row.parentElement!.style.transform).toBe('')
    fireEvent.click(field)
    expect(onClick).toHaveBeenCalledOnce()
  })
})

describe('swipeStartIgnored', () => {
  function tree(html: string) {
    const surface = document.createElement('div')
    surface.innerHTML = html
    document.body.append(surface)
    return surface
  }
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('lets a press on plain row content start a swipe', () => {
    const surface = tree('<div><span id="t">title</span></div>')
    expect(swipeStartIgnored(surface.querySelector('#t'), surface)).toBe(false)
  })

  it('ignores text fields and contenteditable content', () => {
    const surface = tree('<input id="i"><textarea id="a"></textarea><div contenteditable="true"><b id="c">x</b></div><div contenteditable="false"><b id="n">x</b></div>')
    for (const id of ['i', 'a', 'c']) expect(swipeStartIgnored(surface.querySelector(`#${id}`), surface)).toBe(true)
    expect(swipeStartIgnored(surface.querySelector('#n'), surface)).toBe(false)
  })

  it('ignores a box that scrolls sideways, but not one that only clips', () => {
    const surface = tree('<div id="s" style="overflow-x: auto"><span id="in">x</span></div><div id="h" style="overflow-x: hidden"><span id="clip">x</span></div>')
    for (const id of ['s', 'h']) {
      const el = surface.querySelector<HTMLElement>(`#${id}`)!
      Object.defineProperty(el, 'scrollWidth', { configurable: true, value: 600 })
      Object.defineProperty(el, 'clientWidth', { configurable: true, value: 300 })
    }
    expect(swipeStartIgnored(surface.querySelector('#in'), surface)).toBe(true)
    expect(swipeStartIgnored(surface.querySelector('#clip'), surface)).toBe(false)
  })

  it('ignores a press outside the row DOM, such as a portalled popover', () => {
    const surface = tree('<span>row</span>')
    const portal = document.createElement('div')
    document.body.append(portal)
    expect(swipeStartIgnored(portal, surface)).toBe(true)
    expect(swipeStartIgnored(null, surface)).toBe(true)
  })
})
