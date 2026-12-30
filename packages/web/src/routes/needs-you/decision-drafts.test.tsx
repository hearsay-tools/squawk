// real-clock: fixed timestamps distinguish successive requests, not their age.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'
import { needsYouGroups } from '@/lib/needs-you-model'
import { decisionSince, stateVersion, useDecisionDraft } from '@/lib/decision-drafts'
import { useBareKeys } from '@/lib/bare-keys'
import { runIndexEntrySchema, runSummarySchema, toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { hasUnsavedPageInput, hasUnsentInput } from '@/lib/version-reload'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetReviewNotesDrafts } from '@/routes/task-thread/review-notes-drafts'
import { openQuestionWait } from '@/test/run-summary-fixture'
import { HOSTS_RUNS_INDEX_QUERY_KEY, mergeRunsIndexRead, runsIndexSync } from '@/api/runs-index-sync'
import { createRunCacheWriter } from '@/api/run-cache'
import { runAddress } from '@/api/run-address'
import { hostRunDetailKey, queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { projectRunToTaskModel } from '@/lib/task-model'
import { UnreadResults } from '../hangar/unread-results'
import { unreadResults } from '../hangar/hangar-model'
import { NeedsYouPage } from './page'

import { resetToasts, Toaster } from '@/components/ui/toaster'

const send = vi.hoisted(() => vi.fn())
const staleRefusal = vi.hoisted(() => vi.fn(() => false))
vi.mock('@/routes/task-thread/ask-answer', () => ({ useAskAnswer: () => ({ mode: 'live', send, isStaleRefusal: staleRefusal }) }))
vi.mock('@/components/engine-pills', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/engine-pills')>(),
  useResolvedEngine: () => ({ runner: 'claude', canRun: true }),
  engineRunBody: () => ({}),
  EnginePills: ({ pick, onChange }: { pick: { runner: string }; onChange: (value: object) => void }) =>
    <button onClick={() => onChange({ ...pick, runner: 'codex' })}>Runner: {pick.runner}</button>,
}))
vi.mock('@/routes/task-thread/continuation-provider', () => ({ useContinuationProvider: () => ({ canContinue: true }) }))
const first = '2026-12-10T10:00:00.000Z'
const later = '2026-12-10T11:00:00.000Z'
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000001', kind: 'manual', title: 'Release', payload: {},
  blocking: true, authority: 'supervisor', phase: cardPhaseSchema.enum.open, notify: 'while-open', createdAt: first, updatedAt: first, createdByRunId: 'target',
}

let routes: ReturnType<typeof installApiRoutes>
/** The notices of a page outlive its components, and so does their hold on a reload. */
function dismissRefusals() {
  for (const button of document.querySelectorAll('[data-slot="refused-note"] button')) fireEvent.click(button)
}
afterEach(() => { dismissRefusals(); cleanup(); resetReviewNotesDrafts(); routes?.restore(); resetToasts(); send.mockReset(); staleRefusal.mockReset() })

function hangarSource(runs: ApiRun[]) {
  const all = unreadResults(runs.map(run => ({ ...projectRunToTaskModel({ run: toRunSummary(run) }), projectId: 'project' })))
  return { scope: 'project', all, shown: all, unreadable: [], incomplete: false }
}

function mount(target: ApiRun) {
  const hangar = target.status === RUN_STATUS.failed && !target.cards?.length
  const other = hangar ? makeRunRecord({ id: 'other', title: 'Another task', status: RUN_STATUS.failed, finishedAt: first }) : makeRunRecord({ id: 'other', title: 'Another task', status: RUN_STATUS.waiting, replySince: later })
  const client = createQueryClient()
  routes = installApiRoutes([
    { path: /\/history-context$/, respond: () => jsonResponse({ asOfSeq: 1, contextEvents: target.waits?.length ? [{ type: 'ask.requested', ts: first, seq: 2, requestId: 'legacy', questions }] : [
      { type: 'permission.requested', requestId: 'native', seq: 1, ts: first, title: 'Read?', options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }] },
    ] }) },
    { path: /\/runs\/(target|other)$/, respond: ({ url }) => jsonResponse(url.endsWith('/target') ? target : other) }])
  const page = (runs: ApiRun[]) => <MemoryRouter><QueryClientProvider client={client}>
    {hangar ? <UnreadResults now={Date.parse(later)} showCost source={hangarSource(runs)} /> : <NeedsYouPage projects={[{ id: 'project', name: 'Project', runs: runs.map(run => toRunSummary(run)) }]} refresh={vi.fn()} />}
  </QueryClientProvider></MemoryRouter>
  const publish = (next: ApiRun) => client.setQueryData(queryKeys.runs.list('project'), [toRunSummary(next), toRunSummary(other)])
  publish(target)
  const view = render(page([target, other]))
  const open = (kind: string) => {
    if (hangar) {
      const button = document.querySelector<HTMLButtonElement>(`[data-slot="hangar-result-row"][data-run-id="${kind === 'failed' ? 'target' : 'other'}"]`)
      if (button) fireEvent.click(button)
      return
    }
    const button = document.querySelector<HTMLButtonElement>(`[data-kind="${kind}"]:not([data-active]) button[aria-expanded="false"]`)
    if (button) fireEvent.click(button)
  }
  return {
    open, client,
    leave: () => view.rerender(<MemoryRouter><QueryClientProvider client={client}>
      <SupervisorCardStack run={target} projectId="project" />
    </QueryClientProvider></MemoryRouter>),
    back: () => view.rerender(page([target, other])),
    settle: () => act(async () => {
      const done = makeRunRecord({ id: 'target', status: RUN_STATUS.done })
      target = done
      publish(done)
      if (hangar) runsIndexSync(client).merge({ runs: [], perProjectLimit: 2, referenceStatuses: {}, truncated: [], generation: 'g1', eventSeq: 1 })
    }),
    replace: (next: ApiRun) => { target = next; act(() => {
      if (hangar) runsIndexSync(client).merge({ runs: [{ ...toRunSummary(next), projectId: 'project' }], perProjectLimit: 2, referenceStatuses: {}, truncated: [], generation: 'g1', eventSeq: 1 })
      publish(next); client.setQueryData(queryKeys.runs.detail(next.id, 'project'), next) }); view.rerender(page([target, other])) },
  }
}

