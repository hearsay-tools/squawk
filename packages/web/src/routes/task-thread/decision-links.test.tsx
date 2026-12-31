// @vitest-environment jsdom -- TaskLink, the live Changes pane and scoped browser history
import { useRef } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { createQueryClient } from '@/api/query-client'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'
import { TaskReportRoute } from '../task-git/report-reader'
import { ChangesPane } from '../task-git/task-changes'
import { resetSelectedFiles, selectedFile } from '../task-git/selected-file'
import { LinkedFilePreview } from '../task-git/linked-file-preview'
import { CardPullRequestChip } from './action-view'
import { DecisionLinks, DecisionTaskLink, resolveEvidence } from './decision-links'
import { Markdown } from './markdown'
import { TaskFileScope } from './task-file-scope'
import { DecisionPane, useDecisionPane } from './preview/decision-pane'
import { PaneNavigation, VisitContext } from './preview/decision-history'
import { SplitWorkbenchContext } from './preview/preview-state'

const session = '/tasks/one'
const base = `/p/demo${session}`
const repo = 'https://github.com/acme/demo'
const run = makeRunRecord({ id: 'one', status: RUN_STATUS.done, worktreePath: '/work', prNumber: 87 })
const publication = `${base}/report?artifact=00000000-0000-4000-8000-000000000033`
const changes = `${base}/changes`
const path = 'folder/note.md'
const files = `${base}/files?path=folder%2Fnote.md`
const workbench = { showing: false, available: true, setOn: vi.fn(), revealChange: vi.fn(() => false) }
let api: ReturnType<typeof installApiRoutes>

function Thread({ wide, outside }: { wide: boolean; outside: boolean }) {
  const pane = useDecisionPane(session, wide, false, run, 1)
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const ref = useRef<((file: string) => boolean) | null>(null)
  const waiting = resolveEvidence(run, base, { type: 'review', path, changed: undefined, thread: `${repo}/pull/87#discussion_1` })!
  const links = <TaskFileScope runId="one" projectId="demo">
    <Markdown breaks>{`[Note](/work/${path}) [HTML](index.html)`}</Markdown>
    <DecisionTaskLink internal href={publication}>Report</DecisionTaskLink>
    <DecisionTaskLink internal href={publication.replace('/one/', '/other/')}>Other</DecisionTaskLink>
    <CardPullRequestChip title="Merge this" pr={{ owner: 'acme', repo: 'demo', number: 87 }} />
  </TaskFileScope>
  return <DecisionPane.Provider value={pane}><VisitContext.Provider value={pane.visit}>
    <output>{pathname}{search}{pane.visit ? ' beside' : ''}</output>
    <button onClick={() => navigate(-1)}>Back</button>
    <button onClick={() => pane.open(waiting)}>Pending review</button>
    <button onClick={() => pane.open({ to: files, path, thread: `${repo}/pull/87#discussion_1` })}>Review</button>
    <SplitWorkbenchContext.Provider value={workbench}>
      {outside ? links : <DecisionLinks run={run}>{links}</DecisionLinks>}
    </SplitWorkbenchContext.Provider>
    <PaneNavigation>
      {pathname.endsWith('/report') && <Routes><Route path="/p/:projectId/tasks/:id/report" element={<TaskReportRoute />} /></Routes>}
      {pane.visit && pathname === changes && <ChangesPane run={run} revealRef={ref} />}
      {pane.visit && pathname.endsWith('/files') && <LinkedFilePreview runId={run.id} path={path} artifactId={null} />}
    </PaneNavigation>
  </VisitContext.Provider></DecisionPane.Provider>
}

const scrollIntoView = HTMLElement.prototype.scrollIntoView
function show(wide = true, outside = false) {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  api = installApiRoutes([
    { path: /\/projects/, respond: () => jsonResponse({ projects: [{ id: 'demo', repoUrl: repo }] }) },
    { path: /\/health/, respond: () => jsonResponse({}) },
    { path: /\/file-link/, respond: () => jsonResponse({ error: 'Offline' }, 503) },
  ])
  const client = createQueryClient()
  client.setDefaultOptions({ queries: { retry: false } })
  render(<MemoryRouter initialEntries={[base]}><ProjectScopeProvider projectId="demo">
    <QueryClientProvider client={client}><Thread wide={wide} outside={outside} /></QueryClientProvider>
  </ProjectScopeProvider></MemoryRouter>)
  return client
}

const here = () => document.querySelector('output')!.textContent
const note = () => screen.getByRole('link', { name: 'Note' })

afterEach(() => {
  cleanup()
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  resetSelectedFiles()
  api?.restore()
})

it.each([['own', repo, 87, true], ['other repository', 'https://github.com/acme/other', 87, false], ['no tab', repo, 90, false]] as const)(
  'matches a merge chip by the real task tabs: %s', (_, owner, number, internal) => {
    const link = resolveEvidence(run, base, { type: 'pr', number, url: `${owner}/pull/${number}`, repo })
    expect(link?.to).toBe(internal ? `${base}/pr/87` : undefined)
  },
)

