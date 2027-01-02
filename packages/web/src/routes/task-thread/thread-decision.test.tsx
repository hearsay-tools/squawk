// @vitest-environment jsdom -- one live form moves between three Session slots
import { ThreadCardWrites, useThreadReply, ThreadWrites } from '@/components/thread-card-writes'
import { useContext } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { reportHostConnected, reportHostGatewayError, resetHostConnectionForTests } from '@/api/host-connection'
import { initHostContext } from '@/lib/host-context'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { ServerOfflineContext } from '@/api/server-connection'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'
import { seedRunners } from '@/test/runners.testkit'
import { useSessionCards } from './decision-zone'
import { NeedsYouPaneContext } from './needs-you-pane'
import { ShortFacts } from './thread-decision'
import { ThreadRightContext, threadRight } from './preview/thread-right'
import { ThreadFactsColumn } from './thread-facts-column'
import { reduceThread } from './thread-state'

const record = makeRunRecord({ id: 'release-plan', status: RUN_STATUS.done, branch: 'release', worktreePath: '/release' })
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000033', title: 'Release notes', kind: 'release-notes', payload: {},
  context: 'Read [the plan](https://example.org) and run `make`.', createdAt: record.createdAt,
  updatedAt: record.createdAt, createdByRunId: record.id, authority: 'operator', blocking: false,
  phase: cardPhaseSchema.enum.open, notify: 'while-open',
}
const run: ApiRun = { ...record, cards: [card], cardUis: { [card.id]: { fields: [
  { id: 'text', label: 'Note', type: 'text' },
  { id: 'labels', label: 'Labels', type: 'multi_select', options: [{ value: 'ready', label: 'Ready' }], allowFreeText: true },
] } } }
const thread = reduceThread([])
const pane = document.createElement('div')
const column = { route: 'session', side: null, choice: null, width: 1188 } as const
const dock = { ...column, width: 1187 }
const hidden = { ...column, choice: 'closed' } as const
const beside = { ...column, side: 'needs-you', route: 'needs-you' } as const
const whole = { ...column, route: 'needs-you' } as const

function Session({ run }: { run: ApiRun }) {
  const right = useContext(ThreadRightContext)
  const cards = useSessionCards(run, undefined, vi.fn())
  return <>
    {cards.dock}
    {right.facts && <ThreadFactsColumn run={run} decision={cards.column} thread={thread} currentThread={thread} currentComplete />}
    {cards.form}
  </>
}

function show(where: Parameters<typeof threadRight>[0], initial = run) {
  const client = createQueryClient()
  client.setDefaultOptions({ queries: { retry: false, enabled: false } })
  seedRunners(client)
  document.body.append(pane)
  const view = (at: typeof where, task: ApiRun, offline = false) => <MemoryRouter>
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId="cezarion">
        <ThreadCardWrites projectId="cezarion" runId={task.id}>
          <ThreadRightContext.Provider value={threadRight(at)}>
            <ServerOfflineContext.Provider value={offline}>
              <NeedsYouPaneContext.Provider value={pane}>
                {at === whole ? <SupervisorCardStack run={task} host={{ needsYou: { key: 'page', cardId: null, clear: vi.fn() } }} /> : <Session run={task} />}
              </NeedsYouPaneContext.Provider>
            </ServerOfflineContext.Provider>
          </ThreadRightContext.Provider>
        </ThreadCardWrites>
        <Toaster />
      </ProjectScopeProvider>
    </QueryClientProvider>
  </MemoryRouter>
  const page = render(view(where, initial))
  return (at: typeof where, task = initial, offline = false) => page.rerender(view(at, task, offline))
}

let routes: ReturnType<typeof installApiRoutes> | undefined
const slot = (name: string) => document.querySelector(`[data-slot="${name}"]`)
const click = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))
afterEach(() => {
  cleanup()
  pane.remove()
  resetCardDockMemoryForTests()
  resetToasts()
  routes?.restore()
})

