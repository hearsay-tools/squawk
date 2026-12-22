// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import type { ApiRun } from '@open-mercato/cezar-api-client'
import type { ReportChanges, StoredTaskReport } from '@open-mercato/cezar-api-client/contract/task-report'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'

import { TaskReport } from './task-report'

const ID = '10000000-0000-4000-8000-000000000001'
const ARTIFACT = '11111111-1111-4111-8111-111111111111'
const REPORT: StoredTaskReport = { headline: 'Half done', updatedAt: '2026-12-22T10:00:00.000Z', fingerprint: { pullRequests: [], workers: [] } }
const run = (report?: Partial<StoredTaskReport>, extra: Partial<ApiRun> = {}): ApiRun => ({
  id: ID, title: 'A task', task: 'Do it', workflow: 'quick-task', status: RUN_STATUS.running, createdAt: REPORT.updatedAt, tokensUsed: 0, archived: false, steps: [],
  ...(report ? { report: { ...REPORT, ...report } } : {}), ...extra,
})

let api: InstalledApiRoutes
const answerChanges = (answer: ReportChanges | number) => api.prepend({
  path: `/api/v1/p/sample/runs/${ID}/report-changes`,
  respond: () => typeof answer === 'number' ? jsonResponse({ error: 'no' }, answer) : jsonResponse(answer),
})
beforeEach(() => {
  api = installApiRoutes([])
  answerChanges({ changes: [] })
})
afterEach(() => {
  cleanup()
  api.restore()
})

const tree = (record: ApiRun, client = createQueryClient()) => (
  <QueryClientProvider client={client}>
    <ProjectScopeProvider projectId="sample">
      <MemoryRouter initialEntries={[`/p/sample/tasks/${ID}/overview`]}>
        <Routes><Route path="/p/:projectId/tasks/:id/overview" element={<TaskReport run={record} />} /></Routes>
      </MemoryRouter>
    </ProjectScopeProvider>
  </QueryClientProvider>
)
const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const items = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem').map(item => item.textContent)
const changesRead = () => api.requests.filter(({ url }) => url.endsWith('/report-changes'))

describe('TaskReport', () => {
  it('says so in one line when there is no report, and asks for no changes', () => {
    const { container } = render(tree(run()))
    expect(container.textContent).toBe('No report yet')
    expect(changesRead()).toEqual([])
  })

  it('draws a headline alone, with no empty section', () => {
    render(tree(run({})))
    expect(screen.getByRole('heading', { level: 2, name: 'Half done' })).toBeTruthy()
    expect(slot('task-report')!.querySelector('time')?.getAttribute('datetime')).toBe(REPORT.updatedAt)
    expect(screen.queryAllByRole('heading', { level: 3 })).toEqual([])
  })

  it('draws every section of a full report in order', () => {
    render(tree(run({
      state: 'All formats parse.', next: ['Answer the review'], done: ['Parser for `csv`', 'Tests'],
      decisions: [{ what: 'Stream the file', why: 'It does not fit in memory' }], risks: ['The date format is a guess'],
      evidence: [{ label: 'Benchmark', href: 'docs/bench.md' }],
    })))
    expect(screen.getAllByRole('heading').map(heading => heading.textContent)).toEqual(['Half done', 'Next', 'Done', 'Decisions', 'Risks', 'Evidence'])
    expect(screen.getByText('All formats parse.')).toBeTruthy()
    expect(items('Done')).toEqual(['Parser for csv', 'Tests'])
    expect(slot('task-report')!.querySelector('code')?.textContent).toBe('csv')
    expect(items('Decisions')).toEqual(['·Stream the fileIt does not fit in memory'])
  })

  it('keeps the paragraphs of the state apart', () => {
    render(tree(run({ state: 'All formats parse.\n\nThe **review** has not started.' })))
    const [first, second] = [screen.getByText('All formats parse.'), screen.getByText('review')]
    expect(first.closest('div')!.parentElement!.contains(second)).toBe(false)
  })

  it('adds the final note of a finished task only', () => {
    const doneAccepted = { session: 's', at: REPORT.updatedAt, seq: 1, openWaits: [], settledWaits: [], summary: 'Shipped it.' }
    const view = render(tree(run({}, { status: RUN_STATUS.done, doneAccepted })))
    expect(screen.getByRole('heading', { level: 3, name: 'Final note' })).toBeTruthy()
    expect(screen.getByText('Shipped it.')).toBeTruthy()
    view.unmount()
    render(tree(run({}, { doneAccepted })))
    expect(screen.queryByText('Shipped it.')).toBeNull()
  })

  it('shows a new report without a reload, and asks what changed since that one', async () => {
    const client = createQueryClient()
    const view = render(tree(run(), client))
    expect(slot('task-report-empty')).not.toBeNull()
    view.rerender(tree(run({}), client))
    expect(slot('task-report-empty')).toBeNull()
    await waitFor(() => expect(changesRead()).toHaveLength(1))
    view.rerender(tree(run({ headline: 'All done', updatedAt: '2026-12-22T11:00:00.000Z' }), client))
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('All done')
    await waitFor(() => expect(changesRead()).toHaveLength(2))
  })
})

