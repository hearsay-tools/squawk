// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { CARD_OPEN_LIMIT } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import * as reload from '@/lib/version-reload'
import type { AskAnswerDelivery } from '@/routes/task-thread/ask-answer'
import { ThreadDecisionZone, useSessionCards } from '@/routes/task-thread/decision-zone'
import type { ThreadAsk, ThreadState } from '@/routes/task-thread/thread-state'
import { jsonResponse } from '@/test/fetch-routes'
import { openQuestionWait } from '@/test/run-summary-fixture'
import { RUNNERS_PATH, RUNNERS_RESPONSE, seedRunners } from '@/test/runners.testkit'
import {
  CARD_VIEWS,
  CardViewErrorBoundary,
  answersToQuestionCardValues,
  cardViewFor,
  fieldsView,
  questionView,
} from './index'

const fetchMock = vi.fn<typeof fetch>()

const CARD_OPEN: SupervisorCard['phase'] = 'open'
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted'
const CARD_VERSION = '2026-12-09T10:00:00.000Z'

const makeRun = (over: Partial<ApiRun> = {}): ApiRun => ({
  id: 'run-views-1', title: 'Rollout plan', task: 'Coordinate rollout', workflow: 'quick-task', runner: 'claude',
  status: RUN_STATUS.waiting, createdAt: '2026-12-09T10:00:00.000Z', tokensUsed: 0, archived: false, steps: [], waits: [openQuestionWait()], ...over,
})

const makeCard = (id: string, over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: CARD_OPEN,
  title: 'Verify rollout', payload: {}, createdAt: '2026-12-09T10:00:00.000Z', updatedAt: CARD_VERSION, createdByRunId: 'run-views-1', ...over,
})

const singleAsk: ThreadAsk = {
  kind: 'ask', id: 'ask-single-1', askSeq: 5, context: 'Staging is green and ready for cutover.', resolved: false,
  questions: [{ header: 'Target', question: 'Which environment should receive this release?', options: [{ label: 'Staging', description: 'Safe soak' }, { label: 'Prod', description: 'Live traffic' }] }],
}

const steppedAsk: ThreadAsk = {
  kind: 'ask', id: 'ask-stepped-1', askSeq: 8, context: 'Two rollout decisions before deploy.', resolved: false,
  questions: [
    { header: 'Target', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
    {
      header: 'Suites',
      question: 'Which suites must run?',
      options: [{ label: 'Unit' }, { label: 'E2E' }],
      multiSelect: true,
    },
  ],
}

const singleQuestionUi: CardUiDescriptor = {
  view: { id: 'question' },
  tabLabel: 'Question',
  submitLabel: 'Answer',
  dismissLabel: 'Dismiss',
  fields: [
    {
      id: 'q_0',
      type: 'single_select',
      label: 'Which environment should receive this release?',
      header: 'Target',
      options: [{ value: 'Staging', label: 'Staging' }, { value: 'Prod', label: 'Prod' }],
      allowFreeText: true,
      required: true,
    },
  ],
}

const steppedQuestionUi: CardUiDescriptor = {
  view: { id: 'question' },
  tabLabel: 'Question',
  submitLabel: 'Answer',
  dismissLabel: 'Dismiss',
  fields: [
    {
      id: 'q_0',
      type: 'single_select',
      label: 'Deploy target?',
      header: 'Target',
      options: [{ value: 'Staging', label: 'Staging' }, { value: 'Prod', label: 'Prod' }],
      allowFreeText: true,
      required: true,
    },
    {
      id: 'q_1',
      type: 'multi_select',
      label: 'Which suites must run?',
      header: 'Suites',
      options: [{ value: 'Unit', label: 'Unit' }, { value: 'E2E', label: 'E2E' }],
      allowFreeText: true,
      required: true,
    },
  ],
}

function makeDelivery(over: Partial<AskAnswerDelivery> = {}): AskAnswerDelivery {
  return {
    mode: 'live',
    isPending: false,
    send: vi.fn().mockResolvedValue(undefined),
    ...over,
  }
}

function renderWithApp(ui: React.ReactNode) {
  const client = seedRunners(createQueryClient())
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  const holds = vi.spyOn(reload, 'holdUnsentDraft')
  return () => {
    cleanup()
    // Question drafts outlive their views. Release this test's page holds before the next page.
    for (const result of holds.mock.results) if (result.type === 'return') result.value()
    if (scroll) Object.defineProperty(Element.prototype, 'scrollIntoView', scroll)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    resetCardDockMemoryForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    expect(reload.hasUnsentInput()).toBe(false)
  }
})

