import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { REPORT_SANDBOX } from '@/lib/html-report'
import { TaskReportRoute, TaskReportTabRoute } from './report-reader'

const ID = '4c15e25b-a08c-438d-a32b-fd1a8c6c90e2'
const artifact = { id: ID, runId: 'r1', name: 'report.html', size: 40, sourcePath: '/tmp/report.html', createdAt: '2026-11-01T09:00:00.000Z', sha256: 'a'.repeat(64) }
const result = {
  type: 'file', source: 'artifact', path: 'report.html', size: 40, binary: false, tooLarge: false,
  content: '<h1>Shared reader</h1><script src="https://cdn.test/unsafe.js"></script>',
  artifact,
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function Where() {
  const location = useLocation()
  return <output data-testid="where">{location.pathname + location.search + location.hash}</output>
}

/** The reader of a worktree file at `/report?path=…`, a report's tab at `/report/:reportId`, and an
 *  old publication link at `/report?artifact=…`. Every read answers `data`. */
function mount(entry: string, data: unknown = result, status = 200) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })))
  render(<QueryClientProvider client={createQueryClient()}>
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/p/:projectId/tasks/:id/report" element={<TaskReportRoute />} />
        <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<TaskReportTabRoute />} />
        <Route path="*" element={null} />
      </Routes>
      <Where />
    </MemoryRouter>
  </QueryClientProvider>)
}

const frame = () => document.querySelector<HTMLIFrameElement>('[data-slot="html-report-frame"]')
const where = () => screen.getByTestId('where').textContent

describe('the report reader and the report tab (hearsay-tools/squawk#4744)', () => {
  it('a report tab reads the report the route names, from the task that published it', async () => {
    mount(`/p/a/tasks/r1/report/${ID}`)
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(String(vi.mocked(fetch).mock.calls[0]![0])).toBe(`/api/v1/runs/r1/artifacts/${ID}`)
    expect(document.querySelector('[data-route="task-report"]')?.getAttribute('data-variant')).toBe('tab')
  })

  it('sends a non-HTML publication in a report tab to Files', async () => {
    mount(`/p/a/tasks/worker/report/${ID}`, { ...result, path: 'notes.md', artifact: { ...artifact, name: 'notes.md', runId: 'worker' } })
    expect((await screen.findByRole('heading', { name: 'Not an HTML report' })).textContent).toBe('Not an HTML report')
    expect(frame()).toBeNull()
    expect(screen.getByRole('link', { name: 'Open in Files' }).getAttribute('href')).toBe(`/p/a/tasks/worker/files?artifact=${ID}`)
  })

  it('a report tab has no Back control, takes no focus on entry and ignores Escape: the tab row leads away', async () => {
    mount(`/p/a/tasks/r1/report/${ID}`)
    const source = await screen.findByRole('button', { name: 'Source' })
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Conversation' })).toBeNull()
    expect(document.activeElement).toBe(document.body)
    fireEvent.keyDown(source, { key: 'Escape' })
    expect(frame()).not.toBeNull()
    expect(where()).toBe(`/p/a/tasks/r1/report/${ID}`)
  })

  it('uses the same content, sandbox, sanitizing and source view in the reader of a worktree file and a report tab', async () => {
    mount('/p/a/tasks/r1/report?path=report.html')
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy()
    const srcdoc = frame()!.getAttribute('srcdoc')
    expect(frame()!.getAttribute('sandbox')).toBe(REPORT_SANDBOX)
    expect(srcdoc).toContain('Shared reader')
    expect(srcdoc).not.toContain('cdn.test')
    const heading = screen.getByRole('heading', { level: 1 }).textContent
    cleanup()
    mount(`/p/a/tasks/r1/report/${ID}`)
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(frame()!.getAttribute('srcdoc')).toBe(srcdoc)
    expect(frame()!.getAttribute('sandbox')).toBe(REPORT_SANDBOX)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(heading)
    fireEvent.click(screen.getByRole('button', { name: 'Source' }))
    expect(document.querySelector('[data-slot="file-preview-code"]')?.textContent).toContain(result.content)
    expect(frame()).toBeNull()
  })

  it.each([1440, 1024, 390])('at %i px a report tab shows no back control and keeps Download: a phone reads a report through the tab only', async (width) => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query.includes('max-width') ? width <= 767 : width >= 1280,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })))
    mount(`/p/a/tasks/r1/report/${ID}`)
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe(`/api/v1/runs/r1/artifacts/${ID}/download`)
    expect(screen.queryByRole('button', { name: /Back|Conversation/ })).toBeNull()
  })

  it('keeps Download on a phone for a report too large to preview: Download is the only way to read it', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query.includes('max-width'),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })))
    mount(`/p/a/tasks/r1/report/${ID}`, { ...result, content: undefined, size: 600_000, tooLarge: true, artifact: { ...artifact, size: 600_000 } })
    expect(await screen.findByRole('heading', { name: 'Too large to preview' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe(`/api/v1/runs/r1/artifacts/${ID}/download`)
  })
})

describe('an old publication link, /tasks/:id/report?artifact= (hearsay-tools/squawk#4744)', () => {
  it('opens a report (an .html artifact, as the Reports index lists it) in its tab and replaces the entry, with its fragment', async () => {
    mount(`/p/a/tasks/r1/report?artifact=${ID}#section-2`, { artifact })
    await waitFor(() => expect(where()).toBe(`/p/a/tasks/r1/report/${ID}#section-2`))
  })

  it('sends any other published file to Files with the same query', async () => {
    mount(`/p/a/tasks/r1/report?artifact=${ID}`, { artifact: { ...artifact, name: 'notes.md' } })
    await waitFor(() => expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${ID}`))
  })

  it('opens the tab when the metadata read fails, so the tab shows the error', async () => {
    mount(`/p/a/tasks/r1/report?artifact=${ID}`, { error: 'Report missing or deleted' }, 404)
    await waitFor(() => expect(where()).toBe(`/p/a/tasks/r1/report/${ID}`))
  })

  it('keeps an invalid link in the reader', async () => {
    mount(`/p/a/tasks/r1/report?artifact=${ID}&path=x.html`)
    expect(await screen.findByRole('heading', { name: 'Invalid report link' })).toBeTruthy()
  })
})
