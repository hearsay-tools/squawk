import { AUTOMATIONS_FILTER, NOW, ago, run, renderOverview, tableRow } from './tasks-overview.testkit'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import type { RunRecord } from '@open-mercato/cezar-api-client'
import { TasksOverview } from '@/routes/tasks-overview-harness.testkit'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'

afterEach(cleanup)

describe('archived pages past the window', () => {
  const archivedRuns = (count: number) => Array.from({ length: count }, (_, i) =>
    run({ id: `win-${i}`, archived: true, createdAt: ago(1_000_000 + i * 1000) }))
  const archivedTab = () => document.querySelector('[data-slot="overview-tab"][data-view="archived"]') as HTMLElement

  // Two renders of a full 200-row window: slow on a loaded suite, not a wait on anything.
  it('says 200+ while the window is full and the total is unknown, then the total', { timeout: 30_000 }, () => {
    const { rerender } = renderOverview({ view: 'archived', runs: archivedRuns(200) })
    expect(archivedTab().textContent).toBe('Archived · 200+')
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <TasksOverview runs={archivedRuns(200)} view="archived" taskFilters={[AUTOMATIONS_FILTER]} now={NOW} archivedTotal={250}
            onViewChange={vi.fn()} onArchiveFinished={vi.fn()} onRename={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(archivedTab().textContent).toBe('Archived · 250')
  })

  it('keeps an origin count open-ended while the plain archive has older pages, whatever a search says (hearsay-tools/cezarion#1616)', { timeout: 30_000 }, () => {
    const window = archivedRuns(200).map((entry, i) => (i === 0 ? { ...entry, automationId: 'nightly', cockpitFilters: ['automations'] } : entry))
    const searched = { runs: [], query: 'needle', hasMore: false, loading: false, onLoadMore: vi.fn() }
    const { rerender } = renderOverview({ view: 'archived', runs: window, origin: 'automations', onOriginChange: vi.fn(), archivedPages: { ...searched, plainHasMore: true } })
    expect(archivedTab().textContent).toBe('Archived · 1+')
    rerender(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <TasksOverview runs={window} view="archived" taskFilters={[AUTOMATIONS_FILTER]} now={NOW} origin="automations" onOriginChange={vi.fn()}
            archivedPages={{ ...searched, plainHasMore: false }}
            onViewChange={vi.fn()} onArchiveFinished={vi.fn()} onRename={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(archivedTab().textContent).toBe('Archived · 1')
  })

  it('counts exactly below the window and offers no older page', () => {
    renderOverview({ view: 'archived', runs: archivedRuns(3) })
    expect(archivedTab().textContent).toBe('Archived · 3')
    expect(screen.queryByRole('button', { name: 'Show older archived' })).toBeNull()
  })

  it('shows older pages under the window, once each, and asks for the next one', () => {
    const onLoadMore = vi.fn()
    const window = archivedRuns(2)
    renderOverview({
      view: 'archived',
      runs: window,
      archivedPages: {
        runs: [{ ...window[1]! }, run({ id: 'older', archived: true, createdAt: ago(9_000_000) })],
        query: '',
        hasMore: true,
        loading: false,
        onLoadMore,
      },
    })
    expect(tableRow('older')).not.toBeNull()
    expect(document.querySelectorAll(`[data-slot="task-table-row"][data-run-id="${window[1]!.id}"]`)).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Show older archived' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it('says when an older page failed, and retries it', () => {
    const onLoadMore = vi.fn()
    renderOverview({
      view: 'archived',
      runs: archivedRuns(2),
      archivedPages: { runs: [], query: '', hasMore: true, loading: false, onLoadMore, failed: true },
    })
    expect(screen.getByRole('alert').textContent).toContain('Could not load older archived tasks.')
    expect(screen.queryByRole('button', { name: 'Show older archived' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onLoadMore).toHaveBeenCalledTimes(1)
  })

  it('keeps a window row the server matched by reference number, as it keeps an older one', () => {
    const recent = run({ id: 'recent-864', title: 'Bound the lists', archived: true, issueNumber: 864 })
    const older = run({ id: 'older-864', title: 'Older work', archived: true, issueNumber: 864, createdAt: ago(9_000_000) })
    renderOverview({
      view: 'archived',
      runs: [recent, run({ id: 'unrelated', archived: true })],
      onArchivedSearch: vi.fn(),
      archivedPages: { runs: [recent, older], query: '#864', hasMore: false, loading: false, onLoadMore: vi.fn() },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: '#864' } })
    expect(tableRow('recent-864')).not.toBeNull()
    expect(tableRow('older-864')).not.toBeNull()
    expect(tableRow('unrelated')).toBeNull()
  })

  it('does not let stale unfiltered pages widen a search', () => {
    renderOverview({
      view: 'archived',
      runs: [run({ id: 'unrelated', archived: true })],
      onArchivedSearch: vi.fn(),
      archivedPages: { runs: [run({ id: 'unrelated', archived: true })], query: '', hasMore: false, loading: false, onLoadMore: vi.fn() },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'needle' } })
    expect(tableRow('unrelated')).toBeNull()
  })

  it('drops a paged row the live list has since unarchived', () => {
    const live = run({ id: 'came-back', archived: false })
    renderOverview({
      view: 'archived',
      runs: [live],
      archivedPages: { runs: [{ ...live, archived: true }], query: '', hasMore: false, loading: false, onLoadMore: vi.fn() },
    })
    expect(tableRow('came-back')).toBeNull()
  })

  it('passes the search to the server and shows its hits even when the local filter would not', () => {
    const onArchivedSearch = vi.fn()
    renderOverview({
      view: 'archived',
      runs: archivedRuns(2),
      onArchivedSearch,
      archivedPages: {
        runs: [run({ id: 'by-issue', title: 'Bound the lists', archived: true, issueNumber: 864, createdAt: ago(9_000_000) })],
        query: '#864',
        hasMore: false,
        loading: false,
        onLoadMore: vi.fn(),
      },
    })
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: '#864' } })
    expect(onArchivedSearch).toHaveBeenLastCalledWith('#864')
    expect(tableRow('by-issue')).not.toBeNull()
  })
})

