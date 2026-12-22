import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { productCommand } from '@hearsay-tools/squawk/cockpit-kit'
import { renderWithCockpitKit } from '@hearsay-tools/squawk/cockpit-kit/test'
import { REPORTS_QUERY_MAX } from '@hearsay-tools/squawk/plugin/contract/reports-constants'
import ReportsScreen from '../src/screen/reports-screen'

const SAMPLE_CREATED_AT = '2026-11-01T12:00:00Z'
const audit = { id: 'r1', runId: 'source', title: 'Audit', name: 'audit.html', taskTitle: 'Audit task', createdAt: SAMPLE_CREATED_AT }
const summary = { ...audit, id: 'r2', runId: 'source-2', title: 'Summary', groupKey: 'summary' }
const page = (...reports: (typeof audit & { versionCount?: number })[]) => ({ reports, nextCursor: null, total: reports.length })
const fetchPage = vi.fn<(q: string) => unknown>()
function Location() {
  const l = useLocation()
  return <div data-testid="location" data-navigation-state={JSON.stringify(l.state)}>{l.pathname + l.search}</div>
}
function mount(path = '/p/shop/reports', health: 'available' | 'absent' | 'unknown' = 'available') {
  return renderWithCockpitKit(<ReportsScreen />, {
    projectId: 'shop', initialEntries: [path],
    ...(health === 'unknown' ? {} : { capabilities: health === 'available' ? { reports: true } : {} }),
    routes: ui => <><Location /><Routes>
      <Route path="/p/:projectId/reports" element={ui} />
      <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<p>Reader</p>} />
    </Routes></>,
    onPluginApi: ({ url }) => {
      const request = new URL(url, location.origin)
      if (request.pathname !== '/api/v1/p/shop/reports') throw new Error(url)
      return fetchPage(request.searchParams.get('q')!)
    },
  })
}
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-11-01T12:05:00Z'), toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
  fetchPage.mockReset().mockReturnValue(page())
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('Reports shelf', () => {
  it('explains loading, empty publication, and errors with Retry', async () => {
    fetchPage.mockRejectedValueOnce(new Error('Storage unavailable'))
    mount()
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    expect((await screen.findByRole('alert')).textContent).toContain('Storage unavailable')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('No published reports yet')
    const chip = screen.getByText(`${productCommand()} artifact publish`)
    expect(chip.tagName).toBe('CODE')
    for (const token of ['rounded', 'bg-muted', 'px-1.5', 'py-0.5', 'font-mono', 'text-xs', 'text-foreground']) {
      expect(chip.classList).toContain(token)
    }
    const startTask = screen.getByRole('link', { name: 'Start a task' })
    expect(startTask.getAttribute('href')).toBe('/p/shop/new')
    expect(startTask.getAttribute('data-variant')).toBe('outline')
    expect(fetchPage).toHaveBeenCalledTimes(2)
  })

  it('reads search from the URL, writes composed query updates, and clears a search with no match', async () => {
    mount('/p/shop/reports?q=budget')
    expect((screen.getByRole('textbox', { name: 'Search reports' }) as HTMLInputElement).value).toBe('budget')
    expect(fetchPage).toHaveBeenLastCalledWith('budget')
    expect(await screen.findByText('No matching reports')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'forecast' } })
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('q=forecast'))
    fireEvent.click(await screen.findByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/p/shop/reports'))
  })

  it('caps typed search and URL search at the shared contract maximum', async () => {
    mount('/p/shop/reports?q=' + 'a'.repeat(REPORTS_QUERY_MAX + 1))
    const input = screen.getByRole('textbox', { name: 'Search reports' }) as HTMLInputElement
    expect(input.maxLength).toBe(REPORTS_QUERY_MAX)
    expect(input.value).toBe('a'.repeat(REPORTS_QUERY_MAX))
    expect(fetchPage).toHaveBeenLastCalledWith('a'.repeat(REPORTS_QUERY_MAX))
    fireEvent.change(input, { target: { value: 'b'.repeat(REPORTS_QUERY_MAX + 1) } })
    await waitFor(() => expect(input.value).toBe('b'.repeat(REPORTS_QUERY_MAX)))
    expect(fetchPage).toHaveBeenLastCalledWith('b'.repeat(REPORTS_QUERY_MAX))
  })

  it('uses server titles and source-task links, and links each report to its tab (hearsay-tools/squawk#4744)', async () => {
    fetchPage.mockReturnValue(page({ ...audit, id: 'abc', title: 'Income', taskTitle: 'Prepare budget' }))
    mount('/p/shop/reports?q=income')
    await screen.findByRole('link', { name: 'Income' })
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
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/tasks/source/report/abc'))
    // State restore row 'the task has no report with that id': the notice names the report's title
    // (hearsay-tools/squawk#4800).
    expect(JSON.parse(screen.getByTestId('location').getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'Income' })
  })

  it('shows a version count pill on multi-version grouped reports without altering the report link accessible name', async () => {
    fetchPage.mockReturnValue(page({ ...summary, versionCount: 3 }, { ...audit, versionCount: 1 }))
    mount()
    expect((await screen.findByRole('link', { name: 'Summary' })).getAttribute('href')).toBe('/p/shop/tasks/source-2/report/r2')
    const pills = document.querySelectorAll('[data-slot="report-version-count"]')
    expect(pills).toHaveLength(1)
    expect(pills[0]!.textContent).toBe('3 versions')
  })

  it('uses the Split template and updates density after publication', async () => {
    const { queryClient } = mount()
    await screen.findByText('No published reports yet')
    const shell = () => document.querySelector('[data-slot="page-shell"]')!
    expect(shell().getAttribute('data-template')).toBe('Split')
    expect(shell().getAttribute('data-density')).toBe('empty')
    fetchPage.mockReturnValue(page(audit))
    await act(() => queryClient.refetchQueries({ type: 'active', fetchStatus: 'idle', stale: true }))
    await screen.findByRole('link', { name: 'Audit' })
    expect(shell().getAttribute('data-density')).toBe('sparse')
    expect(document.querySelector('[data-slot="page-shell-sparse-footer"]')?.textContent).toContain('1 published report')
  })

  it('names the side-by-side preview in the sparse footer only when the pane fits', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 372, height: 600, top: 0, left: 0, bottom: 600, right: 372, x: 0, y: 0, toJSON: () => ({}),
    })
    try {
      fetchPage.mockReturnValue(page(audit))
      mount()
      await screen.findByRole('link', { name: 'Audit' })
      const footer = () => document.querySelector('[data-slot="page-shell-sparse-footer"]')?.textContent ?? ''
      expect(footer()).toContain('Select a report to open full screen.')
      expect(footer()).not.toContain('preview')
    } finally {
      rectSpy.mockRestore()
    }
  })

  it('opens the report tab from the preview pane (hearsay-tools/squawk#4744)', async () => {
    fetchPage.mockReturnValue(page(audit, summary))
    mount()
    await screen.findByRole('link', { name: 'Audit' })
    fireEvent.click(screen.getByRole('button', { name: 'Preview Summary' }))
    const openReader = document.querySelector<HTMLAnchorElement>('[data-slot="reports-preview-open"]')!
    expect(openReader.getAttribute('href')).toBe('/p/shop/tasks/source-2/report/r2')
    fireEvent.click(openReader)
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('/tasks/source-2/report/r2'))
    expect(JSON.parse(screen.getByTestId('location').getAttribute('data-navigation-state')!)).toEqual({ reportTitle: 'Summary' })
  })

  it('omits the split preview pane when available content width cannot fit both panes', async () => {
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
      fetchPage.mockReturnValue(page(audit))
      mount()
      await screen.findByRole('link', { name: 'Audit' })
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

  it('waits on loading state without requesting reports while health is unknown', () => {
    mount('/p/shop/reports', 'unknown')
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    expect(screen.queryByText('Page not found')).toBeNull()
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it('renders cockpit Not Found without requesting reports when the reports feature is absent', () => {
    mount('/p/shop/reports', 'absent')
    expect(screen.getByText('Page not found')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to tasks' })).toBeTruthy()
    expect(fetchPage).not.toHaveBeenCalled()
  })

  it('shows a recoverable error without requesting reports when the initial health request fails', async () => {
    let attempts = 0
    vi.stubGlobal('fetch', vi.fn(() => {
      attempts += 1
      if (attempts === 1) return Promise.reject(new Error('Server unreachable'))
      return Promise.resolve(new Response(JSON.stringify({
        version: '0.0.0', repoRoot: '/repo', repo: null, checks: [], defaultRunner: 'claude', forge: null, projects: [], bootProject: 'shop', capabilities: { reports: true },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    }))
    mount('/p/shop/reports', 'unknown')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/cannot reach/i))
    expect(fetchPage).not.toHaveBeenCalled()

    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText('No published reports yet')).toBeTruthy())
    expect(attempts).toBe(2)
    expect(fetchPage).toHaveBeenCalled()
  })

  it('keeps preview selection on a group across republishes and new rows', async () => {
    fetchPage.mockReturnValue(page(audit, summary))
    const { queryClient } = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Preview Summary' }))
    fetchPage.mockReturnValue(page({ ...audit, id: 'new', title: 'New' }, audit, { ...summary, id: 'v2', versionCount: 2 }))
    await act(() => queryClient.refetchQueries({ type: 'active', fetchStatus: 'idle', stale: true }))
    await screen.findByRole('link', { name: 'New' })
    expect(screen.getByRole('link', { name: 'Open reader' }).getAttribute('href')).toBe('/p/shop/tasks/source-2/report/v2')
  })

  it('hides Load more reports while showing previous search placeholder data', async () => {
    fetchPage.mockReturnValueOnce({ ...page(audit), nextCursor: 'next' }).mockReturnValue(new Promise(() => {}))
    mount()
    await screen.findByRole('button', { name: 'Load more reports' })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new' } })
    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith('new'))
    expect(screen.getByRole('link', { name: 'Audit' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Load more reports' })).toBeNull()
  })

  it.each(['', 'quarterly'])('shows loading instead of stale empty copy during a search for "%s"', async q => {
    fetchPage.mockReturnValueOnce(page()).mockReturnValue(new Promise(() => {}))
    mount(`/p/shop/reports?q=previous`)
    await screen.findByText('No matching reports')
    fireEvent.change(screen.getByRole('textbox'), { target: { value: q } })
    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(q))
    expect(screen.getByRole('status').textContent).toBe('Loading reports…')
    expect(screen.queryByText('No matching reports')).toBeNull()
    expect(screen.queryByText('No published reports yet')).toBeNull()
  })
})
