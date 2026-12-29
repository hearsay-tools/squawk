import { threadRight, ThreadRightContext } from './preview/thread-right'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import type { ApiRun, RunEvent, SupervisorCard } from '@open-mercato/cezar-api-client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { RunHistoryState } from '@/api/run-history'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { openQuestionWait } from '@/test/run-summary-fixture'
import { RUNNERS_PATH, RUNNERS_RESPONSE, seedRunners } from '@/test/runners.testkit'

/** What the whole-page Needs you tab reads: the run record and its history. */
const fixture = vi.hoisted(() => ({ run: undefined as unknown, events: [] as unknown[] }))
vi.mock('@/api/queries', async (original) => ({
  ...(await original<typeof import('@/api/queries')>()),
  useRun: () => ({ data: fixture.run, isError: false, isPending: false }),
}))
vi.mock('@/api/run-history', async (original) => ({
  ...(await original<typeof import('@/api/run-history')>()),
  useRunHistory: () => history(fixture.events as RunEvent[]),
}))
vi.mock('@/api/live-workspace-source', () => ({
  LiveWorkspaceSource: class { readyState = 2; addEventListener() {} close() {} },
}))

import { PreviewSplit } from './preview/preview-split'
import { deriveTaskPage } from './preview/task-page'
import { needsYouCapability } from './preview/task-preview-layout'
import { NeedsYouPaneContext, NeedsYouPaneSlot } from './needs-you-pane'
import { TaskNeedsYouRoute } from './needs-you-tab'
import { resetActivityDisclosureForTests } from './run-activity-dock'
import { SessionHeaderHarness } from './session-header.testkit'
import { ThreadView } from './task-thread'
import { reduceThread } from './thread-state'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** The server: providers connected; every sent answer is delivered at once. */
function stubServer() {
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith('/messages') && init?.method === 'POST') return Promise.resolve(json({ delivered: true }))
    if (path === '/api/v1/providers/status') return Promise.resolve(json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }))
    if (path === RUNNERS_PATH) return Promise.resolve(json(RUNNERS_RESPONSE))
    if (path.endsWith('/relationships')) return Promise.resolve(json({ workers: [] }))
    return Promise.resolve(json([]))
  }))
}
const sentMessages = () => vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input).endsWith('/messages') && init?.method === 'POST')

const event = (seq: number, type: string, rest: Record<string, unknown> = {}) =>
  ({ seq, ts: '2026-12-03T12:00:00.000Z', type, ...rest }) as RunEvent

function history(events: RunEvent[], change: Partial<RunHistoryState> = {}): RunHistoryState {
  return {
    visibleEvents: events, currentEvents: events, currentComplete: true, isPending: false, contextPending: false, fallback: false,
    hasOlder: false, isFetchingOlder: false, olderError: undefined, loadOlder: async () => {}, jumpToLatest: async () => {}, retainedPages: 1,
    ...change,
  }
}

// real-clock: createdAt is a fixed label; no check reads the date.
const taskRun = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1', title: 'Import', workflow: 'quick-task', task: 'Import the rows', status: RUN_STATUS.waiting,
  createdAt: '2026-12-03T12:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [], finishBlocked: null,
  waits: [openQuestionWait(2)], ...extra,
}) as ApiRun

const CONTEXT = 'The import found 212 duplicate rows.'
const rows = { header: 'Rows', question: 'Which rows should the import keep?', options: [{ label: 'Keep the newest' }, { label: 'Keep the first' }] }
const log = { header: 'Log', question: 'Log the dropped rows?', options: [{ label: 'Yes' }, { label: 'No' }] }
const started = [event(1, 'turn.started', { turnId: 'turn_1' })]
const askEvent = (requestId: string, questions: unknown[], seq = 2) => event(seq, 'ask.requested', { requestId, context: CONTEXT, questions })
const oneQuestion = [...started, askEvent('ask_rows', [rows])]
const twoQuestions = [...started, askEvent('ask_rows', [rows, log])]
/** The answer to the question at seq 2, delivered from somewhere else. */
const answer = (seq: number) => [
  event(seq, 'human-input-delivered', { askSeq: 2 }),
  event(seq + 1, 'user-message', { text: 'Rows: Keep the first', imageCount: 0 }),
]
const routed = [...oneQuestion, event(3, 'worker-question-routed', { askSeq: 2, messageId: 'm1', parentRunId: 'parent-1' })]

