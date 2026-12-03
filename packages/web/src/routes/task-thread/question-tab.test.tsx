import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun, RunEvent } from '@open-mercato/cezar-api-client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { RunHistoryState } from '@/api/run-history'
import { openHumanWait, openQuestionWait } from '@/test/run-summary-fixture'
import { RUNNERS_PATH, RUNNERS_RESPONSE, seedRunners } from '@/test/runners.testkit'

/** What the whole-page Question tab reads: the run record and its history. */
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

import { deriveTaskPage } from './preview/task-page'
import { PreviewSplit } from './preview/preview-split'
import { questionCapability } from './preview/task-preview-layout'
import { QuestionPaneContext, QuestionPaneSlot } from './question-pane'
import { TaskQuestionRoute } from './question-tab'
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

/** Session beside the side pane's Question view, as the task layout renders it with the side pane on. */
function SidePane({ run, events }: { run: ApiRun; events: RunEvent[] }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  return (
    <QuestionPaneContext.Provider value={slot}>
      <PreviewSplit kind="question" pane={<QuestionPaneSlot register={setSlot} />} percent={40} setPercent={() => {}} sessionLayout>
        <SessionHeaderHarness run={run} pinned>
          <ThreadView run={run} thread={reduceThread(events)} />
        </SessionHeaderHarness>
      </PreviewSplit>
    </QuestionPaneContext.Provider>
  )
}

/** Session at `/tasks/:id` and the whole-page Question tab at `/tasks/:id/question`: one mounts at a time. */
function WholePage({ run, events }: { run: ApiRun; events: RunEvent[] }) {
  return (
    <SessionHeaderHarness run={run}>
      <Routes>
        <Route path="/tasks/:id" element={<ThreadView run={run} thread={reduceThread(events)} />} />
        <Route path="/tasks/:id/question" element={<TaskQuestionRoute />} />
      </Routes>
    </SessionHeaderHarness>
  )
}

const dock = () => document.querySelector<HTMLElement>('[data-slot="thread-dock"]')!
const sidePane = () => document.querySelector<HTMLElement>('[data-slot="side-pane"][data-tab="question"]')!
const view = () => document.querySelector<HTMLElement>('[data-slot="question-view"]')!

function serve(run: ApiRun, events: RunEvent[]) {
  fixture.run = run
  fixture.events = events
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
  stubServer()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetActivityDisclosureForTests()
})

