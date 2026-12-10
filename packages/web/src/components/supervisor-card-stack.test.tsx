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
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { hasCardCoveringHostAsk } from '@/components/card-views'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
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

const fullRun = (run: Pick<ApiRun, 'id' | 'status' | 'cards' | 'cardUis'>): ApiRun => ({
  title: 'Task',
  task: 'Task',
  workflow: 'quick-task',
  runner: 'claude',
  createdAt: '2025-12-06T10:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...run,
})

const renderStack = (run: Pick<ApiRun, 'id' | 'status' | 'cards' | 'cardUis'>, onAllResolved?: () => void) =>
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SupervisorCardStack run={fullRun(run)} projectId="acme" onAllResolved={onAllResolved} />
    </QueryClientProvider>,
  )

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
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
          <SupervisorCardStack run={fullRun({ id: 'run-sync', status: RUN_STATUS.running, cards: [c1], cardUis: makeUi('alpha') })} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect((screen.getByPlaceholderText('Custom value…') as HTMLInputElement).value).toBe('alpha')
    rerender(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SupervisorCardStack run={fullRun({ id: 'run-sync', status: RUN_STATUS.running, cards: [c1], cardUis: makeUi('beta') })} />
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

  it('persists question card answers in shared draft across remounts and supports folding via the question view', () => {
    const qId = '00000000-0000-4000-8000-000000000063'
    const ask: ThreadAsk = {
      kind: 'ask',
      id: 'ask-draft-1',
      askSeq: 99,
      resolved: false,
      questions: [
        { header: 'Target', question: 'Deploy target?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
        { header: 'Regions', question: 'Which regions?', options: [{ label: 'EU' }, { label: 'US' }], multiSelect: true },
      ],
    }
    const qCard = card(qId, {
      kind: 'question',
      blocking: true,
      notify: 'while-open',
      title: 'Target',
      payload: {
        askRequestId: ask.id,
        askSeq: ask.askSeq,
        questions: ask.questions,
      },
    })
    const cardUis: Record<string, CardUiDescriptor> = {
      [qId]: {
        view: { id: 'question' },
        tabLabel: 'Question',
        submitLabel: 'Answer',
        fields: [
          { id: 'q_0', type: 'single_select', label: 'Deploy target?', header: 'Target', options: [{ value: 'Staging', label: 'Staging' }, { value: 'Prod', label: 'Prod' }], allowFreeText: true, required: true },
          { id: 'q_1', type: 'multi_select', label: 'Which regions?', header: 'Regions', options: [{ value: 'EU', label: 'EU' }, { value: 'US', label: 'US' }], allowFreeText: true, required: true },
        ],
      },
    }
    const run = fullRun({ id: 'run-draft', status: RUN_STATUS.waiting, cards: [qCard], cardUis })
    const queryClient = createQueryClient()
    const onFoldChange = vi.fn()
    const { rerender, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SupervisorCardStack
            run={run}
            host={{ ask, fold: { folded: false, onFoldChange } }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Staging' }))
    fireEvent.click(screen.getByRole('button', { name: /Needs your answer/ }))
    expect(onFoldChange).toHaveBeenCalledWith(true)

    rerender(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SupervisorCardStack
            run={run}
            host={{ ask, fold: { folded: true, onFoldChange } }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Deploy target\?/ }))
    expect(onFoldChange).toHaveBeenCalledWith(false)
    unmount()

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SupervisorCardStack
            run={run}
            host={{ ask }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Staging' }).getAttribute('aria-pressed')).toBe('true')
    // Unrelated direct question card must not suppress a different pending ask's standalone fallback.
    const unrelatedCards = [card('00000000-0000-4000-8000-000000000064', { kind: 'question', payload: { questions: [] } })]
    expect(hasCardCoveringHostAsk(unrelatedCards, { ...ask, id: 'ask-other', askSeq: 9 })).toBe(false)
    expect(hasCardCoveringHostAsk([qCard], ask)).toBe(true)
  })
})

const START_ID = '00000000-0000-4000-8000-000000000071'
const LONG_CONTEXT = 'Epic context with a [link](https://example.com/epic) and many more words. '.repeat(12)

const startFields: CardUiDescriptor['fields'] = [
  { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Coordinate phase 1', placeholder: 'Describe the task', multiline: true, detail: true, required: true },
  { id: 'title', type: 'text', label: 'Title', defaultValue: 'Phase 1', detail: true },
  { id: 'workflow', type: 'text', label: 'Workflow', defaultValue: 'campaign', detail: true },
  { id: 'engine', type: 'engine', label: 'Agent', runner: 'claude', model: 'claude-custom-9', effort: 'high' },
  { id: 'worktree', type: 'toggle', label: 'Worktree', description: 'Changes stay in a separate working copy.', defaultValue: true },
  { id: 'autonomous', type: 'toggle', label: 'Autonomous', description: 'Let the agent proceed without prompts', defaultValue: false },
]

function renderStartCard(over: Partial<SupervisorCard> = {}, fields = startFields) {
  const startCard = card(START_ID, { kind: 'start_task', authority: 'operator', title: 'Epic phase coordinator', ...over })
  return renderStack({
    id: 'run-start',
    status: RUN_STATUS.running,
    cards: [startCard],
    cardUis: { [START_ID]: { submitLabel: 'Start', fields } },
  })
}

function stubStartFetch() {
  const submitted = card(START_ID, { kind: 'start_task', phase: CARD_SUBMITTED })
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input)
    if (init?.method === 'POST') return jsonResponse({ submitted: true, card: submitted, resumed: false })
    if (path === '/api/v1/providers/status') return jsonResponse({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] })
    if (path === RUNNERS_PATH) return jsonResponse(RUNNERS_RESPONSE)
    if (path.endsWith('/config')) return jsonResponse({ defaultRunner: 'claude', defaultModels: {}, modelsLocked: false })
    if (path.startsWith('/api/v1/models?runner=claude')) return jsonResponse({ runner: 'claude', models: [], source: 'unavailable', stale: false })
    return jsonResponse({})
  })
}

