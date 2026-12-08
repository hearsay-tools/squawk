// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { MemoryRouter } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { ProposedByLink } from '@/routes/task-thread/parent-task-link'
import { jsonResponse } from '@/test/fetch-routes'
import { hasOpenQuestionCard } from '@/lib/supervisor-cards'
import { SupervisorCardStack } from './supervisor-card-stack'

const fetchMock = vi.fn<typeof fetch>()
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted'
const CARD_SUBMITTING: SupervisorCard['phase'] = 'submitting'

const card = (id: string, over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id,
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Verify rollout',
  payload: {},
  createdAt: '2025-12-06T10:00:00.000Z',
  updatedAt: '2025-12-06T10:00:00.000Z',
  createdByRunId: 'run-1',
  ...over,
})

const renderStack = (run: Pick<ApiRun, 'id' | 'status' | 'cards' | 'cardUis'>, onAllResolved?: () => void) =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SupervisorCardStack run={run} projectId="acme" onAllResolved={onAllResolved} />
    </QueryClientProvider>,
  )

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SupervisorCardStack', () => {
  it('collapses cleanly with zero wrapper chrome when no open cards exist', () => {
    const { container } = renderStack({
      id: 'run-empty',
      status: RUN_STATUS.done,
      cards: [card('00000000-0000-4000-8000-000000000001', { phase: CARD_SUBMITTED })],
    })
    expect(container.firstChild).toBeNull()
  })

  it('renders blocking barrier, operator, and manual checklist groups in order with D1 labels and safe links', () => {
    const cards: SupervisorCard[] = [
      card('00000000-0000-4000-8000-000000000011', {
        title: 'Confirm DNS cutover',
        notify: 'always',
        context: 'Check **staging** before flipping.',
        payload: { url: 'https://status.example.com/deploy', linkLabel: 'Status page' },
      }),
      card('00000000-0000-4000-8000-000000000012', {
        kind: 'start_task',
        authority: 'operator',
        notify: 'always',
        title: 'Launch follow-up task',
        payload: { url: 'javascript:void(0)' },
      }),
      card('00000000-0000-4000-8000-000000000013', { blocking: true, title: 'Approve schema diff' }),
      card('00000000-0000-4000-8000-000000000014', { blocking: true, title: 'Approve migration window' }),
    ]
    const { container } = renderStack({ id: 'run-stack', status: RUN_STATUS.done, cards })
    const groups = [...container.querySelectorAll('[data-slot^="card-group-"]')].map((el) => el.getAttribute('data-slot'))
    expect(groups).toEqual(['card-group-blocking', 'card-group-operator', 'card-group-supervisor'])
    expect(screen.getByText('2 required items · task resumes when all 2 are done')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start & continue: Launch follow-up task' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Done & continue: Confirm DNS cutover' })).toBeTruthy()
    const blockingGroup = container.querySelector('[data-slot="card-group-blocking"]') as HTMLElement
    expect(within(blockingGroup).queryByRole('button', { name: /Dismiss/ })).toBeNull()
    const link = screen.getByRole('link', { name: /Status page/ })
    expect(link.getAttribute('href')).toBe('https://status.example.com/deploy')
    expect(container.querySelectorAll('[data-slot="card-link-pill"]')).toHaveLength(1)
    expect(screen.getByText('staging')).toBeTruthy()
  })

  it('prevents double-submission while submitting and preserves field input on 409 error', async () => {
    const c1 = card('00000000-0000-4000-8000-000000000021', {
      kind: 'start_task',
      authority: 'operator',
      title: 'Start follow-up',
      payload: { fields: [{ id: 'branch', type: 'text', label: 'Branch', defaultValue: 'main', required: true }] },
    })
    const c2 = card('00000000-0000-4000-8000-000000000022', { phase: CARD_SUBMITTING, title: 'Already running' })
    let rejectReq!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { rejectReq = resolve }))
    renderStack({ id: 'run-err', status: RUN_STATUS.running, cards: [c1, c2] })

    expect((screen.getByRole('button', { name: 'Submitting…: Already running' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Dismiss Already running' }) as HTMLButtonElement).disabled).toBe(true)
    const input = screen.getByLabelText(/Branch/) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'release/v2' } })
    const btn = screen.getByRole('button', { name: 'Start: Start follow-up' }) as HTMLButtonElement
    fireEvent.click(btn)
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    rejectReq(jsonResponse({ code: 'card_already_submitting', error: 'Card is already submitting.' }, 409))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already being submitted'))
    expect(input.value).toBe('release/v2')
  })

  it('surfaces a dismissible notice when submit succeeds with resumeRefusal', async () => {
    const c1 = card('00000000-0000-4000-8000-000000000031', { notify: 'always', title: 'Confirm release' })
    const onAllResolved = vi.fn()
    fetchMock.mockResolvedValue(jsonResponse({
      submitted: true,
      card: { ...c1, phase: CARD_SUBMITTED },
      resumed: false,
      resumeRefusal: 'no_session',
    }))
    renderStack({ id: 'run-refusal', status: RUN_STATUS.done, cards: [c1] }, onAllResolved)
    fireEvent.click(screen.getByRole('button', { name: 'Done & continue: Confirm release' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('no resumable agent session'))
    expect(onAllResolved).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('renders server-projected cardUis declarative fields (all 5 types) without duplicating manual link pills', async () => {
    const startId = '00000000-0000-4000-8000-000000000041'
    const manualId = '00000000-0000-4000-8000-000000000042'
    const cStart = card(startId, { kind: 'start_task', authority: 'operator', title: 'Launch triage', payload: { task: 'Audit logs' } })
    const cManual = card(manualId, { title: 'Open dashboard', payload: { url: 'https://status.example.com', linkLabel: 'Dashboard' } })
    const cardUis: Record<string, CardUiDescriptor> = {
      [startId]: {
        submitLabel: 'Launch',
        fields: [
          { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Audit logs', multiline: true, required: true },
          { id: 'effort', type: 'single_select', label: 'Effort', header: 'Effort', options: [{ value: 'low', label: 'Low', description: 'Fast' }, { value: 'high', label: 'High' }], defaultValue: 'low', allowFreeText: true },
          { id: 'tags', type: 'multi_select', label: 'Tags', allowFreeText: true, options: [{ value: 'ops', label: 'Ops' }, { value: 'sec', label: 'Sec' }], defaultValues: ['ops', 'alpha', 'beta'] },
          { id: 'worktree', type: 'toggle', label: 'Isolated worktree', description: 'Separate branch', defaultValue: true },
          { id: 'source', type: 'display', label: 'Source', value: 'Incident #9', href: 'https://example.com/inc/9' },
        ],
      },
      [manualId]: {
        submitLabel: 'Done',
        fields: [{ id: 'link', type: 'display', label: 'Dashboard', value: 'https://status.example.com', href: 'https://status.example.com' }],
      },
    }
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...cStart, phase: CARD_SUBMITTED }, resumed: false }))
    const { container } = renderStack({ id: 'run-ui', status: RUN_STATUS.running, cards: [cStart, cManual], cardUis })

    expect(screen.getByText('Fast')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Incident #9/ })).toBeTruthy()
    expect(container.querySelectorAll('[data-card-id="00000000-0000-4000-8000-000000000042"] [data-slot="card-fields"]')).toHaveLength(0)

    const [singleCustom, multiCustom] = screen.getAllByPlaceholderText('Custom value…') as [HTMLInputElement, HTMLInputElement]
    // Typing text that temporarily matches preset "high" keeps the custom draft intact
    fireEvent.change(singleCustom, { target: { value: 'high' } })
    expect(singleCustom.value).toBe('high')
    fireEvent.change(singleCustom, { target: { value: 'highlights' } })
    expect(singleCustom.value).toBe('highlights')
    fireEvent.click(screen.getByRole('button', { name: 'High' }))
    expect(singleCustom.value).toBe('')
    // Multi-select editing "alpha" -> "alpha2" preserves unrelated custom selection "beta"
    expect(multiCustom.value).toBe('alpha')
    fireEvent.change(multiCustom, { target: { value: 'alpha2' } })
    expect(multiCustom.value).toBe('alpha2')
    fireEvent.click(screen.getByRole('switch', { name: /Isolated worktree/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Launch: Launch triage' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { values: Record<string, unknown> }
    expect(body.values).toMatchObject({ task: 'Audit logs', effort: 'high', tags: ['ops', 'beta', 'alpha2'], worktree: false })
  })

  it('syncs custom select input when a keyed server update changes an untouched card default', async () => {
    const id = '00000000-0000-4000-8000-000000000051'
    const c1 = card(id, { kind: 'custom', authority: 'operator', title: 'Updateable' })
    const makeUi = (defaultValue: string): Record<string, CardUiDescriptor> => ({
      [id]: {
        submitLabel: 'Send',
        fields: [{ id: 'mode', type: 'single_select', label: 'Mode', options: [{ value: 'low', label: 'Low' }], defaultValue, allowFreeText: true }],
      },
    })
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...c1, phase: CARD_SUBMITTED }, resumed: false }))
    const qc = createQueryClient()
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SupervisorCardStack run={{ id: 'run-sync', status: RUN_STATUS.running, cards: [c1], cardUis: makeUi('alpha') }} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect((screen.getByPlaceholderText('Custom value…') as HTMLInputElement).value).toBe('alpha')
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SupervisorCardStack run={{ id: 'run-sync', status: RUN_STATUS.running, cards: [c1], cardUis: makeUi('beta') }} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect((screen.getByPlaceholderText('Custom value…') as HTMLInputElement).value).toBe('beta')
    fireEvent.click(screen.getByRole('button', { name: 'Send: Updateable' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ values: { mode: 'beta' } })
  })

  it('renders ProposedByLink provenance with link to proposing task', async () => {
    const proposerId = '00000000-0000-4000-8000-000000000099'
    fetchMock.mockResolvedValue(jsonResponse({ id: proposerId, title: 'Release coordinator', status: RUN_STATUS.done, workflow: 'quick-task', task: 't', createdAt: '2025-12-06T10:00:00.000Z', tokensUsed: 0, steps: [] }))
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <ProposedByLink id={proposerId} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    const link = await screen.findByRole('link', { name: 'Release coordinator' })
    expect(link.getAttribute('href')).toBe(`/tasks/${proposerId}`)
    expect(screen.getByText(/approved by operator/)).toBeTruthy()
  })

  it('renders question card with single-select, multi-select, and open text beside a blocking action card', async () => {
    const qId = '00000000-0000-4000-8000-000000000061'
    const mId = '00000000-0000-4000-8000-000000000062'
    const qCard = card(qId, {
      kind: 'question',
      blocking: true,
      notify: 'while-open',
      title: 'Target · Suites · Notes',
      context: 'Choose rollout preferences before cutover.',
      payload: {
        questions: [
          { id: 'env', header: 'Target', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
          { id: 'suites', header: 'Suites', question: 'Which suites?', options: [{ label: 'Unit' }, { label: 'E2E' }], multiSelect: true },
          { id: 'notes', header: 'Notes', question: 'Rollout notes?' },
        ],
      },
    })
    const mCard = card(mId, { blocking: true, title: 'Confirm rollback window' })
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...qCard, phase: CARD_SUBMITTED }, resumed: false }))
    renderStack({ id: 'run-q', status: RUN_STATUS.waiting, cards: [qCard, mCard] })

    expect(screen.getByText('2 required items · task resumes when all 2 are done')).toBeTruthy()
    const submitBtn = screen.getByRole('button', { name: 'Answer: Target · Suites · Notes' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: 'Unit' }))
    fireEvent.click(screen.getByRole('button', { name: 'E2E' }))
    expect(submitBtn.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Rollout notes/), { target: { value: 'Watch error budget' } })
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(submitBtn)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      values: { q_0: 'Staging', q_1: ['Unit', 'E2E'], q_2: 'Watch error budget' },
    })
  })

  it('persists question card answers in shared draft across remounts and supports folding', () => {
    const qId = '00000000-0000-4000-8000-000000000063'
    const qCard = card(qId, {
      kind: 'question',
      blocking: true,
      notify: 'while-open',
      title: 'Target',
      payload: {
        askRequestId: 'ask-draft-1',
        questions: [
          { header: 'Target', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
          { header: 'Regions', question: 'Which regions?', options: [{ label: 'EU' }, { label: 'US' }], multiSelect: true },
        ],
      },
    })
    const queryClient = createQueryClient()
    const onFoldChange = vi.fn()
    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <SupervisorCardStack
          run={{ id: 'run-draft', status: RUN_STATUS.waiting, cards: [qCard] }}
          questionAskId="ask-draft-1"
          questionFold={{ folded: false, onFoldChange }}
        />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Staging' }))
    const customInput = screen.getByLabelText('Custom value for Regions') as HTMLInputElement
    fireEvent.change(customInput, { target: { value: 'New ' } })
    expect(customInput.value).toBe('New ')
    fireEvent.change(customInput, { target: { value: 'New York' } })
    expect(customInput.value).toBe('New York')
    fireEvent.click(screen.getByRole('button', { name: 'Fold question' }))
    expect(onFoldChange).toHaveBeenCalledWith(true)

    rerender(
      <QueryClientProvider client={queryClient}>
        <SupervisorCardStack
          run={{ id: 'run-draft', status: RUN_STATUS.waiting, cards: [qCard] }}
          questionAskId="ask-draft-1"
          questionFold={{ folded: true, onFoldChange }}
        />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Target/ }))
    expect(onFoldChange).toHaveBeenCalledWith(false)
    unmount()

    render(
      <QueryClientProvider client={queryClient}>
        <SupervisorCardStack
          run={{ id: 'run-draft', status: RUN_STATUS.waiting, cards: [qCard] }}
          questionAskId="ask-draft-1"
        />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Staging' }).getAttribute('aria-pressed')).toBe('true')
    // Unrelated direct question card must not suppress a different pending ask's legacy fallback.
    const unrelatedRun = { cards: [card('00000000-0000-4000-8000-000000000064', { kind: 'question', payload: { questions: [] } })] }
    expect(hasOpenQuestionCard(unrelatedRun, { id: 'ask-other', askSeq: 9 })).toBe(false)
    expect(hasOpenQuestionCard({ cards: [qCard] }, { id: 'ask-draft-1', askSeq: 99 })).toBe(true)
  })
})