describe('cardViewFor registry and fallbacks', () => {
  const qCard = makeCard('00000000-0000-4000-8000-000000000101', {
    kind: 'question',
    blocking: true,
    context: singleAsk.context,
    payload: { askRequestId: singleAsk.id, askSeq: singleAsk.askSeq, questions: singleAsk.questions },
  })

  it('falls back to fields for absent view, unknown id, prototype keys, invalid props, and empty question payload', () => {
    expect(cardViewFor(qCard, undefined).view).toBe(fieldsView)
    expect(cardViewFor(qCard, { fields: [] }).view).toBe(fieldsView)
    expect(cardViewFor(qCard, { fields: [], view: { id: 'nonexistent-view' } }, { ask: singleAsk }).view).toBe(fieldsView)
    expect(cardViewFor(qCard, { fields: [], view: { id: 'toString' } }, { ask: singleAsk }).view).toBe(fieldsView)
    expect(cardViewFor(qCard, { fields: [], view: { id: 'question', props: { extra: 1 } } }, { ask: singleAsk }).view).toBe(fieldsView)
    const emptyQuestionsCard = { ...qCard, payload: { askRequestId: 'other-ask', askSeq: 99, questions: [] } }
    expect(cardViewFor(emptyQuestionsCard, singleQuestionUi, undefined).view).toBe(fieldsView)
    expect(cardViewFor(emptyQuestionsCard, singleQuestionUi, { ask: singleAsk }).view).toBe(fieldsView)
    // A valid question card renders questionView directly from its own payload with no host.ask.
    expect(cardViewFor(qCard, singleQuestionUi, undefined).view).toBe(questionView)
    expect(cardViewFor(qCard, singleQuestionUi, { ask: singleAsk }).view).toBe(questionView)
  })

  // The store redacts a payload string that looks like a secret (`ask-<uuid>` holds `sk-…`): the card
  // still draws its ask, which it records by `askSeq` too (hearsay-tools/squawk#5226).
  it('draws the question view for its ask by askSeq when the card holds a redacted askRequestId', () => {
    const redacted = { ...qCard, payload: { ...qCard.payload, askRequestId: 'a[REDACTED]' } }
    expect(cardViewFor(redacted, singleQuestionUi, { ask: singleAsk }).view).toBe(questionView)
  })

  it('maps single-select, multi-select, custom Other, open text, and additionalComment onto card values', () => {
    const values = answersToQuestionCardValues(
      [
        ...steppedAsk.questions,
        { header: 'Notes', question: 'Extra notes?' },
      ],
      steppedQuestionUi.fields,
      {
        selections: { 0: ['Staging'], 1: ['Unit'] },
        otherAnswers: { 1: 'Smoke', 2: 'Watch latency' },
        additionalComment: 'Deploy after 14:00',
      },
    )
    expect(values).toEqual({
      q_0: 'Staging',
      q_1: ['Unit', 'Smoke'],
      q_2: 'Watch latency',
      additionalComment: 'Deploy after 14:00',
    })
  })
})

