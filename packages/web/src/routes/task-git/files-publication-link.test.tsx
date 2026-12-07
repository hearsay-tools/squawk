// real-clock: the artifact dates are fixtures; no assertion reads a date or a relative time.
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { clearFilesViewMemory } from './files-view-memory'
import { TaskReportRoute } from './report-reader'
import { resetSelectedFiles } from './selected-file'
import { TaskFilesRoute } from './task-files'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  clearFilesViewMemory()
  resetSelectedFiles()
})

const RUN = { id: 'r1', title: 't', workflow: 'quick-task', task: 't', status: RUN_STATUS.review, createdAt: '2026-11-01T09:00:00.000Z', tokensUsed: 0, archived: false, worktreePath: '/tmp/wt/r1', steps: [] } as unknown as ApiRun
const REPORT = '4c15e25b-a08c-438d-a32b-fd1a8c6c90e2'
const NOTES = '9d2a7c3e-1b4f-4e8a-9c6d-2f0e1a3b5c7d'
const artifact = (id: string, name: string) => ({ id, runId: 'r1', name, size: 40, sourcePath: `/tmp/${name}`, createdAt: '2026-11-01T09:00:00.000Z', sha256: 'a'.repeat(64) })
const ARTIFACTS: Record<string, ReturnType<typeof artifact>> = { [REPORT]: artifact(REPORT, 'report.html'), [NOTES]: artifact(NOTES, 'notes.md') }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Serves the run, its empty worktree, its two publications and their reads. `failed` names the
 *  artifact whose reads answer 500. */
function stubFetch({ failed, metadataAfter }: { failed?: string; metadataAfter?: Promise<unknown> } = {}): string[] {
  const sent: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    sent.push(path)
    if (metadataAfter && path.endsWith('/metadata')) await metadataAfter
    if (path === '/api/v1/runs/r1') return json(RUN)
    if (path === '/api/v1/runs/r1/files?path=') return json({ type: 'dir', path: '', entries: [] })
    if (path === '/api/v1/runs/r1/artifacts') return json({ artifacts: Object.values(ARTIFACTS) })
    const read = /^\/api\/v1\/runs\/r1\/artifacts\/([^/]+)(\/metadata)?$/.exec(path)
    const found = read ? ARTIFACTS[read[1]!] : undefined
    if (read && read[1] === failed) return json({ error: 'The store is busy.' }, 500)
    if (found && read?.[2]) return json({ artifact: found })
    if (found) return json({ type: 'file', source: 'artifact', path: found.name, size: 40, binary: false, tooLarge: false, content: `content of ${found.name}`, artifact: found })
    return json({ error: `unstubbed: ${path}` }, 404)
  }))
  return sent
}

function Where() {
  const location = useLocation()
  const type = useNavigationType()
  return <output data-testid="where" data-type={type}>{location.pathname + location.search + location.hash}</output>
}

function HistoryBack() {
  const navigate = useNavigate()
  return <button type="button" onClick={() => void navigate(-1)}>History Back</button>
}

/** Files at its route and, as the side pane renders it with Files the saved side tab, at the bare
 *  task URL; the reader route; and the report tab. The first entry is the task's Session. */
function mount(entry: string): QueryClient {
  const client = createQueryClient()
  render(<QueryClientProvider client={client}>
    <MemoryRouter initialEntries={['/p/a/tasks/r1/changes', entry]} initialIndex={1}>
      <Routes>
        <Route path="/p/:projectId/tasks/:id" element={<TaskFilesRoute />} />
        <Route path="/p/:projectId/tasks/:id/files" element={<TaskFilesRoute />} />
        <Route path="/p/:projectId/tasks/:id/report" element={<TaskReportRoute />} />
        <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<p>report tab</p>} />
        <Route path="*" element={<p>elsewhere</p>} />
      </Routes>
      <Where />
      <HistoryBack />
    </MemoryRouter>
  </QueryClientProvider>)
  return client
}

