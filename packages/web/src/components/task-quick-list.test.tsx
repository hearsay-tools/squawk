import { summaryOf } from '@/test/run-summary-fixture'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import type { CockpitTaskFilterItem, RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { TaskQuickList, TaskQuickListContainer } from '@/components/task-quick-list'
import { UNREAD_ROW_CLASS } from '@/components/unread-mark'
import { resetSwipeStore } from '@/components/use-swipe-to-archive'
import {
  RUN_STATUS,
} from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import {
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { timerWait, workerWait } from '@/test/wait-fixtures'

const NOW = Date.parse('2026-07-14T12:00:00.000Z')

const AUTO_FILTERS: CockpitTaskFilterItem[] = [
  { id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 },
]

/** A query client whose health payload has answered, with registered task filters on or off. */
function healthClient(filters: CockpitTaskFilterItem[] = AUTO_FILTERS) {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, {
    capabilities: { automations: filters.some((f) => f.id === 'automations') },
    cockpitTaskFilters: filters,
  })
  return client
}
const ago = (ms: number) => new Date(NOW - ms).toISOString()

let seq = 0
const watchMark = { id: 'watch', text: 'Watched task', icon: 'send', sidebarMark: true, sidebarOnly: true }

/** A task matched by the Automations plugin filter and row-label provider (hearsay-tools/squawk#5459, hearsay-tools/squawk#5460). */
function auto(over: Partial<RunRecord> = {}): RunSummary {
  return {
    ...run(over),
    automationId: 'auto-1',
    cockpitFilters: ['automations'],
    cockpitRowLabels: [{ id: 'automation', text: 'auto-1', icon: 'zap', title: 'Automation: auto-1', sidebarMark: true }, ...(over.pluginOptions?.watch ? [watchMark] : [])],
  }
}

function run(over: Partial<RunRecord> = {}): RunSummary {
  seq += 1
  const summary = summaryOf({
    id: `r${seq}`,
    title: `Task ${seq}`,
    workflow: 'default',
    task: `task ${seq}`,
    status: RUN_STATUS.done,
    pinned: true,
    createdAt: ago(60_000),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  })
  return over.pluginOptions?.watch ? { ...summary, cockpitRowLabels: [watchMark] } : summary
}

/** Where the router currently is — the whole-row click vs nested-control assertions read this. */
function LocationProbe() {
  const { pathname } = useLocation()
  return <output data-testid="location">{pathname}</output>
}

function renderList(props: Partial<Parameters<typeof TaskQuickList>[0]> = {}, route = '/') {
  const onOriginChange = props.onOriginChange ?? vi.fn()
  const utils = render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[route]}>
        <LocationProbe />
        <TaskQuickList runs={[]} origin="all" taskFilters={AUTO_FILTERS} now={NOW} {...props} onOriginChange={onOriginChange} />
      </MemoryRouter>
    </QueryClientProvider>
  )
  return { ...utils, onOriginChange }
}

const location = () => screen.getByTestId('location').textContent

const bucket = (label: string): HTMLElement => {
  const node = document.querySelector(`[data-bucket="${label}"]`)
  if (!node) throw new Error(`no "${label}" bucket rendered`)
  return node as HTMLElement
}

const row = (id: string) => document.querySelector(`[data-run-id="${id}"]`)
const stateOf = (id: string) => row(id)?.querySelector<HTMLElement>('[data-slot="task-row-dot"]') ?? null
const dotOf = (id: string) => document.querySelector(`[data-run-id="${id}"] [data-slot="status-dot"]`)
const factOf = (id: string) => row(id)?.querySelector('[data-slot="task-row-fact"]')?.textContent

/** The rendered text of each row under one bucket header, in order. */
const rowsIn = (label: string): string[] =>
  [...bucket(label).querySelectorAll('[data-slot="task-row"]')].map((el) => (el.textContent ?? '').trim())

const headings = () => [...document.querySelectorAll('[data-slot="quick-list-bucket"] h2')].map((h) => h.textContent)

afterEach(async () => {
  cleanup()
  // Radix restores focus on a zero-delay timer after an overflow popover
  // unmounts. Let it finish before jsdom restores Node's Event globals.
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
})

