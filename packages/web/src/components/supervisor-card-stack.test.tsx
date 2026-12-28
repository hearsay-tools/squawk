// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { MemoryRouter } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { chooseOption } from '@/test/option-select.testkit'
import { createQueryClient } from '@/api/query-client'
import { ProposedByLink } from '@/routes/task-thread/parent-task-link'
import { jsonResponse } from '@/test/fetch-routes'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { hasCardCoveringHostAsk } from '@/components/card-views'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { SupervisorCardStack } from './supervisor-card-stack'

const fetchMock = vi.fn<typeof fetch>()
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted'
const CARD_SUBMITTING: SupervisorCard['phase'] = 'submitting'

const CARD_VERSION = '2025-12-06T10:00:00.000Z'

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
  updatedAt: CARD_VERSION,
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

const renderStack = (run: Pick<ApiRun, 'id' | 'status' | 'cards' | 'cardUis'>) =>
  render(
    <MemoryRouter>
      <QueryClientProvider client={createQueryClient()}>
        <SupervisorCardStack run={fullRun(run)} projectId="acme" />
      </QueryClientProvider>
    </MemoryRouter>,
  )

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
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

  it('renders the dock strip with Needs you count, ordered tabs, blocking dots, barrier text, and To do checklist', () => {
    const mOptId = '00000000-0000-4000-8000-000000000011'
    const opId = '00000000-0000-4000-8000-000000000012'
    const blkOpId = '00000000-0000-4000-8000-000000000013'
    const blkManId = '00000000-0000-4000-8000-000000000014'
    const cards: SupervisorCard[] = [
      card(mOptId, {
        title: 'Confirm DNS cutover',
        notify: 'always',
        context: 'Check **staging** before flipping.',
        payload: { url: 'https://status.example.com/deploy', linkLabel: 'Status page' },
      }),
      card(opId, {
        kind: 'start_task',
        authority: 'operator',
        notify: 'always',
        title: 'Launch follow-up task',
        payload: { url: 'javascript:void(0)' },
      }),
      card(blkOpId, { kind: 'merge_pr', authority: 'operator', blocking: true, title: 'Approve schema diff' }),
      card(blkManId, { blocking: true, title: 'Approve migration window' }),
    ]
    const cardUis: Record<string, CardUiDescriptor> = {
      [mOptId]: { view: { id: 'checklist' }, submitLabel: 'Done', fields: [] },
      [blkManId]: { view: { id: 'checklist' }, submitLabel: 'Done', fields: [] },
      [opId]: { tabLabel: 'Start task', submitLabel: 'Start task', fields: [] },
      [blkOpId]: { tabLabel: 'Merge PR', submitLabel: 'Merge', fields: [] },
    }
    const { container } = renderStack({ id: 'run-stack', status: RUN_STATUS.done, cards, cardUis })

    expect(screen.getByText('Needs you · 4')).toBeTruthy()
    expect(screen.getByText('2 required before the task resumes')).toBeTruthy()
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Merge PR (required)',
      'Start task',
      'To do2 (required)',
    ])
    // Blocking Merge PR opens first on arrival; at most one card panel is open.
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]?.querySelector('[data-slot="card-dock-dot"]')).not.toBeNull()
    expect(tabs[1]?.querySelector('[data-slot="card-dock-dot"]')).toBeNull()
    expect(tabs[2]?.querySelector('[data-slot="card-dock-dot"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="supervisor-card"]')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull()

    // ArrowRight / ArrowLeft / Home / End move focus across the tablist.
    tabs[0]!.focus()
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    expect(document.activeElement).toBe(tabs[1])
    fireEvent.keyDown(tabs[1]!, { key: 'End' })
    expect(document.activeElement).toBe(tabs[2])
    fireEvent.keyDown(tabs[2]!, { key: 'Home' })
    expect(document.activeElement).toBe(tabs[0])

    // Clicking Start task opens Start task with D1 "& continue" copy and blocks unsafe javascript: link.
    fireEvent.click(tabs[1]!)
    expect(screen.getByRole('button', { name: 'Start task & continue: Launch follow-up task' })).toBeTruthy()
    expect(container.querySelectorAll('[data-slot="card-link-pill"]')).toHaveLength(0)

    // Clicking To do opens both manual items with the blocking one first, safe link pill, and Markdown context.
    fireEvent.click(tabs[2]!)
    const todoCards = [...container.querySelectorAll('[data-slot="card-dock-todo"] [data-slot="supervisor-card"]')]
    expect(todoCards.map((node) => node.getAttribute('data-card-id'))).toEqual([blkManId, mOptId])
    expect(screen.getByRole('button', { name: 'Done & continue: Confirm DNS cutover' })).toBeTruthy()
    const link = screen.getByRole('link', { name: /Status page/ })
    expect(link.getAttribute('href')).toBe('https://status.example.com/deploy')
    expect(screen.getByText('staging')).toBeTruthy()

    // Clicking the active To do tab folds the panel while keeping the strip.
    fireEvent.click(tabs[2]!)
    expect(container.querySelector('[data-slot="card-dock-panel"]')).toBeNull()
    expect(screen.getByText('Needs you · 4')).toBeTruthy()
  })

  it('prevents double-submission while submitting and preserves field input across tab switches and 409 error', async () => {
    const c1 = card('00000000-0000-4000-8000-000000000021', {
      kind: 'start_task',
      authority: 'operator',
      title: 'Start follow-up',
      payload: { fields: [{ id: 'branch', type: 'text', label: 'Branch', defaultValue: 'main', required: true }] },
    })
    const c2 = card('00000000-0000-4000-8000-000000000022', { phase: CARD_SUBMITTING, title: 'Already running' })
    let rejectReq!: (res: Response) => void
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { rejectReq = resolve }))
    renderStack({
      id: 'run-err',
      status: RUN_STATUS.running,
      cards: [c1, c2],
      cardUis: {
        [c1.id]: { tabLabel: 'Start task', fields: [{ id: 'branch', type: 'text', label: 'Branch', defaultValue: 'main', required: true }], submitLabel: 'Start' },
        [c2.id]: { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' },
      },
    })

    const input = screen.getByLabelText(/Branch/) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'release/v2' } })
    // Switch to To do to inspect the server-submitting card, then return — draft stays in the dock.
    fireEvent.click(screen.getByRole('tab', { name: /To do/ }))
    expect((screen.getByRole('button', { name: 'Submitting…: Already running' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Dismiss Already running' }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByRole('tab', { name: /Start task/ }))
    expect((screen.getByLabelText(/Branch/) as HTMLInputElement).value).toBe('release/v2')
    const btn = screen.getByRole('button', { name: 'Start: Start follow-up' }) as HTMLButtonElement
    fireEvent.click(btn)
    expect(btn.disabled).toBe(true)
    fireEvent.click(btn)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    rejectReq(jsonResponse({ code: 'card_already_submitting', error: 'Card is already submitting.' }, 409))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('already being submitted'))
    expect((screen.getByLabelText(/Branch/) as HTMLInputElement).value).toBe('release/v2')
  })

  it('surfaces a dismissible notice when submit succeeds with resumeRefusal and stays drawn with zero open cards', async () => {
    const c1 = card('00000000-0000-4000-8000-000000000031', { notify: 'always', title: 'Confirm release' })
    fetchMock.mockResolvedValue(jsonResponse({
      submitted: true,
      card: { ...c1, phase: CARD_SUBMITTED },
      resumed: false,
      resumeRefusal: 'no_session',
    }))
    const qc = createQueryClient()
    const { rerender, container } = render(
      <QueryClientProvider client={qc}>
        <SupervisorCardStack
          run={fullRun({ id: 'run-refusal', status: RUN_STATUS.done, cards: [c1] })}
          projectId="acme"
        />
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Done & continue: Confirm release' }))
    const notice = await screen.findByText(/no resumable agent session/)
    expect(notice.closest('[role="status"]')).not.toBeNull()

    // Even after the card closes on the run, the dock stays drawn while the notice is pending.
    rerender(
      <QueryClientProvider client={qc}>
        <SupervisorCardStack
          run={fullRun({ id: 'run-refusal', status: RUN_STATUS.done, cards: [{ ...c1, phase: CARD_SUBMITTED }] })}
          projectId="acme"
        />
      </QueryClientProvider>,
    )
    expect(screen.getByText(/no resumable agent session/)).toBeTruthy()
    expect(container.querySelector('[data-slot="card-dock-strip"]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }))
    expect(container.firstChild).toBeNull()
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
        view: { id: 'checklist' },
        submitLabel: 'Done',
        fields: [{ id: 'link', type: 'display', label: 'Dashboard', value: 'https://status.example.com', href: 'https://status.example.com' }],
      },
    }
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...cStart, phase: CARD_SUBMITTED }, resumed: false }))
    const { container } = renderStack({ id: 'run-ui', status: RUN_STATUS.running, cards: [cStart, cManual], cardUis })

    expect(screen.getByText('Fast')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Incident #9/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /To do/ }))
    const manual = container.querySelector<HTMLElement>(`[data-slot="supervisor-card"][data-card-id="${manualId}"]`)!
    expect(within(manual).getByRole('link', { name: 'Dashboard' }).getAttribute('href')).toBe('https://status.example.com')
    expect(manual.querySelector('[data-slot="card-fields"]')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Launch triage' }))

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

  it('draws a merge card with the select, side-by-side toggles, one folded Merge target and the pull request chip, and submits the folded values', async () => {
    const mergeId = '00000000-0000-4000-8000-000000000051'
    const url = 'https://github.com/open-mercato/cezar/pull/5381'
    const sha = 'abcdef0123456789abcdef0123456789abcdef01'
    const merge = card(mergeId, {
      kind: 'merge_pr',
      authority: 'operator',
      title: 'Merge the card change',
      pr: { owner: 'open-mercato', repo: 'cezar', number: 5381 },
    })
    const cardUis: Record<string, CardUiDescriptor> = {
      [mergeId]: {
        tabLabel: 'Merge PR',
        submitLabel: 'Merge',
        advancedLabel: 'Merge target',
        fields: [
          { id: 'method', type: 'single_select', label: 'Merge method', options: [{ value: '__default__', label: 'Repository default' }, { value: 'squash', label: 'Squash' }], defaultValue: '__default__' },
          { id: 'requirePassingChecks', type: 'toggle', label: 'Require passing checks', description: 'Merge only when CI checks are present and pass', defaultValue: true },
          { id: 'markReady', type: 'toggle', label: 'Mark draft ready', description: 'Promote a draft before the merge', defaultValue: true },
          { id: 'prUrl', type: 'text', label: 'PR URL', defaultValue: url, required: true, advanced: true },
          { id: 'expectedHeadRef', type: 'text', label: 'Expected branch', defaultValue: 'feature/fold', advanced: true },
          { id: 'expectedHeadSha', type: 'text', label: 'Expected head SHA', defaultValue: sha, advanced: true },
        ],
      },
    }
    fetchMock.mockResolvedValue(jsonResponse({ submitted: true, card: { ...merge, phase: CARD_SUBMITTED }, resumed: false }))
    const { container } = renderStack({ id: 'run-merge', status: RUN_STATUS.running, cards: [merge], cardUis })

    const shell = container.querySelector('[data-slot="supervisor-card"]')!
    expect(shell.querySelector('h3 + [data-slot="pr-chip"]')?.textContent).toContain('#5381')
    expect(shell.querySelector('[data-slot="card-link-pill"]')).toBeNull()
    const fold = shell.querySelector<HTMLDetailsElement>('[data-slot="card-options"]')!
    expect(fold.open).toBe(false)
    expect(within(fold).getByText('Merge target')).toBeTruthy()
    expect(fold.querySelector('[data-slot="card-options-summary"]')?.textContent).toBe(`open-mercato/cezar#5381 · feature/fold · ${sha.slice(0, 8)}`)
    expect(shell.querySelectorAll('[data-slot="card-toggles"] [role="switch"]')).toHaveLength(2)

    await chooseOption('Merge method', 'Squash')
    fireEvent.change(screen.getByLabelText('Expected branch'), { target: { value: 'release/2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Merge: Merge the card change' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { values: Record<string, unknown> }
    expect(body.values).toMatchObject({ method: 'squash', requirePassingChecks: true, markReady: true, prUrl: url, expectedHeadRef: 'release/2', expectedHeadSha: sha })
  })

  it('opens the Merge target fold on a card whose required PR URL is empty and keeps Merge disabled until it is filled', () => {
    const mergeId = '00000000-0000-4000-8000-000000000052'
    const merge = card(mergeId, { kind: 'merge_pr', authority: 'operator', title: 'Merge without target' })
    const { container } = renderStack({
      id: 'run-merge-empty',
      status: RUN_STATUS.running,
      cards: [merge],
      cardUis: {
        [mergeId]: {
          submitLabel: 'Merge',
          advancedLabel: 'Merge target',
          fields: [{ id: 'prUrl', type: 'text', label: 'PR URL', defaultValue: '', required: true, advanced: true }],
        },
      },
    })
    expect(container.querySelector<HTMLDetailsElement>('[data-slot="card-options"]')!.open).toBe(true)
    expect((screen.getByRole('button', { name: 'Merge: Merge without target' }) as HTMLButtonElement).disabled).toBe(true)
    expect(container.querySelector('[data-slot="pr-chip"]')).toBeNull()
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
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ updatedAt: CARD_VERSION, values: { mode: 'beta' } })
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
    const link = await screen.findByRole('link', { name: 'Proposed by task Release coordinator, approved by operator' })
    expect(link.getAttribute('href')).toBe(`/tasks/${proposerId}`)
    expect(link.textContent).toContain('Release coordinator')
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

    expect(screen.getByText('2 required before the task resumes')).toBeTruthy()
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
      updatedAt: CARD_VERSION,
      values: { q_0: 'Staging', q_1: ['Unit', 'E2E'], q_2: 'Watch error budget' },
    })
  })

  it('persists question card answers in shared draft across remounts and folds via the dock strip tab', () => {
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
    const { container, unmount } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SupervisorCardStack run={run} host={{ ask }} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    // Clicking the strip tab folds the card.
    fireEvent.click(screen.getByRole('option', { name: 'Staging' }))
    const tab = screen.getByRole('tab', { name: /Question/ })
    fireEvent.click(tab)
    expect(container.querySelector('[data-slot="ask-card"]')).toBeNull()
    expect(tab.getAttribute('aria-selected')).toBe('false')

    // Clicking the strip tab again reopens the question with the chosen draft intact.
    fireEvent.click(tab)
    expect(screen.getByRole('option', { name: 'Staging' }).getAttribute('aria-selected')).toBe('true')
    unmount()

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <SupervisorCardStack run={run} host={{ ask }} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    expect(screen.getByRole('option', { name: 'Staging' }).getAttribute('aria-selected')).toBe('true')
    // Unrelated direct question card must not suppress a different pending ask's standalone fallback.
    const unrelatedCards = [card('00000000-0000-4000-8000-000000000064', { kind: 'question', payload: { questions: [] } })]
    expect(hasCardCoveringHostAsk(unrelatedCards, { ...ask, id: 'ask-other', askSeq: 9 })).toBe(false)
    expect(hasCardCoveringHostAsk([qCard], ask)).toBe(true)
  })
})