it('draws one form and no strip in Decision, with the full context but no duplicate agent bar', () => {
  const move = show(column)
  const note = screen.getByLabelText('Note')
  expect(screen.getByRole('region', { name: 'Decision' }).contains(note)).toBe(true)
  expect(slot('supervisor-card-stack')).toBeNull()
  expect(slot('column-panel')?.hasAttribute('aria-labelledby')).toBe(false)
  expect(screen.getByRole('link', { name: 'the plan' })).toBeTruthy()
  expect(slot('ask-context')?.querySelector('code')?.textContent).toBe('make')
  expect(screen.queryByText(/Agent response/i)).toBeNull()
  for (const at of [dock, hidden, beside, column]) {
    move(at)
    expect(screen.getByLabelText('Note')).toBe(note)
    const parent = at === beside ? pane : at === column ? slot('column-panel') : slot('card-dock-panel')
    expect(parent?.contains(note)).toBe(true)
    expect(slot('run-activity-usage')).toBeNull()
  }
})

it('marks only the facts below the open decision and waiting rows when the server stops', () => {
  const task = { ...run, cards: [card, { ...card, id: 'next', title: 'Sign off' }] }
  const move = show(column, task)
  const note = screen.getByLabelText('Note')
  fireEvent.change(note, { target: { value: 'Ship after verification' } })
  move(column, task, true)
  const marker = screen.getByText('Last known facts')
  expect(marker.previousElementSibling?.contains(screen.getByText('After this'))).toBe(true)
  expect(marker.nextElementSibling?.contains(screen.getByRole('button', { name: /^Task/ }))).toBe(true)
  expect(slot('column-panel')?.contains(screen.getByDisplayValue('Ship after verification'))).toBe(true)
})

it('uses one selection for After this, To do, fold, hide and a new blocking arrival', () => {
  const todo = { ...card, id: 'todo-1', title: 'Read this', kind: 'manual' }
  const checklist = { view: { id: 'checklist' }, fields: [] }
  const task = { ...run, cardUis: { ...run.cardUis, 'todo-1': checklist, 'todo-2': checklist }, cards: [card, todo, { ...todo, id: 'todo-2' }] }
  const move = show(column, task)
  expect(screen.getByText('After this')).toBeTruthy()
  expect(slot('waiting-rows')?.querySelectorAll('button')).toHaveLength(1)
  expect(slot('waiting-rows')?.querySelector('[aria-expanded]')).toBeNull()
  expect(slot('decision-facts')?.querySelector('[aria-expanded]')).toBeNull()
  click(/To do · 2.*waiting.*Read this and 1 more/)
  expect(slot('card-dock-todo')).toBeTruthy()
  expect(screen.getByRole('button', { name: /waiting.*Release notes$/ })).toBeTruthy()
  click(/waiting.*Release notes/)
  click(/^Branch/)
  expect(slot('run-activity-workspace')?.querySelector('button')?.getAttribute('aria-expanded')).toBe('true')
  expect(slot('waiting-rows')?.querySelectorAll('button')).toHaveLength(2)
  move(hidden)
  expect(slot('card-dock-panel')).toBeNull()
  expect(slot('supervisor-card-stack')).toBeTruthy()
  move(column)
  expect(slot('column-panel')).toBeNull()
  click(/waiting.*Release notes/)
  click(/^Fold$/)
  move(column, { ...task, cards: [...task.cards, { ...card, id: 'next', blocking: true, title: 'Sign off' }] })
  expect(slot('column-panel')?.getAttribute('data-tab-id')).toBe('next')
})