describe('focus across live status moves', () => {
  afterEach(() => vi.unstubAllGlobals())
  const working = () => [run({ id: 'work', status: RUN_STATUS.running })]
  const tree = (runs: RunSummary[]) => <QueryClientProvider client={createQueryClient()}><MemoryRouter>
    <button type="button">Outside navigation</button>
    <TaskQuickList runs={runs} origin="all" taskFilters={AUTO_FILTERS} onOriginChange={() => {}} />
  </MemoryRouter></QueryClientProvider>
  const control = (selector: string) => {
    const element = document.querySelector<HTMLElement>(selector)
    expect(element).not.toBeNull()
    return element!
  }

  it('retains an individual run link across a status move', () => {
    const working = run({ id: 'work', status: RUN_STATUS.running })
    const { rerender } = render(tree([working]))
    act(() => control('[data-run-id="work"] a').focus())
    rerender(tree([{ ...working, status: RUN_STATUS.done }]))
    expect(document.activeElement).toBe(control('[data-run-id="work"] a'))
  })

  it.each([false, true])('does not steal focus after outside navigation, blurred=%s', blurred => {
    const runs = working()
    const { rerender } = render(tree(runs))
    act(() => control('[data-run-id="work"] a').focus())
    const outside = screen.getByRole('button', { name: 'Outside navigation' })
    act(() => outside.focus())
    if (blurred) act(() => outside.blur())
    rerender(tree(runs.map(member => ({ ...member, status: RUN_STATUS.done }))))
    expect(document.activeElement).toBe(blurred ? document.body : outside)
  })

  it.each(['before return', 'after return'])('forgets removed row focus when outside navigation blurs %s', when => {
    const runs = working()
    const other = run({ id: 'other' })
    const { rerender } = render(tree([other, ...runs]))
    act(() => control('[data-run-id="work"] a').focus())
    rerender(tree([other]))
    expect(document.activeElement).toBe(document.body)
    const outside = screen.getByRole('button', { name: 'Outside navigation' })
    act(() => outside.focus())
    if (when === 'before return') act(() => outside.blur())
    rerender(tree([other, ...runs]))
    if (when === 'after return') {
      expect(document.activeElement).toBe(outside)
      act(() => outside.blur())
      rerender(tree([{ ...other, title: 'Unrelated title update' }, ...runs]))
    }
    expect(document.activeElement).toBe(document.body)
  })
  it('keeps focus on a row that is unpinned or changes group', () => {
    const n1 = run({ id: 'n1', status: RUN_STATUS.waiting, pinned: false })
    const w1 = run({ id: 'w1', status: RUN_STATUS.running, pinned: true, createdAt: ago(120_000) })
    const w2 = run({ id: 'w2', status: RUN_STATUS.running, pinned: true, createdAt: ago(60_000) })
    const f1 = run({ id: 'f1', status: RUN_STATUS.done, pinned: true })
    const list = (runs: RunSummary[]) => (
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <TaskQuickList runs={runs} origin="all" taskFilters={AUTO_FILTERS} onOriginChange={() => {}} onTogglePin={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    )

    const { rerender } = render(list([n1, w1, w2, f1]))
    const pin = control('[data-run-id="w2"] [data-slot="pin-toggle"]')
    act(() => pin.focus())
    rerender(list([n1, w1, { ...w2, pinned: false }, f1]))
    expect(document.activeElement).toBe(pin)
    expect(pin.getAttribute('aria-pressed')).toBe('false')

    // The last Working task finishes: focus follows it to Finished.
    act(() => control('[data-run-id="w1"] a').focus())
    rerender(list([n1, { ...w1, status: RUN_STATUS.done, pinned: false }, f1]))
    expect(document.querySelector('[data-bucket="Working"]')).toBeNull()
    expect(document.activeElement).toBe(control('[data-bucket="Finished"] [data-run-id="w1"] a'))

    // Unpinning a Finished row keeps the row and its focused control.
    const finishedPin = control('[data-run-id="f1"] [data-slot="pin-toggle"]')
    act(() => finishedPin.focus())
    rerender(list([n1, { ...f1, pinned: false }]))
    expect(document.activeElement).toBe(finishedPin)
  })

  it('moves a live update to its group without a copy, keeping focus', () => {
    const done = run({ id: 'done', status: RUN_STATUS.done, finishedAt: ago(1000) })
    const moving = run({ id: 'move', status: RUN_STATUS.running })
    const { rerender } = render(tree([done, moving]))
    act(() => control('[data-run-id="move"] a').focus())
    rerender(tree([done, { ...moving, status: RUN_STATUS.failed, finishedAt: ago(500) }]))
    expect(document.querySelectorAll('[data-run-id="move"]')).toHaveLength(1)
    expect(document.querySelector('[data-bucket="Working"]')).toBeNull()
    expect(document.activeElement).toBe(control('[data-bucket="Finished"] [data-run-id="move"] a'))
    expect(stateOf('move')?.getAttribute('aria-label')).toBe('Failed')
    expect(row('move')?.querySelector('[data-slot="unread-marker"]')).not.toBeNull()
    expect(within(bucket('Finished')).getByRole('img', { name: 'contains failed tasks' })).toBeTruthy()
  })
})

describe('TaskQuickList', () => {
  it('renders every unarchived row, pinned or not, without duplicating pinned attention tasks', () => {
    renderList({
      runs: [
        run({ id: 'a', title: 'Structured changes endpoint', status: RUN_STATUS.review, pinned: true }),
        run({ id: 'u', title: 'Unpinned needs you', status: RUN_STATUS.waiting, pinned: false }),
        run({ id: 'pin-work', title: 'Pinned working', status: RUN_STATUS.running, pinned: true }),
        run({ id: 'b', title: 'Normalize agent-event protocol', status: RUN_STATUS.running, pinned: false }),
        run({ id: 'pin', title: 'Kept', status: RUN_STATUS.done, pinned: true }),
        run({ id: 'c', title: 'README parallel-agents tagline', status: RUN_STATUS.done, pinned: false }),
      ],
    })

    expect(headings()).toEqual(['Needs you 2', 'Working 2', 'Finished 2'])
    expect(rowsIn('Needs you')).toEqual(['Structured changes endpointNeeds review', 'Unpinned needs you1m'])
    expect(rowsIn('Working')).toEqual(['Pinned working1m', 'Normalize agent-event protocol1m'])
    expect(rowsIn('Finished')).toEqual(['Kept1m', 'README parallel-agents tagline1m'])
    expect(document.querySelectorAll('[data-run-id="a"]')).toHaveLength(1)
    // Every group is open: its heading is not a control.
    expect(document.querySelector('[data-slot="quick-list-bucket"] h2 button')).toBeNull()
  })

  it('shows every row and its full count, without cut links or Archive all', () => {
    const finished = run({ id: 'pin-done', title: 'Done task', pinned: true })
    const runs = [
      ...Array.from({ length: 12 }, (_, i) => run({ id: `need-${i}`, status: RUN_STATUS.waiting, pinned: false, createdAt: ago(60_000 + i) })),
      finished,
    ]
    const onArchiveRun = vi.fn()
    renderList({ runs, onArchiveRun })
    expect(bucket('Needs you').querySelectorAll('[data-slot="task-row"]')).toHaveLength(12)
    expect(headings()).toEqual(['Needs you 12', 'Finished 1'])
    const links = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(links.sort()).toEqual(runs.map(({ id }) => `/tasks/${id}`).sort())
    const archive = within(bucket('Finished')).getByRole('button', { name: 'Archive Done task' })
    expect(screen.getAllByRole('button')).toEqual([archive])
    fireEvent.click(archive)
    expect(onArchiveRun).toHaveBeenCalledExactlyOnceWith(finished)
  })

  it('shows one fact and the squawk code as secondary text', () => {
    renderList({ runs: [run({ id: 'coded', squawkCode: '0814', status: RUN_STATUS.running }), run({ id: 'plain', status: RUN_STATUS.running })] })
    const meta = row('coded')!.querySelector('[data-slot="task-row-meta"]') as HTMLElement
    expect(meta.querySelectorAll('[data-slot="task-row-fact"]')).toHaveLength(1)
    expect(factOf('coded')).toBe('1m')
    expect(meta.querySelector('[data-slot="task-row-code"]')?.textContent).toBe('@0814')
    expect(row('plain')?.querySelector('[data-slot="task-row-code"]')).toBeNull()
  })

  it('keeps the title on one line, with all of it in the tooltip, beside the actions', () => {
    const long = 'Add 5s grace window to refresh rotation for every token family'
    renderList({ runs: [run({ id: 'long', title: long, pinned: true })], onTogglePin: vi.fn() })

    const title = row('long')!.querySelector('[data-slot="task-row-title"]') as HTMLElement
    expect(title.className).toContain('truncate')
    const link = title.closest('a') as HTMLElement
    expect(link.getAttribute('title')).toBe(long)
    const actions = row('long')!.querySelector('[data-slot="task-row-actions"]') as HTMLElement
    expect(actions.className).toContain('shrink-0')
    expect(actions.contains(title)).toBe(false)
    expect(actions.querySelector('button')).not.toBeNull()
    expect(actions.parentElement).toBe(link.parentElement)
    expect(actions.parentElement?.querySelector('[data-slot="task-row-meta"]')).toBeNull()
    expect(row('long')!.querySelector('[data-slot="task-row-trailing"]')).toBeNull()
  })

  it('draws no reference or diff numbers, and keeps a leading number in the title', () => {
    renderList({
      runs: [run({
        id: 'refs',
        title: '775: implementing comment threads',
        status: RUN_STATUS.review,
        pullRequestUrl: 'https://github.com/o/r/pull/775',
        referencedIssueUrl: 'https://github.com/o/r/issues/9',
        diffStat: { adds: 42, dels: 7, files: 3 },
      })],
    })
    expect(row('refs')?.textContent).toBe('775: implementing comment threadsNeeds review')
    expect(within(row('refs') as HTMLElement).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/tasks/refs'])
  })

  it('links every row to its task', () => {
    renderList({ runs: [run({ id: 'abc123', title: 'Bump zod to v4' })] })
    expect(screen.getByRole('link', { name: /Bump zod to v4/ }).getAttribute('href')).toBe('/tasks/abc123')
  })

  it('keeps the pin apart from the row, while a row click opens the task', () => {
    const onTogglePin = vi.fn()
    renderList({ runs: [run({ id: 'pr1', status: RUN_STATUS.review, pinned: false })], onTogglePin })

    fireEvent.click(within(row('pr1') as HTMLElement).getByRole('button', { name: 'Pin task' }))
    expect(onTogglePin).toHaveBeenCalledOnce()
    expect(location()).toBe('/')

    fireEvent.click(stateOf('pr1') as HTMLElement)
    expect(location()).toBe('/tasks/pr1')
  })

  it('opens the task from a click on empty padding in the row', () => {
    renderList({ runs: [run({ id: 'pad', title: 'Padded row' })] })
    fireEvent.click(row('pad') as HTMLElement)
    expect(location()).toBe('/tasks/pad')
  })

  it('does not open the task from a click whose target is outside the row', () => {
    // React bubbles a click in a portal through the row; the target is not a descendant, so the row must not navigate.
    renderList({ runs: [run({ id: 'pad', title: 'Padded row' })] })
    const rowEl = row('pad') as HTMLElement
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    onTestFinished(() => outside.remove())
    const click = createEvent.click(rowEl)
    Object.defineProperty(click, 'target', { value: outside })
    fireEvent(rowEl, click)
    expect(location()).toBe('/')
  })

  it('names a row by its auto-summary once one exists — the title and the tooltip agree', () => {
    renderList({
      runs: [
        run({ id: 'sum', title: 'fix the login bug plz', titleSummary: 'Catch AuthError in the login handler', status: RUN_STATUS.review }),
        run({ id: 'raw', title: 'fix the search crash' }),
      ],
    })

    const link = row('sum')?.querySelector('a[href="/tasks/sum"]') as HTMLElement
    expect(link.textContent).toContain('Catch AuthError in the login handler')
    expect(link.getAttribute('title')).toBe('Catch AuthError in the login handler')
    expect(row('sum')?.textContent).not.toContain('fix the login bug plz')
    expect(row('raw')?.querySelector('a')?.getAttribute('title')).toBe('fix the search crash')
  })

  it('marks the row for the open task active, from the route', () => {
    const runs = [run({ id: 'open', title: 'Open one' }), run({ id: 'other', title: 'Other one' })]
    renderList({ runs, currentRunId: 'open' }, '/tasks/open')

    const active = document.querySelectorAll('[data-slot="task-row"] a[aria-current="page"]')
    expect(active).toHaveLength(1)
    expect(active[0]?.getAttribute('href')).toBe('/tasks/open')
    expect(row('open')?.getAttribute('data-active')).toBe('true')
    expect(row('other')?.getAttribute('data-active')).toBeNull()
    expect(row('open')?.className).toContain('bg-sidebar-row-selected')
    expect(row('open')?.className).toContain('inset-ring')
    expect(row('other')?.className).not.toContain('inset-ring')
  })

  it('marks an unread row with a named dot after its title, never a left bar or a second state glyph', () => {
    renderList({
      runs: [
        run({ id: 'd', status: RUN_STATUS.done, finishedAt: ago(1_000) }),
        run({ id: 'f', status: RUN_STATUS.failed, finishedAt: ago(1_000) }),
      ],
      onTogglePin: vi.fn(),
    })
    const marker = (id: string) => row(id)?.querySelector('[data-slot="unread-marker"]') as HTMLElement
    for (const id of ['d', 'f']) {
      expect(marker(id).getAttribute('aria-label')).toBe('unread')
      expect(marker(id).className).not.toContain('sr-only')
      expect(marker(id).previousElementSibling?.getAttribute('data-slot')).toBe('task-row-title')
      expect(row(id)!.className).toContain(UNREAD_ROW_CLASS)
      expect(row(id)!.getAttribute('data-active')).toBeNull()
      expect(row(id)!.querySelectorAll('[data-slot="task-row-dot"]')).toHaveLength(1)
    }
  })

  const parked = (id: string, workers = 2) => run({
    id,
    title: 'Assessing reviewer agent',
    status: RUN_STATUS.waiting,
    delegation: { role: 'root', permissions: [], receipts: [] },
    waits: [workerWait({ workerIds: Array.from({ length: workers }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`) })],
  } as Partial<RunRecord>)

  describe('the state glyph', () => {
    it.each([
      { name: 'a pending permission', over: { status: RUN_STATUS.running, hasPendingPermission: true }, rung: 'needs-permission', label: 'Needs permission', glyph: 'diamond', ink: 'text-semantic-amber' },
      { name: 'a waiting task', over: { status: RUN_STATUS.waiting }, rung: 'needs-you', label: 'Needs you', glyph: 'diamond', ink: 'text-semantic-amber' },
      { name: 'a review', over: { status: RUN_STATUS.review }, rung: 'needs-review', label: 'Needs review', glyph: 'diamond', ink: 'text-semantic-amber' },
      { name: 'a failure', over: { status: RUN_STATUS.failed }, rung: 'failed', label: 'Failed', glyph: 'cross', ink: 'text-semantic-red' },
      { name: 'a finished task', over: { status: RUN_STATUS.done }, rung: 'done', label: 'Done', glyph: 'check', ink: 'text-semantic-green' },
    ])('draws the $glyph of its station for $name', ({ over, rung, label, glyph, ink }) => {
      renderList({ runs: [run({ id: 't', ...over })] })
      const state = stateOf('t')!
      expect(state.getAttribute('data-rung')).toBe(rung)
      expect(state.getAttribute('role')).toBe('img')
      expect(state.getAttribute('aria-label')).toBe(label)
      expect(state.className).toContain(ink)
      expect(state.querySelector('[data-glyph]')?.getAttribute('data-glyph')).toBe(glyph)
      expect(dotOf('t')).toBeNull()
    })

    it('draws a status dot for a task that works or waits, pulsing on the transitioning rows only', () => {
      renderList({ runs: [run({ id: 'r', status: RUN_STATUS.running }), run({ id: 'c', status: RUN_STATUS.cancelled })] })
      expect(dotOf('r')?.getAttribute('data-tone')).toBe('running')
      expect(dotOf('r')?.getAttribute('data-pulse')).toBe('true')
      expect(dotOf('c')?.getAttribute('data-pulse')).toBeNull()
      expect(stateOf('r')?.getAttribute('aria-label')).toBe('Running')
      expect(document.querySelector('[data-glyph]')).toBeNull()
    })

    it('shows the workers glyph for a parent waiting on its workers, with a counted label', () => {
      renderList({ runs: [parked('p'), run({ id: 'r', status: RUN_STATUS.running })] })
      const dot = dotOf('p') as HTMLElement
      expect(dot.getAttribute('data-shape')).toBe('workers')
      expect(dot.getAttribute('data-tone')).toBe('running')
      expect(stateOf('p')?.getAttribute('aria-label')).toBe('Waiting for 2 workers')
      expect(factOf('p')).toBe('Waiting for 2 workers')
    })

    it('paints the monitoring ring and the queued ring apart from running and cancelled', () => {
      renderList({ runs: [
        run({ id: 'm', status: RUN_STATUS.waiting, waits: [timerWait()] } as Partial<RunRecord>),
        run({ id: 'q', status: RUN_STATUS.queued }),
        run({ id: 'c', status: RUN_STATUS.cancelled }),
      ] })
      expect(dotOf('m')?.getAttribute('data-shape')).toBe('ring')
      expect(dotOf('q')?.getAttribute('data-shape')).toBe('ring')
      expect(dotOf('c')?.getAttribute('data-shape')).toBe('filled')
      expect(factOf('m')).toMatch(/^Monitoring, next check /)
    })
  })

  describe('the one fact of a row', () => {
    const workers = { role: 'root', permissions: [], receipts: [] }

    it('is the age where the glyph already says the state', () => {
      renderList({ runs: [
        run({ id: 'you', status: RUN_STATUS.waiting }),
        run({ id: 'run', status: RUN_STATUS.running }),
        run({ id: 'done', status: RUN_STATUS.done }),
        run({ id: 'gone', status: RUN_STATUS.cancelled }),
        run({ id: 'fail', status: RUN_STATUS.failed }),
      ] })
      for (const id of ['you', 'run', 'done', 'gone', 'fail']) expect(factOf(id), id).toBe('1m')
    })

    it('is the wait word where the glyph cannot say it', () => {
      renderList({ runs: [
        run({ id: 'mon', status: RUN_STATUS.waiting, waits: [timerWait()] } as Partial<RunRecord>),
        run({ id: 'rev', status: RUN_STATUS.review }),
        // Already due: no time left to name, so the word is `usage limit` alone.
        run({ id: 'sched', status: RUN_STATUS.waiting, autoResumeAt: ago(60_000) }),
        run({ id: 'wk', status: RUN_STATUS.waiting, delegation: workers, waits: [workerWait({ workerIds: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'] })] } as Partial<RunRecord>),
        run({ id: 'rep', status: RUN_STATUS.waiting, delegation: workers, waits: [workerWait({ workerIds: [], requestIds: ['00000000-0000-4000-8000-000000000009'] })] } as Partial<RunRecord>),
      ] })
      expect(factOf('mon')).toMatch(/^Monitoring, next check /)
      expect(factOf('rev')).toBe('Needs review')
      expect(factOf('sched')).toBe('Usage limit')
      expect(factOf('wk')).toBe('Waiting for 2 workers')
      expect(factOf('rep')).toBe('Waiting for worker replies')
    })

    it('names the pull request a running task watches', () => {
      renderList({ runs: [{ ...run({ id: 'w', status: RUN_STATUS.running }), watchingPrNumber: 594 }] })
      expect(factOf('w')).toBe('Watching PR #594')
    })

    it('shows a compact age, from finishedAt once the run is over', () => {
      renderList({
        runs: [
          run({ id: 'old', status: RUN_STATUS.done, createdAt: ago(9 * 3_600_000), finishedAt: ago(2 * 3_600_000) }),
          run({ id: 'new', status: RUN_STATUS.running, createdAt: ago(4 * 60_000) }),
        ],
      })
      expect(factOf('old')).toBe('2h')
      expect(factOf('new')).toBe('4m')
    })

    it('shows the queue position instead of an age for queued runs', () => {
      renderList({
        runs: [
          run({ id: 'q1', status: RUN_STATUS.queued, createdAt: ago(120_000) }),
          run({ id: 'q2', status: RUN_STATUS.queued, createdAt: ago(60_000) }),
        ],
      })
      expect(factOf('q1')).toBe('Queued #1')
      expect(factOf('q2')).toBe('Queued #2')
    })

  it('says when a usage-limited run resumes', () => {
    renderList({ runs: [run({ id: 's', status: RUN_STATUS.waiting, autoResumeAt: new Date(NOW + 12 * 60_000).toISOString() })] })
    expect(factOf('s')).toBe('Usage limit, resumes in 12m')
  })
  it('says when a timer park checks next', () => {
    const at = new Date(NOW + 5 * 60_000).toISOString()
    renderList({ runs: [run({ id: 'm', status: RUN_STATUS.waiting, waits: [{ kind: WAIT_KIND.timer, id: '00000000-0000-4000-8000-0000000000d1', source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      registeredAt: new Date(NOW).toISOString(), deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 300 }] })] })
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(at))
    const sameDay = new Date(at).toDateString() === new Date(NOW).toDateString()
    const text = sameDay ? time : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))
    expect(factOf('m')).toBe(`Monitoring, next check ${text}`)
  })
  it('says until when a process wait waits', () => {
    const at = new Date(NOW + 30 * 60_000).toISOString()
    renderList({ runs: [run({ id: 'p', status: RUN_STATUS.waiting, waits: [{ kind: WAIT_KIND.process, id: '00000000-0000-4000-8000-0000000000d2', source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      registeredAt: new Date(NOW).toISOString(), deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 1800, pid: 4242 }] })] })
    const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(at))
    const sameDay = new Date(at).toDateString() === new Date(NOW).toDateString()
    const text = sameDay ? time : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))
    expect(factOf('p')).toBe(`Waiting for command, until ${text}`)
  })
  })

  describe('the pin (#935)', () => {
    it('renders pinned runs in their status section after Needs you, once', () => {
      renderList({
        runs: [
          run({ id: 'waiting', title: 'Wants you', status: RUN_STATUS.waiting }),
          run({ id: 'kept', title: 'The one I live in', status: RUN_STATUS.done, pinned: true }),
        ],
        onTogglePin: vi.fn(),
      })
      expect(headings()).toEqual(['Needs you 1', 'Finished 1'])
      expect(rowsIn('Finished')).toHaveLength(1)
      expect(bucket('Finished').querySelector('[data-run-id="kept"]')).not.toBeNull()
      expect(bucket('Needs you').querySelector('[data-run-id="kept"]')).toBeNull()
    })

    it('offers Pin on an unpinned Needs you row and Unpin on a pinned one, reporting the state asked for', () => {
      const onTogglePin = vi.fn()
      renderList({
        runs: [run({ id: 'plain', status: RUN_STATUS.waiting, pinned: false }), run({ id: 'kept', status: RUN_STATUS.done, pinned: true })],
        onTogglePin,
      })

      fireEvent.click(within(row('plain') as HTMLElement).getByRole('button', { name: 'Pin task' }))
      expect(onTogglePin.mock.calls[0]?.[1]).toBe(true)

      fireEvent.click(within(row('kept') as HTMLElement).getByRole('button', { name: 'Unpin task' }))
      expect(onTogglePin.mock.calls[1]?.[1]).toBe(false)
      expect(onTogglePin.mock.calls[1]?.[0]).toMatchObject({ id: 'kept' })
    })

    // Rule: A row control is never hidden: it can be found without a pointer over the row.
    it('is always painted: quiet while unpinned, amber and full strength while pinned', () => {
      renderList({
        runs: [run({ id: 'plain', status: RUN_STATUS.waiting, pinned: false }), run({ id: 'kept', status: RUN_STATUS.done, pinned: true })],
        onTogglePin: vi.fn(),
        onArchiveRun: vi.fn(),
      })
      const pinOf = (id: string) => row(id)?.querySelector('[data-slot="pin-toggle"]') as HTMLElement
      for (const control of [pinOf('plain'), row('kept')?.querySelector('[data-action="archive-run"]') as HTMLElement]) {
        expect(control.className).not.toMatch(/(^|\s)opacity-0(\s|$)/)
        expect(control.className).toContain('opacity-70')
        expect(control.className).toContain('group-hover/task-row:opacity-100')
        expect(control.className).toContain('group-has-[:focus-visible]/task-row:opacity-100')
      }
      expect(pinOf('kept').className).not.toContain('opacity-70')
      expect(pinOf('kept').className).toContain('data-[pinned=true]:text-semantic-amber')
    })

    // Rule: Touch and phone rules (styles/accessibility.css): a finger can reach every control.
    it('is a 44px target in the row slot on a device that cannot hover', () => {
      vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('hover: none'), media: query, addEventListener: () => {}, removeEventListener: () => {} }))
      try {
        renderList({ runs: [run({ id: 'plain', status: RUN_STATUS.done })], onTogglePin: vi.fn(), onArchiveRun: vi.fn() })
        const slot = row('plain')?.querySelector('[data-slot="task-row-trailing"]') as HTMLElement
        const pin = slot.querySelector('[data-slot="pin-toggle"]') as HTMLElement
        expect(slot.className).toContain('w-tap')
        expect(pin.className).toContain('min-h-tap')
        // At the row's top, not its middle: one offset whatever the title's length.
        expect(slot.className).toContain('-my-1.5')
        expect(pin.className).toContain('top-0')
        expect(pin.className).not.toContain('top-1/2')
        expect(pin.className).not.toContain('opacity-')
        // Archive is a swipe there, not a button.
        expect(row('plain')?.querySelector('[data-slot="task-row-actions"]')).toBeNull()
        expect(row('plain')?.querySelector('[data-action="archive-run"]')).toBeNull()
      } finally {
        vi.unstubAllGlobals()
      }
    })

    it('paints no pin control at all when no container wired one', () => {
      renderList({ runs: [run({ id: 'plain', status: RUN_STATUS.done })] })
      expect(document.querySelector('[data-slot="pin-toggle"]')).toBeNull()
    })

    it('paints the pin under the Automations filter too', () => {
      renderList({ origin: 'automations', runs: [auto({ id: 'nightly', status: RUN_STATUS.done })], onTogglePin: vi.fn() })
      expect(row('nightly')?.querySelector('[data-slot="pin-toggle"]')).not.toBeNull()
    })

    it('keeps the state glyph on a pinned row', () => {
      renderList({ runs: [run({ id: 'kept', status: RUN_STATUS.waiting, pinned: true })], onTogglePin: vi.fn() })
      expect(stateOf('kept')?.querySelector('[data-glyph="diamond"]')).not.toBeNull()
    })
  })

  describe('the origin filter', () => {
    const runs = () => [
      run({ id: 'a', status: RUN_STATUS.running }),
      run({ id: 'b', status: RUN_STATUS.waiting }),
      run({ id: 'c', status: RUN_STATUS.done, archived: true }),
      auto({ id: 'n', status: RUN_STATUS.done }),
      auto({ id: 'gone', status: RUN_STATUS.done, archived: true }),
    ]
    const filter = () => screen.queryByRole('button', { name: /^Task origin/ })
    const count = () => document.querySelector('[data-slot="quick-list-count"]')?.textContent

    it('lists every origin in one list and counts every unarchived task', () => {
      renderList({ runs: runs() })
      expect(row('a')).not.toBeNull()
      expect(row('b')).not.toBeNull()
      expect(row('n')).not.toBeNull()
      expect(row('c')).toBeNull()
      expect(row('gone')).toBeNull()
      expect(count()).toBe('3 tasks')
      expect(filter()?.getAttribute('aria-label')).toBe('Task origin: All')
      // Off, the control is the icon alone.
      expect(filter()?.textContent).toBe('')
      expect(screen.queryByRole('button', { name: /Archived/ })).toBeNull()
    })

    it('marks an automation task with a zap that names its automation', () => {
      renderList({ runs: runs() })
      const mark = within(row('n') as HTMLElement).getByRole('img', { name: 'Automation: auto-1' })
      expect(mark.getAttribute('data-slot')).toBe('task-row-automation')
      expect(mark.getAttribute('title')).toBe('Automation: auto-1')
      expect((row('a') as HTMLElement).querySelector('[data-slot="task-row-automation"]')).toBeNull()
    })

    it('renders sidebar marks only for cockpitRowLabels with sidebarMark: true and falls back cleanly on unknown icons', () => {
      const labeled = {
        ...run({ id: 'custom', status: RUN_STATUS.done }),
        cockpitRowLabels: [
          { id: 'pill-only', text: 'Pill only', icon: 'zap' },
          { id: 'tier', text: 'Gold', icon: 'unknown-icon', title: 'Tier: Gold', sidebarMark: true },
        ],
      }
      renderList({ runs: [labeled] })
      const el = row('custom') as HTMLElement
      expect(el.querySelector('[data-slot="task-row-pill-only"]')).toBeNull()
      const mark = within(el).getByRole('img', { name: 'Tier: Gold' })
      expect(mark.getAttribute('data-slot')).toBe('task-row-tier')
      expect(mark.getAttribute('title')).toBe('Tier: Gold')
      expect(mark.querySelector('svg')).not.toBeNull()
    })

    it('puts the zap first on the meta line, before the mark of another plugin', () => {
      renderList({ runs: [auto({ id: 'both', status: RUN_STATUS.done, pluginOptions: { watch: true } })] })
      const marks = [...(row('both') as HTMLElement).querySelectorAll('[data-slot="task-row-meta"] [role="img"]')].map((mark) => mark.getAttribute('data-slot'))
      expect(marks).toEqual(['task-row-automation', 'task-row-watch'])
    })

    describe('a focused row the filter hides', () => {
      const tree = (list: RunSummary[]) => <QueryClientProvider client={createQueryClient()}><MemoryRouter>
        <TaskQuickList runs={list} origin="direct" taskFilters={AUTO_FILTERS} now={NOW} onOriginChange={() => {}} />
      </MemoryRouter></QueryClientProvider>
      const asks = () => auto({ id: 'asks', status: RUN_STATUS.waiting })
      const focusAsks = () => act(() => (row('asks') as HTMLElement).querySelector('a')!.focus())

      it.each([
        { name: 'with other rows left', rest: [run({ id: 'a', status: RUN_STATUS.running })] },
        { name: 'as the last listed row', rest: [] },
      ])('moves focus to the filter when a Needs you row starts work, $name', ({ rest }) => {
        const { rerender } = render(tree([asks(), ...rest]))
        focusAsks()
        rerender(tree([{ ...asks(), status: RUN_STATUS.running }, ...rest]))
        expect(row('asks')).toBeNull()
        expect(document.activeElement).toBe(filter())
      })

      it('leaves focus to the archive controller when the row is archived', () => {
        const { rerender } = render(tree([asks()]))
        focusAsks()
        rerender(tree([{ ...asks(), archived: true }]))
        expect(row('asks')).toBeNull()
        expect(document.activeElement).toBe(document.body)
      })
    })

    it('offers the three origins with their counts and reports the pick, from the keyboard too', async () => {
      const { onOriginChange } = renderList({ runs: runs() })
      const trigger = filter() as HTMLElement
      expect(trigger.tagName).toBe('BUTTON')
      fireEvent.keyDown(trigger, { key: 'Enter' })
      const items = await screen.findAllByRole('menuitemradio')
      expect(items.map((item) => item.textContent)).toEqual(['All3', 'Direct2', 'Automations1'])
      expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false'])
      expect(screen.getByText('Needs you always lists every task.')).toBeTruthy()
      fireEvent.click(items[1] as HTMLElement)
      expect(onOriginChange).toHaveBeenCalledWith('direct')
    })

    it('filters Working and Finished to the origin, and never Needs you', () => {
      const all = () => [...runs(), auto({ id: 'asks', status: RUN_STATUS.waiting }), auto({ id: 'busy', status: RUN_STATUS.running })]
      const { unmount } = renderList({ runs: all(), origin: 'direct' })
      expect(rowsIn('Needs you')).toHaveLength(2)
      expect(row('asks')).not.toBeNull()
      expect(row('a')).not.toBeNull()
      expect(row('busy')).toBeNull()
      expect(row('n')).toBeNull()
      // The header keeps the count of every task and names the filter that is on.
      expect(count()).toBe('5 tasks')
      expect(filter()?.textContent).toBe('Direct')
      expect(filter()?.getAttribute('aria-label')).toBe('Task origin: Direct')
      unmount()

      renderList({ runs: all(), origin: 'automations' })
      expect(rowsIn('Needs you')).toHaveLength(2)
      expect(row('b')).not.toBeNull()
      expect(row('busy')).not.toBeNull()
      expect(row('n')).not.toBeNull()
      expect(row('a')).toBeNull()
      expect(filter()?.textContent).toBe('Automations')
    })

    it('flags a pending permission request of either origin in Needs you (hearsay-tools/squawk#2275)', () => {
      renderList({ runs: [run({ id: 'x' }), auto({ id: 'asks', status: RUN_STATUS.running, hasPendingPermission: true })], origin: 'direct' })
      expect(rowsIn('Needs you')).toHaveLength(1)
      expect(row('asks')).not.toBeNull()
    })

    it('shows no control while the list holds no automation task, unless a filter is on', () => {
      const { unmount } = renderList({ runs: [run({ status: RUN_STATUS.running })] })
      expect(filter()).toBeNull()
      expect(document.querySelector('[data-slot="quick-list-header"]')).toBeNull()
      unmount()
      renderList({ runs: [run({ status: RUN_STATUS.running })], origin: 'automations' })
      expect(filter()?.textContent).toBe('Automations')
      expect(count()).toBe('1 task')
    })

    it('shows no control when no plugin filters are registered (hearsay-tools/squawk#5459)', () => {
      renderList({ runs: runs(), taskFilters: [] })
      expect(filter()).toBeNull()
      expect(document.querySelector('[data-slot="quick-list-header"]')).toBeNull()
      expect(row('a')).not.toBeNull()
      expect(row('n')).not.toBeNull()
      expect(row('gone')).toBeNull()
    })

    it('renders fixture plugin filters and their empty text generically', async () => {
      const nightlyFilter: CockpitTaskFilterItem = { id: 'nightly', label: 'Nightly', emptyText: 'No nightly tasks.', order: 5 }
      const nightlyRun: RunSummary = { ...run({ id: 'night', status: RUN_STATUS.done }), cockpitFilters: ['nightly'] }
      const { unmount } = renderList({ runs: [run({ id: 'd' }), nightlyRun], taskFilters: [nightlyFilter] })
      fireEvent.keyDown(filter() as HTMLElement, { key: 'Enter' })
      const items = await screen.findAllByRole('menuitemradio')
      expect(items.map((item) => item.textContent)).toEqual(['All2', 'Direct1', 'Nightly1'])
      unmount()

      renderList({ runs: [run({ id: 'd' })], origin: 'nightly', taskFilters: [nightlyFilter] })
      expect(screen.getByText('No nightly tasks.')).not.toBeNull()
    })
  })

  describe('empty states', () => {
    it('says there are no tasks, without inventing any', () => {
      renderList({ runs: [] })
      expect(screen.getByText('No tasks yet — describe one.')).not.toBeNull()
      expect(document.querySelectorAll('[data-slot="task-row"]')).toHaveLength(0)
    })

    it('uses the registered filter emptyText for an empty plugin origin', () => {
      renderList({ runs: [run({ status: RUN_STATUS.done }), auto({ archived: true })], origin: 'automations' })
      expect(screen.getByText('No automation started a task here.')).not.toBeNull()
    })

    it('says there are no direct tasks', () => {
      renderList({ runs: [auto({ status: RUN_STATUS.done })], origin: 'direct' })
      expect(screen.getByText('No direct tasks.')).not.toBeNull()
    })
  })

  describe('plugin mark on the meta line', () => {
    const metaEl = (id: string) => row(id)?.querySelector('[data-slot="task-row-meta"]') as HTMLElement
    const glyph = (id: string) => metaEl(id)?.querySelector('[data-slot="task-row-watch"]') as HTMLElement | null
    afterEach(() => vi.unstubAllGlobals())

    it('shows the glyph of the mark on the meta line of a run that carries it — and only then', () => {
      renderList({ runs: [
        run({ id: 'on', status: RUN_STATUS.running, pluginOptions: { watch: true } }),
        run({ id: 'off', status: RUN_STATUS.running, pluginOptions: { watch: false } }),
        run({ id: 'unset', status: RUN_STATUS.running }),
      ] })
      const on = glyph('on')
      expect(on).not.toBeNull()
      // No separator after it: the text is what it was without the glyph.
      expect(metaEl('on').textContent).toBe('1m')
      expect(on?.getAttribute('role')).toBe('img')
      expect(on?.getAttribute('aria-label')).toBe('Watched task')
      // Its ink is the meta line's own (selection-states.e2e.ts compares the resolved stroke).
      expect(on?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
      expect(glyph('off')).toBeNull()
      expect(glyph('unset')).toBeNull()
    })

    it('shows on a row with no other meta, and on a worker row', () => {
      renderList({ runs: [
        run({ id: 'solo', status: RUN_STATUS.queued, pluginOptions: { watch: true } }),
        run({ id: 'w', status: RUN_STATUS.running, pluginOptions: { watch: true }, delegation: { role: 'worker', permissions: [], receipts: [] } as never }),
      ] })
      expect(glyph('solo')).not.toBeNull()
      expect(glyph('w')).not.toBeNull()
    })

    it('renders the same glyph on a device that cannot hover', () => {
      stubMedia({ noHover: true, desktop: true })
      renderList({ runs: [run({ id: 'on', status: RUN_STATUS.running, pluginOptions: { watch: true } })] })
      expect(glyph('on')).not.toBeNull()
      expect(metaEl('on').textContent).toBe('1m')
    })

    it('hides the glyph without a projected mark and keeps row meta intact', () => {
      renderList({
        runs: [
          { ...run({ id: 'on', status: RUN_STATUS.running, pluginOptions: { watch: true } }), cockpitRowLabels: [] },
          { ...run({ id: 'solo', status: RUN_STATUS.queued, pluginOptions: { watch: true } }), cockpitRowLabels: [] },
        ],
      })
      expect(glyph('on')).toBeNull()
      expect(glyph('solo')).toBeNull()
      expect(metaEl('on').textContent).toBe('1m')
      expect(metaEl('solo').textContent).toBe('Queued #1')
    })

    it('gates the glyph in TaskQuickListContainer on the projected mark, keeping it visible while health loads', async () => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
      const mountContainer = (health?: unknown, marked = true) => {
        const client = createQueryClient()
        if (health !== undefined) client.setQueryData(queryKeys.health, health)
        client.setQueryData(queryKeys.runs.list('demo'), [{ ...run({ id: 'live', status: RUN_STATUS.running, pluginOptions: { watch: true } }), cockpitRowLabels: marked ? [watchMark] : [] }])
        client.setQueryData(['demo', 'ui-state'], {})
        return render(
          <QueryClientProvider client={client}>
            <SidebarOriginProvider>
              <MemoryRouter initialEntries={['/p/demo/']}>
                <TaskQuickListContainer projectId="demo" />
              </MemoryRouter>
            </SidebarOriginProvider>
          </QueryClientProvider>,
        )
      }

      const loading = mountContainer()
      expect(glyph('live')).not.toBeNull()
      loading.unmount()

      const absent = mountContainer({ capabilities: {} }, false)
      expect(glyph('live')).toBeNull()
      absent.unmount()

      const available = mountContainer({ capabilities: {} })
      expect(glyph('live')).not.toBeNull()
      available.unmount()
    })
  })

  describe('J and K', () => {
    afterEach(() => document.querySelectorAll('[data-testid="outside"]').forEach((node) => node.remove()))
    const runs = () => [
      run({ id: 'ask', status: RUN_STATUS.waiting }),
      run({ id: 'work', status: RUN_STATUS.running }),
      run({ id: 'done', status: RUN_STATUS.done }),
    ]
    const press = (key: string, target: Element = document.body) => fireEvent.keyDown(target, { key })

    it.each([
      { key: 'j', from: 'ask', to: 'work' },
      { key: 'j', from: 'work', to: 'done' },
      { key: 'k', from: 'done', to: 'work' },
      { key: 'k', from: 'work', to: 'ask' },
    ])('$key opens $to from $from, across the groups', ({ key, from, to }) => {
      renderList({ runs: runs(), currentRunId: from })
      press(key)
      expect(location()).toBe(`/tasks/${to}`)
    })

    it.each([
      { from: 'work', keys: 'jk', to: 'work' },
      { from: 'ask', keys: 'jk', to: 'ask' },
      { from: 'ask', keys: 'jj', to: 'done' },
      { from: 'done', keys: 'kk', to: 'ask' },
      { from: 'work', keys: 'jj', to: 'done', atEnd: true },
      { from: 'work', keys: 'kk', to: 'ask', atEnd: true },
    ])('$keys from $from opens $to before the list redraws', ({ from, keys, to, atEnd }) => {
      renderList({ runs: runs(), currentRunId: from }, `/tasks/${from}`)
      // Hold the router render until both keydowns have reached the same list.
      act(() => {
        expect(press(keys.charAt(0))).toBe(false)
        expect(press(keys.charAt(1))).toBe(Boolean(atEnd))
      })
      expect(location()).toBe(`/tasks/${to}`)
    })

    it.each([{ key: 'j', from: 'done' }, { key: 'k', from: 'ask' }])('$key does nothing past the end of the list, at $from', ({ key, from }) => {
      renderList({ runs: runs(), currentRunId: from })
      press(key)
      expect(location()).toBe('/')
    })

    it.each([
      { name: 'archived', runs: () => [...runs(), run({ id: 'gone', archived: true })], origin: 'all' },
      { name: 'filtered out', runs: () => [...runs(), auto({ id: 'gone', status: RUN_STATUS.done })], origin: 'direct' },
    ])('J opens the first task when the open one is $name, and K does nothing', ({ runs: list, origin }) => {
      renderList({ runs: list(), origin, currentRunId: 'gone' })
      press('k')
      expect(location()).toBe('/')
      press('j')
      expect(location()).toBe('/tasks/ask')
    })

    it.each([
      { name: 'a field has focus', html: '<input />' },
      { name: 'a dialog is open', html: '<div role="dialog" data-state="open"></div>' },
    ])('does nothing while $name', ({ html }) => {
      renderList({ runs: runs(), currentRunId: 'work' })
      const outside = document.createElement('div')
      outside.dataset.testid = 'outside'
      outside.innerHTML = html
      document.body.appendChild(outside)
      press('j', outside.firstElementChild!)
      press('k', outside.firstElementChild!)
      expect(location()).toBe('/')
    })
  })
})

describe('TaskQuickListContainer', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    cleanup()
    fetchMock.mockReset()
    vi.unstubAllGlobals()
    // The origin filter is stored in the browser.
    localStorage.clear()
  })

  /** Picks an origin from the header's filter menu. */
  async function pickOrigin(name: 'All' | 'Direct' | 'Automations') {
    fireEvent.keyDown(await screen.findByRole('button', { name: /^Task origin/ }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: new RegExp(`^${name}`) }))
  }

  function renderContainer(runs: RunSummary[], route = '/') {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(runs), { status: 200 }))
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={healthClient()}>
        <MemoryRouter initialEntries={[route]}>
          <SidebarOriginProvider>{children}</SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
    return render(<TaskQuickListContainer />, { wrapper })
  }

  it('renders nothing until /api/v1/runs answers — no invented rows, no premature empty state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    renderContainer([])
    expect(screen.queryByText('No tasks yet — describe one.')).toBeNull()
    expect(document.querySelector('[data-slot="quick-list"]')).toBeNull()
  })

  it('asks for nothing while it is not enabled', () => {
    render(<QueryClientProvider client={healthClient()}><MemoryRouter><SidebarOriginProvider>
      <TaskQuickListContainer projectId="p" enabled={false} />
    </SidebarOriginProvider></MemoryRouter></QueryClientProvider>)
    expect(document.querySelector('[data-slot="quick-list"]')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('renders the live run list', async () => {
    renderContainer([run({ id: 'live', title: 'A real run', status: RUN_STATUS.running })])
    expect(await screen.findByText('A real run')).not.toBeNull()
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/run-summaries?archived=recent')
  })

  it('lights the row for the task open at /tasks/:id, including its child routes', async () => {
    renderContainer([run({ id: 'open', title: 'Open one' })], '/tasks/open/changes')
    await waitFor(() =>
      expect(
        document.querySelector('[data-slot="task-row"] a[aria-current="page"]')?.getAttribute('href')
      ).toBe('/tasks/open')
    )
  })

  it('pins an unpinned Needs you row through POST /pin, in the active project scope (#935)', async () => {
    const sent: Array<{ path: string; body: unknown }> = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).replace('?archived=recent', '')
      if (init.method === 'POST') {
        sent.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
        return new Response('{}', { status: 200 })
      }
      return new Response(JSON.stringify([run({ id: 'live', title: 'A real run', status: RUN_STATUS.waiting, pinned: false })]), {
        status: 200,
      })
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={healthClient()}>
        <MemoryRouter initialEntries={['/']}>
          <SidebarOriginProvider>{children}</SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>
    )
    render(<TaskQuickListContainer />, { wrapper })

    fireEvent.click(await screen.findByRole('button', { name: 'Pin task' }))
    await waitFor(() =>
      expect(sent).toEqual([{ path: '/api/v1/runs/live/pin', body: { pinned: true } }]),
    )
  })

  it('shows every Needs you and Finished task uncapped, pinned or not', async () => {
    renderContainer([
      ...Array.from({ length: 14 }, (_, i) => run({ id: `need-${i}`, title: `Need ${i}`, status: RUN_STATUS.waiting, pinned: false })),
      run({ id: 'unpinned-done', title: 'Unpinned history', status: RUN_STATUS.done, pinned: false }),
      run({ id: 'pinned', title: 'Pinned history', status: RUN_STATUS.done, pinned: true }),
      run({ id: 'attention-pin', title: 'Pinned attention', status: RUN_STATUS.waiting, pinned: true }),
    ])
    await screen.findByText('Pinned history')
    expect(document.querySelectorAll('[data-slot="task-row"]')).toHaveLength(17)
    expect(screen.getByText('Pinned attention')).toBeTruthy()
    expect(screen.getByText('Unpinned history')).toBeTruthy()
  })

  it('lists every origin, without the control, when task filters turn off (hearsay-tools/squawk#5459)', async () => {
    const rows = [run({ id: 'manual-done', pinned: true }), auto({ id: 'auto-done', pinned: true })]
    fetchMock.mockImplementation(async () => new Response(JSON.stringify(rows), { status: 200 }))
    const client = healthClient(AUTO_FILTERS)
    render(<QueryClientProvider client={client}><MemoryRouter><SidebarOriginProvider>
      <TaskQuickListContainer />
    </SidebarOriginProvider></MemoryRouter></QueryClientProvider>)
    await pickOrigin('Automations')
    await waitFor(() => expect(row('manual-done')).toBeNull())

    act(() => { client.setQueryData(queryKeys.health, { capabilities: { automations: false }, cockpitTaskFilters: [] }) })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Task origin/ })).toBeNull())
    expect(row('manual-done')).not.toBeNull()
    expect(row('auto-done')).not.toBeNull()
  })

  it('drives the origin filter and stores the pick', async () => {
    renderContainer([run({ id: 'a', status: RUN_STATUS.running }), auto({ id: 'b', status: RUN_STATUS.done })])

    await waitFor(() => expect(row('a')).not.toBeNull())
    expect(row('b')).not.toBeNull()
    await pickOrigin('Direct')

    await waitFor(() => expect(row('b')).toBeNull())
    expect(row('a')).not.toBeNull()
    expect(localStorage.getItem('cez-sidebar-origin')).toBe('direct')
    await pickOrigin('All')
    await waitFor(() => expect(row('b')).not.toBeNull())
    expect(localStorage.getItem('cez-sidebar-origin')).toBeNull()
  })

  it('opens on the stored origin', async () => {
    localStorage.setItem('cez-sidebar-origin', 'automations')
    renderContainer([run({ id: 'a', status: RUN_STATUS.running }), auto({ id: 'b', status: RUN_STATUS.done })])
    await waitFor(() => expect(row('b')).not.toBeNull())
    expect(row('a')).toBeNull()
    expect(screen.getByRole('button', { name: 'Task origin: Automations' })).toBeTruthy()
  })
})

it('hides owned worker rows without changing ordinary titles', () => {
  renderList({ runs: [run({ id: 'worker', title: 'Investigate', delegation: { role: 'worker' as const, permissions: [], parentRunId: 'parent', workspace: { ownerRunId: 'worker', resourceId: 'worker', kind: 'owned-isolated' as const, path: '/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) } } }), run({ id: 'ordinary', title: 'Ordinary' })] })
  expect(row('worker')).toBeNull()
  expect(screen.getAllByRole('link', { name: /Ordinary/ }).length).toBeGreaterThan(0)
})

it('does not nest a worker under its parent even when their statuses put them in different buckets', () => {
  const child = run({ id: 'child', status: RUN_STATUS.running, title: 'Check result', delegation: { role: 'worker', permissions: [], parentRunId: 'parent', workspace: { ownerRunId: 'child', resourceId: 'child', kind: 'owned-isolated', path: '/child', branch: 'cez/child', baselineSha: 'a'.repeat(40) } } })
  renderList({ runs: [child, run({ id: 'parent', title: 'Build feature' })] })
  expect(row('child')).toBeNull()
  expect(row('parent')).not.toBeNull()
})

it('does not keep an independently pinned worker in Pinned when its parent is recent', () => {
  const worker = run({ id: 'child', pinned: true, delegation: { role: 'worker', permissions: [], parentRunId: 'parent', workspace: { ownerRunId: 'child', resourceId: 'child', kind: 'owned-isolated', path: '/child', branch: 'cez/child', baselineSha: 'a'.repeat(40) } } })
  renderList({ runs: [run({ id: 'parent' }), worker] })
  expect(row('child')).toBeNull()
  expect(document.querySelector('[data-bucket="Pinned"]')).toBeNull()
})

it('marks the parent row active when currentRunId is the worker', () => {
  const child = run({
    id: 'child',
    title: 'Check result',
    delegation: {
      role: 'worker',
      permissions: [],
      parentRunId: 'parent',
      workspace: {
        ownerRunId: 'child',
        resourceId: 'child',
        kind: 'owned-isolated',
        path: '/child',
        branch: 'cez/child',
        baselineSha: 'a'.repeat(40),
      },
    },
  })
  renderList({
    runs: [child, run({ id: 'parent', title: 'Build feature' })],
    currentRunId: 'child',
  })
  expect(row('child')).toBeNull()
  expect(row('parent')?.getAttribute('data-active')).toBe('true')
})

it('shows the count of every task and the filter that is on in the header, without an All link', () => {
  renderList({ runs: [run(), auto(), auto(), auto({ archived: true })], origin: 'automations' }, '/p/project/tasks/task')
  const header = document.querySelector('[data-slot="quick-list-header"]') as HTMLElement
  expect(header).not.toBeNull()
  expect(header.textContent).toBe('3 tasksAutomations')
  expect(within(header).queryByRole('link', { name: 'All' })).toBeNull()
})

function stubMedia({ noHover, desktop }: { noHover: boolean; desktop: boolean }) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(hover: none)' ? noHover : query === '(min-width: 48rem)' ? desktop : false,
    media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
}

describe('row archive (#780)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const archiveButtons = () => Array.from(document.querySelectorAll<HTMLElement>('[data-action="archive-run"]'))

  it('puts the archive button on finished rows only, and renders no Archive all sweep button', () => {
    renderList({
      runs: [
        run({ id: 'fin', title: 'Done one', status: RUN_STATUS.done, pinned: true }),
        run({ id: 'unpinned-fin', title: 'Unpinned done', status: RUN_STATUS.done, pinned: false }),
        run({ id: 'pinned-fin', title: 'Pinned done', status: RUN_STATUS.failed, pinned: true }),
        run({ id: 'live', status: RUN_STATUS.running, pinned: false }),
        run({ id: 'ask', status: RUN_STATUS.waiting, pinned: false }),
        run({ id: 'sched', status: RUN_STATUS.waiting, pinned: true, autoResumeAt: new Date(NOW + 600_000).toISOString() }),
        run({ id: 'pinned-live', status: RUN_STATUS.running, pinned: true }),
      ],
      onTogglePin: vi.fn(),
      onArchiveRun: vi.fn(),
    })
    expect(archiveButtons().map((b) => b.closest('[data-slot="task-row"]')?.getAttribute('data-run-id'))).toEqual(['fin', 'pinned-fin', 'unpinned-fin'])
    expect(archiveButtons()[0]!.getAttribute('aria-label')).toBe('Archive Done one')
    expect(within(row('fin') as HTMLElement).getByRole('button', { name: 'Unpin task' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Archive/ })).toEqual([
      screen.getByRole('button', { name: 'Archive Done one' }),
      screen.getByRole('button', { name: 'Archive Pinned done' }),
      screen.getByRole('button', { name: 'Archive Unpinned done' }),
    ])
  })

  it('archives on click with no dialog and without opening the row', () => {
    const onArchiveRun = vi.fn()
    renderList({ runs: [run({ id: 'fin', pinned: true })], onArchiveRun })
    fireEvent.click(archiveButtons()[0]!)
    expect(onArchiveRun).toHaveBeenCalledOnce()
    expect(onArchiveRun.mock.calls[0]![0]).toMatchObject({ id: 'fin' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(location()).toBe('/')
  })

  it('renders nothing where the swipe replaces the button', () => {
    stubMedia({ noHover: true, desktop: false })
    renderList({ runs: [run({ id: 'fin', pinned: true })], onArchiveRun: vi.fn() })
    expect(archiveButtons()).toHaveLength(0)
  })
})

describe('swipe to archive on touch (#780 §7)', () => {
  // Every gesture step is 300ms after the last: the swipes here are deliberate drags, never flings.
  let clock = 0
  beforeEach(() => {
    clock = NOW
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    stubMedia({ noHover: true, desktop: false })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 320, height: 47, top: 0, left: 0, right: 320, bottom: 47, x: 0, y: 0, toJSON: () => ({}),
    } as DOMRect)
  })
  afterEach(() => {
    resetSwipeStore()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  const surface = (id: string) => document.querySelector<HTMLElement>(`[data-slot="task-row"][data-run-id="${id}"]`)?.closest<HTMLElement>('[data-slot="task-row-swipe"][data-swipe="on"]') ?? null
  const layer = (id: string) => document.querySelector<HTMLElement>(`[data-slot="task-row"][data-run-id="${id}"]`)!
  const action = (id: string) => surface(id)?.querySelector<HTMLElement>('[data-slot="task-row-swipe-action"]') ?? null
  function swipe(id: string, dx: number, { release = true } = {}) {
    const el = layer(id)
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 300, clientY: 20, button: 0 })
    clock += 300
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 300 + Math.sign(dx) * 12, clientY: 20 })
    clock += 300
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 300 + dx, clientY: 20 })
    clock += 300
    if (release) fireEvent.pointerUp(el, { pointerId: 1, clientX: 300 + dx, clientY: 20 })
  }

  it('wraps only finished, non-scheduled rows in a pan-y swipe surface', () => {
    renderList({
      runs: [
        run({ id: 'fin', status: RUN_STATUS.done }),
        run({ id: 'pin', status: RUN_STATUS.cancelled, pinned: true }),
        run({ id: 'live', status: RUN_STATUS.running }),
        run({ id: 'ask', status: RUN_STATUS.waiting }),
        run({ id: 'sched', status: RUN_STATUS.waiting, autoResumeAt: new Date(NOW + 600_000).toISOString() }),
      ],
      onArchiveRun: vi.fn(),
      onTogglePin: vi.fn(),
    })
    expect(surface('fin')!.className).toContain('touch-pan-y')
    expect(surface('fin')!.className).toContain('touch-pinch-zoom')
    expect(surface('pin')).not.toBeNull()
    for (const id of ['live', 'ask', 'sched']) expect(surface(id)).toBeNull()
    // At rest nothing sits behind the row.
    expect(action('fin')).toBeNull()
  })

  it('renders no swipe where the row button is used, nor without an archive handler', () => {
    vi.unstubAllGlobals()
    stubMedia({ noHover: false, desktop: true })
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun: vi.fn() })
    expect(surface('fin')).toBeNull()
    cleanup()
    stubMedia({ noHover: true, desktop: false })
    renderList({ runs: [run({ id: 'fin2' })] })
    expect(surface('fin2')).toBeNull()
  })

  it('parks a short swipe on the Archive action, and tapping it archives', () => {
    const onArchiveRun = vi.fn()
    renderList({ runs: [run({ id: 'fin', title: 'Cursor fix' })], onArchiveRun })
    swipe('fin', -50)
    expect(layer('fin').style.transform).toMatch(/^translateX\(-\d+px\)$/)
    const button = action('fin')!.querySelector('button')!
    expect(button.textContent).toBe('Archive')
    expect(button.getAttribute('aria-label')).toBe('Archive Cursor fix')
    expect(button.tabIndex).toBe(-1)
    expect(action('fin')!.getAttribute('data-past')).toBeNull()
    fireEvent.click(button)
    expect(onArchiveRun).toHaveBeenCalledOnce()
    expect(onArchiveRun.mock.calls[0]![0]).toMatchObject({ id: 'fin' })
    expect(location()).toBe('/')
  })

  it('snaps a parked row back when the archive from its Archive action fails', async () => {
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun: vi.fn(async () => false) })
    swipe('fin', -50)
    await act(async () => fireEvent.click(action('fin')!.querySelector('button')!))
    expect(surface('fin')!.dataset.phase).toBe('idle')
    expect(layer('fin').style.transform).toBe('')
  })

  it('a long swipe switches to the "Release to archive" state and archives on release', () => {
    const onArchiveRun = vi.fn()
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun })
    swipe('fin', -50)
    expect(action('fin')!.getAttribute('data-past')).toBeNull()
    swipe('fin', -220, { release: false })
    expect(action('fin')!.getAttribute('data-past')).toBe('true')
    expect(action('fin')!.textContent).toBe('Release to archive')
    expect(onArchiveRun).not.toHaveBeenCalled()
    fireEvent.pointerUp(layer('fin'), { pointerId: 1, clientX: 80, clientY: 20 })
    expect(onArchiveRun).toHaveBeenCalledOnce()
  })

  it('a drag never opens the row, and the row stays one link for screen readers', () => {
    renderList({ runs: [run({ id: 'fin', title: 'Only link' })], onArchiveRun: vi.fn() })
    swipe('fin', -30)
    fireEvent.click(within(layer('fin')).getByRole('link'))
    expect(location()).toBe('/')
    swipe('fin', -50)
    expect(action('fin')!.getAttribute('aria-hidden')).toBe('true')
    expect(within(surface('fin')!).getAllByRole('link')).toHaveLength(1)
    expect(within(surface('fin')!).queryAllByRole('button')).toHaveLength(0)
  })

  it('snaps with a motion-safe transition, never while the finger drags', () => {
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun: vi.fn() })
    // Tailwind compiles `motion-safe:` into a prefers-reduced-motion query: under reduced
    // motion the row snaps with no transition (Accessibility rules in styles/accessibility.css).
    expect(layer('fin').className).toContain('motion-safe:transition-transform')
    swipe('fin', -50, { release: false })
    expect(layer('fin').className).not.toContain('motion-safe:transition-transform')
    expect(layer('fin').style.transform).toBe('translateX(-50px)')
  })

  it('keeps the task link focused when finishing moves a pin into Finished', () => {
    const client = createQueryClient()
    const live = run({ id: 'flip', title: 'Flip', status: RUN_STATUS.running, pinned: true })
    const tree = (record: RunSummary) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskQuickList runs={[record]} origin="all" taskFilters={AUTO_FILTERS} now={NOW} onOriginChange={vi.fn()} onArchiveRun={vi.fn()} onTogglePin={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(tree(live))
    const link = within(layer('flip')).getByRole('link')
    link.focus()
    expect(surface('flip')).toBeNull()
    // The status move remounts the row in Finished, but keyboard focus follows it.
    rerender(tree({ ...live, status: RUN_STATUS.done, finishedAt: ago(1_000) }))
    expect(document.activeElement).toBe(row('flip')?.querySelector('a'))
    expect(bucket('Finished').contains(document.activeElement)).toBe(true)
    expect(surface('flip')).not.toBeNull()
  })

  it('marks the link undraggable and the row unselectable while it swipes', () => {
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun: vi.fn() })
    expect(within(layer('fin')).getByRole('link').getAttribute('draggable')).toBe('false')
    expect(layer('fin').className).toContain('select-none')
  })

  it('keeps one row open at a time', () => {
    renderList({ runs: [run({ id: 'a' }), run({ id: 'b' })], onArchiveRun: vi.fn() })
    swipe('a', -50)
    expect(action('a')).not.toBeNull()
    swipe('b', -50)
    expect(action('a')).toBeNull()
    expect(layer('a').style.transform).toBe('')
    expect(action('b')).not.toBeNull()
  })
})