it('keeps compatible human fields and engine picks on card replacement, not resolved engine defaults', async () => {
  const run = { ...makeRunRecord({ id: 'target', status: RUN_STATUS.running, cards: [card] }),
    cardUis: { [card.id]: { fields: [
      { type: 'text', id: 'note', label: 'Note' }, { type: 'text', id: 'target', label: 'Target', defaultValue: 'old' },
      { type: 'text', id: 'mode', label: 'Mode' }, { type: 'engine', id: 'engine', label: 'Agent' },
    ] } } } satisfies ApiRun
  const page = mount(run)
  page.open('manual')
  const note = await screen.findByRole('textbox', { name: /Note/ })
  expect(hasUnsentInput()).toBe(false)
  fireEvent.change(note, { target: { value: 'Ship' } })
  fireEvent.click(screen.getByText('Runner:'))
  page.open('reply')
  expect(await screen.findByLabelText('Reply to task')).toHaveProperty('value', '')
  expect(hasUnsavedPageInput()).toBe(false)
  expect(hasUnsentInput()).toBe(true)
  page.leave()
  expect(screen.queryByDisplayValue('Ship')).toBeNull()
  page.back()
  page.open('manual')
  expect(await screen.findByDisplayValue('Ship')).toBeTruthy()
  expect(screen.getByText('Runner: codex')).toBeTruthy()
  fireEvent.change(screen.getByRole('textbox', { name: /Mode/ }), { target: { value: 'public' } })
  page.replace({ ...run, cards: [{ ...card, updatedAt: later }], cardUis: { [card.id]: { fields: [
    { type: 'text', id: 'note', label: 'Note' }, { type: 'text', id: 'target', label: 'Target', defaultValue: 'new' },
    { type: 'toggle', id: 'mode', label: 'Public' }, { type: 'engine', id: 'engine', label: 'Agent' },
  ] } } })
  expect(await screen.findByText('This card changed. Check it before you submit.')).toBeTruthy()
  expect(screen.getByDisplayValue('Ship')).toBeTruthy()
  expect(screen.getByDisplayValue('new')).toBeTruthy()
  expect(screen.getByRole('switch', { name: /Public/ }).getAttribute('aria-checked')).toBe('false')
  page.leave()
  await page.settle()
  expect(hasUnsentInput()).toBe(false)
})

it.each(['reply', 'failed'])('keeps the %s text only for this wait or failure', async kind => {
  const run = (time: string) => makeRunRecord({ id: 'target', status: kind === 'reply' ? RUN_STATUS.waiting : RUN_STATUS.failed,
    ...(kind === 'reply' ? { replySince: time } : { finishedAt: time }) })
  const page = mount(run(first))
  if (kind === 'failed') page.open(kind)
  const label = kind === 'reply' ? 'Reply to task' : 'Retry instruction (optional)'
  fireEvent.change(await screen.findByLabelText(label), { target: { value: 'Use UTC' } })
  page.open('reply')
  expect(await screen.findByLabelText(label)).toHaveProperty('value', '')
  page.leave()
  page.back()
  if (kind === 'failed') page.open(kind)
  expect(await screen.findByLabelText(label)).toHaveProperty('value', 'Use UTC')
  page.open('reply')
  page.replace(run(later))
  page.open(kind)
  expect(await screen.findByLabelText(label)).toHaveProperty('value', '')
  fireEvent.change(screen.getByLabelText(label), { target: { value: 'New' } })
  page.leave()
  await page.settle()
  expect(hasUnsavedPageInput()).toBe(false)
  expect(hasUnsentInput()).toBe(false)
})

/** An open card keeps this failed task on Tower rather than Hangar. */
async function towerFailure() {
  const target = { ...pendingTarget('manual'), status: RUN_STATUS.failed, finishedAt: first }
  const page = mount(target)
  page.open('failed')
  const field = await screen.findByLabelText('Retry instruction (optional)')
  expect(field.closest('[data-slot="failed-triage"]')).toBeTruthy()
  fireEvent.change(field, { target: { value: 'Keep the customer ID' } })
  expect(hasUnsentInput()).toBe(true)
  return page
}

it('sends Retry once on Tower and clears the note on success', async () => {
  let accept!: () => void
  send.mockReturnValue(new Promise<void>(resolve => { accept = resolve }))
  await towerFailure()
  const retry = screen.getByRole('button', { name: 'Retry task' })
  fireEvent.click(retry)
  fireEvent.click(retry)
  expect(send).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledWith('Keep the customer ID')
  await act(async () => accept())
  expect(hasUnsentInput()).toBe(false)
})