async function submit() {
  let finish!: (response: Response) => void
  const send = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
  routes = installApiRoutes([{ method: 'POST', path: /\/cards\//, respond: send }])
  fireEvent.click(document.querySelector('[data-action="card-submit"]')!)
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  return (response?: Response) => act(async () => finish(response ?? jsonResponse({
    submitted: true, resumed: false, resumeRefusal: 'no_session', card: { ...card, phase: cardPhaseSchema.enum.submitted },
  })))
}

it('places one resume notice where the reply arrives and keeps it over facts after the last card', async () => {
  const move = show(beside)
  const finish = await submit()
  move(column)
  await finish()
  const done = { ...run, cards: [] }
  for (const at of [column, hidden, dock, column]) {
    move(at, done)
    const notice = screen.getByText(/could not resume/)
    expect(slot(at === column ? 'run-activity-dock' : 'supervisor-card-stack')?.contains(notice)).toBe(true)
  }
  click(/^Dismiss notice$/)
  expect(screen.queryByText(/could not resume/)).toBeNull()
})

it('keeps the toast on the whole Needs you page', async () => {
  show(whole)
  const finish = await submit()
  await finish()
  expect(await screen.findByText(/could not resume/)).toBeTruthy()
  expect(slot('card-resume-notice')).toBeNull()
})

it('toasts a late refusal once when Session has unmounted', async () => {
  const move = show(column)
  const finish = await submit()
  move(whole)
  await finish()
  expect(await screen.findAllByText(/could not resume/)).toHaveLength(1)
  expect(slot('card-resume-notice')).toBeNull()
})

const moves = [
  ['dock to column', dock, column], ['column to dock', column, dock], ['column to Needs you', column, beside],
] as const

const note = () => screen.getByLabelText<HTMLInputElement>('Note')
const custom = () => screen.getByLabelText('Custom value for Labels')
function edit() {
  fireEvent.change(note(), { target: { value: 'later' } })
  fireEvent.click(screen.getByText('Ready'))
  // Already selected: typing this value does not add a second label.
  fireEvent.change(custom(), { target: { value: 'ready' } })
}

it.each(moves)('keeps focus, selection, inner scroll and a custom value from %s', (_, from, to) => {
  const move = show(from)
  edit()
  const field = note()
  field.focus()
  field.setSelectionRange(1, 4, 'backward')
  field.scrollLeft = 8
  const scroller = slot('action-view') ?? slot('card-dock-panel')!
  scroller.scrollTop = 42
  move(to)
  expect(document.activeElement).toBe(field)
  expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([1, 4, 'backward'])
  expect(field.scrollLeft).toBe(8)
  expect((slot('action-view') ?? slot('card-dock-panel'))?.scrollTop).toBe(42)
  expect(custom()).toHaveProperty('value', 'ready')
})

it.each(moves)('keeps a running submit and the disabled fields from %s', async (_, from, to) => {
  const move = show(from)
  edit()
  const field = note()
  const finish = await submit()
  move(to)
  expect(note()).toBe(field)
  expect(field.disabled).toBe(true)
  expect(custom()).toHaveProperty('value', 'ready')
  await finish()
  expect(screen.getByText(/could not resume/)).toBeTruthy()
})

it('takes edits from the column through the whole Needs you page and back', () => {
  const move = show(column)
  edit()
  move(whole)
  expect(note().value).toBe('later')
  expect(custom()).toHaveProperty('value', 'ready')
  fireEvent.change(note(), { target: { value: 'now' } })
  move(column)
  expect(note().value).toBe('now')
  expect(custom()).toHaveProperty('value', 'ready')
})

it('focuses the panel when the focused Fold button disappears, never on a new arrival', () => {
  const move = show(column, { ...run, cards: [] })
  const before = document.activeElement
  move(column, run)
  expect(document.activeElement).toBe(before)
  screen.getByRole('button', { name: 'Fold' }).focus()
  move(dock, run)
  expect(document.activeElement).toBe(slot('card-dock-panel'))
  move(column, run)
  expect(document.activeElement).toBe(slot('decision-frame'))
})

it('follows a row into the opened card or the facts and Fold back to the same row', () => {
  show(column)
  click(/^Fold$/)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: /waiting.*Release notes/ }))
  click(/waiting.*Release notes/)
  expect(document.activeElement).toBe(slot('decision-frame'))
  click(/^Branch/)
  expect(document.activeElement).toBe(slot('run-activity-workspace')?.querySelector('button'))
  click(/waiting.*Release notes/)
  click(/^Task/)
  expect(document.activeElement).toBe(slot('run-activity-usage')?.querySelector('button'))
})

it('scrolls only the destination when longer context puts the moved field behind the buttons', () => {
  const move = show(dock)
  const field = note()
  const boxes = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === field) return new DOMRect(0, 400, 200, 30)
    if (this.dataset.slot === 'card-actions') return new DOMRect(0, 260, 200, 40)
    return new DOMRect(0, 100, 200, 200)
  })
  try {
    field.focus()
    move(column)
    expect(slot('action-view')?.scrollTop).toBe(174) // Include the focus ring.
    expect(slot('run-activity-dock')?.scrollTop).toBe(0)
  } finally {
    boxes.mockRestore()
  }
})

