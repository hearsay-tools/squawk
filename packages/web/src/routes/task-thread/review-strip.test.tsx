// real-clock: createdAt is a fixed record field; no assertion reads the day.
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProjectScopeContext } from '@/api/project-scope-context'
import { addLineNote } from './line-notes'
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

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
    if (path === '/api/v1/providers/status') return json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] })
    return json({})
  }))
}

function renderStrip(ui: ReactElement, path = '/') {
  const client = createQueryClient()
  const wrap = (node: ReactElement) => <QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}>{node}<Toaster /></MemoryRouter></QueryClientProvider>
  const view = render(wrap(ui))
  return { ...view, rerenderStrip: (next: ReactElement) => view.rerender(wrap(next)) }
}

/** Holds the provider status open until the test releases it, or fails it (a 4xx: no retry). */
function stubPendingProviders() {
  let settle: (response: Response) => void = () => {}
  const status = new Promise<Response>((resolve) => { settle = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
    if (path === '/api/v1/providers/status') return status
    return json({})
  }))
  return {
    load: () => settle(json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] })),
    fail: () => settle(new Response('{"error":"down"}', { status: 400, headers: { 'content-type': 'application/json' } })),
  }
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
    // A Button size reaches 44px on touch by itself (Button sizes in components/ui/button.tsx); the
    // row's floor only covers plain buttons.
    expect(screen.getByRole('button', { name: 'Accept' }).dataset.buttonSize).toBe('sm')
  })

  it('hides Accept while finishing is blocked', () => {
    stubFetch()
    renderStrip(<ReviewStrip run={reviewRun({ finishBlocked: { reason: 'running-workers' } as unknown as ApiRun['finishBlocked'] })} />)
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Send back' })).toBeTruthy()
  })

  it.each(['one', null])('shares and clears the review draft across Changes, task and workspace with API scope %s', async projectId => {
    stubFetch()
    const task = <ProjectScopeContext.Provider value={{ projectId, apiBase: projectId ? '/api/v1/p/one' : '/api/v1' }}>
      <ReviewStrip run={reviewRun()} />
    </ProjectScopeContext.Provider>
    const page = <ReviewStrip projectId="one" run={reviewRun()} />
    const { rerenderStrip } = renderStrip(task, '/p/one/tasks/r1')
    const sendBack = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement
    await waitFor(() => expect(sendBack.disabled).toBe(false))
    fireEvent.click(sendBack)
    fireEvent.change(screen.getByLabelText('Notes for the agent'), { target: { value: 'Notes' } })
    rerenderStrip(page)
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent').value).toBe('Notes')
    act(() => addLineNote('r1', { path: 'a.ts', side: 'new', line: 2, hunk: false }, 'Fix', 'one'))
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent').value).toContain('`a.ts:2` — Fix')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    rerenderStrip(task, '/p/one/tasks/r1')
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
  })

  it("switching task shows that task's own notes draft", async () => {
    stubFetch()
    const { rerenderStrip } = renderStrip(<ReviewStrip key="r1" run={reviewRun()} />)
    const sendBack = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement
    await waitFor(() => expect(sendBack.disabled).toBe(false))
    fireEvent.click(sendBack)
    fireEvent.change(screen.getByLabelText('Notes for the agent'), { target: { value: 'notes for r1' } })

    rerenderStrip(<ReviewStrip key="other" projectId="other" run={reviewRun()} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()

    rerenderStrip(<ReviewStrip key="r2" run={reviewRun({ id: 'r2' })} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()

    rerenderStrip(<ReviewStrip key="r1" run={reviewRun()} />)
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent').value).toBe('notes for r1')
  })

  it('keeps the dock to one row while providers load and names the wait for screen readers', async () => {
    const providers = stubPendingProviders()
    renderStrip(<ReviewStrip run={reviewRun()} />)
    const sendBack = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement
    const guidance = document.getElementById('review-provider-guidance')
    // No visible line above Send back (hearsay-tools/squawk#4944): the reason is screen-reader only.
    expect(guidance?.className).toBe('sr-only')
    expect(guidance?.textContent).toBe('Checking agent providers…')
    expect(screen.queryByRole('link', { name: 'Configure providers' })).toBeNull()
    expect(sendBack.disabled).toBe(true)
    expect(sendBack.getAttribute('aria-describedby')).toBe('review-provider-guidance')
    expect(sendBack.getAttribute('aria-busy')).toBe('true')
    expect(sendBack.title).toBe('Checking agent providers…')

    providers.load()
    await waitFor(() => expect(sendBack.disabled).toBe(false))
    expect(document.getElementById('review-provider-guidance')).toBeNull()
    expect(sendBack.getAttribute('aria-busy')).toBeNull()
    expect(sendBack.getAttribute('aria-describedby')).toBeNull()
  })

  it('shows the failed provider check as a visible line with its way out', async () => {
    const providers = stubPendingProviders()
    renderStrip(<ReviewStrip run={reviewRun()} />)
    providers.fail()
    const link = await screen.findByRole('link', { name: 'Configure providers' })
    const guidance = document.getElementById('review-provider-guidance')
    expect(guidance?.className).not.toContain('sr-only')
    expect(guidance?.textContent).toContain('Provider authentication could not be verified.')
    expect(guidance?.contains(link)).toBe(true)
    expect((screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
