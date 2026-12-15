import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { makeHumanWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'

import { createQueryClient } from '@/api/query-client'
import { jsonResponse } from '@/test/fetch-routes'
import { seedRunners } from '@/test/runners.testkit'

import { ACTIVITY_WAIT_KIND, NOW, RUN_STATUS, iso, project, run, worker } from './activity.testkit'
import { ActivitySupervisionView } from './activity-supervision-view'

const fetchMock = vi.fn<typeof fetch>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const ASK_RUN_ID = 'run-ask-1'
const REVIEW_RUN_ID = 'run-rev-1'
const FAILED_RUN_ID = 'run-fail-1'
const CARD_RUN_ID = 'run-card-1'
const RESPOND_RUN_ID = 'run-respond-1'
const LONG_CONTEXT = Array.from({ length: 40 }, (_, index) => `Context paragraph ${index + 1}.`).join('\n\n')
const CARD_QUESTIONS = [{ header: 'Approach', question: 'Which approach should I take?', options: [{ label: 'Minimal' }, { label: 'Expanded' }] }]
const taskHref = (runId: string) => `/p/acme/tasks/${runId}`

const ASK_HISTORY_CONTEXT = () => jsonResponse({
  asOfSeq: 5,
  contextEvents: [{
    seq: 5, ts: iso(-30_000), type: 'ask.requested', requestId: 'ask-req-1',
    context: 'Stripe retries duplicate webhook events.',
    questions: [{ header: 'HTTP status', question: 'Return 200 or 409?', options: [{ label: '200 OK' }, { label: '409 Conflict' }] }],
  }],
})

const MOCK_ROUTES: Record<string, () => Response> = {
  'GET /api/v1/providers/status': () => jsonResponse({ claude: { installed: true, authenticated: true } }),
  'GET /api/v1/accounts': () => jsonResponse({ accounts: [] }),
  'GET /api/v1/p/acme/config': () => jsonResponse({ defaultRunner: 'claude' }),
  'GET /api/v1/p/acme/repo': () => jsonResponse({ info: { root: '/tmp/acme' } }),
  [`GET /api/v1/p/acme/runs/${ASK_RUN_ID}`]: () => jsonResponse({
    id: ASK_RUN_ID, title: 'Webhook idempotency', task: 'Webhook', workflow: 'quick-task',
    runner: 'claude', status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [],
    sessionActive: true, finishBlocked: null,
  }),
  [`GET /api/v1/p/acme/runs/${ASK_RUN_ID}/history-context`]: ASK_HISTORY_CONTEXT,
  [`POST /api/v1/p/acme/runs/${ASK_RUN_ID}/messages`]: () => jsonResponse({ ok: true }),
  [`GET /api/v1/p/acme/runs/${REVIEW_RUN_ID}`]: () => jsonResponse({
    id: REVIEW_RUN_ID, title: 'Fix drawer padding', task: 'Fix drawer padding', workflow: 'quick-task',
    runner: 'claude', status: RUN_STATUS.review, createdAt: iso(-90_000), tokensUsed: 0, steps: [],
    sessionActive: false, finishBlocked: null,
  }),
  [`GET /api/v1/p/acme/runs/${REVIEW_RUN_ID}/diff`]: () =>
    new Response('diff --git a/a.ts b/a.ts\n+const ok = true\n', { status: 200, headers: { 'content-type': 'text/plain' } }),
  [`POST /api/v1/p/acme/runs/${REVIEW_RUN_ID}/finish`]: () => jsonResponse({ ok: true }),
  [`GET /api/v1/p/acme/runs/${FAILED_RUN_ID}`]: () => jsonResponse({
    id: FAILED_RUN_ID, title: 'Sync OpenAPI docs', task: 'Sync docs', workflow: 'quick-task',
    runner: 'claude', status: RUN_STATUS.failed, error: 'Schema mismatch at /v1/activity',
    createdAt: iso(-120_000), tokensUsed: 0, steps: [], sessionActive: false, finishBlocked: null,
  }),
  [`POST /api/v1/p/acme/runs/${FAILED_RUN_ID}/archive`]: () => jsonResponse({ id: FAILED_RUN_ID, archived: true }),
  // The run's open wait carries the card (`questionWaits`): the task shows its Needs you tab.
  [`GET /api/v1/p/acme/runs/${CARD_RUN_ID}`]: () => jsonResponse({
    id: CARD_RUN_ID, title: 'Pick an approach', task: 'Pick', workflow: 'quick-task',
    runner: 'claude', status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [],
    sessionActive: true, finishBlocked: null,
    waits: [makeHumanWait({ registeredAt: iso(-30_000), askSeq: 7, context: LONG_CONTEXT, questions: CARD_QUESTIONS })],
  }),
  [`GET /api/v1/p/acme/runs/${CARD_RUN_ID}/history-context`]: () => jsonResponse({
    asOfSeq: 7,
    contextEvents: [{ seq: 7, ts: iso(-30_000), type: 'ask.requested', requestId: 'ask-card-1', context: LONG_CONTEXT, questions: CARD_QUESTIONS }],
  }),
  [`POST /api/v1/p/acme/runs/${CARD_RUN_ID}/messages`]: () => jsonResponse({ ok: true }),
  [`GET /api/v1/p/acme/runs/${RESPOND_RUN_ID}`]: () => jsonResponse({
    id: RESPOND_RUN_ID, title: 'Tidy the changelog', task: 'Tidy', workflow: 'quick-task',
    runner: 'claude', status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [],
    sessionActive: true, finishBlocked: null,
  }),
}

function mockApi() {
  const calls: string[] = []
  fetchMock.mockImplementation(async (input, init) => {
    const path = new URL(String(input), 'http://cockpit.test').pathname
    const key = `${init?.method ?? 'GET'} ${path}`
    calls.push(key)
    const handler = MOCK_ROUTES[key]
    return handler ? handler() : jsonResponse({ error: `unexpected ${path}` }, 404)
  })
  return calls
}

function renderView(extraTasks: ReturnType<typeof run>[] = []) {
  const client = createQueryClient()
  seedRunners(client)
  const proj = project({
    projectId: 'acme',
    name: 'acme',
    inReview: 1,
    tasks: [
      run({
        runId: ASK_RUN_ID, title: 'Webhook idempotency', status: RUN_STATUS.waiting, rung: 'needs-you',
        wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-30_000), detail: { reason: 'question', question: 'Return 200 or 409?' } },
      }),
      run({ runId: REVIEW_RUN_ID, title: 'Fix drawer padding', status: RUN_STATUS.review, rung: 'needs-review', finishedAt: iso(-40_000) }),
      run({ runId: FAILED_RUN_ID, title: 'Sync OpenAPI docs', status: RUN_STATUS.failed, rung: 'failed', error: 'Schema mismatch', finishedAt: iso(-50_000) }),
      run({ runId: 'run-work-1', title: 'Migrate queries', status: RUN_STATUS.running, rung: 'running', currentStepId: 'implement' }),
      ...extraTasks,
    ],
  })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/activity']}>
        <ActivitySupervisionView
          projects={[proj]}
          now={NOW}
          global
          grouped={false}
          projectOrder={['acme']}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