it('leaves the next task’s edits, focus and scroll alone after a late submit from the column', async () => {
  const move = show(column)
  edit()
  slot('action-view')!.scrollTop = 73
  const finish = await submit()
  move(column, { ...run, id: 'next' })
  expect(note().value).toBe('')
  expect(slot('action-view')?.scrollTop).toBe(0)
  expect(document.activeElement).not.toBe(note())
  fireEvent.change(note(), { target: { value: 'next task' } })
  note().focus()
  slot('action-view')!.scrollTop = 18
  await finish()
  expect(document.activeElement).toBe(note())
  expect(note().value).toBe('next task')
  expect(slot('action-view')?.scrollTop).toBe(18)
  expect(screen.queryByText(/could not resume/)).toBeNull()
})

const evidence = { ...column, side: 'changes', route: 'changes' } as const

it('keeps a submit from the whole Needs you page busy beside evidence and shows a late refusal on the card', async () => {
  const move = show(whole)
  edit()
  const finish = await submit()
  move(evidence)
  expect(note().disabled).toBe(true)
  fireEvent.click(document.querySelector('[data-action="card-submit"]')!)
  expect(routes?.requests.filter(request => request.method === 'POST')).toHaveLength(1)
  await finish(jsonResponse({ error: 'Cannot send this note' }, 400))
  expect(await screen.findByText(/Cannot send this note/)).toBeTruthy()
  move(column)
  expect(note().disabled).toBe(false)
  expect(note().value).toBe('later')
  expect(slot('column-panel')?.textContent).toContain('Cannot send this note')
})

it('places a late resume refusal from the whole page once at the current decision', async () => {
  const move = show(whole)
  const finish = await submit()
  move(evidence)
  await finish()
  expect(slot('card-resume-notice')?.textContent).toContain('could not resume')
  move(column, { ...run, cards: [] })
  expect(screen.getAllByText(/could not resume/)).toHaveLength(1)
  expect(slot('run-activity-dock')?.contains(slot('card-resume-notice'))).toBe(true)
})

it('keeps an ask answer busy across views and does not let the old page navigate on success', async () => {
  let finish!: () => void
  const send = () => new Promise<undefined>(resolve => { finish = () => resolve(undefined) })
  const leave = vi.fn()
  function Question({ page }: { page: boolean }) {
    const host = useThreadReply({ replyDelivery: { mode: 'live', isPending: false, send }, onAnswered: page ? leave : undefined }, 'question')!
    const accepted = useContext(ThreadWrites)?.accepted
    return <button disabled={host.replyDelivery?.isPending} onClick={async () => {
      await host.replyDelivery?.send('yes', undefined, 7)
      host.onAnswered?.()
    }}>{accepted?.has('ask:7') ? 'Sent' : 'Send'}</button>
  }
  const view = (page: boolean) => <ThreadCardWrites runId="run"><Question key={String(page)} page={page} /></ThreadCardWrites>
  const { rerender } = render(view(true))
  click(/^Send$/)
  rerender(view(false))
  expect(screen.getByText('Send').hasAttribute('disabled')).toBe(true)
  await act(async () => finish())
  expect(screen.getByText('Sent').hasAttribute('disabled')).toBe(false)
  expect(leave).not.toHaveBeenCalled()
})

it.each([true, false])('after a view change clears only the connection error on recovery (connection: %s)', async connection => {
  initHostContext({ pathname: '/h/remote/' })
  try {
    function Question() {
      const delivery = useThreadReply({ replyDelivery: {
        mode: 'live', isPending: false, send: async () => 'Not delivered', isConnectionFailure: () => connection,
      } }, 'question')!.replyDelivery!
      return <button onClick={() => void delivery.send('yes')}>{delivery.error ?? 'Send'}</button>
    }
    const view = (key: string) => <ThreadCardWrites runId="run"><Question key={key} /></ThreadCardWrites>
    const { rerender } = render(view('page'))
    click(/^Send$/)
    await screen.findByText('Not delivered')
    rerender(view('dock'))
    expect(screen.getByText('Not delivered')).toBeTruthy()
    act(() => {
      reportHostGatewayError('remote', 'host-unreachable')
      reportHostConnected('remote')
    })
    expect(screen.getByText(connection ? 'Send' : 'Not delivered')).toBeTruthy()
  } finally {
    initHostContext({ pathname: '/' })
    resetHostConnectionForTests()
  }
})

it('names the last stage Land in the short facts', () => {
  render(<ShortFacts rows={[{ key: 'stage', stage: taskStageSchema.enum.deliver, time: 'Started 1h ago' }]} branch={null} onOpen={vi.fn()} />)
  expect(slot('decision-task-row')?.textContent).toBe('TaskLand · Started 1h ago')
})