function Where() {
  const location = useLocation()
  return <output data-testid="where" data-path={location.pathname} />
}
const where = () => screen.getByTestId('where').dataset.path

function page(ui: ReactNode, path: string) {
  const client = seedRunners(createQueryClient())
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        {ui}
        <Where />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/** Session beside the side pane's action view, as the task layout renders it with the side pane on. */
function SidePane({ run, events }: { run: ApiRun; events: RunEvent[] }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <NeedsYouPaneContext.Provider value={slot}>
      <PreviewSplit kind="needs-you" pane={<NeedsYouPaneSlot register={setSlot} />} percent={40} setPercent={() => {}} sessionLayout>
        <SessionHeaderHarness run={run} pinned>
          <ThreadRightContext.Provider value={threadRight({ route: 'needs-you', side: 'needs-you', width: 1280, choice: null })}>
            <ThreadView run={run} thread={reduceThread(events)} />
          </ThreadRightContext.Provider>
        </SessionHeaderHarness>
      </PreviewSplit>
    </NeedsYouPaneContext.Provider>
  )
}

/** Session at `/tasks/:id` and the whole-page Needs you tab at `/tasks/:id/needs-you`: one mounts at a time. */
function WholePage({ run, events }: { run: ApiRun; events: RunEvent[] }) {
  return (
    <SessionHeaderHarness run={run}>
      <Routes>
        <Route path="/tasks/:id" element={<ThreadView run={run} thread={reduceThread(events)} />} />
        <Route path="/tasks/:id/needs-you" element={<TaskNeedsYouRoute />} />
      </Routes>
    </SessionHeaderHarness>
  )
}

const dock = () => document.querySelector<HTMLElement>('[data-slot="thread-dock"]')!
const sidePane = () => document.querySelector<HTMLElement>('[data-slot="side-pane"][data-tab="needs-you"]')!
const view = () => document.querySelector<HTMLElement>('[data-slot="action-view"]')!

function serve(run: ApiRun, events: RunEvent[]) {
  fixture.run = run
  fixture.events = events
}

// A step change shows the new step; jsdom has no scrollIntoView.
Element.prototype.scrollIntoView = vi.fn()

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  stubServer()
})
afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  vi.unstubAllGlobals()
  resetActivityDisclosureForTests()
  resetToasts()
})