describe('task-launch view and the upgrade reload guard', () => {
  it('holds the reload only for an edit of the prefilled task, not for the agent\'s prefill', async () => {
    const cardId = '00000000-0000-4000-8000-000000000081'
    const fields: CardUiDescriptor['fields'] = [
      { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Coordinate phase 1', multiline: true, required: true },
      { id: 'engine', type: 'engine', label: 'Agent', runner: 'claude' },
    ]
    fetchMock.mockImplementation(async (input) => {
      const path = String(input)
      if (path === '/api/v1/providers/status') return jsonResponse({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] })
      if (path === RUNNERS_PATH) return jsonResponse(RUNNERS_RESPONSE)
      if (path.endsWith('/config')) return jsonResponse({ defaultRunner: 'claude', defaultModels: {}, modelsLocked: false })
      if (path.startsWith('/api/v1/models?runner=claude')) return jsonResponse({ runner: 'claude', models: [], source: 'unavailable', stale: false })
      return jsonResponse({})
    })
    renderWithApp(
      <SupervisorCardStack
        run={makeRun({
          status: RUN_STATUS.running,
          waits: [],
          cards: [makeCard(cardId, { kind: 'start_task', authority: 'operator', title: 'Epic phase coordinator' })],
          cardUis: { [cardId]: { view: { id: 'task-launch' }, submitLabel: 'Start task', fields } },
        })}
        projectId="acme"
      />,
    )
    const editor = screen.getByLabelText('Task prompt') as HTMLTextAreaElement
    expect(editor.value).toBe('Coordinate phase 1')
    expect(reload.hasUnsentInput()).toBe(false)
    fireEvent.change(editor, { target: { value: 'Coordinate phase 1, then 2' } })
    await waitFor(() => expect(reload.hasUnsentInput()).toBe(true))
    fireEvent.change(editor, { target: { value: 'Coordinate phase 1' } })
    await waitFor(() => expect(reload.hasUnsentInput()).toBe(false))
    cleanup()
    expect(reload.hasUnsentInput()).toBe(false)
  })

  it('renders a skill field in Execution settings and shows it in execution-summary when start_task specifies skill', () => {
    const cardId = '00000000-0000-4000-8000-000000000082'
    const fields: CardUiDescriptor['fields'] = [
      { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Work issue 42', multiline: true, required: true },
      { id: 'title', type: 'text', label: 'Title', defaultValue: 'Issue 42' },
      { id: 'skill', type: 'text', label: 'Skill', defaultValue: 'dev-flow', placeholder: 'Skill name' },
      { id: 'worktree', type: 'toggle', label: 'Worktree', defaultValue: true },
      { id: 'autonomous', type: 'toggle', label: 'Autonomous', defaultValue: false },
    ]
    const { container } = renderWithApp(
      <SupervisorCardStack
        run={makeRun({
          status: RUN_STATUS.running,
          waits: [],
          cards: [makeCard(cardId, { kind: 'start_task', authority: 'operator', title: 'Run dev-flow' })],
          cardUis: { [cardId]: { view: { id: 'task-launch' }, submitLabel: 'Start task', fields } },
        })}
        projectId="acme"
      />,
    )
    expect(container.querySelector('[data-slot="execution-summary"]')?.textContent).toContain('dev-flow')
    const skillInput = screen.getByLabelText('Skill') as HTMLInputElement
    expect(skillInput.value).toBe('dev-flow')
    cleanup()
  })
})

describe('SupervisorCardStack card views and question view', () => {
  it('draws AskCard for an ask-linked question card and submits a one-tap option via the card route', async () => {
    const qId = '00000000-0000-4000-8000-000000000201'
    const qCard = makeCard(qId, {
      kind: 'question',
      blocking: true,
      title: 'Target',
      context: singleAsk.context,
      payload: { askRequestId: singleAsk.id, askSeq: singleAsk.askSeq, questions: singleAsk.questions },
    })
    const replyDelivery = makeDelivery()
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...qCard, phase: CARD_SUBMITTED }, resumed: true }))

    const { container } = renderWithApp(
      <SupervisorCardStack
        run={makeRun({ cards: [qCard], cardUis: { [qId]: singleQuestionUi } })}
        projectId="acme"
        host={{ ask: singleAsk, replyDelivery }}
      />,
    )

    expect(container.querySelector('[data-slot="ask-card"]')).toBeTruthy()
    expect(container.querySelector('[data-slot="ask-show-context"]')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Write a reply' })).toBeTruthy()

    fireEvent.click(screen.getByRole('option', { name: /Prod/ }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`/cards/${qId}/submit`)
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ updatedAt: CARD_VERSION, values: { q_0: 'Prod' } })
    expect(replyDelivery.send).not.toHaveBeenCalled()
  })

  it('submits every step of a question card in Needs you beside a second blocking card', async () => {
    const qId = '00000000-0000-4000-8000-000000000202'
    const mId = '00000000-0000-4000-8000-000000000203'
    const qCard = makeCard(qId, {
      kind: 'question',
      blocking: true,
      title: 'Target · Suites',
      context: steppedAsk.context,
      payload: { askRequestId: steppedAsk.id, askSeq: steppedAsk.askSeq, questions: steppedAsk.questions },
    })
    const mCard = makeCard(mId, { blocking: true, title: 'Confirm rollback window' })
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...qCard, phase: CARD_SUBMITTED }, resumed: false }))

    const { container } = renderWithApp(
      <SupervisorCardStack
        run={makeRun({ cards: [qCard, mCard], cardUis: { [qId]: steppedQuestionUi } })}
        projectId="acme"
        host={{ ask: steppedAsk, needsYou: { key: 'k', cardId: qId, clear: () => {} } }}
      />,
    )

    // Needs you shows the context above the card with step pills; without a reply delivery there is no Write a reply.
    expect(container.querySelector('[data-slot="ask-context"]')?.textContent).toContain('Two rollout decisions')
    expect(container.querySelector('[data-slot="ask-step-pills"]')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Write a reply' })).toBeNull()
    expect(screen.getByText('2 required before the task resumes')).toBeTruthy()

    fireEvent.click(screen.getByRole('option', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('option', { name: 'Unit' }))
    fireEvent.click(screen.getByRole('option', { name: 'E2E' }))
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      updatedAt: CARD_VERSION,
      values: { q_0: 'Staging', q_1: ['Unit', 'E2E'] },
    })
  })

  it('shows card-route refusal error inside AskCard and keeps chosen selections', async () => {
    const qId = '00000000-0000-4000-8000-000000000299'
    const qCard = makeCard(qId, { kind: 'question', blocking: true, title: 'Target · Suites', payload: { askRequestId: steppedAsk.id, askSeq: steppedAsk.askSeq, questions: steppedAsk.questions } })
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Card is already submitted' }, 409))
    renderWithApp(<SupervisorCardStack run={makeRun({ cards: [qCard], cardUis: { [qId]: steppedQuestionUi } })} projectId="acme" host={{ ask: steppedAsk, replyDelivery: makeDelivery() }} />)
    fireEvent.click(screen.getByRole('option', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('option', { name: 'Unit' }))
    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    expect(await screen.findByText(/Card is already submitted/)).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Unit' }).getAttribute('aria-selected')).toBe('true')
  })

  it('shows the "& continue" submit label on a settled task and submits even when replyDelivery has no session', async () => {
    const qId = '00000000-0000-4000-8000-000000000204'
    const qCard = makeCard(qId, {
      kind: 'question',
      blocking: false,
      notify: 'always',
      title: 'Target · Suites',
      context: steppedAsk.context,
      payload: { askRequestId: steppedAsk.id, askSeq: steppedAsk.askSeq, questions: steppedAsk.questions },
    })
    fetchMock.mockResolvedValue(jsonResponse({
      submitted: true,
      card: { ...qCard, phase: CARD_SUBMITTED },
      resumed: false,
      resumeRefusal: 'no_session',
    }))

    renderWithApp(
      <SupervisorCardStack
        run={makeRun({
          status: RUN_STATUS.done,
          cards: [qCard],
          cardUis: { [qId]: { ...steppedQuestionUi, submitLabel: 'Answer & continue' } },
        })}
        projectId="acme"
        host={{
          ask: steppedAsk,
          replyDelivery: makeDelivery({ mode: 'unavailable', blockedBy: 'no-session', reason: 'No session.' }),
        }}
      />,
    )

    fireEvent.click(screen.getByRole('option', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('option', { name: 'Unit' }))
    const btn = screen.getByRole('button', { name: 'Answer & continue' }) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Dismiss: Target · Suites' })).toBeTruthy()
    fireEvent.click(btn)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(document.querySelector('[data-slot="card-resume-notice"]')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss: Target · Suites' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(`/cards/${qId}/dismiss`))).toBe(true))
  })

  it('falls back to the submittable generic field grid for unknown view, invalid props, missing ask, and throwing view', async () => {
    const unknownId = '00000000-0000-4000-8000-000000000211'
    const badPropsId = '00000000-0000-4000-8000-000000000212'
    const noAskId = '00000000-0000-4000-8000-000000000213'

    const makeQ = (id: string, title: string, extraPayload: Record<string, unknown> = {}) =>
      makeCard(id, {
        kind: 'question',
        blocking: true,
        title,
        payload: { questions: singleAsk.questions, ...extraPayload },
      })

    const unknownCard = makeQ(unknownId, 'Unknown view card', { askRequestId: singleAsk.id })
    const badPropsCard = makeQ(badPropsId, 'Bad props card', { askRequestId: singleAsk.id })
    const noAskCard = makeCard(noAskId, {
      kind: 'question',
      blocking: true,
      title: 'No ask card',
      payload: { questions: [] },
    })

    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...noAskCard, phase: CARD_SUBMITTED }, resumed: true }))

    const { container } = renderWithApp(
      <SupervisorCardStack
        run={makeRun({
          cards: [unknownCard, badPropsCard, noAskCard],
          cardUis: {
            [unknownId]: { ...singleQuestionUi, view: { id: 'does-not-exist' } },
            [badPropsId]: { ...singleQuestionUi, view: { id: 'question', props: { invalid: true } } },
            [noAskId]: { ...singleQuestionUi, view: { id: 'question' } },
          },
        })}
        projectId="acme"
        host={{ ask: singleAsk }}
      />,
    )

    expect(container.querySelectorAll('[data-slot="ask-card"]')).toHaveLength(0)
    // Only one card is open at a time in the dock; switch through all three fallback cards.
    expect(container.querySelectorAll('[data-slot="card-fields"]')).toHaveLength(1)
    expect(container.querySelector(`[data-card-id="${unknownId}"]`)).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /Bad props card/ }))
    expect(container.querySelector(`[data-card-id="${badPropsId}"] [data-slot="card-fields"]`)).toBeTruthy()

    // Submit the question card without an ask through the generic field grid.
    fireEvent.click(screen.getByRole('tab', { name: /No ask card/ }))
    const noAskArticle = container.querySelector(`[data-card-id="${noAskId}"]`) as HTMLElement
    fireEvent.click(noAskArticle.querySelector('button[aria-pressed]')!)
    fireEvent.click(noAskArticle.querySelector('[data-action="card-submit"]')!)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(`/cards/${noAskId}/submit`)
  })

  it('catches a throwing view inside CardViewErrorBoundary and falls back to the submittable fields view', async () => {
    const qId = '00000000-0000-4000-8000-000000000214'
    const qCard = makeCard(qId, {
      kind: 'question',
      blocking: true,
      title: 'Broken view card',
      context: singleAsk.context,
      payload: { askRequestId: singleAsk.id, askSeq: singleAsk.askSeq, questions: singleAsk.questions },
    })
    const throwingOpen = () => {
      throw new Error('view render exploded')
    }
    const spyError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const originalOpen = CARD_VIEWS.question!.Open
    ;(CARD_VIEWS.question as { Open: typeof originalOpen }).Open = throwingOpen
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...qCard, phase: CARD_SUBMITTED }, resumed: true }))

    try {
      const { container } = renderWithApp(
        <SupervisorCardStack
          run={makeRun({ cards: [qCard], cardUis: { [qId]: singleQuestionUi } })}
          projectId="acme"
          host={{ ask: singleAsk }}
        />,
      )

      expect(container.querySelector('[data-slot="card-fields"]')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /Staging/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Answer: Broken view card' }))
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ updatedAt: CARD_VERSION, values: { q_0: 'Staging' } })
    } finally {
      ;(CARD_VIEWS.question as { Open: typeof originalOpen }).Open = originalOpen
      spyError.mockRestore()
    }
  })

  it('keeps answer controls for a pending ask without a card (pre-cards run and 5-card-limit run)', async () => {
    const replyDelivery = makeDelivery()

    // 1. Pre-cards run (cards omitted)
    const preCards = renderWithApp(
      <SupervisorCardStack
        run={makeRun({ cards: undefined })}
        projectId="acme"
        host={{ ask: singleAsk, replyDelivery }}
      />,
    )
    expect(preCards.container.querySelector('[data-slot="ask-card"]')).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: /Staging/ }))
    await waitFor(() => expect(replyDelivery.send).toHaveBeenCalledWith('Target: Staging', undefined, singleAsk.askSeq))
    expect(fetchMock).not.toHaveBeenCalled()
    preCards.unmount()

    // 2. Run at CARD_OPEN_LIMIT with 5 non-question checklist cards + uncovered pending ask
    const fiveCards = Array.from({ length: CARD_OPEN_LIMIT }, (_, idx) =>
      makeCard(`00000000-0000-4000-8000-00000000030${idx}`, { title: `Manual item ${idx + 1}` }),
    )
    const fiveCardUis = Object.fromEntries(
      fiveCards.map((c) => [c.id, { view: { id: 'checklist' }, submitLabel: 'Done', fields: [] } satisfies CardUiDescriptor]),
    )
    const limitDelivery = makeDelivery()
    const fullRun = renderWithApp(
      <SupervisorCardStack
        run={makeRun({ id: 'run-limit-5', cards: fiveCards, cardUis: fiveCardUis })}
        projectId="acme"
        host={{ ask: singleAsk, replyDelivery: limitDelivery }}
      />,
    )
    // Blocking standalone ask opens first; the 5 manual items share the To do 5 tab.
    expect(fullRun.container.querySelector('[data-slot="ask-card"]')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /To do\s*5/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('option', { name: /Prod/ }))
    await waitFor(() => expect(limitDelivery.send).toHaveBeenCalledWith('Target: Prod', undefined, singleAsk.askSeq))
    // Switching to To do reveals all 5 manual items.
    fireEvent.click(screen.getByRole('tab', { name: /To do\s*5/ }))
    expect(fullRun.container.querySelectorAll('[data-slot="supervisor-card"]')).toHaveLength(CARD_OPEN_LIMIT)
  })

  it('keeps the plain thread composer visible alongside question cards, submits Write a reply per card, and sends plain messages with no askSeq (hearsay-tools/squawk#5232)', async () => {
    const q1Id = '00000000-0000-4000-8000-000000000401'
    const q2Id = '00000000-0000-4000-8000-000000000402'
    const q1Card = makeCard(q1Id, {
      kind: 'question',
      blocking: true,
      title: 'Target',
      context: 'Staging is green.',
      payload: { askRequestId: singleAsk.id, askSeq: 5, questions: singleAsk.questions },
    })
    const q2Card = makeCard(q2Id, {
      kind: 'question',
      blocking: true,
      title: 'Suites',
      context: 'Pick verification suites.',
      payload: { askRequestId: 'ask-second-2', askSeq: 9, questions: steppedAsk.questions },
    })
    const run = makeRun({
      id: 'run-multi-question',
      cards: [q1Card, q2Card],
      cardUis: { [q1Id]: singleQuestionUi, [q2Id]: steppedQuestionUi },
    })
    const reply = makeDelivery()
    const emptyThread: ThreadState = { turns: [], streaming: null, activeTools: [], pendingPermissions: [], activity: [] } as unknown as ThreadState
    fetchMock.mockImplementation(async () => jsonResponse({ delivered: true }))

    const zoneProps = {
      thread: emptyThread, pendingQuestions: 3,
      scroll: { pillVisible: false } as never, onJump: vi.fn(), onShowOrigin: vi.fn(), sessionOpen: true,
      attention: { bucket: 'waiting', tone: 'pending', shape: 'solid', pulse: false } as never, queued: false,
      continuable: false, continueAction: { startsNewConversation: false, providerPending: false, continueWith: vi.fn(), pills: null } as never,
      stopAction: { stop: vi.fn(), stopping: false } as never, finishAction: { mutateAsync: vi.fn(), isPending: false } as never,
      needsAnswer: true, sendMessage: { mutateAsync: vi.fn() } as never, reply, providerBlocked: false,
      providerReason: undefined, removedRunnerNotice: undefined,
    }
    function Session() {
      const cards = useSessionCards(run, undefined, zoneProps.onShowOrigin)
      return <><ThreadDecisionZone {...zoneProps} run={run} cards={cards} />{cards.form}</>
    }
    const { container } = renderWithApp(<Session />)

    // Two distinct dock tabs appear for the two open question cards.
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Question · Target (required)',
      'Question · Suites (required)',
    ])

    // Full card uniformity: the plain thread composer stays visible even while a question card is in Options mode.
    const composerSlot = container.querySelector('[data-slot="thread-composer-slot"]') as HTMLElement
    expect(composerSlot.hidden).toBe(false)

    // Switch Q1 to Write a reply and type a draft; switch to Q2, pick an option and type a separate reply draft.
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Wait until morning.' } })

    fireEvent.click(tabs[1]!)
    fireEvent.click(screen.getByRole('option', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', '')
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Run unit only.' } })

    // Switching back to Q1 restores Q1's own reply draft.
    fireEvent.click(tabs[0]!)
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Wait until morning.')

    // Sending a plain composer message sends with NO askSeq (spec R4) and leaves both card drafts intact.
    const composerTextarea = composerSlot.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(composerTextarea, { target: { value: 'Check main status first' } })
    fireEvent.keyDown(composerTextarea, { key: 'Enter' })
    await waitFor(() => expect(reply.send).toHaveBeenCalledWith('Check main status first', []))
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Wait until morning.')

    // Submitting Write a reply on Q1 posts ONLY Q1's askSeq (5) and advances to Q2 with Q2's draft intact.
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => {
        if (init?.method !== 'POST' || !String(url).includes('/messages')) return false
        const body = JSON.parse(String(init.body)) as { text?: string; askSeq?: number }
        return body.text === 'Wait until morning.' && body.askSeq === 5
      })).toBe(true),
    )
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Run unit only.'),
    )
  })

  it('hides Write a reply on a question card without askSeq so it cannot send an unbound message', () => {
    const noSeqCard = makeCard('00000000-0000-4000-8000-000000000499', {
      kind: 'question',
      blocking: false,
      title: 'Notes',
      payload: { askRequestId: 'ask-no-seq', questions: singleAsk.questions },
    })
    const run = makeRun({
      id: 'run-no-seq-question',
      cards: [noSeqCard],
      cardUis: { [noSeqCard.id]: singleQuestionUi },
    })
    renderWithApp(
      <SupervisorCardStack
        run={run}
        host={{ replyDelivery: makeDelivery() }}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Write a reply' })).toBeNull()
    expect(screen.getByRole('option', { name: /Staging/ })).toBeTruthy()
  })

  it('resets CardViewErrorBoundary when resetKey changes', () => {
    const spyError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const Explode = ({ boom }: { boom: boolean }) => {
      if (boom) throw new Error('boom')
      return <p>Healthy</p>
    }
    const { rerender } = render(
      <CardViewErrorBoundary resetKey="card-1:question" fallback={<p>Fallback</p>}>
        <Explode boom />
      </CardViewErrorBoundary>,
    )
    expect(screen.getByText('Fallback')).toBeTruthy()
    rerender(
      <CardViewErrorBoundary resetKey="card-2:question" fallback={<p>Fallback</p>}>
        <Explode boom={false} />
      </CardViewErrorBoundary>,
    )
    expect(screen.getByText('Healthy')).toBeTruthy()
    spyError.mockRestore()
  })
})
