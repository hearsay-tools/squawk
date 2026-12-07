import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { ArchiveButton } from './archive-action'
import { CompletionStatus } from './completion-status'

const run: ApiRun = {
  id: 'run', title: 'Ship', task: 'Ship', status: RUN_STATUS.done, workflow: 'quick-task', createdAt: '', steps: [], tokensUsed: 0, archived: false,
  autoMergePr: true, completionAction: { id: '00000000-0000-4000-8000-000000000001', phase: 'pending' },
}
const mount = (record: ApiRun) => render(<QueryClientProvider client={createQueryClient()}><MemoryRouter><CompletionStatus run={record} /></MemoryRouter></QueryClientProvider>)
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each(['pending', 'blocked'] as const)('exposes the %s reason as a polite status with a safe PR link', phase => {
  mount({ ...run, pullRequestUrl: 'https://github.com/owner/repo/pull/42', completionAction: { ...run.completionAction!, phase, message: 'Waiting for the current head.' } })
  const status = screen.getByRole('status')
  expect(status.getAttribute('aria-live')).toBe('polite')
  expect(status.getAttribute('aria-atomic')).toBe('true')
  expect(status.textContent).toContain(`Completion ${phase}`)
  expect(status.textContent).toContain('Waiting for the current head.')
  const link = screen.getByRole('link', { name: 'Open PR' })
  expect(link.getAttribute('href')).toBe('https://github.com/owner/repo/pull/42')
  expect(link.getAttribute('rel')).toContain('noopener')
})

it('disables auto-merge through PATCH and invalidates run queries', async () => {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetch)
  mount(run)
  fireEvent.click(screen.getByRole('button', { name: 'Disable auto-merge' }))
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({ autoMergePr: false })
})

it('keeps a useful fallback for missing reasons and omits unsafe PR URLs', () => {
  mount({ ...run, pullRequestUrl: 'javascript:0' })
  expect(screen.getByRole('status').textContent).toContain('Checking completion actions.')
  expect(screen.queryByRole('link')).toBeNull()
})

it.each([undefined, { ...run.completionAction!, phase: 'complete' as const }])('omits absent or finished completion work', completionAction => {
  mount({ ...run, completionAction })
  expect(screen.queryByRole('status')).toBeNull()
})

it.each(['queued', 'running', 'waiting'] as const)('hides previous completion and archive blockers after resuming into %s', status => {
  const record: ApiRun = { ...run, completionAction: { ...run.completionAction!, phase: 'blocked' },
    archiveBlocker: { message: 'A worker still has an open PR.' } }
  const { rerender } = mount(record)
  expect(screen.getAllByRole('status')).toHaveLength(2)
  rerender(<QueryClientProvider client={createQueryClient()}><MemoryRouter><CompletionStatus run={{ ...record, status }} /></MemoryRouter></QueryClientProvider>)
  expect(screen.queryByRole('region', { name: 'Completion action' })).toBeNull()
  expect(screen.queryByRole('status')).toBeNull()
})

it.each(['review', 'failed', 'cancelled'] as const)('keeps archive blockers without previous completion work for %s tasks', status => {
  mount({ ...run, status, archiveBlocker: { message: 'A worker still has an open PR.' } })
  expect(screen.getAllByRole('status')).toHaveLength(1)
  expect(screen.getByRole('status').textContent).toContain('Archive blocked')
  expect(screen.queryByRole('button', { name: 'Disable auto-merge' })).toBeNull()
})

