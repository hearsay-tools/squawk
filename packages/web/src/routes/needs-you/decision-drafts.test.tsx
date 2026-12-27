// real-clock: fixed timestamps distinguish successive requests, not their age.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { installApiRoutes, jsonResponse } from '@/test/fetch-routes'
import { stateVersion } from '@/lib/decision-drafts'
import { useBareKeys } from '@/lib/bare-keys'
import { runIndexEntrySchema, runSummarySchema, toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { hasUnsavedPageInput, hasUnsentInput } from '@/lib/version-reload'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { queryKeys } from '@/api/query-keys'
import { NeedsYouPage } from './page'

import { resetToasts, Toaster } from '@/components/ui/toaster'

const send = vi.hoisted(() => vi.fn())
vi.mock('@/routes/task-thread/ask-answer', () => ({ useAskAnswer: () => ({ mode: 'live', send }) }))
vi.mock('@/components/engine-pills', async importOriginal => ({
  ...await importOriginal<typeof import('@/components/engine-pills')>(),
  useResolvedEngine: () => ({ runner: 'claude', canRun: true }),
  engineRunBody: () => ({}),
  EnginePills: ({ pick, onChange }: { pick: { runner: string }; onChange: (value: object) => void }) =>
    <button onClick={() => onChange({ ...pick, runner: 'codex' })}>Runner: {pick.runner}</button>,
}))
const first = '2026-12-10T10:00:00.000Z'
const later = '2026-12-10T11:00:00.000Z'
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000001', kind: 'manual', title: 'Release', payload: {},
  blocking: true, authority: 'supervisor', phase: cardPhaseSchema.enum.open, notify: 'while-open', createdAt: first, updatedAt: first, createdByRunId: 'target',
}

let routes: ReturnType<typeof installApiRoutes>
afterEach(() => { cleanup(); routes?.restore(); resetToasts(); send.mockReset() })

function mount(target: ApiRun) {
  const other = makeRunRecord({ id: 'other', title: 'Another task', status: RUN_STATUS.waiting, replySince: later })
  const client = createQueryClient()
  routes = installApiRoutes([
    { path: /\/history-context$/, respond: () => jsonResponse({ asOfSeq: 1, contextEvents: [
      { type: 'permission.requested', requestId: 'native', seq: 1, ts: first, title: 'Read?', options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }] },
    ] }) },
    { path: /\/runs\/(target|other)$/, respond: ({ url }) => jsonResponse(url.endsWith('/target') ? target : other) }])
  const page = (runs: ApiRun[]) => <MemoryRouter><QueryClientProvider client={client}>
    <NeedsYouPage projects={[{ id: 'project', name: 'Project', runs: runs.map(run => toRunSummary(run)) }]} refresh={vi.fn()} />
  </QueryClientProvider></MemoryRouter>
  const publish = (next: ApiRun) => client.setQueryData(queryKeys.runs.list('project'), [toRunSummary(next), toRunSummary(other)])
  publish(target)
  const view = render(page([target, other]))
  const open = (kind: string) => {
    const button = document.querySelector<HTMLButtonElement>(`[data-kind="${kind}"]:not([data-active]) button[aria-expanded="false"]`)
    if (button) fireEvent.click(button)
  }
  return {
    open,
    leave: () => view.rerender(<MemoryRouter><QueryClientProvider client={client}>
      <SupervisorCardStack run={target} projectId="project" />
    </QueryClientProvider></MemoryRouter>),
    back: () => view.rerender(page([target, other])),
    settle: () => publish(makeRunRecord({ id: 'target', status: RUN_STATUS.done })),
    replace: (next: ApiRun) => { target = next; act(() => { publish(next); client.setQueryData(queryKeys.runs.detail(next.id, 'project'), next) }); view.rerender(page([target, other])) },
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
  page.settle()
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
  expect(await screen.findByLabelText('Reply to task')).toHaveProperty('value', '')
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
  page.settle()
  expect(hasUnsavedPageInput()).toBe(false)
  expect(hasUnsentInput()).toBe(false)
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
  page.settle()
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})


it.each(['reply', 'failed'])('uses the same %s identity from detail, project and workspace even without a time', kind => {
  for (const time of [first, undefined]) {
    const run = makeRunRecord(kind === 'reply' ? { status: RUN_STATUS.waiting, replySince: time }
      : { status: RUN_STATUS.failed, finishedAt: time })
    const detail = toRunSummary(run)
    const list = runSummarySchema.parse(detail)
    const index = runIndexEntrySchema.parse({ ...detail, projectId: 'project' })
    expect(stateVersion(detail, kind)).toBe(time ?? run.startedAt ?? run.createdAt)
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
  page.settle()
})

it.each(['manual', 'reply'])('reports a late %s failure without losing text or moving the selection', async kind => {
  let refuse!: (message: string) => void
  const refused = new Promise<string>(resolve => { refuse = resolve })
  send.mockReturnValueOnce(refused)
  const target = kind === 'manual' ? {
    ...makeRunRecord({ id: 'target', status: RUN_STATUS.running, cards: [card] }),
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
  page.settle()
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
  const name = kind === 'reply' ? 'Send reply' : 'Retry task'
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
  page.settle()
})

function pendingTarget(kind: string): ApiRun {
  const base = { id: 'target', title: 'Target', finishBlocked: null }
  if (kind === 'permission') return makeRunRecord({ ...base, status: RUN_STATUS.waiting, hasPendingPermission: true })
  if (kind === 'review') return makeRunRecord({ ...base, status: RUN_STATUS.review, finishedAt: first })
  if (kind === 'failed') return makeRunRecord({ ...base, status: RUN_STATUS.failed, finishedAt: first })
  if (kind === 'reply') return makeRunRecord({ ...base, status: RUN_STATUS.waiting, replySince: first })
  const question = kind === 'question'
  const payload = question ? { askSeq: 2, questions: [{ header: 'Plan', question: 'Where?', options: [{ label: 'West' }, { label: 'East' }] }] }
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