describe('ActivityTriageDrawer inline resolution', () => {
  it('opens the live AskCard in the triage drawer and closes after answering without leaving Activity', async () => {
    const calls = mockApi()
    renderView()

    // Zero-item Open requests and Just now panels do not render when empty.
    expect(document.querySelector('[data-slot="activity-open-requests"]')).toBeNull()
    expect(document.querySelector('[data-slot="activity-just-now"]')).toBeNull()

    const answerBtn = screen.getByRole('button', { name: 'Answer' })
    fireEvent.click(answerBtn)

    const drawer = await screen.findByRole('dialog')
    expect(within(drawer).getByText('Webhook idempotency')).toBeTruthy()
    expect(await within(drawer).findByText('Return 200 or 409?')).toBeTruthy()
    // The drawer body is the Question view: the context above the pinned card.
    expect(drawer.querySelector('[data-slot="question-view"] [data-slot="ask-context"]')?.textContent).toContain('Stripe retries duplicate webhook events.')
    expect(drawer.querySelector('[data-slot="question-view-card"] [data-slot="ask-card"]')).not.toBeNull()
    // The run's wait carries no card (`questionWaits` is false): no Needs you tab, so the task.
    expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(taskHref(ASK_RUN_ID))

    // Single-select one-tap answer posts directly to the target project's run messages endpoint.
    fireEvent.click(within(drawer).getByRole('button', { name: '200 OK' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls).toContain(`POST /api/v1/p/acme/runs/${ASK_RUN_ID}/messages`)
  })

  it('opens the ReviewPanel in the triage drawer and accepts changes on the target project', async () => {
    const calls = mockApi()
    renderView()

    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Review the changes before anything lands.')).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(taskHref(REVIEW_RUN_ID))
    expect(drawer.querySelector('[data-slot="activity-triage-scroll"] [data-slot="question-view"]')).toBeNull()
    fireEvent.click(within(drawer).getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls).toContain(`POST /api/v1/p/acme/runs/${REVIEW_RUN_ID}/finish`)
  })

  it('opens failure details in the triage drawer and archives the failed task', async () => {
    const calls = mockApi()
    renderView()

    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }))
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Schema mismatch at /v1/activity')).toBeTruthy()
    expect(within(drawer).getByText('Failure details')).toBeTruthy()
    expect(within(drawer).getByRole('button', { name: 'Archive' })).toBeTruthy()
    expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(taskHref(FAILED_RUN_ID))
    fireEvent.click(within(drawer).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls).toContain(`POST /api/v1/p/acme/runs/${FAILED_RUN_ID}/archive`)
  })

  it('shows the Question view for a Needs answer row whose run shows the Needs you tab, and Open task opens that tab', async () => {
    const calls = mockApi()
    renderView([run({
      runId: CARD_RUN_ID, title: 'Pick an approach', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-20_000), detail: { reason: 'question', question: 'Which approach should I take?' } },
    })])

    fireEvent.click(within(document.querySelector(`[data-activity-card="${CARD_RUN_ID}"]`) as HTMLElement).getByRole('button', { name: 'Answer' }))
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Which approach should I take?')).toBeTruthy()
    await waitFor(() => expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(`${taskHref(CARD_RUN_ID)}/needs-you`))

    // The context scrolls in its own region and the card sits in the pinned slot under it.
    const view = drawer.querySelector('[data-slot="question-view"]')
    expect(view?.querySelector('[data-slot="question-view-context"] [data-slot="ask-context"]')?.textContent).toContain('Context paragraph 40.')
    expect(view?.querySelector('[data-slot="question-view-card"] [data-slot="ask-card"]')).not.toBeNull()
    // The drawer's own body never scrolls the Question view: no padded scroller holds it.
    expect(drawer.querySelector('[data-slot="activity-triage-scroll"]')).toBeNull()
    expect(drawer.querySelector('[data-slot="activity-triage-body"]')?.className).not.toMatch(/overflow-y-auto/)
    // The card keeps today's controls: the options, fold for reading context, and no `Write a reply` mode.
    expect(within(drawer).getByRole('button', { name: 'Minimal' })).toBeTruthy()
    expect(drawer.querySelector('[data-slot="ask-mode-reply"]')).toBeNull()
    expect(within(drawer).queryByRole('textbox', { name: /reply/i })).toBeNull()
    fireEvent.click(within(drawer).getByRole('button', { name: /^Needs your answer/ }))
    expect(view?.querySelector('[data-slot="ask-card"]')?.getAttribute('data-folded')).toBe('true')
    fireEvent.click(within(drawer).getByRole('button', { name: /Which approach should I take\?/ }))
    expect(view?.querySelector('[data-slot="ask-card"]')?.getAttribute('data-folded')).toBe('false')

    fireEvent.click(within(drawer).getByRole('button', { name: 'Minimal' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls).toContain(`POST /api/v1/p/acme/runs/${CARD_RUN_ID}/messages`)
  })

  it('keeps the quick reply body for a Needs you row and for a question with no card, and Open task opens the task', async () => {
    mockApi()
    MOCK_ROUTES[`GET /api/v1/p/acme/runs/${ASK_RUN_ID}/history-context`] = () => jsonResponse({ asOfSeq: 1, contextEvents: [] })
    try {
      renderView([run({ runId: RESPOND_RUN_ID, title: 'Tidy the changelog', status: RUN_STATUS.waiting, rung: 'needs-you' })])

      fireEvent.click(screen.getByRole('button', { name: 'Respond' }))
      let drawer = await screen.findByRole('dialog')
      const respond = await within(drawer).findByLabelText('Reply to task')
      expect(respond.closest('[data-slot="activity-quick-reply"]')?.textContent).toContain('Your turn to reply or finish the task.')
      expect(within(drawer).getByRole('button', { name: 'Send reply' })).toBeTruthy()
      expect(within(drawer).getByRole('button', { name: 'Finish task' })).toBeTruthy()
      expect(drawer.querySelector('[data-slot="activity-triage-scroll"] [data-slot="activity-quick-reply"]')).not.toBeNull()
      expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(taskHref(RESPOND_RUN_ID))
      fireEvent.click(within(drawer).getByRole('button', { name: 'Close triage drawer' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

      // A question whose card the transcript does not hold: the quick reply, with the question as its prompt.
      fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
      drawer = await screen.findByRole('dialog')
      const fallback = await within(drawer).findByLabelText('Reply to task')
      expect(fallback.closest('[data-slot="activity-quick-reply"]')?.textContent).toContain('Return 200 or 409?')
      expect(drawer.querySelector('[data-slot="question-view"]')).toBeNull()
      expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(taskHref(ASK_RUN_ID))
    } finally {
      MOCK_ROUTES[`GET /api/v1/p/acme/runs/${ASK_RUN_ID}/history-context`] = ASK_HISTORY_CONTEXT
    }
  })

  it('preserves live worker rows on Attention roots, refetches Q2 after Q1, and marks externally resolved tasks', async () => {
    let questionRound = 1
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://cockpit.test').pathname
      if (path === '/api/v1/providers/status') return jsonResponse({ claude: { installed: true, authenticated: true } })
      if (path === '/api/v1/accounts') return jsonResponse({ accounts: [] })
      if (path === `/api/v1/p/acme/runs/${ASK_RUN_ID}`) {
        return jsonResponse({ id: ASK_RUN_ID, title: 'Webhook idempotency', task: 'Webhook', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [], sessionActive: true, finishBlocked: null })
      }
      if (path === `/api/v1/p/acme/runs/${ASK_RUN_ID}/history-context`) {
        const q = questionRound === 1
          ? { requestId: 'ask-1', header: 'Q1', question: 'First question?', options: [{ label: 'Opt A' }, { label: 'Opt A2' }] }
          : { requestId: 'ask-2', header: 'Q2', question: 'Second question?', options: [{ label: 'Opt B' }, { label: 'Opt B2' }] }
        return jsonResponse({ asOfSeq: questionRound, contextEvents: [{ seq: questionRound, ts: iso(-10_000), type: 'ask.requested', requestId: q.requestId, questions: [{ header: q.header, question: q.question, options: q.options }] }] })
      }
      if (path === `/api/v1/p/acme/runs/${ASK_RUN_ID}/messages` && init?.method === 'POST') {
        questionRound = 2
        return jsonResponse({ ok: true })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 404)
    })
    const client = createQueryClient()
    seedRunners(client)
    const makeProj = (question: string | null) => project({
      projectId: 'acme', name: 'acme',
      tasks: [run({
        runId: ASK_RUN_ID, title: 'Webhook idempotency',
        status: question ? RUN_STATUS.waiting : RUN_STATUS.running,
        rung: question ? 'needs-you' : 'running',
        ...(question ? { wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-30_000), detail: { reason: 'question', question } } } : {}),
        workers: [worker({ runId: 'w-live', title: 'Background parser', status: RUN_STATUS.running })],
      })],
    })
    const ui = (p: ReturnType<typeof makeProj>) => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/activity']}>
          <ActivitySupervisionView projects={[p]} now={NOW} global grouped={false} projectOrder={['acme']} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(ui(makeProj('First question?')))
    expect(document.querySelector('[data-activity-card="run-ask-1"] [data-slot="activity-worker"][data-run="w-live"]')).not.toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Opt A' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    view.rerender(ui(makeProj('Second question?')))
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    expect(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Opt B' })).toBeTruthy()

    // Leaving Attention externally replaces stale controls with a resolved notice.
    view.rerender(ui(makeProj(null)))
    expect(document.querySelector('[data-slot="activity-triage-resolved"]')).not.toBeNull()
  })

  it('cancels an in-flight cold detail GET when a worker starts so stale finishBlocked:null never enables Accept', async () => {
    let detailCalls = 0
    let resolveFirst!: (res: Response) => void
    const firstPending = new Promise<Response>((resolve) => { resolveFirst = resolve })
    fetchMock.mockImplementation(async (input) => {
      const path = new URL(String(input), 'http://cockpit.test').pathname
      if (path === '/api/v1/providers/status') return jsonResponse({ claude: { installed: true, authenticated: true } })
      if (path === '/api/v1/accounts') return jsonResponse({ accounts: [] })
      if (path === `/api/v1/p/acme/runs/${REVIEW_RUN_ID}/diff`) return new Response('', { status: 200 })
      if (path === `/api/v1/p/acme/runs/${REVIEW_RUN_ID}`) {
        detailCalls += 1
        if (detailCalls === 1) return firstPending
        return jsonResponse({ id: REVIEW_RUN_ID, title: 'Fix drawer padding', task: 'Fix', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.review, createdAt: iso(-90_000), tokensUsed: 0, steps: [], sessionActive: false, finishBlocked: '1 live worker still running' })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 404)
    })
    const client = createQueryClient()
    seedRunners(client)
    const makeProj = (hasWorker: boolean) => project({
      projectId: 'acme', name: 'acme', inReview: 1,
      tasks: [run({
        runId: REVIEW_RUN_ID, title: 'Fix drawer padding', status: RUN_STATUS.review, rung: 'needs-review', finishedAt: iso(-40_000),
        workers: hasWorker ? [worker({ runId: 'w-new', title: 'Child worker', status: RUN_STATUS.running })] : [],
      })],
    })
    const ui = (p: ReturnType<typeof makeProj>) => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/activity']}>
          <ActivitySupervisionView projects={[p]} now={NOW} global grouped={false} projectOrder={['acme']} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(ui(makeProj(false)))
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    await waitFor(() => expect(detailCalls).toBe(1))

    // Worker starts while the first GET is still in flight; then the first GET resolves with stale finishBlocked: null.
    view.rerender(ui(makeProj(true)))
    resolveFirst(jsonResponse({ id: REVIEW_RUN_ID, title: 'Fix drawer padding', task: 'Fix', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.review, createdAt: iso(-90_000), tokensUsed: 0, steps: [], sessionActive: false, finishBlocked: null }))

    await waitFor(() => expect(detailCalls).toBe(2))
    const drawer = await screen.findByRole('dialog')
    await waitFor(() => expect(within(drawer).getByText('Review the changes before anything lands.')).toBeTruthy())
    expect(within(drawer).queryByRole('button', { name: 'Accept' })).toBeNull()
  })

  it('opens the shared supervisor card stack in the triage drawer and submits a card inline', async () => {
    const cardId = '00000000-0000-4000-8000-0000000000c5'
    const openPhase = 'open' as const
    const submittedPhase = 'submitted' as const
    const cardRecord = { id: cardId, kind: 'manual', authority: 'supervisor' as const, blocking: false, notify: 'always' as const, phase: openPhase, title: 'Confirm prod cutover', payload: {}, createdAt: iso(-20_000), updatedAt: iso(-20_000), createdByRunId: 'run-card-done' }
    const calls = mockApi()
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://cockpit.test').pathname
      const key = `${init?.method ?? 'GET'} ${path}`
      calls.push(key)
      if (key === 'GET /api/v1/p/acme/runs/run-card-done') {
        return jsonResponse({ id: 'run-card-done', title: 'Cutover task', task: 'Cutover', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.done, createdAt: iso(-60_000), tokensUsed: 0, steps: [], cards: [cardRecord] })
      }
      if (key === `POST /api/v1/p/acme/runs/run-card-done/cards/${cardId}/submit`) {
        return jsonResponse({ submitted: true, card: { ...cardRecord, phase: submittedPhase }, resumed: true })
      }
      return (MOCK_ROUTES[key] ?? (() => jsonResponse({ error: `unexpected ${path}` }, 404)))()
    })
    renderView([run({
      runId: 'run-card-done', title: 'Cutover task', status: RUN_STATUS.done, rung: 'done', finishedAt: iso(-10_000),
      openCards: [{ id: cardId, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'always', phase: openPhase, title: 'Confirm prod cutover' }],
    })])
    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }))
    const drawer = await screen.findByRole('dialog')
    const submitBtn = await within(drawer).findByRole('button', { name: 'Done & continue: Confirm prod cutover' })
    expect(within(drawer).getByRole('link', { name: /Open task/ }).getAttribute('href')).toBe(`${taskHref('run-card-done')}/needs-you`)
    fireEvent.click(submitBtn)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(calls).toContain(`POST /api/v1/p/acme/runs/run-card-done/cards/${cardId}/submit`)
  })

  it('renders open supervisor cards alongside QuestionView for tasks awaiting squawk_ask', async () => {
    const cardId = '00000000-0000-4000-8000-0000000000c6'
    const openPhase = 'open' as const
    const cardRecord = { id: cardId, kind: 'manual', authority: 'supervisor' as const, blocking: false, notify: 'while-open' as const, phase: openPhase, title: 'Verify feature flag', payload: {}, createdAt: iso(-20_000), updatedAt: iso(-20_000), createdByRunId: CARD_RUN_ID }
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://cockpit.test').pathname
      const key = `${init?.method ?? 'GET'} ${path}`
      if (key === `GET /api/v1/p/acme/runs/${CARD_RUN_ID}`) {
        return jsonResponse({
          id: CARD_RUN_ID, title: 'Pick an approach', task: 'Pick', workflow: 'quick-task', runner: 'claude',
          status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [], sessionActive: true, finishBlocked: null,
          waits: [makeHumanWait({ registeredAt: iso(-30_000), askSeq: 7, context: LONG_CONTEXT, questions: CARD_QUESTIONS })],
          cards: [cardRecord],
          cardUis: { [cardId]: { view: { id: 'checklist' } } },
        })
      }
      return (MOCK_ROUTES[key] ?? (() => jsonResponse({ error: `unexpected ${path}` }, 404)))()
    })
    renderView([run({
      runId: CARD_RUN_ID, title: 'Pick an approach', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-20_000), detail: { reason: 'question', question: 'Which storage backend?' } },
      openCards: [{ id: cardId, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: openPhase, title: 'Verify feature flag' }],
    })])
    fireEvent.click(screen.getAllByRole('button', { name: 'Answer' })[1]!)
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Verify feature flag')).toBeTruthy()
    expect(within(drawer).getByText('Which approach should I take?')).toBeTruthy()
  })

  // A run whose open cards hold a question is a Needs answer row, with a question wait or without
  // one (`squawk_ask` lives in its card, hearsay-tools/squawk#5226).
  it.each(['answer', 'card'] as const)('loads the ask for a run with a question card (%s wait), draws AskCard without Write a reply, and submits via the card route', async (recordKind) => {
    const qId = '00000000-0000-4000-8000-000000000088'
    const openPhase = 'open' as const
    const questions = [{ id: 'db', header: 'Storage', question: 'Which storage backend?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }]
    const qCard = {
      id: qId, kind: 'question', authority: 'supervisor' as const, blocking: true, notify: 'while-open' as const,
      phase: openPhase, title: 'Storage', context: 'Pick one backend.',
      payload: { questions, askSeq: 7, askRequestId: 'ask-card-1' },
      createdAt: iso(-20_000), updatedAt: iso(-20_000), createdByRunId: CARD_RUN_ID,
    }
    const cardUis = {
      [qId]: {
        view: { id: 'question' },
        tabLabel: 'Question',
        submitLabel: 'Answer',
        fields: [{
          id: 'q_0', type: 'single_select' as const, label: 'Which storage backend?', header: 'Storage',
          options: [{ value: 'SQLite', label: 'SQLite' }, { value: 'Postgres', label: 'Postgres' }],
          allowFreeText: true, required: true,
        }],
      },
    }
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === `/api/v1/p/acme/runs/${CARD_RUN_ID}`) {
        return jsonResponse({
          id: CARD_RUN_ID, title: 'Pick an approach', task: 'Pick', workflow: 'quick-task', runner: 'claude',
          status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [], sessionActive: true, finishBlocked: null,
          waits: [makeHumanWait({ registeredAt: iso(-30_000), askSeq: 7, context: 'Pick one backend.', questions })],
          cards: [qCard],
          cardUis,
        })
      }
      if (path === `/api/v1/p/acme/runs/${CARD_RUN_ID}/history-context`) {
        return jsonResponse({
          asOfSeq: 7,
          contextEvents: [{ seq: 7, ts: iso(-30_000), type: 'ask.requested', requestId: 'ask-card-1', context: 'Pick one backend.', questions }],
        })
      }
      if (init?.method === 'POST' && path === `/api/v1/p/acme/runs/${CARD_RUN_ID}/cards/${qId}/submit`) {
        return jsonResponse({ submitted: true, card: { ...qCard, phase: 'submitted' }, resumed: true })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 404)
    })
    renderView([run({
      runId: CARD_RUN_ID, title: 'Pick an approach', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: recordKind === 'answer'
        ? { kind: ACTIVITY_WAIT_KIND.human, since: iso(-20_000), detail: { reason: 'question', question: 'Which storage backend?' } }
        : { kind: ACTIVITY_WAIT_KIND.card, since: iso(-20_000), detail: { count: 1 } },
      openCards: [{ id: qId, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Storage' }],
    })])
    const triggers = screen.getAllByRole('button', { name: 'Answer' })
    fireEvent.click(triggers[triggers.length - 1]!)
    const drawer = await screen.findByRole('dialog')
    expect(await within(drawer).findByText('Which storage backend?')).toBeTruthy()
    expect(drawer.querySelectorAll('[data-slot="supervisor-card"][data-card-kind="question"]')).toHaveLength(1)
    expect(drawer.querySelectorAll('[data-slot="ask-card"]')).toHaveLength(1)
    expect(within(drawer).getByText('Pick one backend.')).toBeTruthy()
    expect(within(drawer).queryByRole('button', { name: 'Write a reply' })).toBeNull()

    fireEvent.click(within(drawer).getByRole('button', { name: 'Postgres' }))
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => init?.method === 'POST' && String(url).includes(`/cards/${qId}/submit`))).toBe(true),
    )
    const submitCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(String(submitCall[1]?.body))).toEqual({ values: { q_0: 'Postgres' } })
  })

  it('drops the answered ask instead of falling back to legacy QuestionView when a second blocking card stays open', async () => {
    const [qId, mId, openPhase] = ['00000000-0000-4000-8000-000000000089', '00000000-0000-4000-8000-000000000090', 'open' as const]
    const questions = [{ id: 'db', header: 'Storage', question: 'Which storage backend?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }]
    const qCard = { id: qId, kind: 'question', authority: 'supervisor' as const, blocking: true, notify: 'while-open' as const, phase: openPhase, title: 'Storage', payload: { questions, askSeq: 7, askRequestId: 'ask-card-2' }, createdAt: iso(-20_000), updatedAt: iso(-20_000), createdByRunId: CARD_RUN_ID }
    const mCard = { id: mId, kind: 'manual', authority: 'supervisor' as const, blocking: true, notify: 'while-open' as const, phase: openPhase, title: 'Confirm rollback', payload: {}, createdAt: iso(-19_000), updatedAt: iso(-19_000), createdByRunId: CARD_RUN_ID }
    let answered = false
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === `/api/v1/p/acme/runs/${CARD_RUN_ID}`) return jsonResponse({ id: CARD_RUN_ID, title: 'Pick an approach', task: 'Pick', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [], sessionActive: true, finishBlocked: null, waits: answered ? [] : [makeHumanWait({ registeredAt: iso(-30_000), askSeq: 7, questions })], cards: answered ? [{ ...qCard, phase: 'submitted' }, mCard] : [qCard, mCard], cardUis: answered ? { [mId]: { view: { id: 'checklist' } } } : { [qId]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [{ id: 'q_0', type: 'single_select' as const, label: 'Which storage backend?', header: 'Storage', options: [{ value: 'SQLite', label: 'SQLite' }, { value: 'Postgres', label: 'Postgres' }], allowFreeText: true, required: true }] }, [mId]: { view: { id: 'checklist' } } } })
      if (path === `/api/v1/p/acme/runs/${CARD_RUN_ID}/history-context`) return jsonResponse({ asOfSeq: 7, contextEvents: [{ seq: 7, ts: iso(-30_000), type: 'ask.requested', requestId: 'ask-card-2', questions }] })
      if (init?.method === 'POST' && path === `/api/v1/p/acme/runs/${CARD_RUN_ID}/cards/${qId}/submit`) { answered = true; return jsonResponse({ submitted: true, card: { ...qCard, phase: 'submitted' }, resumed: false }) }
      return jsonResponse({ error: `unexpected ${path}` }, 404)
    })
    renderView([run({ runId: CARD_RUN_ID, title: 'Pick an approach', status: RUN_STATUS.waiting, rung: 'needs-you', wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-20_000), detail: { reason: 'question', question: 'Which storage backend?' } }, openCards: [{ id: qId, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Storage' }, { id: mId, kind: 'manual', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Confirm rollback' }] })])
    fireEvent.click(screen.getAllByRole('button', { name: 'Answer' }).at(-1)!)
    const drawer = await screen.findByRole('dialog')
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Postgres' }))
    await waitFor(() => expect(drawer.querySelector('[data-slot="ask-card"]')).toBeNull())
    expect(drawer.querySelector('[data-slot="question-view"]')).toBeNull()
    expect(within(drawer).getByText('Confirm rollback')).toBeTruthy()
  })

  it('lists every open question card in the Activity drawer with independent drafts and answers each on its own (hearsay-tools/squawk#5232)', async () => {
    const [q1Id, q2Id, openPhase] = ['00000000-0000-4000-8000-000000000091', '00000000-0000-4000-8000-000000000092', 'open' as const]
    const q1Questions = [
      { id: 'db', header: 'Storage', question: 'Which storage backend?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
      { id: 'region', header: 'Region', question: 'Which region?', options: [{ label: 'EU' }, { label: 'US' }] },
    ]
    const q2Questions = [
      { id: 'rollout', header: 'Rollout', question: 'Which rollout window?', options: [{ label: 'Canary' }, { label: 'Immediate' }] },
    ]
    const q1Card = { id: q1Id, kind: 'question', authority: 'supervisor' as const, blocking: true, notify: 'while-open' as const, phase: openPhase, title: 'Storage', context: 'Pick storage and region.', payload: { questions: q1Questions, askSeq: 7, askRequestId: 'ask-q1' }, createdAt: iso(-20_000), updatedAt: iso(-20_000), createdByRunId: CARD_RUN_ID }
    const q2Card = { id: q2Id, kind: 'question', authority: 'supervisor' as const, blocking: true, notify: 'while-open' as const, phase: openPhase, title: 'Rollout', context: 'Pick rollout window.', payload: { questions: q2Questions, askSeq: 9, askRequestId: 'ask-q2' }, createdAt: iso(-18_000), updatedAt: iso(-18_000), createdByRunId: CARD_RUN_ID }
    const cardUis = {
      [q1Id]: {
        view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer',
        fields: [
          { id: 'q_0', type: 'single_select' as const, label: 'Which storage backend?', header: 'Storage', options: [{ value: 'SQLite', label: 'SQLite' }, { value: 'Postgres', label: 'Postgres' }], allowFreeText: true, required: true },
          { id: 'q_1', type: 'single_select' as const, label: 'Which region?', header: 'Region', options: [{ value: 'EU', label: 'EU' }, { value: 'US', label: 'US' }], allowFreeText: true, required: true },
        ],
      },
      [q2Id]: {
        view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer',
        fields: [{ id: 'q_0', type: 'single_select' as const, label: 'Which rollout window?', header: 'Rollout', options: [{ value: 'Canary', label: 'Canary' }, { value: 'Immediate', label: 'Immediate' }], allowFreeText: true, required: true }],
      },
    }
    let q2Submitted = false
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === `/api/v1/p/acme/runs/${CARD_RUN_ID}`) {
        return jsonResponse({
          id: CARD_RUN_ID, title: 'Two open decisions', task: 'Ship', workflow: 'quick-task', runner: 'claude',
          status: RUN_STATUS.waiting, createdAt: iso(-60_000), tokensUsed: 0, steps: [], sessionActive: true, finishBlocked: null,
          waits: [],
          cards: q2Submitted ? [q1Card, { ...q2Card, phase: 'submitted' }] : [q1Card, q2Card],
          cardUis,
        })
      }
      if (init?.method === 'POST' && path === `/api/v1/p/acme/runs/${CARD_RUN_ID}/cards/${q2Id}/submit`) {
        q2Submitted = true
        return jsonResponse({ submitted: true, card: { ...q2Card, phase: 'submitted' }, resumed: false })
      }
      return jsonResponse({ error: `unexpected ${path}` }, 404)
    })
    renderView([run({
      runId: CARD_RUN_ID, title: 'Two open decisions', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.card, since: iso(-20_000), detail: { count: 2 } },
      openCards: [
        { id: q1Id, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Storage' },
        { id: q2Id, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Rollout' },
      ],
    })])
    fireEvent.click(screen.getAllByRole('button', { name: 'Answer' }).at(-1)!)
    const drawer = await screen.findByRole('dialog')
    const tabs = await within(drawer).findAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Question · Storage (required)',
      'Question · Rollout (required)',
    ])
    // Rendered directly from run.cards without fetching history-context.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/history-context'))).toBe(false)

    // Pick a draft on Q1, switch to Q2, answer Q2 -> drawer stays open on Q1 with Q1's draft intact.
    fireEvent.click(within(drawer).getByRole('button', { name: 'Postgres' }))
    fireEvent.click(tabs[1]!)
    expect(within(drawer).getByText('Pick rollout window.')).toBeTruthy()
    fireEvent.click(within(drawer).getByRole('button', { name: 'Canary' }))
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => init?.method === 'POST' && String(url).includes(`/cards/${q2Id}/submit`))).toBe(true),
    )
    await waitFor(() => expect(within(drawer).getByText('Pick storage and region.')).toBeTruthy())
    expect(within(drawer).getByRole('button', { name: 'Postgres' }).getAttribute('aria-pressed')).toBe('true')
  })
})