function stubPhone() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

describe('SupervisorCardStack start_task layout', () => {
  it('submits the engine value the pills show and reads the toggles as one list of switch rows', async () => {
    stubStartFetch()
    const { container } = renderStartCard()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    const toggles = container.querySelector('[data-slot="card-toggles"]') as HTMLElement
    expect(within(toggles).getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual(['Worktree', 'Autonomous'])
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(2)
    expect(toggles.querySelectorAll('label')).toHaveLength(2)
    fireEvent.click(within(toggles).getByRole('switch', { name: 'Autonomous' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start: Epic phase coordinator' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: Record<string, unknown> }
    expect(body.values).toEqual({
      task: 'Coordinate phase 1',
      title: 'Phase 1',
      workflow: 'campaign',
      engine: { runner: 'claude', model: 'claude-custom-9', effort: 'high' },
      worktree: true,
      autonomous: true,
    })
  })

  it('names the runner the pills show when the card proposes none', async () => {
    stubStartFetch()
    renderStartCard({}, startFields.map((field) => (field.type === 'engine' ? { id: 'engine', type: 'engine', label: 'Agent' } : field)))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Start: Epic phase coordinator' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: { engine: unknown } }
    expect(body.values.engine).toEqual({ runner: 'claude' })
  })

  it('keeps Start disabled until the provider status answers and the engine value is what the pills show', async () => {
    stubStartFetch()
    const settled = fetchMock.getMockImplementation()!
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/api/v1/providers/status') await gate
      return settled(input, init)
    })
    renderStartCard({}, startFields.map((field) => (field.type === 'engine' ? { ...field, runner: 'codex' } : field)))
    const start = screen.getByRole('button', { name: 'Start: Epic phase coordinator' }) as HTMLButtonElement
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/v1/providers/status')).toBe(true))
    expect(start.disabled).toBe(true)
    release()
    await waitFor(() => expect(start.disabled).toBe(false))
    fireEvent.click(start)
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: { engine: { runner: string } } }
    expect(body.values.engine.runner).toBe('claude')
  })

  it('reads the config of the card\'s project, not of the active one', async () => {
    stubStartFetch()
    renderStartCard()
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/p/acme/') && String(input).endsWith('/config'))).toBe(true))
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/v1/config')).toBe(false)
  })

  it('follows new proposed defaults when an open card is updated in place', async () => {
    stubStartFetch()
    const client = createQueryClient()
    const startCard = card(START_ID, { kind: 'start_task', authority: 'operator', title: 'Epic phase coordinator' })
    const stack = (fields: CardUiDescriptor['fields']) => (
      <QueryClientProvider client={client}>
        <SupervisorCardStack
          run={fullRun({ id: 'run-start', status: RUN_STATUS.running, cards: [startCard], cardUis: { [START_ID]: { submitLabel: 'Start', fields } } })}
          projectId="acme"
        />
      </QueryClientProvider>
    )
    const { rerender } = render(stack(startFields))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model · claude-custom-9/ })).toBeTruthy())
    rerender(stack(startFields.map((field) => {
      if (field.type === 'engine') return { ...field, model: 'claude-custom-10' }
      if (field.id === 'task' && field.type === 'text') return { ...field, defaultValue: 'Coordinate phase 2' }
      return field
    })))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model · claude-custom-10/ })).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Start: Epic phase coordinator' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: Record<string, unknown> }
    expect(body.values.task).toBe('Coordinate phase 2')
    expect(body.values.engine).toEqual({ runner: 'claude', model: 'claude-custom-10', effort: 'high' })
  })

  it('draws detail fields inline on desktop', () => {
    stubStartFetch()
    const { container } = renderStartCard()
    expect(screen.getByLabelText(/Task prompt/)).toBeTruthy()
    expect(screen.getByLabelText('Title')).toBeTruthy()
    expect(container.querySelector('[data-slot="card-detail-preview"]')).toBeNull()
  })

  it('folds detail fields into one preview row and a bottom sheet on a phone', async () => {
    stubPhone()
    stubStartFetch()
    const { container } = renderStartCard()
    expect(screen.queryByLabelText(/Task prompt/)).toBeNull()
    const preview = container.querySelector('[data-slot="card-detail-preview"]') as HTMLButtonElement
    expect(container.querySelectorAll('[data-slot="card-detail-preview"]')).toHaveLength(1)
    expect(preview.textContent).toContain('Task prompt')
    expect(preview.textContent).toContain('Coordinate phase 1')

    fireEvent.click(preview)
    const dialog = await screen.findByRole('dialog', { name: 'Epic phase coordinator' })
    expect(within(dialog).getByLabelText('Title')).toBeTruthy()
    expect(within(dialog).getByLabelText('Workflow')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText(/Task prompt/), { target: { value: 'Edited in the sheet' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(preview.textContent).toContain('Edited in the sheet')
    await waitFor(() => expect(document.activeElement).toBe(preview))
  })

  it('marks an empty required detail field on the preview row and keeps Start disabled', () => {
    stubPhone()
    stubStartFetch()
    const fields = startFields.map((field) => (field.id === 'task' && field.type === 'text' ? { ...field, defaultValue: '' } : field))
    const { container } = renderStartCard({}, fields)
    const preview = container.querySelector('[data-slot="card-detail-preview"]') as HTMLButtonElement
    expect(preview.textContent).toContain('*')
    expect(preview.textContent).toContain('Describe the task')
    expect((screen.getByRole('button', { name: 'Start: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('clamps a long context on a phone, expands on demand, and keeps the Markdown out of the fold button', () => {
    stubPhone()
    stubStartFetch()
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
    const { container } = renderStartCard({ context: LONG_CONTEXT })
    const context = container.querySelector('[data-slot="card-context"]') as HTMLElement
    expect(context.firstElementChild?.className).toContain('line-clamp-3')
    const more = within(context).getByRole('button', { name: 'Show more' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(more.className).toContain('shrink-0')
    expect(more.querySelector('[data-streamdown="link"]')).toBeNull()
    fireEvent.click(more)
    expect(context.getAttribute('data-expanded')).toBe('true')
    expect(context.firstElementChild?.className ?? '').not.toContain('line-clamp')
    const less = within(context).getByRole('button', { name: 'Show less' })
    expect(less.getAttribute('aria-expanded')).toBe('true')
    expect(less.querySelector('[data-streamdown="link"]')).toBeNull()
    fireEvent.click(less)
    expect(within(context).getByRole('button', { name: 'Show more' })).toBeTruthy()
  })

  it('shows no fold row when the phone context fits in three lines', () => {
    stubPhone()
    stubStartFetch()
    const { container } = renderStartCard({ context: 'Short context.' })
    expect(within(container.querySelector('[data-slot="card-context"]') as HTMLElement).queryByRole('button')).toBeNull()
  })

  it('does not clamp context on desktop and skips dock CardContext for frame: own views', () => {
    stubStartFetch()
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
    const desktop = renderStartCard({ context: LONG_CONTEXT })
    expect(within(desktop.container.querySelector('[data-slot="card-context"]') as HTMLElement).queryByRole('button', { name: 'Show more' })).toBeNull()
    desktop.unmount()
    stubPhone()
    const ask: ThreadAsk = {
      kind: 'ask',
      id: 'ask-ctx-1',
      askSeq: 1,
      context: LONG_CONTEXT,
      resolved: false,
      questions: [{ header: 'Env', question: 'Target?', options: [{ label: 'A' }, { label: 'B' }] }],
    }
    const qCard = card(START_ID, {
      kind: 'question',
      blocking: true,
      context: LONG_CONTEXT,
      payload: { askRequestId: ask.id, askSeq: ask.askSeq, questions: ask.questions },
    })
    const question = render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <SupervisorCardStack
            run={fullRun({
              id: 'run-q-ctx',
              status: RUN_STATUS.waiting,
              cards: [qCard],
              cardUis: { [START_ID]: { view: { id: 'question' }, fields: [] } },
            })}
            host={{ ask }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(question.container.querySelector('[data-slot="card-context"]')).toBeNull()
    expect(question.container.querySelector('[data-slot="ask-card"]')).toBeTruthy()
  })
})