const where = () => screen.getByTestId('where').textContent
const preview = () => document.querySelector('[data-slot="file-preview"]')?.textContent ?? ''
/** Every read has answered: a redirect that was going to happen has happened. */
const settled = (client: QueryClient) => waitFor(() => expect(client.isFetching()).toBe(0))

describe('a publication link into Files, /tasks/:id/files?artifact= (hearsay-tools/squawk#4801)', () => {
  it('opens a report (an .html artifact, as the Reports index lists it) in its tab, keeps the fragment and replaces the entry', async () => {
    stubFetch()
    mount(`/p/a/tasks/r1/files?artifact=${REPORT}#section-2`)
    await screen.findByText('report tab')
    expect(where()).toBe(`/p/a/tasks/r1/report/${REPORT}#section-2`)
    expect(screen.getByTestId('where').dataset.type).toBe('REPLACE')
    // The Files entry is gone: Back leaves for the entry before it.
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(where()).toBe('/p/a/tasks/r1/changes'))
  })

  it('never mounts the report in Files\' preview: the preview waits for the metadata read, which answers last', async () => {
    let answer!: () => void
    const sent = stubFetch({ metadataAfter: new Promise<void>(resolve => { answer = resolve }) })
    const frames: boolean[] = []
    const observer = new MutationObserver(() => frames.push(document.querySelector('[data-slot="html-report-frame"]') !== null))
    observer.observe(document.body, { childList: true, subtree: true })
    const client = mount(`/p/a/tasks/r1/files?artifact=${REPORT}`)
    // Every read but the metadata has answered, the report's content included.
    await waitFor(() => expect({ content: sent.includes(`/api/v1/runs/r1/artifacts/${REPORT}`), fetching: client.isFetching() }).toEqual({ content: true, fetching: 1 }))
    expect(document.querySelector('[data-slot="html-report-frame"]')).toBeNull()
    answer()
    await screen.findByText('report tab')
    observer.disconnect()
    expect(frames.some(Boolean)).toBe(false)
  })

  it('keeps any other published file in Files', async () => {
    const sent = stubFetch()
    const client = mount(`/p/a/tasks/r1/files?artifact=${NOTES}`)
    await waitFor(() => expect(preview()).toContain('content of notes.md'))
    await settled(client)
    expect(sent).toContain(`/api/v1/runs/r1/artifacts/${NOTES}/metadata`)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${NOTES}`)
  })

  it('stays in Files when the metadata read fails: Files shows the artifact\'s own read and its Retry', async () => {
    const sent = stubFetch({ failed: REPORT })
    const client = mount(`/p/a/tasks/r1/files?artifact=${REPORT}`)
    expect(await screen.findByRole('heading', { name: 'Could not load this file' })).toBeTruthy()
    await settled(client)
    expect(sent).toContain(`/api/v1/runs/r1/artifacts/${REPORT}/metadata`)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${REPORT}`)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('sends a non-report from /report?artifact= to Files, which keeps it: one metadata read, no loop', async () => {
    const sent = stubFetch()
    const client = mount(`/p/a/tasks/r1/report?artifact=${NOTES}`)
    await waitFor(() => expect(preview()).toContain('content of notes.md'))
    await settled(client)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${NOTES}`)
    expect(sent.filter(path => path.endsWith('/metadata'))).toEqual([`/api/v1/runs/r1/artifacts/${NOTES}/metadata`])
    // Each move replaced the entry: Back leaves both routes.
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(where()).toBe('/p/a/tasks/r1/changes'))
  })

  it('a report row in Files\' published list opens the report\'s tab (intentional change): the click is the same link', async () => {
    stubFetch()
    mount('/p/a/tasks/r1/files')
    const row = await screen.findByRole('button', { name: 'report.html' })
    fireEvent.click(row)
    await screen.findByText('report tab')
    expect(where()).toBe(`/p/a/tasks/r1/report/${REPORT}`)
    // The pushed selection was replaced: Back returns to Files as it was before the click.
    fireEvent.click(screen.getByRole('button', { name: 'History Back' }))
    await waitFor(() => expect(where()).toBe('/p/a/tasks/r1/files'))
  })

  it('a non-report row in Files\' published list still previews in Files', async () => {
    stubFetch()
    const client = mount('/p/a/tasks/r1/files')
    fireEvent.click(await screen.findByRole('button', { name: 'notes.md' }))
    await waitFor(() => expect(preview()).toContain('content of notes.md'))
    await settled(client)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${NOTES}`)
  })

  it('at the bare task URL, where the side pane shows Files as the saved side tab, a report goes to its tab too', async () => {
    stubFetch()
    mount(`/p/a/tasks/r1?artifact=${REPORT}`)
    await screen.findByText('report tab')
    expect(where()).toBe(`/p/a/tasks/r1/report/${REPORT}`)
  })

  it('keeps an invalid link in Files: a path and an artifact together redirect nowhere', async () => {
    const sent = stubFetch()
    const client = mount(`/p/a/tasks/r1/files?artifact=${REPORT}&path=a.html`)
    expect(await screen.findByRole('alert')).toBeTruthy()
    await settled(client)
    expect(sent.some(path => path.endsWith('/metadata'))).toBe(false)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${REPORT}&path=a.html`)
  })

  it('groups republished HTML and non-HTML artifacts into one row per group with expandable version history and preview switcher', async () => {
    const REPORT_V1 = '11111111-1111-4111-8111-111111111111'
    const NOTES_V1 = '22222222-2222-4222-8222-222222222222'
    const reportV1 = { ...artifact(REPORT_V1, 'report.html'), createdAt: '2026-11-01T08:00:00.000Z' }
    const reportV2 = { ...artifact(REPORT, 'report.html'), createdAt: '2026-11-01T09:00:00.000Z' }
    const notesV1 = { ...artifact(NOTES_V1, 'notes.md'), createdAt: '2026-11-01T08:00:00.000Z' }
    const notesV2 = { ...artifact(NOTES, 'notes.md'), createdAt: '2026-11-01T09:00:00.000Z' }
    const byId: Record<string, typeof reportV1> = { [REPORT_V1]: reportV1, [REPORT]: reportV2, [NOTES_V1]: notesV1, [NOTES]: notesV2 }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path === '/api/v1/runs/r1') return json(RUN)
      if (path === '/api/v1/runs/r1/files?path=') return json({ type: 'dir', path: '', entries: [] })
      if (path === '/api/v1/runs/r1/artifacts') return json({ artifacts: [reportV1, notesV1, reportV2, notesV2] })
      const read = /^\/api\/v1\/runs\/r1\/artifacts\/([^/]+)(\/metadata)?$/.exec(path)
      const found = read ? byId[read[1]!] : undefined
      if (found && read?.[2]) return json({ artifact: found })
      if (found) return json({ type: 'file', source: 'artifact', path: found.name, size: 40, binary: false, tooLarge: false, content: `snapshot ${found.id}`, artifact: found })
      return json({ error: `unstubbed: ${path}` }, 404)
    }))

    const client = mount('/p/a/tasks/r1/files')
    await waitFor(() => expect(document.querySelectorAll('[data-slot="artifact-group"]')).toHaveLength(2))
    expect(document.querySelectorAll('[data-slot="artifact-row"]')).toHaveLength(2)

    // Expand notes.md history and open v1 directly in Files.
    fireEvent.click(screen.getByRole('button', { name: 'Versions (2) of notes.md' }))
    const v1Btn = await screen.findByRole('button', { name: /^v1\b/ })
    fireEvent.click(v1Btn)
    await waitFor(() => expect(preview()).toContain(`snapshot ${NOTES_V1}`))
    await waitFor(() => expect(document.querySelector('[data-slot="artifact-version-switcher"]')?.textContent).toBe('v1 of 2'))
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="artifact-version-latest"]')!)
    await waitFor(() => expect(preview()).toContain(`snapshot ${NOTES}`))
    await settled(client)
    expect(where()).toBe(`/p/a/tasks/r1/files?artifact=${NOTES}`)
  })
})