const START_ID = '00000000-0000-4000-8000-000000000071'
const LONG_CONTEXT = 'Epic context with a [link](https://example.com/epic) and many more words. '.repeat(12)

const startFields: CardUiDescriptor['fields'] = [
  { id: 'task', type: 'text', label: 'Task prompt', defaultValue: 'Coordinate phase 1', placeholder: 'Describe the task', multiline: true, required: true },
  { id: 'title', type: 'text', label: 'Title', defaultValue: 'Phase 1' },
  { id: 'workflow', type: 'text', label: 'Workflow', defaultValue: 'campaign' },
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
    cardUis: { [START_ID]: { view: { id: 'task-launch' }, submitLabel: 'Start task', fields } },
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
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    const toggles = container.querySelector('[data-slot="card-toggles"]') as HTMLElement
    expect(within(toggles).getAllByRole('switch').map((el) => el.getAttribute('aria-label'))).toEqual(['Worktree', 'Autonomous'])
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(2)
    expect(toggles.querySelectorAll('label')).toHaveLength(2)
    fireEvent.click(within(toggles).getByRole('switch', { name: 'Autonomous' }))
    fireEvent.click(screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }))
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
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }))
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
    const start = screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement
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
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <SupervisorCardStack
            run={fullRun({ id: 'run-start', status: RUN_STATUS.running, cards: [startCard], cardUis: { [START_ID]: { view: { id: 'task-launch' }, submitLabel: 'Start task', fields } } })}
            projectId="acme"
          />
        </QueryClientProvider>
      </MemoryRouter>
    )
    const { rerender } = render(stack(startFields))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model · claude-custom-9/ })).toBeTruthy())
    rerender(stack(startFields.map((field) => {
      if (field.type === 'engine') return { ...field, model: 'claude-custom-10' }
      if (field.id === 'task' && field.type === 'text') return { ...field, defaultValue: 'Coordinate phase 2' }
      return field
    })))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Model · claude-custom-10/ })).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: Record<string, unknown> }
    expect(body.values.task).toBe('Coordinate phase 2')
    expect(body.values.engine).toEqual({ runner: 'claude', model: 'claude-custom-10', effort: 'high' })
  })

  it('draws the Composer, the pickers and a folded Execution settings disclosure on desktop', async () => {
    stubStartFetch()
    const { container } = renderStartCard()
    expect(container.querySelector('[data-slot="task-launch"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="composer"]')).not.toBeNull()
    expect(screen.getByLabelText('Task prompt')).toBeTruthy()
    expect(container.querySelector('[data-slot="card-detail-preview"]')).toBeNull()
    // No attachment button, no skill pick, no Plan first.
    expect(screen.queryByRole('button', { name: 'Attach files' })).toBeNull()
    expect(container.querySelector('input[type="file"]')).toBeNull()
    expect(screen.queryByText('Plan first')).toBeNull()
    const settings = container.querySelector('[data-slot="execution-options"]') as HTMLDetailsElement
    expect(settings.open).toBe(false)
    expect(within(settings).getByLabelText('Title')).toBeTruthy()
    expect(within(settings).getByLabelText('Workflow')).toBeTruthy()
    expect(settings.querySelector('[data-slot="execution-summary"]')?.textContent).toBe('campaign')
    // Typing in the editor writes the card's `task` value.
    fireEvent.change(screen.getByLabelText('Task prompt'), { target: { value: 'Edited in the editor' } })
    await waitFor(() => expect((screen.getByLabelText('Task prompt') as HTMLTextAreaElement).value).toBe('Edited in the editor'))
  })

  it('shows the task name once as the heading and in the tab, and follows the Title field', async () => {
    stubStartFetch()
    const { container } = renderStartCard({ title: 'Start: Epic phase coordinator' })
    const tab = () => container.querySelector('[data-slot="card-dock-tab"]')?.textContent
    const heading = () => container.querySelector('article h3')?.textContent
    expect(tab()).toBe('Phase 1')
    expect(heading()).toBe('Phase 1')
    expect(screen.getAllByText('Phase 1').filter((el) => el.tagName !== 'INPUT')).toHaveLength(2)
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Renamed task' } })
    await waitFor(() => expect(heading()).toBe('Renamed task'))
    expect(tab()).toBe('Renamed task')
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: '' } })
    await waitFor(() => expect(heading()).toBe('Epic phase coordinator'))
    expect(tab()).toBe('Epic phase coordinator')
  })

  it('lets the operator change Worktree and Autonomous independently in Execution settings', () => {
    stubStartFetch()
    renderStartCard()
    fireEvent.click(screen.getByText('Execution settings'))
    const worktree = screen.getByRole('switch', { name: 'Worktree', checked: true })
    const autonomous = screen.getByRole('switch', { name: 'Autonomous', checked: false })
    fireEvent.click(worktree)
    expect(worktree.getAttribute('aria-checked')).toBe('false')
    expect(autonomous.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(autonomous)
    expect(autonomous.getAttribute('aria-checked')).toBe('true')
    expect(worktree.getAttribute('aria-checked')).toBe('false')
  })

  it('offers the prompt templates of the card\'s project, not of the active one', async () => {
    stubStartFetch()
    const settled = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input)
      if (path.includes('/p/acme/') && path.includes('/ui-state')) {
        return jsonResponse({ promptTemplates: [{ id: 'acme-review', label: 'Acme review', text: 'Review the change.' }] })
      }
      if (path === '/api/v1/ui-state') return jsonResponse({ promptTemplates: [] })
      return settled(input, init)
    })
    renderStartCard()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Insert a prompt template' })).toBeTruthy())
  })

  it('shows a refused submit in the editor, not only in the dock', async () => {
    stubStartFetch()
    const settled = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (input, init) => (
      init?.method === 'POST' ? jsonResponse({ code: 'card_already_submitting', error: 'Card is already submitting.' }, 409) : settled(input, init)
    ))
    const { container } = renderStartCard()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.keyDown(screen.getByLabelText('Task prompt'), { key: 'Enter', ctrlKey: true })
    const status = () => container.querySelector('[data-slot="task-launch"] [data-slot="composer-status"]')?.textContent ?? ''
    await waitFor(() => expect(status()).toContain('already being submitted'))
  })

  it('submits the edited values from the editor shortcut, and only when the card could submit', async () => {
    stubStartFetch()
    const settled = fetchMock.getMockImplementation()!
    let release: () => void = () => {}
    const providers = new Promise<void>((resolve) => { release = resolve })
    let releasePost: () => void = () => {}
    const postGate = new Promise<void>((resolve) => { releasePost = resolve })
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/api/v1/providers/status') await providers
      if (init?.method === 'POST') await postGate
      return settled(input, init)
    })
    renderStartCard()
    const editor = screen.getByLabelText('Task prompt') as HTMLTextAreaElement
    const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    const send = () => fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true })

    // The engine is not ready yet: the shortcut does nothing.
    fireEvent.change(editor, { target: { value: 'Edited task' } })
    send()
    await Promise.resolve()
    expect(posts()).toHaveLength(0)
    release()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))

    // An empty task is refused.
    fireEvent.change(editor, { target: { value: '   ' } })
    send()
    await Promise.resolve()
    expect(posts()).toHaveLength(0)

    // A plain Enter on desktop submits the edited values once; a second shortcut while busy adds no request.
    fireEvent.change(editor, { target: { value: 'Edited task' } })
    fireEvent.keyDown(editor, { key: 'Enter' })
    await waitFor(() => expect(posts()).toHaveLength(1))
    send()
    fireEvent.keyDown(editor, { key: 'Enter' })
    await Promise.resolve()
    expect(posts()).toHaveLength(1)
    const body = JSON.parse(String(posts()[0]![1]?.body)) as { values: Record<string, unknown> }
    expect(body.values).toEqual({
      task: 'Edited task',
      title: 'Phase 1',
      workflow: 'campaign',
      engine: { runner: 'claude', model: 'claude-custom-9', effort: 'high' },
      worktree: true,
      autonomous: false,
    })
    releasePost()
  })

  it('refuses a pasted file in the editor', () => {
    stubStartFetch()
    renderStartCard()
    const file = new File(['x'], 'shot.png', { type: 'image/png' })
    fireEvent.paste(screen.getByLabelText('Task prompt'), {
      clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] },
    })
    expect(document.querySelector('[data-slot="composer-thumbs"]')).toBeNull()
  })

  it('folds the editor into one preview row and a bottom sheet on a phone after opening the strip tab', async () => {
    stubPhone()
    stubStartFetch()
    const { container } = renderStartCard()
    // Phone arrival shows only the strip until the user taps a tab.
    expect(container.querySelector('[data-slot="card-dock-panel"]')).toBeNull()
    fireEvent.click(screen.getByRole('tab'))
    expect(screen.queryByLabelText(/Task prompt/)).toBeNull()
    const preview = container.querySelector('[data-slot="card-detail-preview"]') as HTMLButtonElement
    expect(container.querySelectorAll('[data-slot="card-detail-preview"]')).toHaveLength(1)
    expect(preview.textContent).toContain('Task prompt')
    expect(preview.textContent).toContain('Coordinate phase 1')

    fireEvent.click(preview)
    const dialog = await screen.findByRole('dialog', { name: 'Phase 1' })
    fireEvent.change(within(dialog).getByLabelText(/Task prompt/), { target: { value: 'Edited in the sheet' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(preview.textContent).toContain('Edited in the sheet')
    await waitFor(() => expect(document.activeElement).toBe(preview))
  })

  it('marks an empty task on the preview row and keeps Start task disabled', () => {
    stubPhone()
    stubStartFetch()
    const fields = startFields.map((field) => (field.id === 'task' && field.type === 'text' ? { ...field, defaultValue: '' } : field))
    const { container } = renderStartCard({}, fields)
    fireEvent.click(screen.getByRole('tab'))
    const preview = container.querySelector('[data-slot="card-detail-preview"]') as HTMLButtonElement
    expect(preview.textContent).toContain('*')
    expect(preview.textContent).toContain('Describe the task')
    expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('clamps a long context on a phone, expands on demand, and keeps the Markdown out of the fold button', () => {
    stubPhone()
    stubStartFetch()
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(200)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(60)
    const { container } = renderStartCard({ context: LONG_CONTEXT })
    fireEvent.click(screen.getByRole('tab'))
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
    fireEvent.click(screen.getByRole('tab'))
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
              cardUis: { [START_ID]: { view: { id: 'question' }, tabLabel: 'Question', fields: [] } },
            })}
            host={{ ask }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('tab', { name: /Question/ }))
    expect(question.container.querySelector('[data-slot="card-context"]')).toBeNull()
    expect(question.container.querySelector('[data-slot="ask-card"]')).toBeTruthy()
  })

  it('keeps the newly selected blocking tab when a deferred To do submit resolves after switching tabs', async () => {
    const qId = '00000000-0000-4000-8000-000000000101'
    const m1Id = '00000000-0000-4000-8000-000000000102'
    const m2Id = '00000000-0000-4000-8000-000000000103'
    const qCard = card(qId, { kind: 'question', blocking: true, title: 'Pick target' })
    const m1 = card(m1Id, { kind: 'manual', blocking: true, title: 'Check metrics' })
    const m2 = card(m2Id, { kind: 'manual', blocking: true, title: 'Confirm rollout' })
    let resolveSubmit: () => void = () => {}
    const pendingSubmit = new Promise<void>((resolve) => { resolveSubmit = resolve })
    fetchMock.mockImplementation(async (input, init) => {
      if (init?.method === 'POST' && String(input).includes(`/cards/${m1Id}/submit`)) {
        await pendingSubmit
        return jsonResponse({ submitted: true, card: { ...m1, phase: CARD_SUBMITTED }, resumed: false, resumeRefusal: 'no_session' })
      }
      return jsonResponse({})
    })
    renderStack({
      id: 'run-deferred-settle',
      status: RUN_STATUS.waiting,
      cards: [qCard, m1, m2],
      cardUis: {
        [qId]: { tabLabel: 'Question', fields: [] },
        [m1Id]: { view: { id: 'checklist' }, fields: [] },
        [m2Id]: { view: { id: 'checklist' }, fields: [] },
      },
    })
    // Switch to To do, start submitting m1, then switch back to the blocking Question tab before POST resolves.
    fireEvent.click(screen.getByRole('tab', { name: /To do/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Done: Check metrics' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    fireEvent.click(screen.getByRole('tab', { name: /Question/ }))
    expect(screen.getByRole('tab', { name: /Question/ }).getAttribute('aria-selected')).toBe('true')

    resolveSubmit()
    // The resume-refusal notice renders only after `handleSubmit` resumes past `await` and runs `dock.settleCard`.
    expect(await screen.findByRole('status')).toBeTruthy()
    expect(screen.getByRole('tab', { name: /Question/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tab', { name: /To do/ }).getAttribute('aria-selected')).toBe('false')
  })

  it('preserves an operator-edited engine selection across dock tab switches and submits it unchanged', async () => {
    const manualId = '00000000-0000-4000-8000-000000000104'
    const startCard = card(START_ID, { kind: 'start_task', authority: 'operator', title: 'Epic phase coordinator' })
    const manualCard = card(manualId, { kind: 'manual', title: 'Review checklist' })
    fetchMock.mockImplementation(async (input, init) => {
      const path = String(input)
      if (init?.method === 'POST') return jsonResponse({ submitted: true, card: { ...startCard, phase: CARD_SUBMITTED }, resumed: false })
      if (path === '/api/v1/providers/status') {
        return jsonResponse({
          providers: [
            { provider: 'claude', status: 'connected', enabled: true },
            { provider: 'codex', status: 'connected', enabled: true },
          ],
        })
      }
      if (path === RUNNERS_PATH) return jsonResponse(RUNNERS_RESPONSE)
      if (path.endsWith('/config')) return jsonResponse({ defaultRunner: 'claude', defaultModels: {}, modelsLocked: false })
      if (path.startsWith('/api/v1/models?runner=')) return jsonResponse({ runner: path.split('runner=')[1], models: [], source: 'unavailable', stale: false })
      return jsonResponse({})
    })
    renderStack({
      id: 'run-engine-switch',
      status: RUN_STATUS.running,
      cards: [startCard, manualCard],
      cardUis: {
        [START_ID]: { tabLabel: 'Start task', view: { id: 'task-launch' }, submitLabel: 'Start task', fields: startFields },
        [manualId]: { view: { id: 'checklist' }, fields: [] },
      },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Runner · Claude Code/ })).toBeTruthy())
    fireEvent.pointerDown(screen.getByRole('button', { name: /^Runner · Claude Code/ }))
    const runnerOptions = await screen.findAllByRole('menuitemradio')
    fireEvent.click(runnerOptions.find((option) => option.textContent?.includes('Codex')) as HTMLElement)
    await waitFor(() => expect(screen.getByRole('button', { name: /^Runner · Codex/ })).toBeTruthy())

    // Switch to To do (unmounts CardEngineField), then switch back to Start task.
    fireEvent.click(screen.getByRole('tab', { name: /To do/ }))
    expect(screen.queryByRole('button', { name: /^Runner ·/ })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Phase 1' }))

    await waitFor(() => expect(screen.getByRole('button', { name: /^Runner · Codex/ })).toBeTruthy())
    await waitFor(() => expect((screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Start task: Epic phase coordinator' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true))
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    const body = JSON.parse(String(post[1]?.body)) as { values: { engine: { runner: string } } }
    expect(body.values.engine.runner).toBe('codex')
  })
})