it('keeps a refused Retry note on Tower across a row switch', async () => {
  send.mockResolvedValue('Refused')
  const page = await towerFailure()
  fireEvent.click(screen.getByRole('button', { name: 'Retry task' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry task' }).matches(':disabled')).toBe(false))
  expect(send).toHaveBeenCalledOnce()
  page.open('reply')
  await screen.findByLabelText('Reply to task')
  page.open('failed')
  expect(await screen.findByLabelText('Retry instruction (optional)')).toHaveProperty('value', 'Keep the customer ID')
  page.leave()
  await page.settle()
})

const REASON = 'Target: The task has a newer result.'
/** Presses an action whose answer comes when the test says, and refuses it as stale. */
async function staleOnTower(action: string) {
  let refuse!: () => void
  const held = new Promise<void>(resolve => { refuse = resolve })
  staleRefusal.mockReturnValue(true)
  send.mockImplementation(async () => { await held; return REASON })
  const reply = action === 'Send reply'
  const page = reply ? mount(pendingTarget('reply')) : await towerFailure()
  if (reply) fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Keep the customer ID' } })
  routes.prepend({ method: 'POST', path: /\/runs\/target\/archive$/, respond: async () => { await held; return jsonResponse({ code: 'stale_result', error: 'The task has a newer result.' }, 409) } })
  const button = screen.getByRole('button', { name: action })
  button.focus()
  fireEvent.click(button)
  return { page, refuse: () => act(async () => refuse()) }
}
const movedOn = {
  'a finish': () => makeRunRecord({ id: 'target', status: RUN_STATUS.done, finishedAt: later }),
  'a newer failure': () => ({ ...pendingTarget('manual'), status: RUN_STATUS.failed, finishedAt: later }),
  'a newer failure at the same time': () => ({ ...pendingTarget('manual'), status: RUN_STATUS.failed, finishedAt: first, resultId: 'second' }),
}

it.each(['Retry task', 'Archive', 'Send reply'].flatMap(action => Object.keys(movedOn).map(next => [action, next] as const)))(
  'keeps the text and the reason of a refused %s on Tower after %s', async (action, next) => {
    const { page, refuse } = await staleOnTower(action)
    await refuse()
    // The form still has the text, so there is no second copy yet.
    expect(screen.queryByLabelText('Unsent note')).toBeNull()
    expect(screen.getByDisplayValue('Keep the customer ID')).toBeTruthy()
    page.replace(movedOn[next as keyof typeof movedOn]())
    const reason = await screen.findByText(REASON, { selector: '[data-slot="refused-note"] *' })
    await waitFor(() => expect(screen.queryByDisplayValue('Keep the customer ID')).toBe(screen.getByLabelText('Unsent note')))
    expect(hasUnsentInput()).toBe(true)
    fireEvent.click(within(reason.closest<HTMLElement>('[data-slot="refused-note"]')!).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByLabelText('Unsent note')).toBeNull()
    await waitFor(() => expect(hasUnsentInput()).toBe(false))
  })

it.each([
  ['Retry task', 'failed', 'Retry instruction (optional)'],
  ['Archive', 'failed', 'Retry instruction (optional)'],
  ['Send reply', 'reply', 'Reply to task'],
])('ends the text of a refused %s with Dismiss when the reads still say the older state', async (action, kind, label) => {
  const { page, refuse } = await staleOnTower(action)
  await refuse()
  const others = () => fireEvent.click(document.querySelector<HTMLElement>('[data-slot="needs-you-row"]:not([data-active]) button[aria-expanded="false"]')!)
  others()
  expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Keep the customer ID')
  dismissRefusals()
  expect(hasUnsentInput()).toBe(false)
  if (kind === 'failed') page.open(kind)
  else others()
  expect(await screen.findByLabelText(label)).toHaveProperty('value', '')
  expect(screen.queryByDisplayValue('Keep the customer ID')).toBeNull()
})

it.each(['Newer words', 'Keep the customer ID'])('leaves a newer draft (%s) in its form after a slow refusal', async words => {
  const { page, refuse } = await staleOnTower('Retry task')
  // The user changes the draft while the first press still waits.
  page.open('reply')
  const { result } = renderHook(() => useDecisionDraft('project', 'target', 'failed', `at:${first}`), {
    wrapper: ({ children }) => <QueryClientProvider client={page.client}>{children}</QueryClientProvider> })
  expect(result.current.draft.text).toBe('Keep the customer ID')
  act(() => result.current.update(draft => ({ ...draft, text: 'Changed' })))
  act(() => result.current.update(draft => ({ ...draft, text: words })))
  await refuse()
  expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Keep the customer ID')
  expect(result.current.draft.text).toBe(words)
  dismissRefusals()
  expect(result.current.draft.text).toBe(words)
  expect(hasUnsentInput()).toBe(true)
  page.open('failed')
  const field = await screen.findByLabelText('Retry instruction (optional)')
  expect(field).toHaveProperty('value', words)
  fireEvent.change(field, { target: { value: '' } })
  expect(hasUnsentInput()).toBe(false)
})

it.each(['Retry task', 'Archive', 'Send reply', 'Finish task'].flatMap(action => [[action, 'stays'], [action, 'goes on']] as const))(
  'says nothing about an earlier refusal after an accepted %s when the user %s', async (action, way) => {
    const { page, refuse } = await staleOnTower(action === 'Finish task' ? 'Send reply' : action)
    await refuse()
    let accept!: () => void
    const held = new Promise<void>(resolve => { accept = resolve })
    staleRefusal.mockReturnValue(false)
    send.mockImplementation(async () => { await held })
    routes.prepend({ method: 'POST', path: /\/runs\/target\/(archive|finish)$/, respond: async () => { await held; return jsonResponse({ ok: true }) } })
    const button = await screen.findByRole('button', { name: action })
    await waitFor(() => expect(button.matches(':disabled')).toBe(false))
    fireEvent.click(button)
    if (way === 'goes on') page.leave()
    await act(async () => accept())
    if (way === 'goes on') page.back()
    const posts = routes.requests.filter(({ method, url }) => method === 'POST' && /\/target\/(archive|finish)$/.test(url)).map(({ url }) => url.split('/').at(-1))
    expect(posts).toEqual({ 'Finish task': ['finish'], Archive: ['archive', 'archive'] }[action] ?? [])
    expect(send).toHaveBeenCalledTimes({ 'Finish task': 1, Archive: 0 }[action] ?? 2)
    // Finish does not send the text. A user who left before the answer still gets it back.
    const kept = action === 'Finish task' && way === 'goes on' ? ['Keep the customer ID'] : []
    await waitFor(() => expect(screen.queryAllByLabelText<HTMLTextAreaElement>('Unsent note').map(({ value }) => value)).toEqual(kept))
    expect(document.querySelectorAll('[data-slot="refused-note"]')).toHaveLength(kept.length)
    dismissRefusals()
    await waitFor(() => expect(hasUnsentInput()).toBe(false))
  })

it('keeps the first refusal when the second press fails for another reason', async () => {
  const { page, refuse } = await staleOnTower('Retry task')
  await refuse()
  staleRefusal.mockReturnValue(false)
  send.mockResolvedValue('No connection')
  fireEvent.click(screen.getByRole('button', { name: 'Retry task' }))
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry task' }).matches(':disabled')).toBe(false))
  page.replace(movedOn['a finish']())
  expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Keep the customer ID')
  expect(screen.getByText(REASON, { selector: '[data-slot="refused-note"] *' })).toBeTruthy()
})

it('does not act on, or give its text to, a failure at the same time that the row has not shown', async () => {
  const page = await towerFailure()
  const second = { ...pendingTarget('manual'), status: RUN_STATUS.failed, finishedAt: first, resultId: 'second' }
  // The detail is newer than the row.
  act(() => { page.client.setQueryData(queryKeys.runs.detail('target', 'project'), second) })
  expect(await screen.findByText(/This no longer needs you/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Retry task' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull()
  // Then the row has it too.
  page.replace(second)
  page.open('reply')
  page.open('failed')
  expect(await screen.findByLabelText('Retry instruction (optional)')).toHaveProperty('value', '')
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
  expect(send).not.toHaveBeenCalled()
})

it('dismisses a refused note without the text that the user wrote for the newer failure', async () => {
  const { page, refuse } = await staleOnTower('Retry task')
  await refuse()
  page.replace(movedOn['a newer failure']())
  await waitFor(() => expect(screen.queryByDisplayValue('Keep the customer ID')).toBe(screen.getByLabelText('Unsent note')))
  if (!screen.queryByLabelText('Retry instruction (optional)')) page.open('failed')
  const field = await screen.findByLabelText('Retry instruction (optional)')
  expect(field).toHaveProperty('value', '')
  fireEvent.change(field, { target: { value: 'For the newer one' } })
  fireEvent.click(within(document.querySelector<HTMLElement>('[data-slot="refused-note"]')!).getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByLabelText('Unsent note')).toBeNull()
  expect(field).toHaveProperty('value', 'For the newer one')
  expect(hasUnsentInput()).toBe(true)
  fireEvent.change(field, { target: { value: '' } })
  expect(hasUnsentInput()).toBe(false)
  expect(send).toHaveBeenCalledOnce()
})

it('shows the text of a refused Retry when the user comes back to Tower', async () => {
  const { page, refuse } = await staleOnTower('Retry task')
  page.leave()
  await refuse()
  page.replace(movedOn['a finish']())
  expect(await screen.findByLabelText('Unsent note')).toHaveProperty('value', 'Keep the customer ID')
  expect(screen.getByText(REASON)).toBeTruthy()
})

it('clears the failed task note after Archive on Tower without sending it', async () => {
  await towerFailure()
  routes.prepend({ method: 'POST', path: /\/runs\/target\/archive$/, respond: () => jsonResponse({ ok: true }) })
  fireEvent.click(screen.getByRole('button', { name: 'Archive' }))
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
  expect(routes.requests.filter(request => request.method === 'POST').map(request => [request.url, request.body]))
    .toEqual([['/api/v1/p/project/runs/target/archive', { archived: true, expectedResult: expect.any(String) }]])
  expect(send).not.toHaveBeenCalled()
})

it('keeps a free-text answer and comment across rows and releases both when settled elsewhere', async () => {
  const question = { ...card, kind: 'question', payload: { askSeq: 2, questions: [{ header: 'Plan', question: 'Where?', options: [{ label: 'West' }, { label: 'East' }] }] } }
  const page = mount({ ...makeRunRecord({ id: 'target', status: RUN_STATUS.waiting, cards: [question] }),
    cardUis: { [card.id]: { fields: [], view: { id: 'question' } } } })
  page.open('question')
  fireEvent.click(await screen.findByRole('option', { name: 'Write another answer…' }))
  fireEvent.change(screen.getByLabelText('Your answer'), { target: { value: 'North' } })
  fireEvent.click(screen.getByText('+ Add comment'))
  fireEvent.change(screen.getByLabelText('Additional comments (optional)'), { target: { value: 'Before noon' } })
  page.open('reply')
  await screen.findByLabelText('Reply to task')
  page.open('question')
  expect(await screen.findByDisplayValue('North')).toBeTruthy()
  expect(screen.getByDisplayValue('Before noon')).toBeTruthy()
  page.leave()
  expect(await screen.findByDisplayValue('North')).toBeTruthy()
  expect(screen.getByDisplayValue('Before noon')).toBeTruthy()
  await page.settle()
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})


it.each(['reply', 'failed'])('uses the same %s identity from detail, project and workspace even without a time', kind => {
  for (const [time, resultId] of [[first, undefined], [undefined, undefined], [first, 'one']] as const) {
    const run = makeRunRecord(kind === 'reply' ? { status: RUN_STATUS.waiting, replySince: time }
      : { status: RUN_STATUS.failed, finishedAt: time, cards: [card], ...(resultId ? { resultId } : {}) })
    const result = resultId ? `id:${resultId}` : time && `at:${time}`
    const detail = toRunSummary(run)
    const list = runSummarySchema.parse(detail)
    const index = runIndexEntrySchema.parse({ ...detail, projectId: 'project' })
    expect(stateVersion(detail, kind)).toBe((kind === 'reply' ? time : result) ?? run.startedAt ?? run.createdAt)
    // The row still says when, not which.
    const row = needsYouGroups([detail])[0]!.rows.find(item => item.id === kind)!
    expect(decisionSince(detail, row)).toBe(time ?? run.startedAt ?? run.createdAt)
    expect(stateVersion(list, kind)).toBe(stateVersion(detail, kind))
    expect(stateVersion(index, kind)).toBe(stateVersion(detail, kind))
  }
})

it('allows a new wait of the open task as soon as both reads agree', async () => {
  const run = makeRunRecord({ id: 'target', status: RUN_STATUS.waiting, replySince: first })
  const page = mount(run)
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'First' } })
  page.replace({ ...run, replySince: later })
  page.open('reply')
  expect(await screen.findByLabelText('Reply to task')).toHaveProperty('value', '')
  expect(hasUnsentInput()).toBe(false)
})

it('moves from a typed reply with J, restores it with K and lets a station key leave the other row', async () => {
  const page = mount(makeRunRecord({ id: 'target', status: RUN_STATUS.waiting, replySince: first }))
  const station = vi.fn()
  renderHook(() => useBareKeys({ 'station-2': station }))
  const field = await screen.findByLabelText('Reply to task')
  fireEvent.change(field, { target: { value: 'Keep' } })
  fireEvent.keyDown(field, { key: 'j' })
  expect(screen.getByDisplayValue('Keep')).toBe(field)
  fireEvent.keyDown(document.body, { key: 'j' })
  expect(await screen.findByLabelText('Reply to task')).toHaveProperty('value', '')
  fireEvent.keyDown(document.body, { key: '2' })
  expect(station).toHaveBeenCalledOnce()
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(await screen.findByDisplayValue('Keep')).toBeTruthy()
  page.leave()
  await page.settle()
})

it.each(['manual', 'reply'])('reports a late %s failure without losing text or moving the selection', async kind => {
  let refuse!: (message: string) => void
  const refused = new Promise<string>(resolve => { refuse = resolve })
  send.mockReturnValueOnce(refused)
  const target = kind === 'manual' ? {
    ...makeRunRecord({ id: 'target', title: 'Release', status: RUN_STATUS.running, cards: [card] }),
    cardUis: { [card.id]: { submitLabel: 'Done', fields: [{ type: 'text' as const, id: 'note', label: 'Note' }] } },
  } : makeRunRecord({ id: 'target', title: 'Release', status: RUN_STATUS.waiting, replySince: first })
  const page = mount(target)
  routes.prepend({ method: 'POST', path: /\/submit$/, respond: async () => jsonResponse({ error: await refused }, 409) })
  render(<Toaster />)
  const input = await screen.findByRole('textbox', { name: kind === 'manual' ? /Note/ : /Reply to task/ })
  fireEvent.change(input, { target: { value: 'Save me' } })
  fireEvent.click(screen.getByRole('button', { name: kind === 'manual' ? /Done: Release/ : /Send reply/ }))
  fireEvent.keyDown(document.body, { key: 'j' })
  await screen.findByRole('heading', { name: 'Another task' })
  refuse('Not accepted')
  expect(await screen.findByText(/Release: .*Not accepted/)).toBeTruthy()
  expect(screen.getByRole('heading', { name: 'Another task' })).toBeTruthy()
  fireEvent.keyDown(document.body, { key: 'k' })
  expect(await screen.findByDisplayValue('Save me')).toBeTruthy()
  page.leave()
  await page.settle()
})

it('shows a stale notice and sends nothing after another window settles the open reply', async () => {
  const page = mount(makeRunRecord({ id: 'target', status: RUN_STATUS.waiting, replySince: first }))
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Not sent' } })
  page.replace(makeRunRecord({ id: 'target', status: RUN_STATUS.done }))
  expect(await screen.findByText(/This no longer needs you/)).toBeTruthy()
  fireEvent.keyDown(document.body, { key: 'Enter' })
  expect(screen.queryByRole('button', { name: 'Send reply' })).toBeNull()
  expect(send).not.toHaveBeenCalled()
  expect(hasUnsentInput()).toBe(false)
})

it.each(['reply', 'failed'])('locks a pending %s across row switches and unlocks its text on failure', async kind => {
  let refuse!: (message: string) => void
  send.mockReturnValue(new Promise<string>(resolve => { refuse = resolve }))
  const page = mount(makeRunRecord({ id: 'target', status: kind === 'reply' ? RUN_STATUS.waiting : RUN_STATUS.failed,
    replySince: first, finishedAt: first }))
  if (kind === 'failed') page.open(kind)
  const name = kind === 'reply' ? 'Send reply' : 'Retry'
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Only once' } })
  fireEvent.click(await screen.findByRole('button', { name }))
  fireEvent.keyDown(document.body, { key: 'j' })
  await screen.findByRole('heading', { name: 'Another task' })
  if (kind === 'reply') fireEvent.keyDown(document.body, { key: 'k' })
  else page.open(kind)
  const text = await screen.findByDisplayValue('Only once')
  const button = screen.getByRole('button', { name })
  fireEvent.keyDown(button, { key: 'Enter' })
  fireEvent.click(button)
  expect(send).toHaveBeenCalledOnce()
  expect(text.closest('[aria-busy="true"]')).toBeTruthy()
  await act(async () => refuse('Refused'))
  expect(text).toHaveProperty('value', 'Only once')
  expect(text.matches(':disabled')).toBe(false)
  page.leave()
  await page.settle()
})

function pendingTarget(kind: string): ApiRun {
  const base = { id: 'target', title: 'Target', finishBlocked: null }
  if (kind === 'permission') return makeRunRecord({ ...base, status: RUN_STATUS.waiting, hasPendingPermission: true })
  if (kind === 'review') return makeRunRecord({ ...base, status: RUN_STATUS.review, finishedAt: first })
  if (kind === 'failed') return makeRunRecord({ ...base, status: RUN_STATUS.failed, finishedAt: first })
  if (kind === 'reply') return makeRunRecord({ ...base, status: RUN_STATUS.waiting, replySince: first })
  const question = kind === 'question'
  const payload = question ? { askSeq: 2, questions }
    : { brief: { summary: 'Release', verified: [{ how: 'Unit tests' }] } }
  const target = { ...card, kind, payload, blocking: question }
  return {
    ...makeRunRecord({ ...base, status: question ? RUN_STATUS.waiting : RUN_STATUS.running, cards: [target] }),
    cardUis: { [card.id]: question ? { fields: [], view: { id: 'question' } } : { fields: [], submitLabel: kind === 'manual' ? 'Done' : 'Merge' } },
  }
}

it.each([
  ['permission', 'Allow once', false], ['review', 'Accept', false], ['reply', 'Finish task', false], ['failed', 'Archive', false],
  ['manual', 'Dismiss Release', false], ['manual', 'Done: Release', true], ['merge_pr', 'Merge: Release', true], ['question', 'West', false],
] as const)('blocks a duplicate %s write via %s after reopening', async (kind, name, quick) => {
  const page = mount(pendingTarget(kind))
  let refuse!: () => void
  const held = new Promise<void>(resolve => { refuse = resolve })
  const writes = vi.fn(async () => { await held; return jsonResponse({ error: 'Refused' }, 400) })
  routes.prepend({ method: 'POST', path: /\/runs\/target\//, respond: writes })
  if (quick) page.open('reply')
  else if (kind !== 'reply') page.open(kind)
  const control = () => screen.findByRole(kind === 'question' ? 'option' : 'button', { name })
  fireEvent.click(await control())
  await waitFor(() => expect(writes).toHaveBeenCalledOnce())
  if (!quick) page.open('reply')
  await screen.findByRole('heading', { name: 'Another task' })
  page.open(kind)
  const button = await control()
  expect(button.closest('[aria-busy="true"]')).toBeTruthy()
  const target = button.closest('[role="listbox"]') ?? button
  fireEvent.keyDown(target, { key: 'ArrowDown' })
  fireEvent.keyDown(target, { key: 'Enter' })
  fireEvent.click(button)
  await act(async () => refuse())
  await waitFor(() => expect(button.closest('[aria-busy="true"]')).toBeNull())
  expect(writes).toHaveBeenCalledOnce()
})

it('removes a successful reply after a return without moving a newer selection', async () => {
  let accept!: () => void
  send.mockReturnValue(new Promise<void>(resolve => { accept = resolve }))
  const page = mount(pendingTarget('reply'))
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Ship' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
  fireEvent.keyDown(document.body, { key: 'j' })
  fireEvent.keyDown(document.body, { key: 'k' })
  expect((await screen.findByDisplayValue('Ship')).matches(':disabled')).toBe(true)
  fireEvent.keyDown(document.body, { key: 'j' })
  const current = await screen.findByLabelText('Reply to task')
  await act(async () => accept())
  expect(screen.getByLabelText('Reply to task')).toBe(current)
  expect(screen.queryByText('Target')).toBeNull()
  page.leave()
  expect(hasUnsentInput()).toBe(false)
})

const questions = [{ header: 'Plan', question: 'Where?', options: [{ label: 'West' }, { label: 'East' }] }]
function standaloneTarget() {
  return makeRunRecord({ id: 'target', title: 'Target', status: RUN_STATUS.waiting, waits: [{ ...openQuestionWait(), questions }] })
}

it.each([
  ['permission', 'Allow once'], ['review', 'Accept'], ['review', 'Send back'], ['review', 'Draft PR'],
  ['reply', 'Finish task'], ['failed', 'Archive'], ['manual', 'Dismiss Release'], ['manual', 'Done: Release'],
  ['merge_pr', 'Merge: Release'], ['question', 'West'], ['question', 'Write a reply'],
  ['standalone', 'West'], ['standalone', 'Write a reply'], ['failed', 'Retry'], ['reply', 'Send reply'],
] as const)('reports exactly one late refusal for %s via %s and keeps focus', async (kind, name) => {
  const page = mount(kind === 'standalone' ? standaloneTarget() : pendingTarget(kind))
  render(<Toaster />)
  let refuse!: (message: string) => void
  const held = new Promise<string>(resolve => { refuse = resolve })
  send.mockReturnValueOnce(held)
  const writes = vi.fn(async () => jsonResponse({ error: await held }, 400))
  routes.prepend({ method: 'POST', path: /\/runs\/target\//, respond: writes })
  if (kind !== 'reply') page.open(kind === 'standalone' ? 'question' : kind)
  const action = await screen.findByRole(name === 'West' ? 'option' : 'button', { name })
  if (name === 'Send reply') fireEvent.change(screen.getByLabelText('Reply to task'), { target: { value: 'Ship' } })
  fireEvent.click(action)
  if (name === 'Write a reply' || name === 'Send back') {
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Wait' } })
    fireEvent.click(screen.getByRole('button', { name: name === 'Send back' ? 'Send back with notes' : 'Send reply' }))
  }
  await waitFor(() => expect(writes.mock.calls.length + send.mock.calls.length).toBe(1))
  page.open('reply')
  const focus = (await screen.findByRole('heading', { name: 'Another task' })).closest('[data-slot="decision-frame"], [data-slot="hangar-focus"]')
  expect(document.activeElement).toBe(focus)
  await act(async () => refuse('Refused'))
  await screen.findByText(/Target: .*Refused/)
  expect(document.querySelectorAll('[data-slot="toast"]')).toHaveLength(1)
  expect(document.activeElement).toBe(focus)
  page.leave()
  await page.settle()
})

it.each(['fetch', 'shared'])('retires the draft after a confirmed %s read of an archive from another window', async source => {
  const target = pendingTarget('reply')
  const page = mount(target)
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Keep until confirmed' } })
  page.leave()
  const key = workspaceQueryKeys.runsIndex
  const sync = runsIndexSync(page.client)
  const summary = toRunSummary(target)
  const snapshot = (eventSeq: number, archived: boolean) => ({
    runs: [{ ...summary, projectId: 'project', archived }], perProjectLimit: 2, referenceStatuses: {}, truncated: [], generation: 'g1', eventSeq,
  })
  try {
    sync.ready('g1', 10)
    page.client.setQueryData(key, snapshot(10, false))
    sync.run('project', { type: 'run-summary', summary: { ...summary, archived: true }, seq: 11, relationships: 'd' })
    await waitFor(() => expect(page.client.getQueryData(key)).toMatchObject({ runs: [{ archived: true }] }))
    expect(hasUnsentInput()).toBe(true)
    routes.prepend({ path: /\/runs\/target$/, respond: () => jsonResponse({ ...target, archived: true }) })
    if (source === 'shared') page.client.setQueryData(key, mergeRunsIndexRead(snapshot(11, true), page.client))
    else await page.client.fetchQuery({ queryKey: key, queryFn: () => sync.merge(snapshot(11, true)), staleTime: 0 })
    await waitFor(() => expect(hasUnsentInput()).toBe(false))
  } finally { sync.stop(); await page.settle() }
})

it('keeps a draft during an optimistic archive and rollback, then drops it on confirmation', async () => {
  const target = pendingTarget('reply')
  const page = mount(target)
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Keep me' } })
  page.leave()
  const row = { ...toRunSummary(target), projectId: 'project' }
  const index = (archived: boolean) => ({ runs: [{ ...row, archived }], truncated: [], unread: [] })
  const key = workspaceQueryKeys.runsIndex
  page.client.setQueryData(key, index(false))
  const patch = await createRunCacheWriter(page.client).patchIndex(runAddress(target.id, { projectId: 'project' }), () => run => ({ ...run, archived: true }))
  expect(hasUnsentInput()).toBe(true)
  patch.rollback()
  page.back()
  expect(await screen.findByDisplayValue('Keep me')).toBeTruthy()
  page.leave()
  routes.prepend({ path: /\/runs\/target$/, respond: () => jsonResponse({ ...target, archived: true }) })
  await page.client.fetchQuery({ queryKey: key, queryFn: () => index(true), staleTime: 0 })
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it.each(['reply', 'next wait', 'manual', 'question', 'standalone', 'empty waits', 'permission', 'review', 'failed'])('stops J and K when detail expires before the %s summary', async kind => {
  const standalone = kind === 'standalone' || kind === 'empty waits'
  const row = kind === 'next wait' ? 'reply' : standalone ? 'question' : kind
  const page = mount(standalone ? standaloneTarget() : pendingTarget(row))
  if (row !== 'reply') page.open(row)
  await waitFor(() => expect(document.querySelector('[data-active] fieldset, [data-slot="hangar-result-frame"] [data-slot="continue-form"]')).toBeTruthy())
  const gone = kind === 'next wait' ? { ...pendingTarget('reply'), replySince: later } : makeRunRecord({ id: 'target', status: RUN_STATUS.done })
  if (kind === 'empty waits') gone.waits = []
  act(() => page.client.setQueryData(queryKeys.runs.detail('target', 'project'), gone))
  const notice = kind === 'failed' ? /This result is no longer unread/ : /This no longer needs you/
  await screen.findByText(notice)
  for (const key of ['j', 'k']) {
    fireEvent.keyDown(document.body, { key })
    expect(screen.getByText(notice)).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Another task' })).toBeNull()
  }
})

it.each(['unread', 'truncated', 'missing', 'present'])('checks the %s project before pruning a workspace draft', async state => {
  const target = pendingTarget('reply')
  const page = mount(target)
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'Keep me' } })
  page.leave()
  routes.prepend({ path: /\/runs\/target$/, respond: () => jsonResponse({ error: 'not found' }, 404) })
  page.client.setQueryData(workspaceQueryKeys.runsIndex, {
    runs: state === 'present' ? [{ ...toRunSummary(target), projectId: 'project' }] : [],
    unread: state === 'unread' ? ['project'] : [], truncated: state === 'truncated' ? ['project'] : [],
  })
  await waitFor(() => expect(hasUnsentInput()).toBe(state !== 'missing'))
  await page.settle()
})

it.each(['ArrowDown', 'ArrowUp'])('enters the answer list from the frame with %s but never from an input', async key => {
  const page = mount(pendingTarget('question'))
  page.open('question')
  const option = await screen.findByRole('option', { name: 'West' })
  for (const row of screen.getAllByRole('option')) row.scrollIntoView = vi.fn()
  const frame = option.closest<HTMLElement>('[data-slot="decision-frame"]')!
  frame.focus()
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'isComposing']) {
    expect(fireEvent.keyDown(frame, { key, [modifier]: true })).toBe(true)
    expect(document.activeElement).toBe(frame)
  }
  expect(fireEvent.keyDown(frame, { key: 'Enter' })).toBe(true)
  expect(fireEvent.keyDown(frame, { key })).toBe(false)
  expect(document.activeElement?.closest('[role="listbox"]')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
  const input = screen.getByRole('textbox')
  input.focus()
  fireEvent.keyDown(input, { key })
  expect(document.activeElement).toBe(input)
  page.open('reply')
  const other = (await screen.findByLabelText('Reply to task')).closest<HTMLElement>('[data-slot="decision-frame"]')!
  expect(fireEvent.keyDown(other, { key })).toBe(true)
  expect(document.activeElement).toBe(other)
})

it('shows a refused Finish once inline and never under the next wait', async () => {
  const run = pendingTarget('reply')
  const page = mount(run)
  render(<Toaster />)
  routes.prepend({ method: 'POST', path: /\/finish$/, respond: () => jsonResponse({ error: 'Refused' }, 400) })
  fireEvent.click(await screen.findByRole('button', { name: 'Finish task' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Refused')
  expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  page.replace({ ...run, replySince: later })
  page.open('reply')
  await screen.findByRole('button', { name: 'Finish task' })
  expect(screen.queryByText(/Refused/)).toBeNull()
})


it.each(['read', 'archive', 'continue', 'fail again'])('keeps one copyable snapshot after %s elsewhere until Next', async change => {
  const run = pendingTarget('failed')
  const page = mount(run)
  fireEvent.change(await screen.findByLabelText('Retry instruction (optional)'), { target: { value: 'Save this' } })
  const updates = { read: { seenAt: later }, archive: { archived: true }, continue: { status: RUN_STATUS.running }, 'fail again': { finishedAt: later } }
  page.replace({ ...run, ...updates[change as keyof typeof updates] })
  const text = await screen.findByDisplayValue('Save this')
  expect(text).toHaveProperty('readOnly', true)
  expect(text.matches(':disabled')).toBe(false)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  // The page keeps the last copy of the note, so an update waits, and the text says why.
  expect(hasUnsentInput()).toBe(true)
  expect(screen.getByText(/does not reload this page for an update/)).toBeTruthy()
  if (change === 'read') page.replace({ ...run, archived: true })
  expect(screen.getByDisplayValue('Save this')).toBe(text)
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  expect(hasUnsentInput()).toBe(false)
  if (change === 'fail again') page.open('failed')
  expect(await screen.findByLabelText('Retry instruction (optional)')).toHaveProperty('value', '')
  expect(send).not.toHaveBeenCalled()
})

it.each([true, false])('waits for retry after a crossing read (accepted: %s)', async accepted => {
  let settle!: (error?: string) => void
  send.mockReturnValue(new Promise<string | undefined>(resolve => { settle = resolve }))
  const run = pendingTarget('failed')
  const page = mount(run)
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'My note' } })
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  page.replace({ ...run, seenAt: later })
  expect(screen.queryByText(/not sent/)).toBeNull()
  expect(screen.getByText('Sending…')).toBeTruthy()
  await act(async () => settle(accepted ? undefined : 'Refused'))
  if (accepted) expect(await screen.findByRole('heading', { name: 'Another task' })).toBeTruthy()
  else {
    expect(await screen.findByDisplayValue('My note')).toHaveProperty('readOnly', true)
    expect(screen.getByRole('alert').textContent).toBe('Refused')
  }
  expect(hasUnsentInput()).toBe(!accepted)
  if (!accepted) fireEvent.click(screen.getByRole('button', { name: 'Next' }))
})

it('keeps the result and text after a refused read and advances after confirmation', async () => {
  const page = mount(pendingTarget('failed'))
  let accept = false
  routes.prepend({ method: 'POST', path: /\/runs\/target\/read$/, respond: () => accept ? jsonResponse(pendingTarget('failed')) : jsonResponse({ error: 'Refused' }, 409) })
  const read = () => fireEvent.click(screen.getByRole('button', { name: 'Mark read' }))
  fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Here' } })
  read()
  await screen.findByText(/Refused/)
  expect(screen.getByDisplayValue('Here').matches(':disabled')).toBe(false)
  accept = true
  read()
  expect(await screen.findByRole('heading', { name: 'Another task' })).toBeTruthy()
  expect(hasUnsentInput()).toBe(false)
  page.leave()
})

it('prunes only the covered host and project after a complete read', async () => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => [useDecisionDraft("project", "target", "result", first, "one"), useDecisionDraft("project", "target", "result", first, "two")], { wrapper })
  act(() => result.current.forEach((value, i) => value.update(previous => ({ ...previous, text: String(i) }))))
  routes = installApiRoutes([{ path: /\/runs\/target$/, respond: () => jsonResponse({ ...pendingTarget('failed'), finishedAt: later }) }])
  const text = () => result.current.map(value => value.draft.text)
  const read = async (queryKey: readonly string[], data: unknown) => {
    await act(async () => { await client.fetchQuery({ queryKey, queryFn: () => data, staleTime: 0 }) })
  }
  await read(queryKeys.runs.list('project'), [])
  await read(workspaceQueryKeys.runsIndex, { runs: [], truncated: [] })
  expect(text()).toEqual(['0', '1'])
  const host = { id: 'one', state: 'connected', loaded: true, stale: false, truncated: [] }
  for (const state of [{ ...host, stale: true }, { ...host, truncated: ['project'] }, { ...host, loaded: false }]) {
    await read(HOSTS_RUNS_INDEX_QUERY_KEY, { runs: [], hosts: [state] })
    expect(text()).toEqual(['0', '1'])
  }
  // The host does not name a project that it could not read.
  await read(HOSTS_RUNS_INDEX_QUERY_KEY, { runs: [], hosts: [host] })
  expect(text()).toEqual(['0', '1'])
  const other = { ...toRunSummary(makeRunRecord({ id: 'other' })), projectId: 'project', hostId: 'one' }
  await read(HOSTS_RUNS_INDEX_QUERY_KEY, { runs: [other], hosts: [host] })
  expect(text()).toEqual(['', '1'])
  await read(hostRunDetailKey('two', 'project', 'target'), { ...pendingTarget('failed'), finishedAt: later })
  expect(text()).toEqual(['', ''])
})

it.each(['list', 'detail'] as const)('keeps new drafts when an old %s read finishes, including after release', async source => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => ({
    tower: useDecisionDraft('project', 'target', card.id),
    hangar: useDecisionDraft('project', 'other', 'result', `at:${first}`),
  }), { wrapper })
  const old = (id: string) => makeRunRecord({ id, status: RUN_STATUS.running })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const reads = source === 'list'
    ? [client.fetchQuery({ queryKey: queryKeys.runs.list('project'), queryFn: async () => {
      await pending
      return [toRunSummary(old('target')), toRunSummary(old('other'))]
    } })]
    : ['target', 'other'].map(id => client.fetchQuery({ queryKey: queryKeys.runs.detail(id, 'project'), queryFn: async () => {
      await pending
      return old(id)
    } }))
  routes = installApiRoutes([
    { path: /\/runs\/target$/, respond: () => jsonResponse(pendingTarget('manual')) },
    { path: /\/runs\/other$/, respond: () => jsonResponse({ ...pendingTarget('failed'), id: 'other' }) },
  ])
  const release = result.current.tower.hold()
  act(() => {
    result.current.tower.update(prev => ({ ...prev, text: 'Ship' }))
    result.current.hangar.update(prev => ({ ...prev, text: 'Retry' }))
  })
  await act(async () => { finish(); await Promise.all(reads) })
  act(release)
  expect([result.current.tower.draft.text, result.current.hangar.draft.text]).toEqual(['Ship', 'Retry'])
  act(() => { result.current.tower.clear(); result.current.hangar.clear() })
})

