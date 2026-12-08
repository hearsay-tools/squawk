import { productCommand } from '@/lib/product-name'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REPORTS_QUERY_MAX } from '@open-mercato/cezar-api-client/contract/reports'
import { createQueryClient } from '@/api/query-client'
import { seedHealthCapabilities } from '@/test/capabilities.testkit'
import { ReportsRoute } from './reports'

const mocks = vi.hoisted(() => ({ useReports: vi.fn() }))
vi.mock('@/api/reports', () => ({ useReports: mocks.useReports }))
const SAMPLE_CREATED_AT = '2026-11-01T12:00:00Z'
const refetch = vi.fn()
const result = (overrides = {}) => ({ isPending: false, isError: false, data: { pages: [{ reports: [], total: 0, nextCursor: null }] }, refetch, ...overrides })
function Location() { const l = useLocation(); return <div data-testid="location" data-navigation-state={JSON.stringify(l.state)}>{l.pathname + l.search}</div> }
function mount(path = '/p/shop/reports', health: 'available' | 'absent' | 'unknown' = 'available') {
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
  const client = createQueryClient()
  if (health === 'available') seedHealthCapabilities(client)
  else if (health === 'absent') seedHealthCapabilities(client, {})
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return render(
    <MemoryRouter initialEntries={[path]}><Location /><Routes><Route path="/p/:projectId/reports" element={<ReportsRoute />} /><Route path="/p/:projectId/tasks/:id/report" element={<Location />} /><Route path="/p/:projectId/tasks/:id" element={<p>Source conversation</p>} /></Routes></MemoryRouter>,
    { wrapper },
  )
}
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('Reports shelf', () => {
  it('explains loading, empty publication, and errors with Retry', () => {
    mocks.useReports.mockReturnValue(result({ isPending: true }))
    const view = mount()
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    mocks.useReports.mockReturnValue(result()); view.rerender(<MemoryRouter><ReportsRoute /></MemoryRouter>)
    expect(screen.getByText('No published reports yet')).toBeTruthy()
    expect(screen.getByText(`${productCommand()} artifact publish`)).toBeTruthy()
    mocks.useReports.mockReturnValue(result({ isError: true, error: new Error('Storage unavailable') }))
    view.rerender(<MemoryRouter><ReportsRoute /></MemoryRouter>)
    expect(screen.getByRole('alert').textContent).toContain('Storage unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('reads search from the URL, writes composed query updates, and clears a search with no match', async () => {
    mocks.useReports.mockReturnValue(result())
    mount('/p/shop/reports?q=budget')
    expect((screen.getByRole('textbox', { name: 'Search reports' }) as HTMLInputElement).value).toBe('budget')
    expect(mocks.useReports).toHaveBeenLastCalledWith('budget')
    expect(screen.getByText('No matching reports')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'forecast' } })
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('q=forecast'))
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/p/shop/reports'))
  })

  it('caps typed search and URL search at the shared contract maximum', async () => {
    mocks.useReports.mockReturnValue(result())
    mount('/p/shop/reports?q=' + 'a'.repeat(REPORTS_QUERY_MAX + 1))
    const input = screen.getByRole('textbox', { name: 'Search reports' }) as HTMLInputElement
    expect(input.maxLength).toBe(REPORTS_QUERY_MAX)
    expect(input.value).toBe('a'.repeat(REPORTS_QUERY_MAX))
    expect(mocks.useReports).toHaveBeenLastCalledWith('a'.repeat(REPORTS_QUERY_MAX))
    fireEvent.change(input, { target: { value: 'b'.repeat(REPORTS_QUERY_MAX + 1) } })
    await waitFor(() => expect(input.value).toBe('b'.repeat(REPORTS_QUERY_MAX)))
    expect(mocks.useReports).toHaveBeenLastCalledWith('b'.repeat(REPORTS_QUERY_MAX))
  })

  it('uses server titles and source-task links, and links each report to its tab (hearsay-tools/squawk#4744)', async () => {
    mocks.useReports.mockReturnValue(result({ data: { pages: [{ reports: [{ id: 'abc', runId: 'source', title: 'Income', name: 'budget.html', taskTitle: 'Prepare budget', createdAt: SAMPLE_CREATED_AT }] }] } }))
    mount('/p/shop/reports?q=income')
    expect(screen.getByRole('link', { name: 'Prepare budget' }).getAttribute('href')).toBe('/p/shop/tasks/source')
    const report = screen.getByRole('link', { name: 'Income' })
    expect(report.getAttribute('href')).toBe('/p/shop/tasks/source/report/abc')
    const time = document.querySelector('[data-slot="report-row"] time')
    expect(time?.textContent).toMatch(/^Published (?:just now|(?:\d+[smd]|\d+h(?: \d+m)?) ago)$/)
    expect(time?.getAttribute('data-slot')).toBe('relative-time')
    expect(time?.getAttribute('title')).toBeTruthy()
    expect(time?.getAttribute('title')).not.toBe(SAMPLE_CREATED_AT)
    // The time has its own line, so the source task's line holds only its link (hearsay-tools/squawk#4837).
    const task = screen.getByRole('link', { name: 'Prepare budget' })
    expect(task.parentElement!.children).toHaveLength(1)
    expect(task.parentElement!.contains(time)).toBe(false)
    expect(time!.parentElement).toBe(task.parentElement!.parentElement)
    fireEvent.click(report)
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toContain('/tasks/source/report/abc'))
    // State restore row 'the task has no report with that id': the notice names the report's title
    // (hearsay-tools/squawk#4800).
    expect(JSON.parse(screen.getAllByTestId('location')[0]!.getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'Income' })
  })

  it('shows a version count pill on multi-version grouped reports without altering the report link accessible name', () => {
    mocks.useReports.mockReturnValue(result({
      data: {
        pages: [{
          reports: [
            { id: 'v2', runId: 'source', title: 'Auto-merge plan', name: 'plan.html', taskTitle: 'Plan task', createdAt: SAMPLE_CREATED_AT, groupKey: 'path:/tmp/plan.html', versionCount: 3, versionIds: ['v0', 'v1', 'v2'] },
            { id: 's1', runId: 'source', title: 'Single report', name: 'single.html', taskTitle: 'Plan task', createdAt: SAMPLE_CREATED_AT, groupKey: 'path:/tmp/single.html', versionCount: 1, versionIds: ['s1'] },
          ],
        }],
      },
    }))
    mount('/p/shop/reports')
    expect(screen.getByRole('link', { name: 'Auto-merge plan' }).getAttribute('href')).toBe('/p/shop/tasks/source/report/v2')
    const pills = document.querySelectorAll('[data-slot="report-version-count"]')
    expect(pills).toHaveLength(1)
    expect(pills[0]!.textContent).toBe('3 versions')
  })

  it('declares SplitPage template and sparse/empty/full density on the reports route', () => {
    mocks.useReports.mockReturnValue(result())
    const view = mount('/p/shop/reports')
    const shell = document.querySelector('[data-slot="page-shell"]')!
    expect(shell.getAttribute('data-template')).toBe('Split')
    expect(shell.getAttribute('data-density')).toBe('empty')

    mocks.useReports.mockReturnValue(result({
      data: {
        pages: [{
          reports: [{ id: 'r1', runId: 'source', title: 'Audit', name: 'audit.html', taskTitle: 'Audit task', createdAt: SAMPLE_CREATED_AT }],
          total: 1,
          nextCursor: null,
        }],
      },
    }))
    view.rerender(<MemoryRouter initialEntries={['/p/shop/reports']}><ReportsRoute /></MemoryRouter>)
    const updated = document.querySelector('[data-slot="page-shell"]')!
    expect(updated.getAttribute('data-density')).toBe('sparse')
    expect(document.querySelector('[data-slot="page-shell-sparse-footer"]')?.textContent).toContain('1 published report')
  })

  it('names the side-by-side preview in the sparse footer only when the pane fits', () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 372, height: 600, top: 0, left: 0, bottom: 600, right: 372, x: 0, y: 0, toJSON: () => ({}),
    })
    try {
      mocks.useReports.mockReturnValue(result({
        data: {
          pages: [{
            reports: [{ id: 'r1', runId: 'source', title: 'Audit', name: 'audit.html', taskTitle: 'Audit task', createdAt: SAMPLE_CREATED_AT }],
            total: 1,
            nextCursor: null,
          }],
        },
      }))
      mount('/p/shop/reports')
      const footer = () => document.querySelector('[data-slot="page-shell-sparse-footer"]')?.textContent ?? ''
      expect(footer()).toContain('Select a report to open full screen.')
      expect(footer()).not.toContain('preview')
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('opens the report tab from the preview pane (hearsay-tools/squawk#4744)', async () => {
    mocks.useReports.mockReturnValue(result({
      data: {
        pages: [{
          reports: [
            { id: 'r1', runId: 'source', title: 'Audit', name: 'audit.html', taskTitle: 'Audit task', createdAt: SAMPLE_CREATED_AT },
            { id: 'r2', runId: 'source-2', title: 'Summary', name: 'summary.html', taskTitle: 'Summary task', createdAt: SAMPLE_CREATED_AT },
          ],
          total: 2,
          nextCursor: null,
        }],
      },
    }))
    mount('/p/shop/reports')
    fireEvent.click(screen.getByRole('button', { name: 'Preview Summary' }))
    const openReader = document.querySelector<HTMLAnchorElement>('[data-slot="reports-preview-open"]')!
    expect(openReader.getAttribute('href')).toBe('/p/shop/tasks/source-2/report/r2')
    fireEvent.click(openReader)
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toContain('/tasks/source-2/report/r2'))
    expect(JSON.parse(screen.getAllByTestId('location')[0]!.getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'Summary' })
  })

  it('omits the split preview pane when available content width cannot fit both panes', () => {
    let observerCallback: ResizeObserverCallback | null = null
    class StubResizeObserver {
      constructor(cb: ResizeObserverCallback) { observerCallback = cb }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', StubResizeObserver)
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 372, height: 600, top: 0, left: 0, bottom: 600, right: 372, x: 0, y: 0, toJSON: () => ({}),
    })
    try {
      mocks.useReports.mockReturnValue(result({
        data: {
          pages: [{
            reports: [{ id: 'r1', runId: 'source', title: 'Audit', name: 'audit.html', taskTitle: 'Audit task', createdAt: SAMPLE_CREATED_AT }],
            total: 1,
            nextCursor: null,
          }],
        },
      }))
      mount('/p/shop/reports')
      expect(document.querySelector('[data-slot="reports-preview-pane"]')).toBeNull()
      expect(document.querySelector('[data-slot="report-preview-select"]')).toBeNull()
      expect(document.querySelector('[data-slot="report-open-cue"]')).not.toBeNull()

      act(() => {
        observerCallback?.(
          [{ contentRect: { width: 720 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        )
      })
      expect(document.querySelector('[data-slot="reports-preview-pane"]')).not.toBeNull()
      expect(document.querySelector('[data-slot="reports-preview-open"]')).not.toBeNull()
      expect(document.querySelector('[data-slot="report-open-cue"]')).toBeNull()
      // The task title truncates; the publish time never shrinks (hearsay-tools/squawk#5159).
      const meta = document.querySelector<HTMLElement>('[data-slot="report-preview-meta"]')!
      for (const token of ['flex', 'min-w-0', 'items-center']) expect(meta.classList).toContain(token)
      expect(meta.classList).not.toContain('truncate')
      const [title, , time] = [...meta.children] as HTMLElement[]
      expect(title!.textContent).toBe('Audit task')
      expect(title!.classList).toContain('truncate')
      expect(time!.tagName).toBe('TIME')
      expect(time!.textContent).toMatch(/ ago$|just now$/)
      expect(time!.classList).toContain('shrink-0')
    } finally {
      rectSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('waits on loading state without calling useReports while health is unknown', () => {
    mount('/p/shop/reports', 'unknown')
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    expect(screen.queryByText('Page not found')).toBeNull()
    expect(mocks.useReports).not.toHaveBeenCalled()
  })

  it('renders cockpit Not Found without calling useReports when the reports feature is absent', () => {
    mount('/p/shop/reports', 'absent')
    expect(screen.getByText('Page not found')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to tasks' })).toBeTruthy()
    expect(mocks.useReports).not.toHaveBeenCalled()
  })

  it('shows a recoverable error without calling useReports when the initial health request fails', async () => {
    mocks.useReports.mockReturnValue(result())
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(() => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('Server unreachable'))
      return Promise.resolve(new Response(JSON.stringify({ capabilities: { reports: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    render(
      <MemoryRouter initialEntries={['/p/shop/reports']}><Routes><Route path="/p/:projectId/reports" element={<ReportsRoute />} /></Routes></MemoryRouter>,
      { wrapper },
    )
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/cannot reach/i))
    expect(mocks.useReports).not.toHaveBeenCalled()

    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText('No published reports yet')).toBeTruthy())
    expect(attempts).toBe(2)
    expect(mocks.useReports).toHaveBeenCalled()
  })

  it('keeps preview selection on the chosen group across republishes and new rows', () => {
    const rowA = { id: 'a1', runId: 's1', groupKey: 'path:/a.html', title: 'Alpha', name: 'a.html', taskTitle: 'T1', createdAt: SAMPLE_CREATED_AT, versionCount: 1, versionIds: ['a1'] }
    const rowB = { id: 'b1', runId: 's2', groupKey: 'path:/b.html', title: 'Beta', name: 'b.html', taskTitle: 'T2', createdAt: SAMPLE_CREATED_AT, versionCount: 1, versionIds: ['b1'] }
    mocks.useReports.mockReturnValue(result({ data: { pages: [{ reports: [rowA, rowB], total: 2, nextCursor: null }] } }))
    const view = mount('/p/shop/reports')
    fireEvent.click(screen.getByRole('button', { name: 'Preview Beta' }))
    mocks.useReports.mockReturnValue(result({ data: { pages: [{ reports: [{ ...rowA, id: 'a2', versionCount: 2, versionIds: ['a1', 'a2'] }, { ...rowB, id: 'b2', versionCount: 2, versionIds: ['b1', 'b2'] }], total: 2, nextCursor: null }] } }))
    view.rerender(<MemoryRouter initialEntries={['/p/shop/reports']}><Location /><Routes><Route path="/p/:projectId/reports" element={<ReportsRoute />} /></Routes></MemoryRouter>)
    expect(document.querySelector<HTMLAnchorElement>('[data-slot="reports-preview-open"]')?.getAttribute('href')).toBe('/p/shop/tasks/s2/report/b2')
  })

  it('hides Load more reports while showing previous search placeholder data', () => {
    const rowA = { id: 'a1', runId: 's1', groupKey: 'path:/a.html', title: 'Alpha', name: 'a.html', taskTitle: 'T1', createdAt: SAMPLE_CREATED_AT, versionCount: 1, versionIds: ['a1'] }
    mocks.useReports.mockReturnValue(result({
      hasNextPage: true,
      isPlaceholderData: true,
      data: { pages: [{ reports: [rowA], total: 2, nextCursor: 'next' }] },
    }))
    mount('/p/shop/reports?q=alpha')
    expect(screen.getByRole('link', { name: 'Alpha' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Load more reports' })).toBeNull()
  })

  it('waits until placeholder data settles before restoring saved scroll and row focus on Back', async () => {
    const rowA = { id: 'a1', runId: 's1', groupKey: 'path:/a.html', title: 'Alpha', name: 'a.html', taskTitle: 'T1', createdAt: SAMPLE_CREATED_AT, versionCount: 1, versionIds: ['a1'] }
    const rowB = { id: 'b1', runId: 's2', groupKey: 'path:/b.html', title: 'Beta', name: 'b.html', taskTitle: 'T2', createdAt: SAMPLE_CREATED_AT, versionCount: 1, versionIds: ['b1'] }
    mocks.useReports.mockReturnValue(result({ data: { pages: [{ reports: [rowA], total: 1, nextCursor: null }] } }))
    const { useNavigate } = await import('react-router')
    function BackButton() { const navigate = useNavigate(); return <button onClick={() => navigate(-1)}>Back</button> }
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
    const client = createQueryClient()
    seedHealthCapabilities(client)
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const renderTree = () => (
      <MemoryRouter initialEntries={['/p/shop/reports?q=placeholder-restore']}>
        <Routes>
          <Route path="/p/:projectId/reports" element={<ReportsRoute />} />
          <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<BackButton />} />
        </Routes>
      </MemoryRouter>
    )
    const view = render(renderTree(), { wrapper })
    const list = document.querySelector<HTMLDivElement>('[data-slot="reports-list"]')!
    list.scrollTop = 320
    fireEvent.click(screen.getByRole('link', { name: 'Alpha' }))
    const back = await screen.findByRole('button', { name: 'Back' })
    mocks.useReports.mockReturnValue(result({
      isPlaceholderData: true,
      data: { pages: [{ reports: [rowB], total: 1, nextCursor: null }] },
    }))
    fireEvent.click(back)
    await screen.findByRole('link', { name: 'Beta' })
    expect(document.querySelector<HTMLDivElement>('[data-slot="reports-list"]')!.scrollTop).toBe(0)

    mocks.useReports.mockReturnValue(result({
      isPlaceholderData: false,
      data: { pages: [{ reports: [rowA], total: 1, nextCursor: null }] },
    }))
    view.rerender(renderTree())
    expect(document.querySelector<HTMLDivElement>('[data-slot="reports-list"]')!.scrollTop).toBe(320)
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Alpha' }))
  })

  it.each([
    ['/p/shop/reports', 'No published reports yet'],
    ['/p/shop/reports?q=quarterly', 'No matching reports'],
  ])('shows Loading reports instead of stale empty copy for %s while empty placeholder data is active', (path, staleCopy) => {
    mocks.useReports.mockReturnValue(result({
      isPlaceholderData: true,
      data: { pages: [{ reports: [], total: 0, nextCursor: null }] },
    }))
    mount(path)
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    expect(screen.queryByText(staleCopy)).toBeNull()
  })
})
