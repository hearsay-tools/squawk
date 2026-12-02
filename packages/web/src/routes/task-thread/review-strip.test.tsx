// real-clock: createdAt is a fixed record field; no assertion reads the day.
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

import { resetReviewNotesDrafts } from './review-notes-drafts'
import { ReviewStrip } from './review-strip'

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  resetReviewNotesDrafts()
  vi.unstubAllGlobals()
})

const reviewRun = (extra: Partial<ApiRun> = {}): ApiRun => ({
  finishBlocked: null,
  id: 'r1',
  title: 'do the thing',
  workflow: 'quick-task',
  task: 'Do the thing.',
  status: RUN_STATUS.review,
  createdAt: '2026-07-14T12:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  runner: 'claude',
  steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 'sess-1' }],
  ...extra,
}) as ApiRun

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

function stubFetch(health: unknown = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
    if (path === '/api/v1/health') return json(health)
    if (path === '/api/v1/providers/status') return json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] })
    return json({})
  }))
}

function renderStrip(ui: ReactElement) {
  const client = createQueryClient()
  const wrap = (node: ReactElement) => <QueryClientProvider client={client}><MemoryRouter>{node}<Toaster /></MemoryRouter></QueryClientProvider>
  const view = render(wrap(ui))
  return { ...view, rerenderStrip: (next: ReactElement) => view.rerender(wrap(next)) }
}

describe('ReviewStrip', () => {
  it('shows the evidence and the gate exits, without the Review changes link', () => {
    stubFetch()
    renderStrip(<ReviewStrip run={reviewRun({
      diffStat: { files: 3, adds: 12, dels: 4 },
      steps: [
        { id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 },
        { id: 'tests', name: 'Tests', kind: STEP_KIND.check, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 },
        { id: 'lint', name: 'Lint', kind: STEP_KIND.check, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 },
      ],
    })} />)
    const strip = screen.getByRole('region', { name: 'Review the changes' })
    expect(strip.dataset.slot).toBe('review-strip')
    expect(strip.querySelector('[data-slot="review-evidence-diff"]')?.textContent).toContain('3 files')
    expect(strip.querySelector('[data-slot="diff-stat"]')?.textContent).toBe('+12 −4')
    expect(strip.querySelector('[data-slot="review-evidence-checks"]')?.textContent).toContain('2 checks passed')
    expect(screen.getByRole('button', { name: 'Send back' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Draft PR' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Accept' }).dataset.variant).toBe('primary')
    expect(screen.queryByRole('link', { name: 'Review changes' })).toBeNull()
  })

  it('omits evidence parts with no data and marks a failed check', () => {
    stubFetch()
    renderStrip(<ReviewStrip run={reviewRun({
      steps: [{ id: 'tests', name: 'Tests', kind: STEP_KIND.check, status: STEP_STATUS.failed, iterations: 1, tokensUsed: 0 }],
    })} />)
    expect(document.querySelector('[data-slot="review-evidence-diff"]')).toBeNull()
    const checks = document.querySelector<HTMLElement>('[data-slot="review-evidence-checks"]')
    expect(checks?.textContent).toContain('1 check failed')
    expect(checks?.className).toContain('text-semantic-red')
  })

  it('keeps only the buttons below md, each a sized Button', () => {
    stubFetch()
    renderStrip(<ReviewStrip run={reviewRun({ diffStat: { files: 1, adds: 1, dels: 0 } })} />)
    expect(document.querySelector('[data-slot="review-evidence"]')?.className).toContain('max-md:hidden')
    // A Button size reaches 44px on touch by itself (docs/areas/web-ui.md § Button sizes); the
    // row's floor only covers plain buttons.
    expect(screen.getByRole('button', { name: 'Accept' }).dataset.buttonSize).toBe('sm')
  })

  // hearsay-tools/squawk#4665: at review the strip holds the page's only Draft PR, so it gives
  // the Changes toolbar's reason before the click when the forge cannot open one.
  it.each([
    { forge: null, reason: 'Draft PR unavailable — no supported forge remote (GitHub) detected' },
    { forge: { kind: 'github', available: false, reason: 'gh is not signed in' }, reason: 'Draft PR unavailable — gh is not signed in' },
  ])('disables Draft PR with the forge reason: $reason', async ({ forge, reason }) => {
    stubFetch({ forge })
    renderStrip(<ReviewStrip run={reviewRun()} />)
    const draftPr = screen.getByRole('button', { name: 'Draft PR' }) as HTMLButtonElement
    await waitFor(() => expect(draftPr.disabled).toBe(true))
    expect(draftPr.title).toBe(reason)
  })

  it('keeps Draft PR enabled when the forge can open one', async () => {
    stubFetch({ forge: { kind: 'github', available: true } })
    renderStrip(<ReviewStrip run={reviewRun()} />)
    const draftPr = screen.getByRole('button', { name: 'Draft PR' }) as HTMLButtonElement
    await waitFor(() => expect(draftPr.title).toBe('Push the branch and open a draft PR'))
    expect(draftPr.disabled).toBe(false)
  })

  it('hides Accept while finishing is blocked', () => {
    stubFetch()
    renderStrip(<ReviewStrip run={reviewRun({ finishBlocked: { reason: 'running-workers' } as unknown as ApiRun['finishBlocked'] })} />)
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Send back' })).toBeTruthy()
  })

  it("switching task shows that task's own notes draft", async () => {
    stubFetch()
    const { rerenderStrip } = renderStrip(<ReviewStrip key="r1" run={reviewRun()} />)
    const sendBack = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement
    await waitFor(() => expect(sendBack.disabled).toBe(false))
    fireEvent.click(sendBack)
    fireEvent.change(screen.getByLabelText('Notes for the agent'), { target: { value: 'notes for r1' } })

    rerenderStrip(<ReviewStrip key="r2" run={reviewRun({ id: 'r2' })} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()

    rerenderStrip(<ReviewStrip key="r1" run={reviewRun()} />)
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent').value).toBe('notes for r1')
  })
})
