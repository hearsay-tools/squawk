import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord } from '@open-mercato/cezar-api-client'

import { queryKeys } from '@/api/queries'
import { resetToasts } from '@/components/ui/toaster'
import { summaryOf } from '@/test/run-summary-fixture'

import { detail, health, jsonResponse, renderAt, stubFetch } from './github.testkit'
import { ListViewportResizeObserver } from './github-geometry.testkit'

const RUN: RunRecord = {
  id: 'run-9', title: 'run-9', task: 'run-9', workflow: 'quick-task', status: RUN_STATUS.running,
  createdAt: new Date(Date.UTC(2026, 9, 1)).toISOString(), tokensUsed: 0, archived: false, steps: [], issueNumber: 142,
}

let slot: HTMLElement

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ListViewportResizeObserver)
  localStorage.clear()
})

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  slot?.remove()
  vi.unstubAllGlobals()
})

/** A phone viewport with the shell's pushed-screen slot in the document. */
function phoneBar(): HTMLElement {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  slot = document.createElement('div')
  document.body.append(slot)
  return slot
}

describe('a GitHub item on a phone inside the shell', () => {
  it('puts the title, Start task and Refresh in the top bar and draws no Back line', async () => {
    stubFetch({})
    renderAt('/github/issues/142', phoneBar())
    await waitFor(() => expect(detail()).not.toBeNull())
    const title = slot.querySelector('[data-slot="mobile-item-title"]')!
    expect(title.textContent).toBe('#142 Login form drops session on refresh')
    expect(title.querySelectorAll('h1, h2')).toHaveLength(0)
    const parts = [...slot.children].map((part) => part.getAttribute('data-action') ?? part.getAttribute('data-slot'))
    expect(parts).toEqual(['mobile-item-title', 'gh-header-start', 'gh-refresh'])
    expect(document.querySelector('[data-slot="gh-back"]')).toBeNull()
    expect(document.querySelector('[data-slot="gh-back-row"]')).toBeNull()
    expect(document.querySelector('[data-slot="gh-header-action"]')).toBeNull()
    // The page keeps its own heading and facts line.
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Login form drops session on refresh')
  })

  it('shows the item’s task in the bar as Open task, with its state in the name', async () => {
    stubFetch({ 'GET /api/v1/run-summaries': () => jsonResponse([summaryOf(RUN)]) })
    renderAt('/github/issues/142', phoneBar())
    const link = await waitFor(() => {
      const found = slot.querySelector<HTMLAnchorElement>('[data-action="gh-header-view-task"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(link.textContent).toBe('Open task')
    expect(link.getAttribute('aria-label')).toMatch(/ · Open task$/)
    expect(link.getAttribute('href')).toBe('/tasks/run-9')
    expect(link.querySelector('[data-slot="status-dot"]')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('has Open task of a finished task in the bar and Start task on the page', async () => {
    stubFetch({ 'GET /api/v1/run-summaries': () => jsonResponse([summaryOf({ ...RUN, status: RUN_STATUS.done })]) })
    renderAt('/github/issues/142', phoneBar())
    await waitFor(() => expect(slot.querySelector('[data-action="gh-header-view-task"]')).not.toBeNull())
    expect(slot.querySelector('[data-action="gh-header-start"]')).toBeNull()
    expect(document.querySelector('[data-slot="gh-header-action"] [data-action="gh-header-start"]')?.textContent).toBe('Start task')
  })

  it('draws no Back line of its own while the item is not shown; the bar has Back', async () => {
    stubFetch({})
    renderAt('/github/issues/99999', phoneBar())
    await waitFor(() => expect(document.querySelector('[data-slot="gh-detail"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="gh-back"]')).toBeNull()
  })

  it('keeps the bar when the PR Changes tab opens', async () => {
    stubFetch({})
    renderAt('/github/prs/137', phoneBar())
    await waitFor(() => expect(detail()).not.toBeNull())
    fireEvent.click(screen.getByRole('link', { name: 'Changes' }))
    await waitFor(() => expect(document.querySelector('[data-slot="gh-pr-changes"]')).not.toBeNull())
    expect(slot.querySelector('[data-slot="mobile-item-title"]')?.textContent).toBe('#137 Stream tokens over SSE')
  })
})

describe('a GitHub item on a desktop', () => {
  it('keeps its Back line while the item is not shown', async () => {
    stubFetch({})
    renderAt('/github/issues/99999')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-detail"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="gh-detail"] [data-slot="gh-back"]')).not.toBeNull()
  })

  it('names the item’s task, with its state, on the Back line', async () => {
    stubFetch({ 'GET /api/v1/run-summaries': () => jsonResponse([summaryOf(RUN)]) })
    renderAt('/github/issues/142')
    const link = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('[data-slot="gh-back-row"] [data-action="gh-header-view-task"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(link.textContent).toMatch(/ · Open task$/)
    expect(link.getAttribute('aria-label')).toBeNull()
  })
})

it('opens an unfinished task from the PR page even beside a newer finished task', async () => {
  const active = { ...RUN, prNumber: 137 }
  const finished = { ...active, id: 'later', createdAt: new Date(Date.UTC(2026, 9, 2)).toISOString(), status: RUN_STATUS.done }
  stubFetch({ 'GET /api/v1/run-summaries': () => jsonResponse([summaryOf(finished), summaryOf(active)]) })
  renderAt('/github/prs/137')
  await waitFor(() => expect(document.querySelector('[data-action="gh-header-view-task"]')?.getAttribute('href')).toBe('/tasks/run-9'))
  expect(document.querySelector('[data-action="gh-header-start"]')).toBeNull()
})

it('keeps Start task off after a refusal and lets the user retry once for the page', async () => {
  let refused = true
  stubFetch({ 'GET /api/v1/run-summaries': () => refused ? jsonResponse({ error: 'refused' }, 403) : jsonResponse([]) })
  renderAt('/github')
  const retry = await screen.findByRole('button', { name: 'Retry reading tasks' })
  const starts = () => [...document.querySelectorAll<HTMLButtonElement>('[data-action="gh-row-start"]')]
  expect(starts().map(button => button.disabled)).toEqual([true, true])
  expect(starts()[0]!.title).toMatch(/tasks of this project/)
  refused = false
  fireEvent.click(retry)
  await waitFor(() => expect(starts().map(button => button.disabled)).toEqual([false, false]))
})

it.each([403, 503])('keeps the finished task after a %s and enables only Start task on Retry', async code => {
  const finished = summaryOf({ ...RUN, status: RUN_STATUS.done, prNumber: 137 })
  let failing = false
  stubFetch({
    'GET /api/v1/run-summaries': () => failing ? jsonResponse({ error: 'failed' }, code) : jsonResponse([finished]),
  })
  const client = renderAt('/github/issues/142')
  client.setQueryData(queryKeys.health, health(['claude']))
  const start = () => document.querySelector<HTMLButtonElement>('[data-action="gh-header-start"]')!
  const task = () => document.querySelector('[data-action="gh-header-view-task"]')
  await waitFor(() => expect(task()?.getAttribute('href')).toBe('/tasks/run-9'))
  const label = task()!.textContent
  expect(start().disabled).toBe(false)
  failing = true
  await act(async () => { await client.invalidateQueries({ queryKey: ['default', 'runs', 'list'] }) })
  const retry = await screen.findByRole('button', { name: 'Retry reading tasks' })
  expect(task()?.textContent).toBe(label)
  expect(task()?.getAttribute('href')).toBe('/tasks/run-9')
  expect(start().disabled).toBe(true)
  expect(start().title).toMatch(/Retry reading tasks/)
  failing = false
  fireEvent.click(retry)
  await waitFor(() => expect(start().disabled).toBe(false))
  expect(task()?.getAttribute('href')).toBe('/tasks/run-9')
})