/** Rows of the spec's State restore table (`.ai/specs/2026-12-02-task-page-tabs-and-side-pane.md`). */
describe('the Question tab beside Session (hearsay-tools/squawk#4711)', () => {
  it('Open /tasks/:id/question, a question waits, side pane on, saved tab Changes: Session with the folded row, and the Question view', async () => {
    const run = taskRun()
    render(page(<SidePane run={run} events={oneQuestion} />, '/tasks/r1/question'))
    await waitFor(() => expect(view()).not.toBeNull())
    // One answer form: Session's pinned card is the folded row; the options are in the side pane.
    expect(dock().querySelector('[data-slot="ask-card"]')?.getAttribute('data-folded')).toBe('true')
    expect(screen.getAllByRole('button', { name: /Keep the newest/ })).toHaveLength(1)
    expect(within(sidePane()).getByRole('region', { name: 'Context' }).textContent).toContain('212 duplicate rows')
    // The row moves focus to the first option in the side pane.
    fireEvent.click(within(dock()).getByRole('button', { name: /Which rows should the import keep\?/ }))
    expect(document.activeElement).toBe(within(sidePane()).getByRole('button', { name: /Keep the newest/ }))
  })

  it('Send, or an option that sends, beside Session: Session\'s delivery sends it once, and the page goes to /tasks/:id', async () => {
    render(page(<SidePane run={taskRun()} events={oneQuestion} />, '/tasks/r1/question'))
    await waitFor(() => expect(view()).not.toBeNull())
    const option = within(sidePane()).getByRole('button', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(option.disabled).toBe(false))
    fireEvent.click(option)
    await waitFor(() => expect(where()).toBe('/tasks/r1'))
    expect(sentMessages()).toHaveLength(1)
  })

  it('A routed question waits, side pane on: Session keeps its read-only card; the view shows the context above the read-only card', async () => {
    render(page(<SidePane run={taskRun()} events={routed} />, '/tasks/r1/question'))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(dock().querySelector('[data-slot="ask-card"]')?.getAttribute('data-routed')).toBe('parent')
    expect(dock().querySelector('[data-slot="ask-folded-row"]')).toBeNull()
    const card = sidePane().querySelector<HTMLElement>('[data-slot="ask-card"]')!
    expect(card.dataset.routed).toBe('parent')
    expect(within(card).queryAllByRole('button', { name: /Keep the newest/ })).toHaveLength(0)
    const context = within(sidePane()).getByRole('region', { name: 'Context' })
    expect(context.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('the Question tab on the whole page (hearsay-tools/squawk#4711)', () => {
  it('Options chosen in Session\'s pinned card; then Show context: the Question view shows the same chosen options, mode and step', async () => {
    const run = taskRun()
    serve(run, twoQuestions)
    render(page(<WholePage run={run} events={twoQuestions} />, '/tasks/r1'))
    const newest = await screen.findByRole('button', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(newest)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    expect(where()).toBe('/tasks/r1/question')
    await waitFor(() => expect(view()).not.toBeNull())
    expect(view().querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('2 of 2')
    expect(view().querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('options')
    fireEvent.click(within(view()).getByRole('button', { name: /Back/ }))
    expect(within(view()).getByRole('button', { name: /Keep the newest/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('Reply text typed in Session\'s composer in Write a reply mode; then Show context: the Question view\'s reply field shows the text', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to the agent' }), { target: { value: 'Keep both rows' } })
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    await waitFor(() => expect(view()).not.toBeNull())
    expect(view().querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('reply')
    expect(view().querySelector('textarea')).toHaveProperty('value', 'Keep both rows')
  })

  // Show context on the whole page unmounts Session; the old sheet left its composer mounted.
  it('An attachment staged in Session\'s reply; then Show context and back: the attachment is still staged and goes with the reply', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
    const field = screen.getByRole('textbox', { name: 'Reply to the agent' })
    fireEvent.change(field, { target: { value: 'Keep both rows' } })
    const file = new File([new Uint8Array([9, 9])], 'rows.png', { type: 'image/png' })
    fireEvent.paste(field, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } })
    await screen.findByLabelText('Remove rows.png')
    fireEvent.click(screen.getByRole('link', { name: /Show context/ }))
    await waitFor(() => expect(view()).not.toBeNull())
    fireEvent.click(within(view()).getByRole('button', { name: 'Show where it was asked' }))
    expect(where()).toBe('/tasks/r1')
    await screen.findByLabelText('Remove rows.png')
    const back = screen.getByRole('textbox', { name: 'Reply to the agent' })
    expect(back).toHaveProperty('value', 'Keep both rows')
    const send = screen.getByRole('button', { name: 'Send' })
    await waitFor(() => expect(send.hasAttribute('disabled')).toBe(false))
    fireEvent.click(send)
    await waitFor(() => expect(sentMessages()).toHaveLength(1))
    const body = JSON.parse(String(sentMessages()[0]![1]!.body)) as { text: string; images?: { mediaType: string; data: string }[] }
    expect(body.text).toContain('Keep both rows')
    expect(body.images).toEqual([{ mediaType: 'image/png', data: btoa(String.fromCharCode(9, 9)) }])
  })

  it('An attachment staged in Session\'s reply; then Show context: the view\'s reply shows it, sends it with the text, and clears it on success', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
    const field = screen.getByRole('textbox', { name: 'Reply to the agent' })
    fireEvent.change(field, { target: { value: 'Keep both rows' } })
    const file = new File([new Uint8Array([9, 9])], 'rows.png', { type: 'image/png' })
    fireEvent.paste(field, { clipboardData: { items: [{ kind: 'file', type: file.type, getAsFile: () => file }] } })
    await screen.findByLabelText('Remove rows.png')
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
    // Sent: the view leaves for Session, whose composer (in the dock, hidden in Options mode) no
    // longer holds the file or the text.
    await waitFor(() => expect(where()).toBe('/tasks/r1'))
    await waitFor(() => expect(dock().querySelector('textarea')).not.toBeNull())
    expect(dock().querySelector('textarea')).toHaveProperty('value', '')
    expect(screen.queryByLabelText('Remove rows.png')).toBeNull()
  })

  it('A routed question waits: the Question view shows the context above the read-only RoutedAsk card, with no answer controls', async () => {
    const run = taskRun()
    serve(run, routed)
    render(page(<WholePage run={run} events={routed} />, '/tasks/r1/question'))
    await waitFor(() => expect(view()).not.toBeNull())
    const card = view().querySelector<HTMLElement>('[data-slot="ask-card"]')!
    expect(card.dataset.routed).toBe('parent')
    expect(within(card).getByRole('link', { name: 'parent task' })).toBeTruthy()
    expect(within(view()).queryByRole('button', { name: /Keep the newest/ })).toBeNull()
    expect(within(view()).queryByRole('button', { name: 'Write a reply' })).toBeNull()
    expect(within(view()).getByRole('region', { name: 'Context' }).textContent).toContain('212 duplicate rows')
  })

  it('A second question arrives while /tasks/:id/question shows the first, now answered: the new question with an empty draft, no navigation', async () => {
    const run = taskRun()
    serve(run, twoQuestions)
    const client = seedRunners(createQueryClient())
    const ui = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/tasks/r1/question']}><WholePage run={run} events={twoQuestions} /><Where /></MemoryRouter>
      </QueryClientProvider>
    )
    const screenView = render(ui())
    const newest = await screen.findByRole('button', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(newest)
    // Another browser answers the first question; the agent asks a second one.
    const later = [...twoQuestions, ...answer(3), event(5, 'turn.started', { turnId: 'turn_2' }),
      askEvent('ask_columns', [{ header: 'Columns', question: 'Which columns should stay?', options: [{ label: 'All' }, { label: 'Only the key' }] }], 6)]
    serve(taskRun({ waits: [openQuestionWait(6)] }), later)
    screenView.rerender(ui())
    await waitFor(() => expect(view()?.textContent).toContain('Which columns should stay?'))
    expect(within(view()).getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('false')
    expect(view().querySelector('[data-slot="ask-step-indicator"]')).toBeNull()
    expect(where()).toBe('/tasks/r1/question')
  })

  it('Show where it was asked goes to Session at /tasks/:id', async () => {
    const run = taskRun()
    serve(run, oneQuestion)
    render(page(<WholePage run={run} events={oneQuestion} />, '/tasks/r1/question'))
    await waitFor(() => expect(view()).not.toBeNull())
    fireEvent.click(within(view()).getByRole('button', { name: 'Show where it was asked' }))
    expect(where()).toBe('/tasks/r1')
  })
})

describe('the tab, the route and the answer draft read one rule: questionWaits (hearsay-tools/squawk#4711)', () => {
  const routePage = (run: ApiRun) => deriveTaskPage({ route: 'question', sidePane: false, savedSideTab: null, wide: true, preview: true, report: false, question: questionCapability(run, false) })

  it('a wait with no card yet shows no tab, and the route goes to /tasks/:id', () => {
    // The record's open wait names the question by `askSeq` only: the card is not attached yet.
    const run = taskRun({ waits: [openHumanWait(2)] })
    expect(questionCapability(run, false)).toBe(false)
    expect(routePage(run)).toMatchObject({ redirect: true, route: 'session' })
  })

  it('keeps the Question tab, the route and the answer draft while Session\'s context loads', async () => {
    const run = taskRun()
    expect(run.waits?.[0]).toHaveProperty('questions')
    expect(questionCapability(run, false)).toBe(true)
    expect(routePage(run)).toMatchObject({ redirect: false, route: 'question' })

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
    const newest = await screen.findByRole('button', { name: /Keep the newest/ }) as HTMLButtonElement
    await waitFor(() => expect(newest.disabled).toBe(false))
    fireEvent.click(within(dock()).getByRole('button', { name: '+ Add comment' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Additional comments (optional)' }), { target: { value: 'Keep UTC.' } })
    // Session comes back from the Question tab: its context loads, so it cannot name the card yet.
    view.rerender(session(history([], { contextPending: true }), run))
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    view.rerender(session(history(oneQuestion), run))
    expect(screen.getByRole('textbox', { name: 'Additional comments (optional)' })).toHaveProperty('value', 'Keep UTC.')
    // Answered elsewhere: the record no longer asks, and the draft goes. (The reload guard is
    // global to the file, so the card shows the drop: the same question again opens empty.)
    await act(async () => { view.rerender(session(history([...oneQuestion, ...answer(3)]), taskRun({ waits: [] }))) })
    expect(dock().querySelector('[data-slot="ask-card"]')).toBeNull()
    expect(questionCapability(taskRun({ waits: [] }), false)).toBe(false)
    view.rerender(session(history(oneQuestion), run))
    expect(screen.queryByRole('textbox', { name: 'Additional comments (optional)' })).toBeNull()
  })
})