it.each(['during', 'after'])('protects edits made %s a closure check until a new confirmation', async timing => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useDecisionDraft('project', 'target', card.id), { wrapper })
  const edit = (text: string) => act(() => result.current.update(prev => ({ ...prev, text })))
  const release = result.current.hold()
  edit('First')
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  routes = installApiRoutes([{ path: /\/runs\/target$/, respond: async () => {
    await pending
    return jsonResponse(makeRunRecord({ id: 'target', status: RUN_STATUS.done }))
  } }])
  const publish = () => client.setQueryData(queryKeys.runs.list('project'), [])
  publish()
  if (timing === 'during') edit('Second')
  await act(async () => finish())
  if (timing === 'after') edit('Second')
  act(release)
  expect(result.current.draft.text).toBe('Second')
  await act(async () => { publish() })
  expect(result.current.draft.text).toBe('')
})

it('checks a real closure that arrives during confirmation of a stale read', async () => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useDecisionDraft('project', 'target', card.id), { wrapper })
  act(() => result.current.update(prev => ({ ...prev, text: 'Keep until closed' })))
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  routes = installApiRoutes([{ path: /\/runs\/target$/, respond: async () => {
    await pending
    return jsonResponse(pendingTarget('manual'))
  } }])
  client.setQueryData(queryKeys.runs.list('project'), [])
  const closed = makeRunRecord({ id: 'target', status: RUN_STATUS.done })
  routes.prepend({ path: /\/runs\/target$/, respond: () => jsonResponse(closed) })
  client.setQueryData(queryKeys.runs.detail('target', 'project'), closed)
  await act(async () => finish())
  expect(result.current.draft.text).toBe('')
})