/** Rows of the spec's State restore table (`.ai/specs/2026-12-02-task-page-tabs-and-side-pane.md`). */
describe('the Needs you tab beside Session (hearsay-tools/squawk#4711)', () => {
  it('Beside Session: Session shows the dock strip with Question active, the view holds the one answer form, and clicking Question moves focus to it', async () => {
    const run = taskRun()
    render(page(<SidePane run={run} events={oneQuestion} />, '/tasks/r1/needs-you'))
    await waitFor(() => expect(view()).not.toBeNull())
    // One answer form: Session's dock shows the strip only with Question active; the options are in the side pane.
    expect(dock().querySelector('[data-slot="card-dock-strip"]')).not.toBeNull()
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    const questionTab = within(dock()).getByRole('tab', { name: /Question/ })
    expect(questionTab.getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByRole('option', { name: /Keep the newest/ })).toHaveLength(1)
    expect(within(sidePane()).getByRole('region', { name: 'Context' }).textContent).toContain('212 duplicate rows')
    // The Needs you tab moves focus to the first option in the side pane.
    fireEvent.click(questionTab)
    expect(document.activeElement).toBe(within(sidePane()).getByRole('listbox', { name: /Which/ }))
  })

  it('Send, or an option that sends, beside Session: Session\'s delivery sends it once, and the page goes to /tasks/:id', async () => {
    render(page(<SidePane run={taskRun()} events={oneQuestion} />, '/tasks/r1/needs-you'))
    await waitFor(() => expect(view()).not.toBeNull())
    const option = within(sidePane()).getByRole('option', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(option.disabled).toBe(false))
    fireEvent.click(option)
    await waitFor(() => expect(where()).toBe('/tasks/r1'))
    expect(sentMessages()).toHaveLength(1)
  })

  it('A supervised question waits, side pane on: Session shows only the dock strip; the view shows the interactive card with Supervisor notified', async () => {
    render(page(<SidePane run={taskRun()} events={routed} />, '/tasks/r1/needs-you'))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(dock().querySelector('[data-slot="card-dock-strip"]')).not.toBeNull()
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    expect(within(dock()).getByRole('tab', { name: /Question/ }).getAttribute('aria-selected')).toBe('true')
    const card = sidePane().querySelector<HTMLElement>('[data-slot="ask-card"]')!
    expect(card.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    expect(within(card).getByRole('option', { name: /Keep the newest/ })).toBeTruthy()
    expect(within(sidePane()).getByRole('button', { name: 'Write a reply' })).toBeTruthy()
    const context = within(sidePane()).getByRole('region', { name: 'Context' })
    expect(context.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('the Needs you tab on the whole page (hearsay-tools/squawk#4711)', () => {
  it('Options chosen in Session\'s pinned card; then Show context: the action view shows the same chosen options, mode and step', async () => {
    const run = taskRun()
    serve(run, twoQuestions)
    render(page(<WholePage run={run} events={twoQuestions} />, '/tasks/r1'))
    const newest = await screen.findByRole('option', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(newest)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    expect(where()).toBe('/tasks/r1/needs-you')
    await waitFor(() => expect(view()).not.toBeNull())
    expect(view().querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('2 of 2')
    expect(view().querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('options')
    fireEvent.click(within(view()).getByRole('button', { name: /Back/ }))
    expect(within(view()).getByRole('option', { name: /Keep the newest/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('Reply text typed in Session\'s question card in Write a reply mode; then Show context: the action view\'s reply field shows the text', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Keep both rows' } })
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(view().querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('reply')
    expect(view().querySelector('textarea')).toHaveProperty('value', 'Keep both rows')
  })

  // Show context on the whole page unmounts Session; the card's own AnswerDraft preserves text and attachments.
  it('An attachment staged in Session\'s reply survives Show context and back; the view\'s reply shows it, sends it with the text, and clears it on success', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
    const field = screen.getByRole('textbox', { name: 'Reply to this question' })
    fireEvent.change(field, { target: { value: 'Keep both rows' } })
    const file = new File([new Uint8Array([9, 9])], 'rows.png', { type: 'image/png' })
    fireEvent.paste(field, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } })
    await screen.findByLabelText('Remove rows.png')
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    await waitFor(() => expect(view()).not.toBeNull())
    // Show where it was asked: Session mounts again with the text and the file still staged.
    fireEvent.click(within(view()).getByRole('button', { name: 'Show where it was asked' }))
    expect(where()).toBe('/tasks/r1')
    await screen.findByLabelText('Remove rows.png')
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Keep both rows')
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(within(view()).getByLabelText('Remove rows.png')).toBeTruthy()
    const send = within(view()).getByRole('button', { name: 'Send reply' })
    await waitFor(() => expect(send.hasAttribute('disabled')).toBe(false))
    fireEvent.click(send)
    await waitFor(() => expect(sentMessages()).toHaveLength(1))
    const body = JSON.parse(String(sentMessages()[0]![1]!.body)) as { text: string; images?: { mediaType: string; data: string }[] }
    expect(body.text).toContain('Keep both rows')
    expect(body.images).toEqual([{ mediaType: 'image/png', data: btoa(String.fromCharCode(9, 9)) }])
    // Sent: the view leaves for Session, whose reply draft no longer holds the file or the text.
    await waitFor(() => expect(where()).toBe('/tasks/r1'))
    await waitFor(() => expect(dock().querySelector('textarea')).not.toBeNull())
    expect(dock().querySelector('textarea')).toHaveProperty('value', '')
    expect(screen.queryByLabelText('Remove rows.png')).toBeNull()
  })

  it('A second question arrives while /tasks/:id/needs-you shows the first, now answered: the new question with an empty draft, no navigation', async () => {
    const run = taskRun()
    serve(run, twoQuestions)
    const client = seedRunners(createQueryClient())
    const ui = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/tasks/r1/needs-you']}><WholePage run={run} events={twoQuestions} /><Where /></MemoryRouter>
      </QueryClientProvider>
    )
    const screenView = render(ui())
    const newest = await screen.findByRole('option', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(newest)
    // Another browser answers the first question; the agent asks a second one.
    const later = [...twoQuestions, ...answer(3), event(5, 'turn.started', { turnId: 'turn_2' }),
      askEvent('ask_columns', [{ header: 'Columns', question: 'Which columns should stay?', options: [{ label: 'All' }, { label: 'Only the key' }] }], 6)]
    serve(taskRun({ waits: [openQuestionWait(6)] }), later)
    screenView.rerender(ui())
    await waitFor(() => expect(view()?.textContent).toContain('Which columns should stay?'))
    expect(within(view()).getByRole('option', { name: /^All/ }).getAttribute('aria-selected')).toBe('false')
    expect(view().querySelector('[data-slot="ask-step-indicator"]')).toBeNull()
    expect(where()).toBe('/tasks/r1/needs-you')
  })

})

describe('the answer draft reads the Needs you tab\'s rule, questionWaits (hearsay-tools/squawk#4711)', () => {
  it('keeps the answer draft while Session\'s context loads and the record\'s wait carries the card', async () => {
    const run = taskRun()
    const client = seedRunners(createQueryClient())
    const session = (state: RunHistoryState, record: ApiRun) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <SessionHeaderHarness run={record} pinned>
            <ThreadView run={record} thread={reduceThread(state.visibleEvents)} currentThread={reduceThread(state.currentEvents)} history={state} />
          </SessionHeaderHarness>
        </MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(session(history(oneQuestion), run))
    const newest = await screen.findByRole('option', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(within(dock()).getByRole('button', { name: '+ Add comment' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Additional comments (optional)' }), { target: { value: 'Keep UTC.' } })
    // Session comes back from the Needs you tab: its context loads, so it cannot name the card yet.
    view.rerender(session(history([], { contextPending: true }), run))
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    view.rerender(session(history(oneQuestion), run))
    expect(screen.getByRole('textbox', { name: 'Additional comments (optional)' })).toHaveProperty('value', 'Keep UTC.')
    // Answered elsewhere: the record no longer asks, and the draft goes. (The reload guard is
    // global to the file, so the card shows the drop: the same question again opens empty.)
    await act(async () => { view.rerender(session(history([...oneQuestion, ...answer(3)]), taskRun({ waits: [] }))) })
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    view.rerender(session(history(oneQuestion), run))
    expect(screen.queryByRole('textbox', { name: 'Additional comments (optional)' })).toBeNull()
  })
})

/** A worker's routed question that closed unanswered (hearsay-tools/squawk#4797): its parent
 *  stopped, the worker parks on nothing, and the server settled the wait shown for it. */
const closedRouted = [...routed, event(4, 'human-ask-closed', { askSeq: 2, reason: 'parent-stopped' })]
const WORKER: ApiRun['delegation'] = { role: 'worker', parentRunId: 'parent-1', permissions: [],
  workspace: { ownerRunId: 'r1', resourceId: 'r1', kind: 'owned-isolated', path: '/r1', branch: 'r1', baselineSha: 'a'.repeat(40) } }
const closedWorker = () => taskRun({
  delegation: WORKER,
  waits: [{ ...openQuestionWait(2), phase: WAIT_PHASE.cancelled, cancelledAt: '2026-12-03T12:01:00.000Z' }],
})
/** What the task layout derives for `/tasks/:id/needs-you` (`TaskPreviewLayout`). */
const questionRoute = (run: ApiRun) => {
  const question = needsYouCapability(run, false)
  return { question, layout: deriveTaskPage({ route: 'needs-you', sidePane: false, savedSideTab: null, wide: true, preview: true, report: undefined, needsYou: question }) }
}

describe('a worker question that closed unanswered (hearsay-tools/squawk#4797)', () => {
  it('shows the Needs you tab while the routed question waits', () => {
    const { question, layout } = questionRoute(taskRun({ delegation: WORKER }))
    expect(question).toBe(true)
    expect(layout).toMatchObject({ route: 'needs-you', redirect: false, main: 'route' })
  })

  it('shows no Needs you tab once the close settled its wait, and /tasks/:id/needs-you goes to Session', () => {
    const { question, layout } = questionRoute(closedWorker())
    expect(question).toBe(false)
    expect(layout).toMatchObject({ route: 'session', redirect: true, main: 'session', side: null })
  })

  it('Session pins no question card for the closed question', async () => {
    const run = closedWorker()
    render(page(<WholePage run={run} events={closedRouted} />, '/tasks/r1'))
    await waitFor(() => expect(dock()).not.toBeNull())
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
  })
})

/** The human wait restart recovery opens for an ask an older record had no wait for (`recovered`),
 *  or surfaces from a stored pending-question flag (`legacy`) (hearsay-tools/squawk#4798). */
const adoptedWait = (turnId: 'recovered' | 'legacy', card = true) => ({
  id: '00000000-0000-4000-8000-0000000000ad', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'],
  registeredAt: '2026-12-03T12:00:00.000Z', phase: WAIT_PHASE.open, turnId, askSeq: 2,
  ...(card ? { questions: [rows], context: CONTEXT } : {}),
})

describe('a recovered or legacy ask (hearsay-tools/squawk#4798)', () => {
  it.each(['recovered', 'legacy'] as const)('a %s ask\'s wait with its card shows the Needs you tab and Show context, as a live ask does', async (turnId) => {
    const run = taskRun({ waits: [adoptedWait(turnId)] })
    expect(questionRoute(run)).toMatchObject({ question: true, layout: { route: 'needs-you', redirect: false, main: 'route' } })
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('link', { name: /Show context/ }))
    expect(where()).toBe('/tasks/r1/needs-you')
    await waitFor(() => expect(view()).not.toBeNull())
    expect(within(view()).getByRole('region', { name: 'Context' }).textContent).toContain('212 duplicate rows')
  })

  it('a wait without a card shows no Needs you tab and no Show context', async () => {
    const run = taskRun({ waits: [adoptedWait('recovered', false)] })
    expect(questionRoute(run).question).toBe(false)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    await screen.findByRole('option', { name: /Keep the newest/ })
    expect(screen.queryByRole('link', { name: /Show context/ })).toBeNull()
  })

  it('submits card-backed Needs you tab options via card submit even without askSeq, hides Write a reply, and surfaces resume refusals', async () => {
    const cardSubmitCalls: Array<{ path: string; body: unknown }> = []
    const cardId = '00000000-0000-4000-8000-000000000099'
    const openCard: SupervisorCard = {
      id: cardId,
      kind: 'question',
      authority: 'supervisor',
      title: 'Duplicate rows',
      context: CONTEXT,
      payload: { questions: [rows] },
      blocking: true,
      notify: 'while-open',
      phase: WAIT_PHASE.open,
      createdAt: '2026-12-03T12:00:00.000Z',
      updatedAt: '2026-12-03T12:00:00.000Z',
      createdByRunId: 'r1',
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.includes('/cards/') && path.endsWith('/submit') && init?.method === 'POST') {
        cardSubmitCalls.push({ path, body: JSON.parse(String(init.body ?? '{}')) })
        return Promise.resolve(json({
          submitted: true,
          card: { ...openCard, phase: 'submitted' },
          resumed: false,
          resumeRefusal: 'cancelled',
        }))
      }
      if (path === '/api/v1/providers/status') return Promise.resolve(json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }))
      if (path === RUNNERS_PATH) return Promise.resolve(json(RUNNERS_RESPONSE))
      return Promise.resolve(json([]))
    }))
    const cardRun = taskRun({
      waits: [],
      cards: [openCard],
      cardUis: { [cardId]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] } },
    })
    serve(cardRun, started)
    render(page(<><WholePage run={cardRun} events={started} /><Toaster /></>, '/tasks/r1/needs-you'))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(within(view()).queryByRole('button', { name: 'Write a reply' })).toBeNull()
    fireEvent.click(within(view()).getByRole('option', { name: /Keep the newest/ }))
    await waitFor(() => expect(cardSubmitCalls).toHaveLength(1))
    expect(cardSubmitCalls[0]!.path).toContain(`/api/v1/runs/r1/cards/${cardId}/submit`)
    expect(sentMessages()).toHaveLength(0)
    await waitFor(() =>
      expect(screen.getByText(/Duplicate rows.*Cancelled tasks are not resumed automatically/i)).toBeTruthy(),
    )
  })
})

it('waits for history before showing a dock but can show a known card in the column', () => {
  const task = taskRun()
  const run = taskRun({ cards: [{
    id: 'todo', kind: 'manual', authority: 'supervisor', title: 'Review import',
    payload: {}, blocking: true, notify: 'while-open', phase: WAIT_PHASE.open,
    createdAt: task.createdAt, updatedAt: task.createdAt, createdByRunId: task.id,
  }] })
  const pending = history([], { isPending: true, currentComplete: false })
  const loading = (width: number) => page(
    <SessionHeaderHarness run={run}>
      <ThreadRightContext.Provider value={threadRight({ route: 'session', side: null, width, choice: null })}>
        <ThreadView run={run} thread={reduceThread([])} history={pending} />
      </ThreadRightContext.Provider>
    </SessionHeaderHarness>, '/tasks/r1')
  const frame = render(loading(390))
  expect(document.querySelector('[data-slot="supervisor-card-stack"]')).toBeNull()
  frame.rerender(loading(1187))
  expect(document.querySelector('[data-slot="supervisor-card-stack"]')).toBeNull()
  frame.rerender(loading(1188))
  expect(view()?.textContent).toContain('Review import')
})

it('opens a folded standalone question at its marker and focuses the options in the column', async () => {
  const run = taskRun()
  render(page(<SessionHeaderHarness run={run}>
    <ThreadRightContext.Provider value={threadRight({ route: 'session', side: null, width: 1188, choice: null })}>
      <ThreadView run={run} thread={reduceThread(oneQuestion)} />
    </ThreadRightContext.Provider>
  </SessionHeaderHarness>, '/tasks/r1'))
  fireEvent.click(await screen.findByRole('button', { name: 'Fold' }))
  fireEvent.click(screen.getByRole('button', { name: 'Go to the question' }))
  expect(document.activeElement).toBe(screen.getByRole('listbox', { name: /Which/ }))
})

it('takes a Where asked request from the column while Session is waiting for history', async () => {
  const task = taskRun()
  const id = '00000000-0000-4000-8000-000000000033'
  const run = taskRun({ cards: [{
    id, kind: 'question', authority: 'supervisor', title: 'Duplicate rows', context: CONTEXT,
    payload: { questions: [rows], askRequestId: 'ask_rows', askSeq: 2 }, blocking: true, notify: 'while-open', phase: WAIT_PHASE.open,
    createdAt: task.createdAt, updatedAt: task.createdAt, createdByRunId: task.id,
  }], cardUis: { [id]: { view: { id: 'question' }, fields: [] } } })
  const session = (state: RunHistoryState) => page(<SessionHeaderHarness run={run}>
    <ThreadRightContext.Provider value={threadRight({ route: 'session', side: null, width: 1188, choice: null })}>
      <ThreadView run={run} thread={reduceThread(state.visibleEvents)} history={state} />
    </ThreadRightContext.Provider>
  </SessionHeaderHarness>, '/tasks/r1')
  const frame = render(session(history([], { isPending: true, currentComplete: false })))
  fireEvent.click(screen.getByRole('button', { name: /where it was asked/i }))
  frame.rerender(session(history(oneQuestion)))
  await waitFor(() => expect(document.activeElement?.getAttribute('data-slot')).toBe('ask-origin'))
})