describe('TaskReport — what changed since', () => {
  it('names one change in a line, and nothing when nothing changed', async () => {
    const view = render(tree(run({})))
    await waitFor(() => expect(changesRead()).toHaveLength(1))
    expect(slot('task-report-changes')).toBeNull()
    view.unmount()
    answerChanges({ changes: ['Pull request #42 went from open to merged'] })
    render(tree(run({})))
    expect((await screen.findByText(/^Changed since:/)).textContent).toBe('Changed since: Pull request #42 went from open to merged')
    expect(slot('task-report-changes-unread')).toBeNull()
  })

  it('folds a long list after five changes', async () => {
    answerChanges({ changes: Array.from({ length: 7 }, (_, index) => `Worker @1.${index} was started`) })
    render(tree(run({})))
    const more = await screen.findByRole('button', { name: 'Show all 7' })
    const shown = () => slot('task-report-changes')!.querySelectorAll('li').length
    expect(shown()).toBe(5)
    fireEvent.click(more)
    expect(shown()).toBe(7)
    expect(screen.getByRole('button', { name: 'Show fewer' }).getAttribute('aria-expanded')).toBe('true')
  })

  it('names the changes it has when a source could not be read', async () => {
    answerChanges({ changes: ['The branch was deleted'], partial: true })
    render(tree(run({})))
    expect(await screen.findByText('Some changes since the report could not be read.')).toBeTruthy()
    expect(slot('task-report-changes')!.textContent).toContain('The branch was deleted')
  })

  it('reads again when Overview reopens, and keeps the known changes with a note when that read fails', async () => {
    const client = createQueryClient()
    answerChanges({ changes: ['The branch was deleted'] })
    const view = render(tree(run({}), client))
    await screen.findByText('Changed since: The branch was deleted')
    view.unmount()
    answerChanges(500)
    render(tree(run({}), client))
    expect(await screen.findByText('Some changes since the report could not be read.')).toBeTruthy()
    expect(slot('task-report-changes')!.textContent).toContain('The branch was deleted')
  })

  it.each([404, 409, 500])('keeps the report when the read answers %s', async (status) => {
    answerChanges(status)
    render(tree(run({ state: 'All formats parse.' })))
    expect(await screen.findByText('What changed since the report is unavailable.')).toBeTruthy()
    expect(screen.getByRole('heading', { level: 2, name: 'Half done' })).toBeTruthy()
    expect(screen.getByText('All formats parse.')).toBeTruthy()
  })
})

describe('TaskReport — untrusted text', () => {
  const hostile = [
    'a <img src=x onerror=steal(1)> b', '<script>steal(1)</script>', '![pixel](https://evil.test/p.png)', '[run](javascript:steal(1))',
    '[data](data:text/html,x)', '[proto](//evil.test/x)', '[page](/settings)', '[up](../../etc/passwd)',
  ]

  it('renders no HTML, no image and no link that a report may not hold', () => {
    render(tree(run({
      headline: '<b>Bold</b> [x](https://evil.test)', state: hostile.join('\n\n'), done: hostile,
      decisions: hostile.map(line => ({ what: line, why: line })),
      evidence: [{ label: 'Script', href: 'javascript:steal(1)' }, { label: 'Settings', href: '/settings' }, { label: 'Up', href: '../x' }],
    })))
    const report = slot('task-report')!
    expect(report.querySelector('img, script, iframe, b')).toBeNull()
    expect([...report.querySelectorAll('a')].map(link => link.getAttribute('href'))).toEqual([])
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('<b>Bold</b> [x](https://evil.test)')
    expect(items('Done').slice(0, 4)).toEqual(['a <img src=x onerror=steal(1)> b', '<script>steal(1)</script>', 'pixel', 'run'])
    expect(items('Evidence')).toEqual(['Script', 'Settings', 'Up'])
  })

  it('draws no block Markdown, so a line stays a line', () => {
    render(tree(run({ done: ['# Title', '- item', '| a | b |'], state: '> quote' })))
    expect(slot('task-report')!.querySelector('h1, table, blockquote, li li')).toBeNull()
  })

  it('links the web, a project file and a published artifact, in the text and in Evidence', () => {
    const artifact = `/p/sample/tasks/${ID}/files?artifact=${ARTIFACT}`
    render(tree(run({
      done: ['See [site](https://example.test/a), [doc](docs/a.md)'],
      evidence: [{ label: 'Web', href: 'https://example.test/b' }, { label: 'File', href: 'docs/b.md' }, { label: 'Page', href: artifact }, { label: 'Own tab', href: `/tasks/${ID}/report/${ARTIFACT}` }],
    })))
    const href = (name: string) => screen.getByRole('link', { name: new RegExp(`^${name}`) }).getAttribute('href')
    expect(href('site')).toBe('https://example.test/a')
    expect(href('doc')).toBe(`/p/sample/tasks/${ID}/files?path=${encodeURIComponent('docs/a.md')}`)
    expect(href('Web')).toBe('https://example.test/b')
    expect(href('File')).toBe(`/p/sample/tasks/${ID}/files?path=${encodeURIComponent('docs/b.md')}`)
    expect(href('Page')).toBe(`/p/sample/tasks/${ID}/report?artifact=${ARTIFACT}`)
    expect(href('Own tab')).toBe(`/p/sample/tasks/${ID}/report/${ARTIFACT}`)
  })
})