it('keeps a note restored by Undo when an earlier archive check finishes late', async () => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useDecisionDraft('project', 'target', 'result', `at:${first}`), { wrapper })
  act(() => result.current.update(prev => ({ ...prev, text: 'Restore this' })))
  const release = result.current.hold()
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const task = pendingTarget('failed')
  const archived = { ...task, archived: true }
  routes = installApiRoutes([{ path: /\/runs\/target$/, respond: async () => {
    await pending
    return jsonResponse(archived)
  } }])
  const read = (run: ApiRun) => client.fetchQuery({ queryKey: queryKeys.runs.detail('target', 'project'), queryFn: () => run, staleTime: 0 })
  await read(archived)
  expect(routes.requests).toHaveLength(1)
  await act(async () => {
    const putBack = result.current.take()
    release()
    await read(task)
    putBack()
  })
  await act(async () => finish())
  expect(result.current.draft.text).toBe('Restore this')
  act(result.current.clear)
})

it.each(['during', 'after'])('retires a closed draft despite a stale open read %s confirmation', async timing => {
  const client = createQueryClient()
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useDecisionDraft('project', 'target', card.id), { wrapper })
  const release = result.current.hold()
  act(() => result.current.update(prev => ({ ...prev, text: 'Until closed' })))
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  routes = installApiRoutes([{ path: /\/runs\/target$/, respond: async () => {
    await pending
    return jsonResponse(makeRunRecord({ id: 'target', status: RUN_STATUS.done }))
  } }])
  client.setQueryData(queryKeys.runs.list('project'), [])
  if (timing === 'after') await act(async () => finish())
  client.setQueryData(queryKeys.runs.detail('target', 'project'), pendingTarget('manual'))
  expect(hasUnsentInput()).toBe(true)
  await act(async () => { release(); finish() })
  expect(result.current.draft.text).toBe('')
  expect(hasUnsentInput()).toBe(false)
})