describe('TasksOverview — status groups and origin (hearsay-tools/cezarion#1616)', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.unstubAllGlobals())

  const automated = (over: Partial<RunRecord> = {}) =>
    ({ ...run(over), automationId: 'nightly', cockpitFilters: ['automations'] })
  const heading = (label: string) => document.querySelector(`[data-slot="task-status-group"][data-bucket="${label}"]`) as HTMLElement
  const rowIds = () => [...document.querySelectorAll('[data-slot="task-summary-row"]')].map((row) => row.querySelector('a')?.getAttribute('href'))

  it('filters by recorded origin with counts, and scopes the bulk actions to it', () => {
    const onArchiveFinished = vi.fn()
    const onOriginChange = vi.fn()
    const runs = [
      run({ id: 'direct', autonomous: true }),
      automated({ id: 'auto-done' }),
      automated({ id: 'auto-failed', status: RUN_STATUS.failed }),
      automated({ id: 'auto-running', status: RUN_STATUS.running }),
    ]
    const { rerender } = renderOverview({ runs, onArchiveFinished, origin: 'automations', onOriginChange }, false)
    const chips = within(document.querySelector('[data-slot="origin-filter"]') as HTMLElement)
    expect(chips.getByRole('button', { name: 'All 3' }).getAttribute('aria-pressed')).toBe('false')
    expect(chips.getByRole('button', { name: 'Direct 1' })).toBeTruthy()
    expect(chips.getByRole('button', { name: 'Automations 2' }).getAttribute('aria-pressed')).toBe('true')
    expect(rowIds()).toEqual(['/tasks/auto-done', '/tasks/auto-failed'])
    // The sweep names the origin and how many it will archive.
    fireEvent.click(screen.getByRole('button', { name: 'Archive finished 2' }))
    expect(onArchiveFinished).toHaveBeenCalledWith('automations')
    fireEvent.click(chips.getByRole('button', { name: 'Direct 1' }))
    expect(onOriginChange).toHaveBeenCalledWith('direct')
    void rerender
  })

  it('hides the origin filter strip and lists every task when no plugin filters are registered (hearsay-tools/squawk#5459)', () => {
    const runs = [run({ id: 'direct' }), automated({ id: 'auto-done' })]
    renderOverview({ runs, taskFilters: [], origin: 'automations', onOriginChange: vi.fn() }, false)
    expect(document.querySelector('[data-slot="origin-filter"]')).toBeNull()
    expect(rowIds().sort()).toEqual(['/tasks/auto-done', '/tasks/direct'])
  })

  it('renders custom fixture plugin filters in (order, id) order and excludes unknown runs from Direct', () => {
    const nightly = { id: 'nightly', label: 'Nightly', emptyText: 'No nightly tasks.', order: 5 }
    const runs = [
      run({ id: 'direct' }),
      run({ id: 'night', cockpitFilters: ['nightly'] }),
      run({ id: 'unknown', cockpitFilterUnknown: true }),
    ]
    const onArchiveFinished = vi.fn()
    const { rerender } = renderOverview({ runs, taskFilters: [AUTOMATIONS_FILTER, nightly], origin: 'nightly', onArchiveFinished, onOriginChange: vi.fn() }, false)
    const chips = within(document.querySelector('[data-slot="origin-filter"]') as HTMLElement)
    expect([...document.querySelectorAll('[data-slot="origin-filter"] [data-origin]')].map((el) => el.getAttribute('data-origin')))
      .toEqual(['all', 'direct', 'nightly', 'automations'])
    expect(chips.getByRole('button', { name: 'Direct 1' })).toBeTruthy()
    expect(chips.getByRole('button', { name: 'Nightly 1' }).getAttribute('aria-pressed')).toBe('true')
    expect(rowIds()).toEqual(['/tasks/night'])
    fireEvent.click(screen.getByRole('button', { name: 'Archive finished 1' }))
    expect(onArchiveFinished).toHaveBeenCalledWith('nightly')
    void rerender
  })

  it('names the search in the plain count caption', () => {
    const caption = () => document.querySelector('[data-slot="tasks-result-count"]') as HTMLElement
    renderOverview({ runs: [run({ title: 'Needle' })] }, false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'Needle' } })
    expect(caption().textContent).toBe('1 task matching “Needle”')
  })

  it('follows a search the URL changes from outside, and keeps text being typed (hearsay-tools/cezarion#1616)', () => {
    const props = { runs: [run({ title: 'Needle' }), run({ id: 'r2', title: 'Haystack' })], onQueryChange: vi.fn() }
    const box = () => screen.getByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    const view = (query: string) => (
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <TasksOverview {...props} urlQuery={query} view="active" taskFilters={[AUTOMATIONS_FILTER]} now={NOW}
            onViewChange={vi.fn()} onArchiveFinished={vi.fn()} onRename={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    // One tree for every render, so React keeps the page mounted and only the URL's text changes.
    const { rerender } = render(view('Needle'))
    expect(box().value).toBe('Needle')
    rerender(view('Haystack'))
    expect(box().value).toBe('Haystack')
    fireEvent.change(box(), { target: { value: 'Hay ' } })
    // The page's own write lands in the URL trimmed; that must not rewrite the box.
    rerender(view('Hay'))
    expect(box().value).toBe('Hay ')
  })

  it('keeps a cleared search when the URL renders the earlier write late (hearsay-tools/cezarion#1710)', () => {
    // The page reports `Needle` as written to the URL; the clear is still in its debounce.
    const onQueryChange = vi.fn((query: string, written: (query: string) => void) => { if (query === 'Needle') written(query) })
    const props = { runs: [run({ title: 'Needle' }), run({ id: 'r2', title: 'Haystack' })], onQueryChange }
    const box = () => screen.getByRole('textbox', { name: 'Search tasks' }) as HTMLInputElement
    const view = (query: string) => (
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <TasksOverview {...props} urlQuery={query} view="active" taskFilters={[AUTOMATIONS_FILTER]} now={NOW}
            onViewChange={vi.fn()} onArchiveFinished={vi.fn()} onRename={vi.fn()} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(view(''))
    fireEvent.change(box(), { target: { value: 'Needle' } })
    fireEvent.change(box(), { target: { value: '' } })
    // The router renders the page's `q=Needle` write in a transition, after the clear.
    rerender(view('Needle'))
    expect(box().value).toBe('')
    rerender(view(''))
    expect(box().value).toBe('')
    // A change from outside still wins over the box.
    rerender(view('Haystack'))
    expect(box().value).toBe('Haystack')
  })

  it('scopes Mark all read to the origin', async () => {
    const api = installApiRoutes([{ path: /./, respond: () => jsonResponse({}) }])
    try {
      renderOverview({ runs: [run({ id: 'mine', finishedAt: ago(0) }), automated({ id: 'theirs', finishedAt: ago(0) })], origin: 'direct' }, false)
      fireEvent.click(screen.getByRole('button', { name: 'Mark all read 1' }))
      await screen.findByRole('button', { name: 'Mark all read 1', busy: false })
      expect(api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url.split('/').slice(-3).join('/'))).toEqual(['runs/mine/read'])
    } finally { api.restore() }
  })

  it('lists only the Finished group, with its name and count, and turns its dot red on a failure', () => {
    renderOverview({ runs: [run({ status: RUN_STATUS.review }), run(), run({ status: RUN_STATUS.failed }), run({ status: RUN_STATUS.running })] }, false)
    expect([...document.querySelectorAll('[data-slot="task-status-group"]')].map((group) => group.getAttribute('data-bucket')))
      .toEqual(['Finished'])
    expect(within(heading('Finished')).getByRole('button', { name: /Finished 2/ }).getAttribute('aria-expanded')).toBe('true')
    // The dot alone reports the failure; the name keeps the section's own ink.
    expect(heading('Finished').closest('[data-slot="task-status-group"]')?.getAttribute('data-tone')).toBe('danger')
    expect(within(heading('Finished')).getByRole('img', { name: 'contains failed tasks' })).toBeTruthy()
    expect(within(heading('Finished')).getByText('Finished').className).toContain('text-semantic-green')
  })

  it('shows one Archived group for history', () => {
    renderOverview({ view: 'archived', runs: [run({ archived: true, status: RUN_STATUS.failed }), run({ archived: true })] }, false)
    expect([...document.querySelectorAll('[data-slot="task-status-group"]')].map((group) => group.getAttribute('data-bucket'))).toEqual(['Archived'])
    // History reports no failure on its heading, so its dot says nothing.
    expect(heading('Archived').querySelector('[data-slot="status-dot"]')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('folds a group, keeps its heading, reveals matches during a search and restores the fold after', () => {
    renderOverview({ runs: [run({ id: 'a', title: 'Alpha report' }), run({ id: 'b', title: 'Beta report' })] }, false)
    const toggle = within(heading('Finished')).getByRole('button', { name: /Finished 2/ })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(rowIds()).toEqual([])
    expect(heading('Finished').textContent).toContain('2')

    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'Alpha' } })
    expect(rowIds()).toEqual(['/tasks/a'])
    expect(heading('Finished').getAttribute('data-folded')).toBe('true')
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: '' } })
    expect(rowIds()).toEqual([])

    cleanup()
    renderOverview({ runs: [run({ id: 'c' })] }, false)
    expect(within(heading('Finished')).getByRole('button', { name: /Finished 1/ }).getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }))
    expect(rowIds()).toEqual(['/tasks/c'])
  })

  it('keeps Finished and Archived folds apart', () => {
    renderOverview({ runs: [run()] }, false)
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
    cleanup()
    renderOverview({ view: 'archived', runs: [run({ id: 'old', archived: true })] }, false)
    expect(rowIds()).toEqual(['/tasks/old'])
  })

  it('shows projected row label pills only on rows that carry them', () => {
    const fallbackLabel = { id: 'automation', text: 'nightly', icon: 'zap', title: 'Automation: nightly', sidebarMark: true }
    renderOverview({ runs: [run({ id: 'mine' }), { ...automated({ id: 'named' }), cockpitRowLabels: [fallbackLabel] }] }, false)
    const badges = [...document.querySelectorAll('[data-slot="task-summary-row"] [data-slot="task-row-label"]')].map((line) => ({
      id: line.getAttribute('data-label-id'),
      text: line.textContent,
      title: line.getAttribute('title'),
    }))
    expect(badges).toEqual([{ id: 'automation', text: 'nightly', title: 'Automation: nightly' }])
    expect(document.querySelector('[data-slot="tasks-summary"]')?.textContent).not.toContain('Direct task')
    cleanup()
    const namedLabel = { id: 'automation', text: 'Nightly health', icon: 'zap', title: 'Automation: Nightly health', sidebarMark: true }
    renderOverview({ runs: [{ ...automated(), cockpitRowLabels: [namedLabel] }] }, false)
    expect(document.querySelector('[data-slot="task-row-label"][data-label-id="automation"]')?.textContent).toBe('Nightly health')
  })

  it('finds a task by its projected row label text', () => {
    const namedLabel = { id: 'automation', text: 'Nightly health', icon: 'zap', searchText: 'Nightly health' }
    renderOverview({ runs: [run({ id: 'mine' }), { ...automated({ id: 'auto' }), cockpitRowLabels: [namedLabel] }] }, false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search tasks' }), { target: { value: 'nightly' } })
    expect(rowIds()).toEqual(['/tasks/auto'])
  })

  it('previews the report headline in the Usage popover with Open task, from the row alone', () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response('gone', { status: 404 }))
    vi.stubGlobal('fetch', fetchSpy)
    renderOverview({ runs: [{ ...run({ id: 'p', title: 'Preview me', status: RUN_STATUS.failed, error: 'exit 1' }), reportHeadline: 'The migration runs twice' }] }, false)
    fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for Preview me' }))
    const preview = document.querySelector('[data-slot="task-preview"]') as HTMLElement
    expect(within(preview).getByText('The migration runs twice')).toBeTruthy()
    expect(within(preview).getByText('exit 1')).toBeTruthy()
    expect(within(preview).getByRole('link', { name: 'Open task: Preview me' }).getAttribute('href')).toBe('/tasks/p')
    expect(fetchSpy.mock.calls.filter(([url]) => /\/runs\/p\//.test(String(url)))).toEqual([])

    cleanup()
    renderOverview({ runs: [run({ id: 'q', title: 'No report' })] }, false)
    fireEvent.click(screen.getByRole('button', { name: 'Usage and telemetry for No report' }))
    const bare = document.querySelector('[data-slot="task-preview"]') as HTMLElement
    expect(bare.querySelector('[data-slot="task-preview-headline"]')).toBeNull()
    expect(within(bare).getByRole('link', { name: 'Open task: No report' })).toBeTruthy()
  })

  it('offers a way back when an origin leaves nothing to show', () => {
    const onOriginChange = vi.fn()
    renderOverview({ runs: [run()], origin: 'automations', onOriginChange }, false)
    fireEvent.click(screen.getByRole('button', { name: 'Show all tasks' }))
    expect(onOriginChange).toHaveBeenCalledWith('all')
  })
})