it('shows the shared archive blocker with scoped task, PR and manual Archive actions', () => {
  const record = { ...run, completionAction: undefined, archiveBlocker: {
    message: 'A worker still has an open PR.', runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43',
  } }
  render(<QueryClientProvider client={createQueryClient()}><ProjectScopeProvider projectId="project"><MemoryRouter><CompletionStatus run={record} /></MemoryRouter></ProjectScopeProvider></QueryClientProvider>)
  expect(screen.getByRole('status').textContent).toContain('A worker still has an open PR.')
  expect(screen.getByRole('link', { name: 'Open blocking task' }).getAttribute('href')).toBe('/p/project/tasks/worker')
  expect(screen.getByRole('link', { name: 'Open blocking PR' }).getAttribute('href')).toBe('https://github.com/owner/repo/pull/43')
  expect(screen.getByRole('button', { name: 'Archive task' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Archive task' }))
  expect(screen.getByRole('alertdialog').textContent).toContain('Archive task?')
})

// Below 768 px the card is one strip (hearsay-tools/squawk#4582). jsdom has no layout, so the
// measured criteria (one row, heights, hit areas) live in e2e/completion-strip.e2e.ts; these
// tests pin what a user can read and do.
/** WCAG 2.5.3 (Label in Name): a voice-control user says what they see, so the name starts with it. */
const expectNameStartsWithVisibleLabel = (control: HTMLElement) => {
  const name = control.getAttribute('aria-label') ?? control.textContent ?? ''
  expect(name.toLowerCase().startsWith((control.textContent ?? '').trim().toLowerCase())).toBe(true)
}
const phone = () => vi.stubGlobal('matchMedia', (query: string) => ({
  matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
}))
const blockedArchive: ApiRun = { ...run, completionAction: undefined, autoMergePr: false, archiveBlocker: {
  message: 'PR apptension/toolkit-dev#1021 is not confirmed merged. Check the PR association or archive manually.',
  runId: 'worker', pullRequestUrl: 'https://github.com/owner/repo/pull/43',
} }

it.each([
  ['a blocked archive', blockedArchive, 'Archive blocked'],
  ['a blocked completion', { ...run, completionAction: { ...run.completionAction!, phase: 'blocked' as const, message: 'Checks failed.' } }, 'Completion blocked'],
  ['a pending completion', run, 'Completion pending'],
])('shows %s as a closed strip on a phone, with the full reason still read aloud', (_name, record, heading) => {
  phone()
  mount(record)
  const toggle = screen.getByRole('button', { name: heading })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(toggle.firstElementChild?.getAttribute('data-slot')).toBe('disclosure-chevron')
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button', { name: /auto-merge|Archive task/ })).toBeNull()
  const status = screen.getByRole('status')
  expect(status.getAttribute('aria-live')).toBe('polite')
  expect(status.getAttribute('aria-atomic')).toBe('true')
  expect(status.textContent).toContain(heading)
  expect(status.textContent).toContain(record.archiveBlocker?.message ?? record.completionAction?.message ?? 'Checking completion actions.')
  expect(status.className).toContain('sr-only')
})

it('opens the archive strip to the reason and three short-labelled actions with their full names', () => {
  phone()
  mount(blockedArchive)
  fireEvent.click(screen.getByRole('button', { name: 'Archive blocked' }))
  expect(screen.getByRole('button', { name: 'Archive blocked' }).getAttribute('aria-expanded')).toBe('true')
  expect(screen.getByRole('status').className).not.toContain('sr-only')
  const task = screen.getByRole('link', { name: 'Open task that blocks the archive' })
  expect(task.textContent).toBe('Open task')
  expect(task.getAttribute('href')).toBe('/tasks/worker')
  const pr = screen.getByRole('link', { name: 'Open PR that blocks the archive' })
  expect(pr.textContent).toBe('Open PR')
  expect(pr.getAttribute('href')).toBe('https://github.com/owner/repo/pull/43')
  const archive = screen.getByRole('button', { name: 'Archive task' })
  expect(archive.textContent).toBe('Archive')
  for (const control of [task, pr, archive]) expectNameStartsWithVisibleLabel(control)
  fireEvent.click(archive)
  expect(screen.getByRole('alertdialog').textContent).toContain('Archive task?')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Archive blocked' }))
  expect(screen.queryByRole('link')).toBeNull()
})

it('keeps the completion buttons and their behaviour inside the open strip', async () => {
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('{}', { headers: { 'content-type': 'application/json' } }))
  vi.stubGlobal('fetch', fetch)
  phone()
  mount({ ...run, pullRequestUrl: 'https://github.com/owner/repo/pull/42' })
  fireEvent.click(screen.getByRole('button', { name: 'Completion pending' }))
  expect(screen.getByRole('link', { name: 'Open PR' }).getAttribute('href')).toBe('https://github.com/owner/repo/pull/42')
  fireEvent.click(screen.getByRole('button', { name: 'Disable auto-merge' }))
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({ autoMergePr: false })
})

it('names the first heading with "+1" and opens to both blocks when a completion action and an archive blocker exist', () => {
  phone()
  mount({ ...blockedArchive, autoMergePr: true, pullRequestUrl: 'https://github.com/owner/repo/pull/42', completionAction: { ...run.completionAction!, phase: 'pending', message: 'Waiting for archive checks.' } })
  const toggle = screen.getByRole('button', { name: /^Completion pending/ })
  expect(toggle.textContent).toContain('+1')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(screen.getAllByRole('status').map(status => status.textContent)).toEqual([
    'Completion pending · Waiting for archive checks.', `Archive blocked · ${blockedArchive.archiveBlocker!.message}`,
  ])
  fireEvent.click(toggle)
  expect(screen.getAllByRole('status').every(status => !status.className.includes('sr-only'))).toBe(true)
  expect(screen.getByRole('button', { name: 'Disable auto-merge' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Open task that blocks the archive' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Archive task' })).toBeTruthy()
  // Both blocks have an "Open PR": the names stay unique, and each still starts with its visible label.
  const prs = screen.getAllByRole('link', { name: /^Open PR/ })
  expect(prs.map(link => link.getAttribute('aria-label') ?? link.textContent)).toEqual(['Open PR', 'Open PR that blocks the archive'])
  for (const control of screen.getAllByRole('link')) expectNameStartsWithVisibleLabel(control)
})

it.each([
  [false, 'Archive task', 'Archive'],
  [true, 'Unarchive', 'Unarchive'],
])('derives the compact archive label from the same action (archived: %s)', (archived, name, visible) => {
  phone()
  render(<QueryClientProvider client={createQueryClient()}><ArchiveButton run={{ ...run, archived }} compact /></QueryClientProvider>)
  const button = screen.getByRole('button', { name })
  expect(button.textContent).toBe(visible)
  expectNameStartsWithVisibleLabel(button)
})
