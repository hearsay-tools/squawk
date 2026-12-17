import { summaryOf } from '@/test/run-summary-fixture'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import type { CockpitTaskFilterItem, RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ReferenceStatusProvider, ReferenceStatusRegistry } from '@/components/reference-status'
import { QuickListBuckets, TaskQuickList, TaskQuickListContainer } from '@/components/task-quick-list'
import type { StatusDotTone } from '@/components/status-dot'
import { SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { UNREAD_ROW_CLASS } from '@/components/unread-mark'
import { resetSwipeStore } from '@/components/use-swipe-to-archive'
import { groupRuns } from '@/lib/task-groups'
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

/** A task matched by the Automations plugin filter and row-label provider (hearsay-tools/squawk#5459, hearsay-tools/squawk#5460). */
function auto(over: Partial<RunRecord> = {}): RunSummary {
  return {
    ...run(over),
    automationId: 'auto-1',
    cockpitFilters: ['automations'],
    cockpitRowLabels: [{ id: 'automation', text: 'auto-1', icon: 'zap', title: 'Automation: auto-1', sidebarMark: true }],
  }
}

function run(over: Partial<RunRecord> = {}): RunSummary {
  seq += 1
  return summaryOf({
    id: `r${seq}`,
    title: `Task ${seq}`,
    workflow: 'default',
    task: `task ${seq}`,
    status: RUN_STATUS.done,
    createdAt: ago(60_000),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  })
}

/** Where the router currently is — the whole-row click vs nested-control assertions read this. */
function LocationProbe() {
  const { pathname } = useLocation()
  return <output data-testid="location">{pathname}</output>
}

function renderList(
  props: Partial<Parameters<typeof TaskQuickList>[0]> = {},
  route = '/',
  repo?: { projectId: string; repoBase: string },
) {
  const onOriginChange = props.onOriginChange ?? vi.fn()
  const list = <TaskQuickList runs={[]} origin="all" taskFilters={AUTO_FILTERS} now={NOW} projectId="test-project" {...props} onOriginChange={onOriginChange} />
  const utils = render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[route]}>
        <LocationProbe />
        <Routes>
          <Route
            path="*"
            element={
              repo ? (
                <ReferenceStatusProvider projectId={repo.projectId} repoBase={repo.repoBase} requests={[]}>
                  {list}
                </ReferenceStatusProvider>
              ) : (
                list
              )
            }
          />
        </Routes>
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
const dotOf = (id: string) => document.querySelector(`[data-run-id="${id}"] [data-slot="status-dot"]`)

/** Existing metadata assertions exclude the separate session role/status line. */
function metadataText(element: Element | null | undefined): string {
  const copy = element?.cloneNode(true) as Element | undefined
  copy?.querySelectorAll('[data-slot="session-role-status"]').forEach(node => node.remove())
  return copy?.textContent ?? ''
}

/** The rendered text of each row under one bucket header, in order. */
const rowsIn = (label: string): string[] =>
  [...bucket(label).querySelectorAll('[data-slot="task-row"]')].map((el) =>
    metadataText(el).trim()
  )

afterEach(async () => {
  cleanup()
  // Radix restores focus on a zero-delay timer after an overflow popover
  // unmounts. Let it finish before jsdom restores Node's Event globals.
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
})

describe('status section folding (#811)', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => localStorage.clear())

  describe('focus across live status moves', () => {
    afterEach(() => vi.unstubAllGlobals())
    const working = () => [run({ id: 'work', status: RUN_STATUS.running })]
    const tree = (runs: RunSummary[]) => <QueryClientProvider client={createQueryClient()}><MemoryRouter>
      <button type="button">Outside navigation</button>
      <TaskQuickList projectId="focus" runs={runs} origin="all" taskFilters={AUTO_FILTERS} onOriginChange={() => {}} />
    </MemoryRouter></QueryClientProvider>
    const control = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector)
      expect(element).not.toBeNull()
      return element!
    }

    it('retains an individual run link across an unfolded status move', () => {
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
  })

  it('starts expanded, folds independently, and remembers each section after remount', () => {
    const runs = [run({ id: 'ask', status: RUN_STATUS.waiting }), run({ id: 'done' }), run({ id: 'work', status: RUN_STATUS.running })]
    renderList({ runs })
    const toggle = screen.getByRole('button', { name: 'Finished 1' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(row('done')).toBeNull()
    expect(row('ask')).not.toBeNull()
    expect(row('work')).not.toBeNull()
    cleanup()
    renderList({ runs })
    expect(screen.getByRole('button', { name: 'Finished 1' }).getAttribute('aria-expanded')).toBe('false')
    expect(row('done')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Finished 1' }))
    expect(row('done')).not.toBeNull()
  })

  it('shows full task counts and live attention for folded sections, including capped rows', () => {
    const runs = [run({ id: 'a', status: RUN_STATUS.waiting }), run({ id: 'b', status: RUN_STATUS.waiting }), run({ id: 'c' })]
    renderList({ runs, rowLimit: 1 })
    const toggle = screen.getByRole('button', { name: 'Needs you 2' })
    fireEvent.click(toggle)
    expect(toggle.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone')).toBe('pending')
    expect(screen.getByRole('button', { name: 'Finished 1' })).toBeTruthy()
    cleanup()
    renderList({ runs: [...runs, run({ id: 'new', status: RUN_STATUS.review })], rowLimit: 1 })
    expect(screen.getByRole('button', { name: 'Needs you 3' }).getAttribute('aria-expanded')).toBe('false')
    expect(row('a')).toBeNull()
  })

  it('shows "shown of total" on a cut open section and links to that section on the Tasks page', () => {
    const runs = Array.from({ length: 4 }, (_, i) => run({ id: `f${i}`, createdAt: ago(60_000 + i) }))
    renderList({ runs, rowLimit: 2 })
    const link = screen.getByRole('link', { name: 'Finished: showing 2 of 4, see all' })
    expect(link.textContent).toBe('2 of 4')
    expect(link.getAttribute('href')).toBe('/finished')
    expect(link.getAttribute('title')).toMatch(/2 of 4/)
    // The toggle keeps the full count, and the link stays out of the heading the sweep reads.
    expect(screen.getByRole('button', { name: 'Finished 4' })).toBeTruthy()
    expect(link.closest('h2')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Finished 4' }))
    expect(document.querySelector('[data-slot="section-cut-link"]')).toBeNull()
  })

  it('links an automations section to the automations origin, and says 0 of N when the budget is spent', () => {
    // Working comes before Finished, so it spends the one-row budget first (hearsay-tools/squawk#4883).
    renderList({ runs: [auto({ id: 'w', status: RUN_STATUS.running }), auto({ id: 'd1' }), auto({ id: 'd2' })], origin: 'automations', rowLimit: 1 })
    const link = screen.getByRole('link', { name: 'Finished: showing 0 of 2, see all' })
    expect(link.getAttribute('href')).toBe('/finished?origin=automations')
    expect(screen.queryByRole('link', { name: /^Working:/ })).toBeNull()
  })

  it('counts pinned rows as shown, and keeps the plain count on a section the budget does not cut', () => {
    // The pin bypasses the budget, so 2 of 3 rows show.
    renderList({ runs: [run({ id: 'a' }), run({ id: 'b', pinned: true }), run({ id: 'c' })], rowLimit: 1 })
    expect(screen.getByRole('link', { name: 'Finished: showing 2 of 3, see all' })).toBeTruthy()
    cleanup()
    renderList({ runs: [run({ id: 'a' }), run({ id: 'b' })] })
    expect(screen.getByRole('button', { name: 'Finished 2' }).textContent).toBe('Finished 2')
    expect(document.querySelector('[data-slot="section-cut-link"]')).toBeNull()
  })

  it('offers only the unpinned Finished sweep even when folded and every row is capped', () => {
    const onSweep = vi.fn()
    renderList({ runs: [run({ id: 'plain' }), run({ id: 'pin', pinned: true })], rowLimit: 0, onSweep })
    fireEvent.click(screen.getByRole('button', { name: 'Finished 2' }))
    fireEvent.click(screen.getByRole('button', { name: 'Archive all' }))
    expect(onSweep).toHaveBeenCalledExactlyOnceWith('unpinned')
    expect(document.querySelector('[data-scope="pinned"]')).toBeNull()
  })

  it('moves live updates into saved folded sections without duplication, retaining attention and focus', () => {
    const done = run({ id: 'done', status: RUN_STATUS.done, finishedAt: ago(1000) })
    const working = run({ id: 'move', status: RUN_STATUS.running })
    const tree = (runs: RunSummary[]) => <QueryClientProvider client={createQueryClient()}><MemoryRouter><TaskQuickList projectId="live" runs={runs} origin="all" taskFilters={AUTO_FILTERS} onOriginChange={() => {}} /></MemoryRouter></QueryClientProvider>
    const { rerender } = render(tree([done, working]))
    fireEvent.click(screen.getByRole('button', { name: 'Finished 1' }))
    act(() => (row('move')!.querySelector('a') as HTMLElement).focus())
    rerender(tree([done, { ...working, status: RUN_STATUS.failed, finishedAt: ago(500) }]))
    const folded = screen.getByRole('button', { name: 'Finished 2, contains failed tasks, unread tasks' })
    expect(folded.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(folded)
    expect(within(folded).getByRole('img', { name: 'contains failed tasks' })).toBeTruthy()
    expect(within(folded).getByRole('img', { name: 'unread' })).toBeTruthy()
    expect(row('move')).toBeNull()
    fireEvent.click(folded)
    expect(document.querySelectorAll('[data-run-id="move"]')).toHaveLength(1)
    expect(document.querySelector('[data-bucket="Working"]')).toBeNull()
  })

  it('shares section state between mounted copies, handles corrupt storage and stays usable when writes fail', () => {
    localStorage.setItem('cez-sidebar-sections-collapsed', '{broken')
    const runs = [run()]
    const first = renderList({ runs, projectId: 'same' })
    const second = renderList({ runs, projectId: 'same' })
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    try {
      fireEvent.click(within(first.container).getByRole('button', { name: 'Finished 1' }))
      expect(within(second.container).getByRole('button', { name: 'Finished 1' }).getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(within(second.container).getByRole('button', { name: 'Finished 1' }))
      expect(within(first.container).getByRole('button', { name: 'Finished 1' }).getAttribute('aria-expanded')).toBe('true')
    } finally { write.mockRestore() }
  })
})

describe('TaskQuickList', () => {
  it('renders the buckets in the sidebar order, active work above finished work, with their runs', () => {
    renderList({
      runs: [
        run({ id: 'a', title: 'Structured changes endpoint', status: RUN_STATUS.review, pinned: true }),
        run({ id: 'pin', title: 'Kept', pinned: true }),
        run({ id: 'b', title: 'Normalize agent-event protocol', status: RUN_STATUS.running }),
        run({ id: 'c', title: 'README parallel-agents tagline', status: RUN_STATUS.done }),
      ],
    })

    const headers = [...document.querySelectorAll('[data-slot="quick-list-bucket"] h2')].map((h) => h.textContent)
    expect(headers).toEqual(['Needs you 1', 'Working 1', 'Finished 2'])
    expect(rowsIn('Needs you')).toEqual(['Structured changes endpointNeeds review · 1m'])
    expect(rowsIn('Working')).toEqual(['Normalize agent-event protocol1m'])
    expect(rowsIn('Finished')).toEqual(['Kept1m', 'README parallel-agents tagline1m'])
  })

  it('spends an overall row budget on Working before Finished', () => {
    renderList({
      runs: [
        run({ id: 'done', title: 'Finished task', status: RUN_STATUS.done }),
        run({ id: 'work', title: 'Working task', status: RUN_STATUS.running }),
      ],
      sidebarLimits: { overall: 1 },
    })

    const headers = [...document.querySelectorAll('[data-slot="quick-list-bucket"] h2')].map((h) => h.textContent)
    expect(headers[0]).toBe('Working 1')
    expect(document.querySelector('[data-run-id="work"]')).not.toBeNull()
    expect(document.querySelector('[data-run-id="done"]')).toBeNull()
    expect(screen.getByRole('link', { name: 'Finished: showing 0 of 1, see all' })).toBeTruthy()
  })

  it('puts the code in the status column above the indicator, in the status ink, and out of the metadata line', () => {
    renderList({
      runs: [run({
        title: 'Review changes',
        squawkCode: '0814',
        pullRequestUrl: 'https://github.com/o/r/pull/7',
        referencedPullRequestUrl: 'https://github.com/o/r/pull/8',
        referencedIssueUrl: 'https://github.com/o/r/issues/9',
        status: RUN_STATUS.running,
      })],
    })
    const column = document.querySelector('[data-slot="task-row-dot"]') as HTMLElement
    const code = column.querySelector('[data-slot="squawk-code"]') as HTMLElement
    const dot = column.querySelector('[data-slot="status-dot"]') as HTMLElement
    expect(code.textContent).toBe('0814')
    expect(code.compareDocumentPosition(dot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(code.parentElement?.className).toContain(SEMANTIC_TEXT_CLASS[dot.dataset.tone as StatusDotTone])
    expect(document.querySelector('[data-slot="task-row-meta"] [data-slot="squawk-code"]')).toBeNull()
    expect(document.querySelector('[data-slot="task-row-meta"]')?.textContent).not.toContain('0814')
    expect(document.querySelector('[data-slot="reference-overflow"]')?.textContent).toBe('+1')
  })

  it('keeps the indicator on the metadata line of a row without a code', () => {
    renderList({ runs: [run({})] })
    const column = document.querySelector('[data-slot="task-row-dot"]') as HTMLElement
    expect(column.querySelector('[data-slot="squawk-code"]')).toBeNull()
    expect(column.querySelector('[data-slot="status-dot"]')?.parentElement?.className).toContain('mt-auto')
  })

  it('wraps a title to two lines before the ellipsis, beside the actions on its first line', () => {
    renderList({ runs: [run({ id: 'long', title: 'Add 5s grace window to refresh rotation for every token family', pinned: true })], onTogglePin: vi.fn() })

    const title = document.querySelector('[data-run-id="long"] [data-slot="task-row-title"]') as HTMLElement
    expect(title.className).toContain('line-clamp-2')
    expect(title.className).toContain('break-words')
    expect(title.className).not.toMatch(/\btruncate\b/)
    // The link grows with the second line instead of clipping it, and keeps line 1 on the code.
    const link = title.closest('a') as HTMLElement
    expect(link.className).toContain('min-h-[19px]')
    expect(link.className).toContain('items-start')
    expect(link.className).not.toMatch(/(^|\s)h-\[19px\]/)
    // The pin sits in the action group at the end of the title's first line, not on the meta
    // line: its offset from the row's top does not depend on the title's length.
    const actions = document.querySelector('[data-run-id="long"] [data-slot="task-row-actions"]') as HTMLElement
    expect(actions.className).toContain('shrink-0')
    expect(actions.contains(title)).toBe(false)
    expect(actions.querySelector('button')).not.toBeNull()
    expect(actions.parentElement).toBe(link.parentElement)
    expect(actions.parentElement?.className).toContain('items-start')
    expect(actions.parentElement?.querySelector('[data-slot="task-row-meta"]')).toBeNull()
    expect(document.querySelector('[data-run-id="long"] [data-slot="task-row-trailing"]')).toBeNull()
    // The meta line stays one truncated line below the title.
    const meta = document.querySelector('[data-run-id="long"] [data-slot="task-row-meta"]') as HTMLElement
    expect(meta.className).toContain('truncate')
    expect(title.compareDocumentPosition(meta) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('links every row to its task', () => {
    renderList({ runs: [run({ id: 'abc123', title: 'Bump zod to v4' })] })
    expect(screen.getByRole('link', { name: /Bump zod to v4/ }).getAttribute('href')).toBe('/tasks/abc123')
  })

  it('links the PR chip out without hijacking it, while a row click opens the task', () => {
    const onTogglePin = vi.fn()
    renderList({
      runs: [
        run({
          id: 'pr1',
          title: 'Has a PR',
          status: RUN_STATUS.review,
          pullRequestUrl: 'https://github.com/o/r/pull/7',
        }),
      ],
      onTogglePin,
    })

    const title = row('pr1')?.querySelector('a[href="/tasks/pr1"]') as HTMLElement
    expect(title).not.toBeNull()

    const chip = within(row('pr1') as HTMLElement).getByRole('link', {
      name: 'Open the pull request #7 for Has a PR',
    })
    expect(chip.getAttribute('href')).toBe('https://github.com/o/r/pull/7')
    expect(chip.getAttribute('target')).toBe('_blank')
    expect(chip.getAttribute('rel')).toBe('noopener noreferrer')

    const stopJsdomNav = (event: Event) => event.preventDefault()
    document.addEventListener('click', stopJsdomNav)
    fireEvent.click(chip)
    document.removeEventListener('click', stopJsdomNav)
    expect(location()).toBe('/')

    fireEvent.click(within(row('pr1') as HTMLElement).getByRole('button', { name: 'Pin task' }))
    expect(onTogglePin).toHaveBeenCalledOnce()
    expect(location()).toBe('/')

    fireEvent.click(dotOf('pr1') as HTMLElement)
    expect(location()).toBe('/tasks/pr1')
  })

  it('opens the task from a click on empty padding in the row', () => {
    renderList({ runs: [run({ id: 'pad', title: 'Padded row' })] })
    fireEvent.click(row('pad') as HTMLElement)
    expect(location()).toBe('/tasks/pad')
  })

  it('does not open the task from a click whose target is outside the row', () => {
    // The reference-status card is a Radix portal on document.body. React still bubbles that
    // click through RunRow; the target is not a descendant, so the row must not navigate.
    renderList({ runs: [run({ id: 'pad', title: 'Padded row' })] })
    const rowEl = row('pad') as HTMLElement
    const outside = document.createElement('div')
    document.body.appendChild(outside)
    const click = createEvent.click(rowEl)
    Object.defineProperty(click, 'target', { value: outside })
    fireEvent(rowEl, click)
    expect(location()).toBe('/')
  })

  it('names a row by its auto-summary once one exists — the title, the tooltip and the PR chip agree', () => {
    renderList({
      runs: [
        run({
          id: 'sum',
          title: 'fix the login bug plz',
          titleSummary: 'Catch AuthError in the login handler',
          status: RUN_STATUS.review,
          pullRequestUrl: 'https://github.com/o/r/pull/9',
        }),
        run({ id: 'raw', title: 'fix the search crash' }),
      ],
    })

    const link = row('sum')?.querySelector('a[href="/tasks/sum"]') as HTMLElement
    expect(link.textContent).toContain('Catch AuthError in the login handler')
    expect(link.getAttribute('title')).toBe('Catch AuthError in the login handler')
    expect(metadataText(row('sum'))).not.toContain('fix the login bug plz')
    expect(
      within(row('sum') as HTMLElement).getByRole('link', {
        name: 'Open the pull request #9 for Catch AuthError in the login handler',
      })
    ).not.toBeNull()
    // No summary yet (or a pre-R2 record) → the raw title, honestly.
    expect(within(row('raw') as HTMLElement).getByRole('link', { name: /fix the search crash/ })).not.toBeNull()
  })

  it('shows the diff pair when a turn recorded one, and nothing when none exists', () => {
    renderList({
      runs: [
        run({ id: 'diffed', title: 'Has a diff', status: RUN_STATUS.review, diffStat: { adds: 42, dels: 7, files: 3 } }),
        run({ id: 'plain', title: 'No diff yet', status: RUN_STATUS.review }),
      ],
    })

    const pair = row('diffed')?.querySelector('[data-slot="diff-stat"]')
    expect(pair?.textContent).toBe('+42 −7')
    // An optional piece: it ends the meta line, outside the title's link.
    expect(pair?.previousElementSibling?.getAttribute('data-slot')).toBe('task-row-meta')
    expect(pair?.closest('a')).toBeNull()
    // A sidebar row has no ± column to hold an em dash open for — absence is just absence.
    expect(row('plain')?.querySelector('[data-slot="diff-stat"]')).toBeNull()
    expect(metadataText(row('plain'))).not.toContain('—')
  })

  it('flags a repointed-worktree diff so the sidebar number explains itself (#751)', () => {
    renderList({
      runs: [
        run({ id: 'review', title: 'Review PR 694', status: RUN_STATUS.review, diffStat: { adds: 1, dels: 0, files: 1, repointed: true } }),
        run({ id: 'own', title: 'Own work', status: RUN_STATUS.review, diffStat: { adds: 42, dels: 7, files: 3 } }),
      ],
    })

    const narrowed = row('review')?.querySelector('[data-slot="diff-stat"]')
    expect(narrowed?.textContent).toBe('+1')
    expect(narrowed?.getAttribute('data-repointed')).toBe('true')
    expect(narrowed?.getAttribute('title')).toContain('as this task found it')
    // A task working on its own branch is untouched by the annotation.
    expect(row('own')?.querySelector('[data-slot="diff-stat"]')?.getAttribute('data-repointed')).toBeNull()
  })

  it('marks the row for the open task active, from the route', () => {
    const runs = [run({ id: 'open', title: 'Open one' }), run({ id: 'other', title: 'Other one' })]
    renderList({ runs, currentRunId: 'open' }, '/tasks/open')

    const active = document.querySelectorAll('[data-slot="task-row"] a[aria-current="page"]')
    expect(active).toHaveLength(1)
    expect(active[0]?.getAttribute('href')).toBe('/tasks/open')
    expect(row('open')?.getAttribute('data-active')).toBe('true')
    expect(row('other')?.getAttribute('data-active')).toBeNull()
    // The open row wears a teal start bar and a hairline frame, not only the fill (hearsay-tools/squawk#5143).
    expect(row('open')?.className).toContain('shadow-[inset_2px_0_0_var(--accent-text),inset_0_0_0_1px_var(--border)]')
    expect(row('other')?.className).not.toContain('inset_2px_0_0')
  })

  describe('status dots', () => {
    it('paints one dot per row, from deriveAttention', () => {
      renderList({
        runs: [
          run({ id: 'w', status: RUN_STATUS.waiting }),
          run({ id: 'v', status: RUN_STATUS.review }),
          run({ id: 'r', status: RUN_STATUS.running }),
          run({ id: 'd', status: RUN_STATUS.done }),
          run({ id: 'f', status: RUN_STATUS.failed }),
        ],
      })
      expect(dotOf('w')?.getAttribute('data-tone')).toBe('pending')
      expect(dotOf('v')?.getAttribute('data-tone')).toBe('info')
      expect(dotOf('r')?.getAttribute('data-tone')).toBe('running')
      expect(dotOf('d')?.getAttribute('data-tone')).toBe('success')
      expect(dotOf('f')?.getAttribute('data-tone')).toBe('danger')

      // Exactly one dot per row — the design system's "a single 7px dot per row" rule.
      expect(document.querySelectorAll('[data-run-id="w"] [data-slot="status-dot"]')).toHaveLength(1)
      expect(dotOf('w')?.getAttribute('aria-label')).toBe('Needs you')
    })

    it('pulses the transitioning rows only', () => {
      renderList({ runs: [run({ id: 'r', status: RUN_STATUS.running }), run({ id: 'd', status: RUN_STATUS.done })] })
      expect(dotOf('r')?.getAttribute('data-pulse')).toBe('true')
      expect(dotOf('d')?.getAttribute('data-pulse')).toBeNull()
    })
  })

  describe('the PR chip', () => {
    it('appears only when the run has a pullRequestUrl, and opens it', () => {
      renderList({
        runs: [
          run({ id: 'with', title: 'Has a PR', status: RUN_STATUS.review, pullRequestUrl: 'https://github.com/o/r/pull/7' }),
          run({ id: 'without', title: 'No PR', status: RUN_STATUS.review }),
        ],
      })

      const chip = within(row('with') as HTMLElement).getByRole('link', {
        name: 'Open the pull request #7 for Has a PR',
      })
      expect(chip.getAttribute('href')).toBe('https://github.com/o/r/pull/7')
      expect(chip.getAttribute('target')).toBe('_blank')
      expect(chip.getAttribute('rel')).toBe('noopener noreferrer')

      expect(document.querySelector('[data-run-id="without"] [data-slot="pr-chip"]')).toBeNull()
    })

    it('also appears for a referenced PR — the task worked ON it (#407)', () => {
      renderList({
        runs: [
          run({
            id: 'ref',
            title: 'Review task',
            status: RUN_STATUS.review,
            referencedPullRequestUrl: 'https://github.com/o/r/pull/4170',
          }),
        ],
      })
      const chip = within(row('ref') as HTMLElement).getByRole('link', {
        name: 'Open the pull request #4170 for Review task',
      })
      expect(chip.getAttribute('href')).toBe('https://github.com/o/r/pull/4170')
    })

    it('is a sibling of the row link, not nested inside it', () => {
      // Two independent targets: the row opens the task, the chip opens the PR. An anchor inside
      // an anchor is invalid HTML, and only one of them would ever fire.
      renderList({ runs: [run({ id: 'x', pullRequestUrl: 'https://github.com/o/r/pull/7' })] })
      const chip = document.querySelector('[data-slot="pr-chip"]') as HTMLElement
      expect(chip.closest('a[href^="/tasks/"]')).toBeNull()
      expect(chip.closest('[data-slot="task-row"]')).toBe(row('x'))
    })

    it('carries the issue when no PR exists yet — the number the title prefix was about', () => {
      renderList({
        runs: [
          run({
            id: 'iss',
            title: '788: implementing readable task names',
            status: RUN_STATUS.running,
            referencedIssueUrl: 'https://github.com/o/r/issues/788',
          }),
        ],
      })
      const chip = within(row('iss') as HTMLElement).getByRole('link', {
        name: 'Open the issue #788 for 788: implementing readable task names',
      })
      expect(chip.getAttribute('href')).toBe('https://github.com/o/r/issues/788')
      // `#788`, not `Issue #788`: in this column the word costs six glyphs the name needs.
      expect(chip.textContent).toBe('#788')
    })

    it('still paints a number it cannot link — an inert chip beats losing the reference', () => {
      // A record that knows its PR number but has no URL (or a non-http one, #431). The title's
      // prefix is dropped in favour of the chip, so the chip has to exist or the number is gone.
      renderList({ runs: [run({ id: 'noturl', title: '402: no url for this one', prNumber: 402 })] })
      const chip = document.querySelector('[data-run-id="noturl"] [data-slot="pr-chip"]') as HTMLElement
      expect(chip.closest('a, [role="link"]')).toBeNull()
      expect(chip.textContent).toBe('#402')
    })
  })

  describe('the title vs. its metadata (#788, option C)', () => {
    it('drops the NNN: prefix the chip is already showing, and keeps the full title on hover', () => {
      renderList({
        runs: [
          run({
            id: 'dedup',
            title: '775: implementing comment threads',
            status: RUN_STATUS.review,
            pullRequestUrl: 'https://github.com/o/r/pull/775',
          }),
        ],
      })

      const title = document.querySelector('[data-run-id="dedup"] [data-slot="task-row-title"]')
      expect(title?.textContent).toBe('implementing comment threads')
      // Nothing is lost: the number is a chip, and the stored title is still the row's tooltip.
      expect(document.querySelector('[data-run-id="dedup"] [data-slot="pr-chip"]')?.textContent).toBe('#775')
      expect(
        document.querySelector('[data-run-id="dedup"] a[href="/tasks/dedup"]')?.getAttribute('title')
      ).toBe('775: implementing comment threads')
    })

    it('keeps the prefix when it is a DIFFERENT number from the chip — two facts, not one', () => {
      // Opened on issue #788, shipped as #790. Stripping `788: ` here would delete the only
      // place the issue number appears.
      renderList({
        runs: [
          run({
            id: 'two',
            title: '788: implementing readable task names',
            status: RUN_STATUS.review,
            pullRequestUrl: 'https://github.com/o/r/pull/790',
            referencedIssueUrl: 'https://github.com/o/r/issues/788',
          }),
        ],
      })
      expect(document.querySelector('[data-run-id="two"] [data-slot="task-row-title"]')?.textContent).toBe(
        '788: implementing readable task names'
      )
      expect(document.querySelector('[data-run-id="two"] [data-slot="pr-chip"]')?.textContent).toBe('#790')
    })

    it('keeps a leading number that is not a reference at all', () => {
      renderList({ runs: [run({ id: 'year', title: '2026: the year in review' })] })
      expect(document.querySelector('[data-run-id="year"] [data-slot="task-row-title"]')?.textContent).toBe(
        '2026: the year in review'
      )
    })

    it('keeps the name on line one and the droppable diff pair on the meta line', () => {
      // The worst case from the issue: a long title, a 5-digit diff pair, a PR chip and the
      // unread dot all at once. The diff pair is off the title's line; it ends the meta line.
      renderList({
        runs: [
          run({
            id: 'worst',
            title: '775: implementing comment threads across the whole thread view',
            status: RUN_STATUS.done,
            finishedAt: ago(60_000),
            diffStat: { adds: 59_514, dels: 12_160, files: 208 },
            pullRequestUrl: 'https://github.com/o/r/pull/775',
          }),
        ],
      })

      const rowEl = row('worst') as HTMLElement
      const title = rowEl.querySelector('[data-slot="task-row-title"]') as HTMLElement
      expect(title.textContent).toBe('implementing comment threads across the whole thread view')

      const diff = rowEl.querySelector('[data-slot="diff-stat"]') as HTMLElement
      // Dropped from view, never from reach — the exact numbers stay in its tooltip.
      expect(diff.getAttribute('title')).toBe('+59514 −12160 across 208 files')

      // Everything the row paints, in reading order: the name on line one; reference, age and
      // diff on the meta line (a done row has no state word — its green dot says it).
      expect(rowsIn('Finished')).toEqual(['implementing comment threads across the whole thread view#775 · 1m+59,514 −12,160'])
    })

  })

  describe('ages and queue positions', () => {
    it('shows a compact age, from finishedAt once the run is over', () => {
      renderList({
        runs: [
          run({
            id: 'old',
            title: 'Old',
            status: RUN_STATUS.done,
            createdAt: ago(9 * 3_600_000),
            finishedAt: ago(2 * 3_600_000),
          }),
          run({ id: 'new', title: 'New', status: RUN_STATUS.running, createdAt: ago(4 * 60_000) }),
        ],
      })
      expect(metadataText(row('old'))).toBe('Old2h')
      const age = row('old')!.querySelector('[data-slot="task-row-age"]') as HTMLElement
      expect(age.textContent).toBe('2h')
      expect(metadataText(row('new'))).toBe('New4m')
    })

    it('shows the queue position instead of an age for queued runs', () => {
      renderList({
        runs: [
          run({ id: 'q1', title: 'First', status: RUN_STATUS.queued, createdAt: ago(120_000) }),
          run({ id: 'q2', title: 'Second', status: RUN_STATUS.queued, createdAt: ago(60_000) }),
        ],
      })
      // The position rides in the state word (`Queued #2`), in place of an age.
      expect(metadataText(row('q1'))).toBe('FirstQueued #1')
      expect(metadataText(row('q2'))).toBe('SecondQueued #2')
    })

    it('keeps the queue position even when the row has a reference chip', () => {
      // The chip takes the AGE's slot, never the queue position's: `#1` is where the engine will
      // pick this run up, it is carried nowhere else in the row, and an issue-driven queued run —
      // an issue reference, no PR yet — is exactly the shape that would have silently lost it.
      renderList({
        runs: [
          run({
            id: 'qref',
            title: '788: queued on an issue',
            status: RUN_STATUS.queued,
            createdAt: ago(120_000),
            referencedIssueUrl: 'https://github.com/o/r/issues/788',
          }),
        ],
      })
      expect(metadataText(row('qref'))).toBe('queued on an issueQueued #1 · #788')
    })

    it('keeps the age beside the reference on the meta line — there is room for both now (#617)', () => {
      renderList({
        runs: [
          run({
            id: 'aged',
            title: 'Finished with a PR',
            status: RUN_STATUS.done,
            finishedAt: ago(2 * 3_600_000),
            pullRequestUrl: 'https://github.com/o/r/pull/9',
          }),
        ],
      })
      expect(metadataText(row('aged'))).toBe('Finished with a PR#9 · 2h')
    })
  })

  describe('item links (#692)', () => {
    const REPO = { projectId: 'api', repoBase: 'https://github.com/o/r' }

    it('opens the task item tab from an own-repo chip and keeps GitHub for a foreign one', () => {
      renderList(
        {
          runs: [
            run({ id: 'own', title: 'Own PR', status: RUN_STATUS.review, pullRequestUrl: 'https://github.com/o/r/pull/7' }),
            run({ id: 'foreign', title: 'Foreign PR', status: RUN_STATUS.review, pullRequestUrl: 'https://github.com/x/y/pull/8' }),
          ],
        },
        '/',
        REPO,
      )
      const own = within(row('own') as HTMLElement).getByRole('link', { name: 'Open the pull request #7 for Own PR' })
      expect(own.getAttribute('href')).toBe('/p/api/tasks/own/pr/7')
      expect(own.getAttribute('target')).toBeNull()
      const foreign = within(row('foreign') as HTMLElement).getByRole('link', { name: 'Open the pull request #8 for Foreign PR' })
      expect(foreign.getAttribute('href')).toBe('https://github.com/x/y/pull/8')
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
      const headers = [...document.querySelectorAll('[data-slot="quick-list-bucket"] h2')].map((h) => h.textContent)
      expect(headers).toEqual(['Needs you 1', 'Finished 1'])
      expect(rowsIn('Finished')).toHaveLength(1)
      expect(bucket('Finished').querySelector('[data-run-id="kept"]')).not.toBeNull()
      expect(bucket('Needs you').querySelector('[data-run-id="kept"]')).toBeNull()
    })

    it('offers Pin on an ordinary row and Unpin on a pinned one, reporting the state asked for', () => {
      const onTogglePin = vi.fn()
      renderList({
        runs: [run({ id: 'plain', status: RUN_STATUS.done }), run({ id: 'kept', status: RUN_STATUS.done, pinned: true })],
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
        runs: [run({ id: 'plain', status: RUN_STATUS.done }), run({ id: 'kept', status: RUN_STATUS.done, pinned: true })],
        onTogglePin: vi.fn(),
        onArchiveRun: vi.fn(),
      })
      const pinOf = (id: string) => row(id)?.querySelector('[data-slot="pin-toggle"]') as HTMLElement
      for (const control of [pinOf('plain'), row('plain')?.querySelector('[data-action="archive-run"]') as HTMLElement]) {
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

    it('keeps the status dot on a pinned row', () => {
      renderList({ runs: [run({ id: 'kept', status: RUN_STATUS.waiting, pinned: true })], onTogglePin: vi.fn() })
      expect(dotOf('kept')?.getAttribute('data-tone')).toBe('pending')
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
      expect(count()).toBe('3')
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

    it('puts the zap first on the meta line, before the webhook glyph', () => {
      renderList({ runs: [auto({ id: 'both', status: RUN_STATUS.done, notify: true })] })
      const marks = [...(row('both') as HTMLElement).querySelectorAll('[data-slot="task-row-meta"] [role="img"]')].map((mark) => mark.getAttribute('data-slot'))
      expect(marks).toEqual(['task-row-automation', 'task-row-notify'])
    })

    describe('a focused row the filter hides', () => {
      const tree = (list: RunSummary[]) => <QueryClientProvider client={createQueryClient()}><MemoryRouter>
        <TaskQuickList projectId="focus" runs={list} origin="direct" taskFilters={AUTO_FILTERS} now={NOW} onOriginChange={() => {}} />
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
      expect(count()).toBe('5')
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
      unmount()
      renderList({ runs: [run({ status: RUN_STATUS.running })], origin: 'automations' })
      expect(filter()?.textContent).toBe('Automations')
    })

    it('shows no control when no plugin filters are registered (hearsay-tools/squawk#5459)', () => {
      renderList({ runs: runs(), taskFilters: [] })
      expect(filter()).toBeNull()
      expect(count()).toBe('3')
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

  it('asks for collection references on every row', async () => {
    const records = [812, 813].map((number, index) => run({ id: `task-${index}`, title: 'Collected',
      pullRequests: [{ number, source: 'declared' }] }));
    const requested: string[] = [];
    fetchMock.mockImplementation(async (input) => {
      const path = String(input);
      if (path.includes('ref-status')) {
        requested.push(path);
        return new Response(JSON.stringify({ available: true, recheckAfterMs: null, prs: {}, issues: {} }));
      }
      return new Response(JSON.stringify(path.includes('run-summaries') ? records : {}));
    });
    render(<QueryClientProvider client={healthClient()}><MemoryRouter><SidebarOriginProvider>
      <TaskQuickListContainer projectId="p" />
    </SidebarOriginProvider></MemoryRouter></QueryClientProvider>);
    await waitFor(() => expect(requested.some(path => path.includes('prs=812%2C813'))).toBe(true));
  });

  it('renders nothing until /api/v1/runs answers — no invented rows, no premature empty state', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    renderContainer([])
    expect(screen.queryByText('No tasks yet — describe one.')).toBeNull()
    expect(document.querySelector('[data-slot="quick-list"]')).toBeNull()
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

  it('pins a row through POST /pin, in the active project scope (#935)', async () => {
    const sent: Array<{ path: string; body: unknown }> = []
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).replace('?archived=recent', '')
      if (init.method === 'POST') {
        sent.push({ path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
        return new Response('{}', { status: 200 })
      }
      return new Response(JSON.stringify([run({ id: 'live', title: 'A real run', status: RUN_STATUS.running })]), {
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

  it('caps sidebar history at ten rows while retaining every pinned task', async () => {
    renderContainer([
      ...Array.from({ length: 14 }, (_, i) => run({ id: `recent-${i}`, title: `Recent ${i}`, status: RUN_STATUS.done })),
      run({ id: 'pinned', title: 'Pinned history', status: RUN_STATUS.done, pinned: true }),
      run({ id: 'attention-pin', title: 'Pinned attention', status: RUN_STATUS.waiting, pinned: true }),
    ])
    await screen.findByText('Pinned history')
    expect(document.querySelectorAll('[data-slot="task-row"]')).toHaveLength(12)
    expect(screen.getByText('Pinned attention')).toBeTruthy()
  })

  it('sweeps only the finished tasks of the origin the list shows', async () => {
    const rows = [run({ id: 'manual-done' }), auto({ id: 'auto-done' })]
    const sweeps: unknown[] = []
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('archive-finished')) {
        sweeps.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ archived: 0, ids: [], pinnedIds: [] }), { status: 200 })
      }
      return new Response(JSON.stringify(rows), { status: 200 })
    })
    render(<QueryClientProvider client={healthClient()}><MemoryRouter><SidebarOriginProvider>
      <TaskQuickListContainer />
    </SidebarOriginProvider></MemoryRouter></QueryClientProvider>)
    const finished = () => within(document.querySelector('[data-bucket="Finished"]') as HTMLElement)
    await waitFor(() => expect(row('auto-done')).not.toBeNull())
    expect(finished().getByRole('heading', { name: 'Finished 2' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Archive all' }))
    await waitFor(() => expect(sweeps).toEqual([{ scope: 'unpinned' }]))

    await pickOrigin('Automations')
    await waitFor(() => expect(row('manual-done')).toBeNull())
    // The origin's own count: one finished automation task, not the project's two.
    expect(finished().getByRole('heading', { name: 'Finished 1' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Archive all' }))
    await waitFor(() => expect(sweeps).toHaveLength(2))
    expect(sweeps[1]).toEqual({ scope: 'unpinned', filter: 'automations' })

    await pickOrigin('Direct')
    await waitFor(() => expect(row('manual-done')).not.toBeNull())
    expect(row('auto-done')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Archive all' }))
    await waitFor(() => expect(sweeps).toHaveLength(3))
    expect(sweeps[2]).toEqual({ scope: 'unpinned', filter: 'direct' })
  })

  it('lists every origin, without the control, when task filters turn off (hearsay-tools/squawk#5459)', async () => {
    const rows = [run({ id: 'manual-done' }), auto({ id: 'auto-done' })]
    const sweeps: unknown[] = []
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).includes('archive-finished')) {
        sweeps.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ archived: 0, ids: [], pinnedIds: [] }), { status: 200 })
      }
      return new Response(JSON.stringify(rows), { status: 200 })
    })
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
    fireEvent.click(screen.getByRole('button', { name: 'Archive all' }))
    await waitFor(() => expect(sweeps).toEqual([{ scope: 'unpinned' }]))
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
  expect(document.querySelector('[data-slot="session-workers"]')).toBeNull()
  expect(screen.getAllByRole('link', { name: /Ordinary/ }).length).toBeGreaterThan(0)
})

it('does not nest a worker under its parent even when their statuses put them in different buckets', () => {
  const child = run({ id: 'child', status: RUN_STATUS.running, title: 'Check result', delegation: { role: 'worker', permissions: [], parentRunId: 'parent', workspace: { ownerRunId: 'child', resourceId: 'child', kind: 'owned-isolated', path: '/child', branch: 'cez/child', baselineSha: 'a'.repeat(40) } } })
  renderList({ runs: [child, run({ id: 'parent', title: 'Build feature' })] })
  expect(row('child')).toBeNull()
  expect(row('parent')).not.toBeNull()
  expect(document.querySelector('[data-slot="session-workers"]')).toBeNull()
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

it('shows both tracker references on the row', () => {
  renderList({ runs: [run({ id: 'both', pullRequestUrl: 'https://github.com/o/r/pull/217', referencedIssueUrl: 'https://github.com/o/r/issues/214' })] })
  expect(row('both')?.querySelector('[data-slot="pr-chip"]')?.textContent).toBe('#217')
  expect(row('both')?.querySelector('[data-slot="issue-chip"]')?.textContent).toBe('#214')
  expect(row('both')?.querySelector('a a')).toBeNull()
})

describe('the calmer row (#617)', () => {
  const parked = (id: string, workers = 2) => run({
    id,
    title: 'Assessing reviewer agent',
    status: RUN_STATUS.waiting,
    delegation: { role: 'root', permissions: [], receipts: [] },
    waits: [workerWait({ workerIds: Array.from({ length: workers }, (_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`) })],
  } as Partial<RunRecord>)

  it('draws rows square and edge to edge, and gives the open task in Needs you an amber fill', () => {
    renderList({
      runs: [
        run({ id: 'ask', status: RUN_STATUS.review }),
        run({ id: 'd', status: RUN_STATUS.done, finishedAt: ago(1_000) }),
      ],
      currentRunId: 'ask',
    }, '/tasks/ask')
    for (const id of ['ask', 'd']) expect(row(id)!.className).not.toMatch(/\brounded/)
    const rows = (bucket: string) => document.querySelector(`[data-bucket="${bucket}"] [id$="-rows"]`)!.className
    // The warm block owns the open task's fill; no other section restyles its rows.
    expect(rows('Needs you')).toContain('[&_[data-slot=task-row][data-active]]:bg-sidebar-row-selected-pending')
    expect(rows('Finished')).toBe('')
    expect(row('ask')!.getAttribute('data-active')).toBe('true')
  })

  it('holds the open Needs you dot still in the dark theme only, so Needs review stays blue on the amber fill (hearsay-tools/squawk#5109)', () => {
    renderList({ runs: [run({ id: 'ask', status: RUN_STATUS.review })], currentRunId: 'ask' }, '/tasks/ask')
    const rows = document.querySelector('[data-bucket="Needs you"] [id$="-rows"]')!.className
    // A pulsing dot fades to half strength; over the dark amber fill the blue then reads amber.
    expect(rows).toContain('[:root:not(.light)_&_[data-slot=task-row][data-active]_[data-slot=status-dot][data-tone=info]]:animate-none')
    const dot = dotOf('ask') as HTMLElement
    expect(dot.getAttribute('data-tone')).toBe('info')
    expect(dot.className).toContain('bg-info')
  })

  it('keeps a running dot pulsing on the open dark Needs you row (hearsay-tools/squawk#5109)', () => {
    renderList({ runs: [run({ id: 'ask', status: RUN_STATUS.review })], currentRunId: 'ask' }, '/tasks/ask')
    const rows = document.querySelector('[data-bucket="Needs you"] [id$="-rows"]')!.className
    // The still rule names the blue tone only: a running (violet) dot keeps the transitioning pulse.
    expect(rows).not.toMatch(/\[data-slot=status-dot\]\]:animate-none/)
    expect(rows).toMatch(/\[data-slot=status-dot\]\[data-tone=info\]\]:animate-none/)
  })

  it('marks an unread row with a named dot after its title, never a left bar or a second status dot', () => {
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
      expect(row(id)!.querySelectorAll('[data-slot="status-dot"]')).toHaveLength(1)
    }
  })

  it('shows the workers glyph for a parent waiting on its workers, with a counted label', () => {
    renderList({ runs: [parked('p'), run({ id: 'r', status: RUN_STATUS.running })] })
    const dot = dotOf('p') as HTMLElement
    expect(dot.getAttribute('data-shape')).toBe('workers')
    expect(dot.getAttribute('data-tone')).toBe('running')
    expect(dot.getAttribute('aria-label')).toBe('Waiting for 2 workers')
    expect(row('p')?.querySelector('[data-slot="task-row-meta"]')?.textContent).toBe('Waiting for 2 workers · 1m')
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
    expect(row('m')?.querySelector('[data-slot="task-row-state"]')?.textContent).toMatch(/^Monitoring, next check /)
  })

  it('makes references keyboard-reachable links on the meta line', () => {
    renderList({ runs: [run({ id: 'x', title: 'Has refs', pullRequestUrl: 'https://github.com/o/r/pull/594', referencedIssueUrl: 'https://github.com/o/r/issues/451' })] })
    const links = within(row('x') as HTMLElement).getAllByRole('link').filter(a => a.getAttribute('href')?.startsWith('https://'))
    expect(links.map(a => a.textContent)).toEqual(['#594', '#451'])
    for (const link of links) {
      expect(link.getAttribute('tabindex')).not.toBe('-1')
      expect(link.closest('a[href^="/tasks/"]')).toBeNull()
    }
  })

})

describe('meta-line state words (#617, the issue\'s list exactly)', () => {
  const ref = { pullRequestUrl: 'https://github.com/o/r/pull/594' }
  const stateOf = (id: string) => row(id)?.querySelector('[data-slot="task-row-state"]')?.textContent ?? null
  const metaOf = (id: string) => row(id)?.querySelector('[data-slot="task-row-meta"]')?.textContent

  it('omits the state word where the dot already says it — needs you, done, cancelled — and keeps references and age', () => {
    renderList({ runs: [
      run({ id: 'you', status: RUN_STATUS.waiting, ...ref }),
      run({ id: 'done', status: RUN_STATUS.done, ...ref }),
      run({ id: 'gone', status: RUN_STATUS.cancelled, ...ref }),
    ] })
    for (const id of ['you', 'done', 'gone']) {
      expect(stateOf(id), id).toBeNull()
      expect(metaOf(id), id).toBe('#594 · 1m')
    }
  })

  it('says it for every state the issue lists', () => {
    const workers = { role: 'root', permissions: [], receipts: [] }
    renderList({ runs: [
      run({ id: 'mon', status: RUN_STATUS.waiting, waits: [timerWait()] } as Partial<RunRecord>),
      run({ id: 'run', status: RUN_STATUS.running }),
      run({ id: 'rev', status: RUN_STATUS.review }),
      run({ id: 'fail', status: RUN_STATUS.failed }),
      // Already due: no time left to name, so the word is `usage limit` alone.
      run({ id: 'sched', status: RUN_STATUS.waiting, autoResumeAt: ago(60_000) }),
      run({ id: 'q', status: RUN_STATUS.queued }),
      run({ id: 'wk', status: RUN_STATUS.waiting, delegation: workers, waits: [workerWait({ workerIds: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'] })] } as Partial<RunRecord>),
      run({ id: 'rep', status: RUN_STATUS.waiting, delegation: workers, waits: [workerWait({ workerIds: [], requestIds: ['00000000-0000-4000-8000-000000000009'] })] } as Partial<RunRecord>),
    ] })
    expect(stateOf('mon')).toMatch(/^Monitoring, next check /)
    expect(stateOf('run')).toBeNull()
    expect(stateOf('rev')).toBe('Needs review')
    expect(stateOf('fail')).toBe('Failed')
    expect(stateOf('sched')).toBe('Usage limit')
    expect(stateOf('q')).toBe('Queued #1')
    expect(stateOf('wk')).toBe('Waiting for 2 workers')
    expect(stateOf('rep')).toBe('Waiting for worker replies')
  })
})

describe('references on a device that cannot hover (#617 01b)', () => {
  const stubHover = (none: boolean, desktop = true) => stubMedia({ noHover: none, desktop })
  afterEach(() => vi.unstubAllGlobals())

  it('renders them as plain text, not links, so the whole row is the tap target', () => {
    stubHover(true)
    renderList({ runs: [run({ id: 't', title: 'Touch', pullRequestUrl: 'https://github.com/o/r/pull/594', referencedIssueUrl: 'https://github.com/o/r/issues/451' })] })
    const meta = row('t')?.querySelector('[data-slot="task-row-meta"]') as HTMLElement
    expect(meta.textContent).toBe('#594#451 · 1m')
    expect(meta.querySelector('a')).toBeNull()
    expect(meta.querySelector('[tabindex]')).toBeNull()
    fireEvent.click(meta.querySelector('[data-slot="pr-chip"]') as HTMLElement)
    expect(location()).toBe('/tasks/t')
  })

  it('keeps them links with a pointer', () => {
    stubHover(false)
    renderList({ runs: [run({ id: 't', pullRequestUrl: 'https://github.com/o/r/pull/594' })] })
    expect(row('t')?.querySelector('[data-slot="task-row-meta"] a[href="https://github.com/o/r/pull/594"]')).not.toBeNull()
  })

  it('renders them as plain text in the mobile shell, even with a pointer', () => {
    stubHover(false, false)
    renderList({ runs: [run({ id: 't', pullRequestUrl: 'https://github.com/o/r/pull/594' })] })
    const meta = row('t')?.querySelector('[data-slot="task-row-meta"]') as HTMLElement
    expect(meta.querySelector('a')).toBeNull()
    expect(meta.querySelector('[data-slot="pr-chip"]')?.getAttribute('data-inert')).toBe('true')
  })
})

it('says when a usage-limited run resumes, in the meta line (#617 01b)', () => {
  renderList({ runs: [run({ id: 's', status: RUN_STATUS.waiting, autoResumeAt: new Date(NOW + 12 * 60_000).toISOString() })] })
  expect(row('s')?.querySelector('[data-slot="task-row-state"]')?.textContent).toBe('Usage limit, resumes in 12m')
})

// Phase 4b (hearsay-tools/cezarion#1236): the label stays `Monitoring`; the meta line says when.
it('says when a timer park checks next, in the meta line', () => {
  const at = new Date(NOW + 5 * 60_000).toISOString()
  renderList({ runs: [run({ id: 'm', status: RUN_STATUS.waiting, waits: [{ kind: WAIT_KIND.timer, id: '00000000-0000-4000-8000-0000000000d1', source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    registeredAt: new Date(NOW).toISOString(), deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 300 }] })] })
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(at))
  const sameDay = new Date(at).toDateString() === new Date(NOW).toDateString()
  const text = sameDay ? time : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))
  expect(row('m')?.querySelector('[data-slot="task-row-state"]')?.textContent).toBe(`Monitoring, next check ${text}`)
})

// hearsay-tools/cezarion#1446: a process wait says when it gives up, in the meta line.
it('says until when a process wait waits, in the meta line', () => {
  const at = new Date(NOW + 30 * 60_000).toISOString()
  renderList({ runs: [run({ id: 'p', status: RUN_STATUS.waiting, waits: [{ kind: WAIT_KIND.process, id: '00000000-0000-4000-8000-0000000000d2', source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    registeredAt: new Date(NOW).toISOString(), deadline: at, phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 1800, pid: 4242 }] })] })
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(at))
  const sameDay = new Date(at).toDateString() === new Date(NOW).toDateString()
  const text = sameDay ? time : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))
  expect(row('p')?.querySelector('[data-slot="task-row-state"]')?.textContent).toBe(`Waiting for command, until ${text}`)
})

function stubMedia({ noHover, desktop }: { noHover: boolean; desktop: boolean }) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(hover: none)' ? noHover : query === '(min-width: 48rem)' ? desktop : false,
    media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
}

it('shows the count of every task, the filter that is on and a project-scoped All link in the header', () => {
  renderList({ runs: [run(), auto(), auto(), auto({ archived: true })], origin: 'automations' }, '/p/project/tasks/task')
  const header = document.querySelector('[data-slot="quick-list-header"]') as HTMLElement
  expect(header).not.toBeNull()
  expect(header.textContent).toBe('Tasks3AutomationsAll')
  expect(within(header).getByRole('link', { name: 'All' }).getAttribute('href')).toBe('/p/project/needs-you')
  fireEvent.click(within(header).getByRole('link', { name: 'All' }))
  expect(location()).toBe('/p/project/needs-you')
})

describe('notifying glyph and age-first overflow on the meta line (#729)', () => {
  const metaEl = (id: string) => row(id)?.querySelector('[data-slot="task-row-meta"]') as HTMLElement
  const glyph = (id: string) => metaEl(id)?.querySelector('[data-slot="task-row-notify"]') as HTMLElement | null
  afterEach(() => vi.unstubAllGlobals())

  it('shows the send glyph on the meta line for notify: true — and only then', () => {
    renderList({ runs: [
      run({ id: 'on', status: RUN_STATUS.running, notify: true, pullRequestUrl: 'https://github.com/o/r/pull/594' }),
      run({ id: 'off', status: RUN_STATUS.running, notify: false }),
      run({ id: 'unset', status: RUN_STATUS.running }),
    ] })
    const on = glyph('on')
    expect(on).not.toBeNull()
    // No separator after it: the text is what it was without the glyph.
    expect(metaEl('on').textContent).toBe('#594 · 1m')
    expect(on?.getAttribute('role')).toBe('img')
    expect(on?.getAttribute('aria-label')).toBe('Notifying the task webhook')
    // Its ink is the meta line's own (selection-states.e2e.ts compares the resolved stroke).
    expect(on?.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(glyph('off')).toBeNull()
    expect(glyph('unset')).toBeNull()
  })

  it('shows on a row with no other meta, and on a worker row', () => {
    renderList({ runs: [
      run({ id: 'solo', status: RUN_STATUS.queued, notify: true }),
      run({ id: 'w', status: RUN_STATUS.running, notify: true, delegation: { role: 'worker', permissions: [], receipts: [] } as never }),
    ] })
    expect(glyph('solo')).not.toBeNull()
    expect(glyph('w')).not.toBeNull()
  })

  it('renders the same glyph on a device that cannot hover', () => {
    stubMedia({ noHover: true, desktop: true })
    renderList({ runs: [run({ id: 'on', status: RUN_STATUS.running, notify: true })] })
    expect(glyph('on')).not.toBeNull()
    expect(metaEl('on').textContent).toBe('1m')
  })

  it('hides the send glyph when webhooks is false and keeps row meta intact', () => {
    renderList({
      webhooks: false,
      runs: [
        run({ id: 'on', status: RUN_STATUS.running, notify: true }),
        run({ id: 'solo', status: RUN_STATUS.queued, notify: true }),
      ],
    })
    expect(glyph('on')).toBeNull()
    expect(glyph('solo')).toBeNull()
    expect(metaEl('on').textContent).toBe('1m')
    expect(metaEl('solo').textContent).toBe('Queued #1')
  })

  it('gates the send glyph in TaskQuickListContainer on capabilities.webhooks, keeping it visible while health loads', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const mountContainer = (health?: unknown) => {
      const client = createQueryClient()
      if (health !== undefined) client.setQueryData(queryKeys.health, health)
      client.setQueryData(queryKeys.runs.list('demo'), [run({ id: 'live', status: RUN_STATUS.running, notify: true })])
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

    const absent = mountContainer({ capabilities: {} })
    expect(glyph('live')).toBeNull()
    absent.unmount()

    const available = mountContainer({ capabilities: { webhooks: true } })
    expect(glyph('live')).not.toBeNull()
    available.unmount()
  })

  describe('width priority: the age drops first, whole', () => {
    let needsAge = 120
    let needsBare = 80
    let client = 100
    let observers: Array<() => void> = []
    beforeEach(() => {
      needsAge = 120
      needsBare = 80
      client = 100
      observers = []
      vi.stubGlobal('ResizeObserver', class { constructor(cb: () => void) { observers.push(cb) } observe() {} unobserve() {} disconnect() {} })
      vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
        if (this.dataset.slot !== 'task-row-meta') return 0
        return this.querySelector('[data-slot="task-row-age"]') ? needsAge : needsBare
      })
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.dataset.slot === 'task-row-meta' ? client : 0
      })
    })
    afterEach(() => vi.restoreAllMocks())
    const resize = () => act(() => observers.forEach((cb) => cb()))
    const age = (id: string) => metaEl(id).querySelector('[data-slot="task-row-age"]')

    it('takes the age off together with its separator, never ellipsizing it', () => {
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.running, notify: true, pullRequestUrl: 'https://github.com/o/r/pull/594' })] })
      expect(age('t')).toBeNull()
      expect(metaEl('t').textContent).toBe('#594')
      expect(glyph('t')).not.toBeNull()
    })

    it('does the same for a row that is not notifying', () => {
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.running })] })
      expect(age('t')).toBeNull()
      expect(metaEl('t').textContent).toBe('\u00a0')
    })

    it('keeps the age while the line fits, and restores it when the column grows', () => {
      client = 130
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.running })] })
      expect(age('t')?.textContent).toBe('1m')
      client = 100
      resize()
      expect(age('t')).toBeNull()
      client = 130
      resize()
      expect(age('t')?.textContent).toBe('1m')
    })

    it('does not flicker at the boundary: the decision uses the width WITH the age, not the line it just shortened', () => {
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.running })] })
      expect(age('t')).toBeNull()
      // The bare line (80) fits in 100, but the age line (120) does not — repeated observer
      // callbacks must keep the age off instead of toggling it every frame.
      for (let i = 0; i < 4; i += 1) {
        resize()
        expect(age('t')).toBeNull()
      }
      client = 120
      resize()
      expect(age('t')).not.toBeNull()
      resize()
      expect(age('t')).not.toBeNull()
    })

    it('measures the content, not the box: scrollWidth floors at the box width when the line fits', () => {
      const range = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')
      Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
        configurable: true,
        value(this: Range) {
          const el = this.commonAncestorContainer as HTMLElement
          return { width: el.querySelector('[data-slot="task-row-age"]') ? 120 : 80 }
        },
      })
      // A fitting line reports its box (130), never its content (120).
      vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.dataset.slot === 'task-row-meta' ? client : 0
      })
      try {
        client = 130
        renderList({ runs: [run({ id: 't', status: RUN_STATUS.running })] })
        expect(age('t')).not.toBeNull()
        client = 125 // still fits 120: a box-measured width (130) would drop the age here
        resize()
        expect(age('t')).not.toBeNull()
        client = 110
        resize()
        expect(age('t')).toBeNull()
      } finally {
        if (range) Object.defineProperty(Range.prototype, 'getBoundingClientRect', range)
        else delete (Range.prototype as { getBoundingClientRect?: unknown }).getBoundingClientRect
      }
    })

    it('does not loop when web fonts have already resolved', async () => {
      Object.defineProperty(document, 'fonts', { configurable: true, value: { status: 'loading', ready: Promise.resolve() } })
      try {
        renderList({ runs: [run({ id: 't', status: RUN_STATUS.running })] })
        await act(async () => { await Promise.resolve(); await Promise.resolve() })
        expect(age('t')).toBeNull()
        for (let i = 0; i < 3; i += 1) {
          await act(async () => { await Promise.resolve(); resize() })
          expect(age('t')).toBeNull()
        }
      } finally {
        Reflect.deleteProperty(document, 'fonts')
      }
    })

    it('re-measures when a reference changes width with the same identity (status hydrates, conflict weight)', () => {
      // A second observer class that remembers what it watches, so the test can resize one child.
      const watchers: Array<{ cb: (entries?: unknown[]) => void; targets: Element[] }> = []
      vi.stubGlobal('ResizeObserver', class {
        private w = { cb: undefined as unknown as (entries?: unknown[]) => void, targets: [] as Element[] }
        constructor(cb: (entries?: unknown[]) => void) { this.w.cb = cb; watchers.push(this.w); observers.push(() => cb()) }
        observe(target: Element) { this.w.targets.push(target) }
        unobserve() {}
        disconnect() {}
      })
      const resizeChip = (chip: Element, width: number) =>
        act(() => watchers.filter((w) => w.targets.includes(chip)).forEach((w) => w.cb([{ target: chip, contentRect: { width } }])))
      client = 130
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.running, pullRequestUrl: 'https://github.com/o/r/pull/594' })] })
      expect(age('t')).not.toBeNull()
      const chip = metaEl('t').querySelector('[data-slot="pr-chip"]') as Element
      expect(watchers.some((w) => w.targets.includes(chip))).toBe(true)
      resizeChip(chip, 40) // baseline report on observe: not a change
      expect(age('t')).not.toBeNull()
      // The status glyph lands: the chip is wider, the line now needs 150 in a 130 box.
      needsAge = 150
      resizeChip(chip, 62)
      expect(age('t')).toBeNull()
      // Repeated reports at the same width are not changes: no loop, no flicker.
      for (let i = 0; i < 3; i += 1) {
        resizeChip(chip, 62)
        expect(age('t')).toBeNull()
      }
      // The status settles back narrower: the line fits again and the age returns.
      needsAge = 120
      resizeChip(chip, 40)
      expect(age('t')).not.toBeNull()
    })

    it('takes a zero-size report for an inline child (the state word) as no change: no re-measure loop', async () => {
      const watchers: Array<{ cb: (entries?: unknown[]) => void; targets: Element[] }> = []
      vi.stubGlobal('ResizeObserver', class {
        private w = { cb: undefined as unknown as (entries?: unknown[]) => void, targets: [] as Element[] }
        constructor(cb: (entries?: unknown[]) => void) { this.w.cb = cb; watchers.push(this.w); observers.push(() => cb()) }
        observe(target: Element) { this.w.targets.push(target) }
        unobserve() {}
        disconnect() {}
      })
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        return { width: this.dataset.slot === 'task-row-state' ? 36 : 0 } as DOMRect
      })
      renderList({ runs: [run({ id: 't', status: RUN_STATUS.failed })] })
      expect(age('t')).toBeNull()
      const state = metaEl('t').querySelector('[data-slot="task-row-state"]') as Element
      expect(watchers.some((w) => w.targets.includes(state))).toBe(true)
      let restored = 0
      const mutations = new MutationObserver((records) => records.forEach((r) => r.addedNodes.forEach((n) => {
        if (n instanceof Element && n.matches('[data-slot="task-row-age"]')) restored += 1
      })))
      mutations.observe(metaEl('t'), { childList: true })
      // What a browser delivers first for an inline element: no box of its own.
      act(() => watchers.filter((w) => w.targets.includes(state)).forEach((w) => w.cb([{ target: state, borderBoxSize: [{ inlineSize: 0 }], contentRect: { width: 0 } }])))
      await act(async () => { await Promise.resolve() })
      mutations.disconnect()
      expect(restored).toBe(0)
      expect(age('t')).toBeNull()
    })

    it('follows a chip the real registry replaces while it hydrates (idle anchor → hover card), not the detached first one', async () => {
      // Live watchers only: a disconnected observer, or one on a detached node, reports nothing.
      const watchers: Array<{ cb: (entries?: unknown[]) => void; targets: Set<Element>; live: boolean }> = []
      vi.stubGlobal('ResizeObserver', class {
        private w = { cb: undefined as unknown as (entries?: unknown[]) => void, targets: new Set<Element>(), live: true }
        constructor(cb: (entries?: unknown[]) => void) { this.w.cb = cb; watchers.push(this.w); observers.push(() => cb()) }
        observe(target: Element) { this.w.targets.add(target) }
        unobserve(target: Element) { this.w.targets.delete(target) }
        disconnect() { this.w.live = false }
      })
      const report = (el: Element, width: number) => act(() => watchers
        .filter((w) => w.live && w.targets.has(el) && el.isConnected)
        .forEach((w) => w.cb([{ target: el, contentRect: { width } }])))
      const requests: Array<() => void> = []
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
        requests.push(() => resolve(new Response(JSON.stringify({ available: true, recheckAfterMs: null, prs: { 594: 'merged' }, issues: {} }), { status: 200, headers: { 'content-type': 'application/json' } })))
      })))
      client = 130
      // The idle anchor is mounted and unmounted inside render()'s own act: catch the removal.
      const removed: Element[] = []
      const mutations = new MutationObserver((records) => records.forEach((r) => r.removedNodes.forEach((n) => { if (n instanceof Element) removed.push(n) })))
      mutations.observe(document.body, { childList: true, subtree: true })
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter>
            <ReferenceStatusRegistry>
              <ReferenceStatusProvider projectId="p" repoBase="https://github.com/o/r" requests={[{ projectId: 'p', kind: 'PR', number: 594 }]}>
                <TaskQuickList runs={[run({ id: 't', status: RUN_STATUS.running, pullRequestUrl: 'https://github.com/o/r/pull/594' })]} origin="all" taskFilters={AUTO_FILTERS} now={NOW} onOriginChange={vi.fn()} />
              </ReferenceStatusProvider>
            </ReferenceStatusRegistry>
          </MemoryRouter>
        </QueryClientProvider>,
      )
      const direct = () => Array.from(metaEl('t').children).find((c) => c.matches('[data-slot="pr-chip"], [data-slot="reference-status-trigger"]') || c.querySelector('[data-slot="pr-chip"]')) as Element
      expect(age('t')).not.toBeNull()
      // The request starts: the idle anchor is swapped for the hover-card subtree (a new node).
      await waitFor(() => expect(requests.length).toBeGreaterThan(0))
      await act(async () => { await Promise.resolve() })
      expect(removed.some((n) => n.matches('[data-slot="pr-chip"]') || n.querySelector('[data-slot="pr-chip"]'))).toBe(true)
      mutations.disconnect()
      const replacement = direct()
      report(replacement, 40) // baseline
      expect(age('t')).not.toBeNull()
      // The answer lands and the status glyph widens the REPLACEMENT: the line now needs 150.
      needsAge = 150
      await act(async () => { requests.forEach((answer) => answer()); await new Promise((r) => setTimeout(r, 0)) })
      report(direct(), 62)
      await waitFor(() => expect(age('t')).toBeNull())
    })

    it('catches a status that hydrates after the full-age measure but before the first observer report', async () => {
      const watchers: Array<{ cb: (entries?: unknown[]) => void; targets: Set<Element>; live: boolean }> = []
      vi.stubGlobal('ResizeObserver', class {
        private w = { cb: undefined as unknown as (entries?: unknown[]) => void, targets: new Set<Element>(), live: true }
        constructor(cb: (entries?: unknown[]) => void) { this.w.cb = cb; watchers.push(this.w); observers.push(() => cb()) }
        observe(target: Element) { this.w.targets.add(target) }
        unobserve(target: Element) { this.w.targets.delete(target) }
        disconnect() { this.w.live = false }
      })
      // The chip's border box as the browser would report it right now (jsdom has no layout).
      let chipWidth = 40
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const inMeta = this.parentElement?.dataset.slot === 'task-row-meta' && this.dataset.slot !== 'task-row-age'
        return { width: inMeta ? chipWidth : 0 } as DOMRect
      })
      const requests: Array<() => void> = []
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
        requests.push(() => resolve(new Response(JSON.stringify({ available: true, recheckAfterMs: null, prs: { 594: 'merged' }, issues: {} }), { status: 200, headers: { 'content-type': 'application/json' } })))
      })))
      client = 130
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter>
            <ReferenceStatusRegistry>
              <ReferenceStatusProvider projectId="p" repoBase="https://github.com/o/r" requests={[{ projectId: 'p', kind: 'PR', number: 594 }]}>
                <TaskQuickList runs={[run({ id: 't', status: RUN_STATUS.running, pullRequestUrl: 'https://github.com/o/r/pull/594' })]} origin="all" taskFilters={AUTO_FILTERS} now={NOW} onOriginChange={vi.fn()} />
              </ReferenceStatusProvider>
            </ReferenceStatusRegistry>
          </MemoryRouter>
        </QueryClientProvider>,
      )
      await waitFor(() => expect(requests.length).toBeGreaterThan(0))
      await act(async () => { await Promise.resolve() })
      expect(age('t')).not.toBeNull()
      // The answer lands and the glyph widens the chip BEFORE any observer has reported on it.
      chipWidth = 62
      needsAge = 150
      await act(async () => { requests.forEach((answer) => answer()); await new Promise((r) => setTimeout(r, 0)) })
      // Only now does the observer deliver its FIRST report for the chip — it is a change from the
      // width seen at bind time, not a baseline.
      const chip = Array.from(metaEl('t').children).find((c) => c.matches('[data-slot="pr-chip"]') || c.querySelector('[data-slot="pr-chip"]')) as Element
      act(() => watchers.filter((w) => w.live && w.targets.has(chip)).forEach((w) => w.cb([{ target: chip, contentRect: { width: 62 } }])))
      await waitFor(() => expect(age('t')).toBeNull())
    })

  })
})

describe('sidebar archive (#780)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const archiveButtons = () => Array.from(document.querySelectorAll<HTMLElement>('[data-action="archive-run"]'))
  const groupButton = (scope: string) => document.querySelector<HTMLElement>(`[data-action="archive-group"][data-scope="${scope}"]`)

  it('puts the archive button on finished rows only, Finished and Pinned alike', () => {
    renderList({
      runs: [
        run({ id: 'fin', title: 'Done one', status: RUN_STATUS.done }),
        run({ id: 'pinned-fin', title: 'Pinned done', status: RUN_STATUS.failed, pinned: true }),
        run({ id: 'live', status: RUN_STATUS.running }),
        run({ id: 'ask', status: RUN_STATUS.waiting }),
        run({ id: 'sched', status: RUN_STATUS.waiting, autoResumeAt: new Date(NOW + 600_000).toISOString() }),
        run({ id: 'pinned-live', status: RUN_STATUS.running, pinned: true }),
      ],
      onTogglePin: vi.fn(),
      onArchiveRun: vi.fn(),
    })
    expect(archiveButtons().map((b) => b.closest('[data-slot="task-row"]')?.getAttribute('data-run-id'))).toEqual(['pinned-fin', 'fin'])
    const button = archiveButtons()[1]!
    expect(button.getAttribute('aria-label')).toBe('Archive Done one')
    expect(within(row('fin') as HTMLElement).getByRole('button', { name: 'Pin task' })).toBeTruthy()
  })

  it('archives on click with no dialog and without opening the row', () => {
    const onArchiveRun = vi.fn()
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun })
    fireEvent.click(archiveButtons()[0]!)
    expect(onArchiveRun).toHaveBeenCalledOnce()
    expect(onArchiveRun.mock.calls[0]![0]).toMatchObject({ id: 'fin' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(location()).toBe('/')
  })

  it('renders nothing where the swipe replaces the button', () => {
    stubMedia({ noHover: true, desktop: false })
    renderList({ runs: [run({ id: 'fin' })], onArchiveRun: vi.fn(), onSweep: vi.fn() })
    expect(archiveButtons()).toHaveLength(0)
  })

  it('shows "Archive all" on Finished only while it has rows, and sweeps unpinned', () => {
    const onSweep = vi.fn()
    renderList({ runs: [run({ id: 'a' }), run({ id: 'b', pinned: true })], onSweep, onTogglePin: vi.fn() })
    const finished = document.querySelector('[data-bucket="Finished"]') as HTMLElement
    const button = within(finished).getByRole('button', { name: 'Archive all' })
    expect(button).toBe(groupButton('unpinned'))
    // The heading includes both tasks; the sweep button sits beside it.
    expect(within(finished).getByRole('heading', { name: 'Finished 2' })).toBeTruthy()
    fireEvent.click(button)
    expect(onSweep).toHaveBeenCalledWith('unpinned')
    cleanup()
    renderList({ runs: [run({ id: 'live', status: RUN_STATUS.running })], onSweep })
    expect(groupButton('unpinned')).toBeNull()
  })

  it('counts the whole unpinned set for "Archive all", rows the cap hides included', () => {
    const runs = Array.from({ length: 6 }, (_, i) => run({ id: `f${i}`, createdAt: ago(60_000 + i) }))
    renderList({ runs, rowLimit: 2, onSweep: vi.fn() })
    expect(document.querySelectorAll('[data-bucket="Finished"] [data-slot="task-row"]')).toHaveLength(2)
    expect(groupButton('unpinned')).not.toBeNull()
  })

  it('offers no sweep when only pins or scheduled runs are present', () => {
    const onSweep = vi.fn()
    renderList({ runs: [run({ id: 'p1', pinned: true, status: RUN_STATUS.done }), run({ id: 'p2', pinned: true, status: RUN_STATUS.running })], onSweep, onTogglePin: vi.fn() })
    expect(document.querySelectorAll('[data-action="archive-group"]')).toHaveLength(0)
    cleanup()
    // Review Focus 3: a pinned run that is only waiting out a usage limit has nothing to sweep.
    renderList({
      runs: [
        run({ id: 'p3', pinned: true, status: RUN_STATUS.running }),
        run({ id: 'p4', pinned: true, status: RUN_STATUS.waiting, autoResumeAt: new Date(NOW + 600_000).toISOString() }),
      ],
      onSweep,
    })
    expect(document.querySelector('[data-bucket="Working"]')).not.toBeNull()
    expect(groupButton('pinned')).toBeNull()
  })

  it('disables the running sweep with aria-busy', () => {
    renderList({ runs: [run({ id: 'a' }), run({ id: 'b', pinned: true })], onSweep: vi.fn(), sweeping: 'unpinned' })
    const busy = groupButton('unpinned') as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBe('true')
    expect(groupButton('pinned')).toBeNull()
  })

  it('names the group button with its visible text first, then the project', () => {
    renderList({ runs: [run({ id: 'a' })], onSweep: vi.fn() })
    expect(groupButton('unpinned')!.getAttribute('aria-describedby')).toBe(
      document.querySelector('[data-bucket="Finished"] h2')!.id,
    )
    cleanup()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <QuickListBuckets buckets={groupRuns([run({ id: 'a' })], 'active')} sweepCounts={{ unpinned: 1, pinned: 0 }} onSweep={vi.fn()} projectName="shop" />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(groupButton('unpinned')!.getAttribute('aria-label')).toBe('Archive all, shop')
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

describe('complete compact sidebar references', () => {
  it('shows two references plus overflow without navigating or nesting a group button', async () => {
    const collection = [812, 813, 814, 815, 816].map(number => ({ number, source: 'declared' as const }))
    const task = run({ title: 'Split work', pullRequests: collection })
    const { container } = renderList({ runs: [task] }, '/', { projectId: 'test-project', repoBase: 'https://github.com/o/r' })
    const row = container.querySelector('[data-slot="task-row"]')!
    expect(row.querySelectorAll('[data-slot="pr-chip"]')).toHaveLength(2)
    expect(row.querySelector('[data-slot="pr-chip"]')?.textContent).toBe('#812')
    const trigger = within(row as HTMLElement).getByRole('button', { name: 'Show all 5 references for Split work' })
    expect(trigger.textContent).toBe('+3')
    fireEvent.click(trigger)
    await waitFor(() => expect(document.querySelector('[data-slot="reference-overflow-list"]')).not.toBeNull())
    expect(screen.getByTestId('location').textContent).toBe('/')
    expect(trigger.closest('a')).toBeNull()
  })
})
