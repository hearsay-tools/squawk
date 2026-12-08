import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { activityQueryKey } from '@/api/activity-live'
import { createQueryClient } from '@/api/query-client'
import { jsonResponse } from '@/test/fetch-routes'
import { selectedValue } from '@/test/option-select.testkit'

import { ACTIVITY_WAIT_KIND, NOW, RUN_STATUS, iso, project, request, run, snapshot, worker } from './activity.testkit'
import { ProjectActivityRoute } from './activity-route'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function renderRoute(client = createQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/p/cezarion/activity']}>
        <ProjectActivityRoute />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const CLOCK = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
/** The header clock's time, "HH:MM:SS". */
const clockText = () => /\d{2}:\d{2}:\d{2}/.exec(document.querySelector('[data-slot="activity-clock"]')?.getAttribute('title') ?? '')?.[0]

const chip = (label: string) => document.querySelector(`[data-chip="${label}"]`)?.textContent

describe('ProjectActivityRoute', () => {
  // Rule: Activity view (live region).
  it('reads the project snapshot over HTTP and renders the header, chips and cards', async () => {
    const tasks = [
      run({ runId: 'a', title: 'Porting upstream SSE', status: RUN_STATUS.waiting, rung: 'waiting-on-workers', wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-1_000), detail: { owed: 1, total: 1, settled: 0, replies: true, recipientRunIds: ['b'] } } }),
      run({ runId: 'b', title: 'Implementing worker spawn', workers: [worker({ runId: 'w' }), worker({ runId: 'w2', status: RUN_STATUS.done, rung: 'done' })] }),
      run({ runId: 'c', title: 'Designing activity view', status: RUN_STATUS.waiting, rung: 'needs-you', wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-1_000), detail: { reason: 'question', question: 'Accept?' } } }),
      run({ runId: 'd', title: 'Update waits docs', status: RUN_STATUS.queued, rung: 'queued' }),
    ]
    fetchMock.mockImplementation(async () => jsonResponse(snapshot(project({ name: 'cezarion', inReview: 3, tasks, requests: [request({ senderRunId: 'a', recipientRunId: 'b' })] }))))
    renderRoute()

    expect(await screen.findByRole('heading', { level: 1, name: 'Activity · cezarion' })).toBeTruthy()
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/v1/workspace/activity?project=default')
    // A relative age on screen; the full server time, with its zone, is the tooltip.
    const clock = document.querySelector('[data-slot="activity-clock"]')!
    expect(clock.textContent).toBe('Live· updated just now')
    expect(clock.getAttribute('title')).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone)
    // The legend lives in a subtle header trigger button; one project has nothing to group.
    expect(document.querySelector('[data-slot="activity-legend"]')?.tagName).toBe('BUTTON')
    expect(document.querySelector('[data-slot="activity-group-toggle"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Group by project' })).toBeNull()
    // One count for each section, in the page's order: the question, the queued task, and the
    // running task with its one live worker, under the task that waits for its reply.
    expect(chip('Needs you')).toBe('1Needs you')
    expect(chip('Waiting outside')).toBe('1Waiting outside')
    expect(chip('Agents working')).toBe('2Agents workingon 1 line of work')
    expect(chip('Open requests')).toBe('1 open request')
    // One project: its Open requests rows carry no project pill.
    expect(document.querySelector('[data-slot="activity-request"] [data-slot="activity-project-badge"]')).toBeNull()
    expect(chip('Needs review')).toBe('3 need review')
    expect(screen.getByRole('link', { name: /3 need review/ }).getAttribute('href')).toBe('/p/cezarion/')
    expect(document.querySelector('[data-slot="activity-summary"]')?.getAttribute('aria-live')).toBe('polite')
    expect(document.querySelectorAll('[data-activity-card]')).toHaveLength(4)
    expect(document.querySelectorAll('[data-slot="activity-decision"]')).toHaveLength(1)
    expect(document.querySelector('[data-slot="activity-attention"]')?.textContent).toContain('Replies, permissions, reviews and failures')
    expect(Array.from(document.querySelectorAll('[data-slot="activity-stage"] > section')).map((section) => section.getAttribute('aria-label')))
      .toEqual(['Needs your decision', 'Waiting outside', 'Agents at work'])
    expect(document.querySelector('[data-slot="activity-outside-row"]')?.getAttribute('data-activity-card')).toBe('d')
    // The task that waits for a reply is a stop above the task that owes it, in one card.
    const card = document.querySelector('[data-slot="activity-flow-card"]')!
    expect(document.querySelectorAll('[data-slot="activity-flow-card"]')).toHaveLength(1)
    expect(card.getAttribute('data-flow-card')).toBe('a')
    expect(card.querySelector('[data-activity-card="a"] [data-activity-card="b"] [data-slot="activity-worker"]')?.getAttribute('data-run')).toBe('w')
    // Before the registry answers, the scope Select holds the current project.
    expect(selectedValue('Activity scope')).toBe('cezarion')
    expect(screen.getByRole('combobox', { name: 'Activity scope' }).textContent).toContain('cezarion')
  })

  it('says so when the snapshot cannot be read, with a retry', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, 500))
    renderRoute()
    // bound: the query client retries a non-4xx failure once before it reports the error.
    const alert = await screen.findByRole('alert', {}, { timeout: 3_000 })
    expect(alert.textContent).toContain('Could not load activity')
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeTruthy()
  })

  it('keeps the clock at the current time for a project the first read finds removed, until a real snapshot replaces it', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'unknown project: default' }, 404))
    const client = createQueryClient()
    renderRoute(client)
    expect(await screen.findByText('unknown project: default')).toBeTruthy()
    const clockNear = (at: number) => [-1_000, 0, 1_000].map((d) => CLOCK.format(at + d))
    expect(clockNear(Date.now())).toContain(clockText())

    fetchMock.mockImplementation(async () => jsonResponse(snapshot(project({ tasks: [run({ runId: 'a', title: 'Porting upstream SSE' })] }))))
    await act(async () => { await client.refetchQueries({ queryKey: activityQueryKey({ kind: 'project', projectId: 'default' }) }) })
    expect(await screen.findByText('Porting upstream SSE')).toBeTruthy()
    expect(screen.queryByText('unknown project: default')).toBeNull()
    expect(clockNear(NOW)).toContain(clockText())
  })

  it('shows a project the read finds removed as unavailable, as the topic does', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'unknown project: default' }, 404))
    renderRoute()
    expect((await screen.findByText('unknown project: default')).getAttribute('data-slot')).toBe('activity-project-notice')
  })

  it('treats a malformed snapshot as an error, never a crash', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ generatedAt: 'not a date', projects: 'nope' }))
    renderRoute()
    // bound: the query client retries a non-4xx failure once before it reports the error.
    const alert = await screen.findByRole('alert', {}, { timeout: 3_000 })
    expect(alert.textContent).toContain('unexpected body')
  })

  it.each([
    ['a store that cannot open', project({ unavailable: { status: 503, error: 'The run store is locked by another process.' } }), 'The run store is locked by another process.'],
    ['a project this cockpit has not loaded', project({ loaded: false }), 'Not loaded in this cockpit'],
  ])('never shows %s as idle', async (_name, value, notice) => {
    fetchMock.mockImplementation(async () => jsonResponse(snapshot(value)))
    renderRoute()
    expect((await screen.findByText(notice)).getAttribute('data-slot')).toBe('activity-project-notice')
    expect(screen.queryByText('No active work in this project.')).toBeNull()
    // Its zero counts are unknown, so the summary never calls it idle (hearsay-tools/squawk#4585).
    expect(screen.getByRole('group', { name: 'Summary' }).textContent).toBe('No activity could be read')
  })

  it('shows an empty project with its review chip and no cards', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(snapshot(project({ inReview: 2 }))))
    renderRoute()
    expect(await screen.findByText('No active work in this project.')).toBeTruthy()
    expect(chip('Needs review')).toBe('2 need review')
    expect(chip('Needs you')).toBe('0Need youNothing waits for you')
    expect(screen.queryByText('Nothing active')).toBeNull()
  })

  // Rule: hearsay-tools/squawk#4585 — with every count at zero, one line says so.
  it('says nothing is active when every counter is zero, with no review link', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(snapshot(project())))
    renderRoute()
    const summary = await screen.findByRole('group', { name: 'Summary' })
    expect(summary.textContent).toBe('Nothing active')
    expect(within(summary).queryByRole('link')).toBeNull()
    expect(document.querySelectorAll('[data-slot="activity-chip"]')).toHaveLength(0)
  })
})