it('takes the chip to the task pull request and leaves a modified click native', async () => {
  const client = show()
  const link = () => document.querySelector<HTMLAnchorElement>('[data-slot="pr-chip"]')!
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(fireEvent.click(link(), { shiftKey: true })).toBe(true)
  expect(here()).toBe(base)
  fireEvent.click(link())
  expect(here()).toBe(`${base}/pr/87 beside`)
})

it('takes a card that names the renamed repository to the task pull request', async () => {
  const client = show()
  // The refetch would reuse a first read that still runs, and never see the old remote.
  await waitFor(() => expect(client.isFetching()).toBe(0))
  api.prepend(
    { path: /\/projects/, respond: () => jsonResponse({ projects: [{ id: 'demo', repoUrl: 'https://github.com/acme/old' }] }) },
    { path: /\/github\?limit=1$/, respond: () => jsonResponse({ available: true, repo: 'acme/demo', issues: [], prs: [] }) },
  )
  await client.invalidateQueries()
  await waitFor(() => expect(api.requests.some(({ url }) => url.endsWith('/github?limit=1'))).toBe(true))
  await waitFor(() => expect(client.isFetching()).toBe(0))
  fireEvent.click(document.querySelector('[data-slot="pr-chip"]')!)
  expect(here()).toBe(`${base}/pr/87 beside`)
})

it('opens a same-task publication beside Session and leaves another task alone', () => {
  show()
  fireEvent.click(screen.getByText('Report'))
  expect(here()).toBe(`${publication} beside`)
  fireEvent.click(screen.getByText('Other'))
  expect(here()).toBe(publication.replace('/one/', '/other/'))
})

it.each([[false, false], [true, true]])('keeps the normal file and chip links when wide=%s, outside the decision=%s', (wide, outside) => {
  show(wide, outside)
  expect(document.querySelector('[data-slot="pr-chip"]')?.getAttribute('href')).toBe(`${repo}/pull/87`)
  fireEvent.click(note())
  expect(here()).toBe(`${base}/files?path=%2Fwork%2Ffolder%2Fnote.md`)
})

it('waits for the diff to reveal a worktree-relative path and keeps a modified click native', async () => {
  show()
  let finish!: (response: Response) => void
  api.prepend({ path: /\/changes$/, respond: () => new Promise(resolve => { finish = resolve }) })
  expect(fireEvent.click(note(), { ctrlKey: true })).toBe(true)
  expect(here()).toBe(base)
  fireEvent.click(note())
  expect(here()).toBe(`${changes} beside`)
  expect(selectedFile(run.id)).toBeNull()
  const patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`
  await act(async () => finish(jsonResponse({ files: [{ path, patch, status: 'modified', adds: 1, dels: 1, binary: false }] })))
  await waitFor(() => expect(selectedFile(run.id)).toBe(path))
  expect(here()).toBe(`${changes} beside`)
})

it.each([200, 503])('replaces Changes with Files on a miss or failure (%i), so Back leaves the visit', async status => {
  show()
  api.prepend({ path: /\/changes$/, respond: () => jsonResponse({ files: [] }, status) })
  fireEvent.click(note())
  await waitFor(() => expect(here()).toBe(`${files} beside`))
  fireEvent.click(screen.getByText('Back'))
  expect(here()).toBe(base)
})

it('offers the review thread in Files after a failed read without navigating away', async () => {
  show()
  fireEvent.click(screen.getByText('Review'))
  const thread = await screen.findByRole('link', { name: 'Open thread on GitHub' })
  expect(thread.getAttribute('href')).toBe(`${repo}/pull/87#discussion_1`)
  expect(here()).toBe(`${files} beside`)
})

it('renders a changed HTML file in the report pane and browser Back returns directly to Session', async () => {
  show()
  api.prepend({ path: /\/changes$/, respond: () => jsonResponse({ files: [{ path: 'index.html' }] }) },
    { path: /\/file-link/, respond: () => jsonResponse({ type: 'file', source: 'worktree', path: 'index.html', size: 12, binary: false, tooLarge: false, content: '<p>Draft</p>' }) })
  fireEvent.click(screen.getByRole('link', { name: 'HTML' }))
  expect(here()).toBe(`${base}/report?path=index.html beside`)
  await waitFor(() => expect(document.querySelector('[data-slot="html-report-frame"]')?.getAttribute('srcdoc')).toContain('<p>Draft</p>'))
  expect(screen.getAllByRole('button', { name: 'Back' })).toHaveLength(1)
  fireEvent.click(screen.getByText('Back'))
  expect(here()).toBe(base)
})

it.each([true, false])('waits after an early review click and keeps the GitHub fallback (changed: %s)', async changed => {
  show()
  let finish!: (response: Response) => void
  api.prepend({ path: /\/changes$/, respond: () => new Promise(resolve => { finish = resolve }) })
  fireEvent.click(screen.getByText('Pending review'))
  expect(here()).toBe(`${changes} beside`)
  await act(async () => finish(jsonResponse({ files: changed ? [{ path, patch: '', status: 'modified', adds: 0, dels: 0, binary: true }] : [] })))
  if (changed) await waitFor(() => expect(selectedFile(run.id)).toBe(path))
  else expect((await screen.findByRole('link', { name: 'Open thread on GitHub' })).getAttribute('href')).toContain('discussion_1')
  expect(here()).toBe(`${changed ? changes : files} beside`)
})
