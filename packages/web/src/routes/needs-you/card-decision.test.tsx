// real-clock: fixed card timestamps, no assertions about age.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { activityQueryKey } from '@/api/activity-live'
import { seedHealthCapabilities } from '@/test/capabilities.testkit'
import { project, run, snapshot } from '../working/activity.testkit'
import { NeedsYouPage } from './page'
import { queryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import { deliverQueries } from '@/test/deliver-queries'
import { installApiRoutes, jsonResponse, pendingResponse } from '@/test/fetch-routes'
import { CardDecision, CardQuickAction } from './card-decision'

const phase = cardPhaseSchema.enum
const id = '00000000-0000-4000-8000-000000000001'
const other = '00000000-0000-4000-8000-000000000002'
const ts = '2026-12-10T10:00:00.000Z'
const manual: SupervisorCard = {
  id, kind: 'manual', title: 'Verify rollout', payload: {}, blocking: true, authority: 'supervisor',
  phase: phase.open, notify: 'while-open', createdAt: ts, updatedAt: ts, createdByRunId: 'r',
}
const checklist: CardUiDescriptor = { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' }
const questions = [{ header: 'Target', question: 'Deploy where?', options: [{ label: 'East' }, { label: 'West' }] }]
const base = '/api/v1/p/acme/runs/r'

/** A brief with nothing for the operator to judge: the merge is one click. */
const settled = { summary: 'Fixes the export.', verified: [{ how: 'Unit tests' }] }

function mount(card: SupervisorCard, ui: CardUiDescriptor, mode: 'quick' | 'open' | 'standalone', refusal?: Response, readUpdatedAt?: string) {
  const onReview = vi.fn()
  const props = {
    projectId: 'acme', runId: 'r', cardId: mode === 'standalone' ? undefined : id,
    onStale: vi.fn(), onResolved: vi.fn(),
  }
  const run: ApiRun = {
    ...makeRunRecord({ id: 'r', status: RUN_STATUS.waiting, cards: [{ ...manual, id: other, title: 'Sibling' }, card] }),
    cardUis: { [id]: ui, [other]: checklist },
  }
  const writes = vi.fn()
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input instanceof Request ? input.url : input)
    if (path === base) return jsonResponse(run)
    if (path === `${base}/history-context`) return jsonResponse({ asOfSeq: 7, contextEvents: [
      { type: 'ask.requested', ts, seq: 7, requestId: 'legacy', questions },
    ] })
    if ((input instanceof Request ? input.method : init?.method) === 'POST') {
      writes(path, JSON.parse(input instanceof Request ? await input.text() : String(init?.body ?? '{}')))
      if (refusal) return refusal
      card.phase = phase.submitted
      return jsonResponse({ submitted: true, card, resumed: true, delivered: true })
    }
    return jsonResponse({})
  })
  const client = createQueryClient()
  render(<MemoryRouter><QueryClientProvider client={client}>
    {mode === 'quick' ? <CardQuickAction {...props} readUpdatedAt={readUpdatedAt} onReview={onReview} /> : <CardDecision {...props} />}
  </QueryClientProvider></MemoryRouter>)
  const queryKey = queryKeys.runs.detail(props.runId, props.projectId)
  const refresh = (next: SupervisorCard, descriptor: CardUiDescriptor) => deliverQueries(() => {
    run.cards = [next]
    run.cardUis = { [next.id]: descriptor }
    return client.invalidateQueries({ queryKey })
  })
  const waitForCard = () => deliverQueries(() => waitFor(() => {
    expect(client.getQueryData<ApiRun>(queryKey)?.cardUis?.[id]).toEqual(ui)
  }))
  return { ...props, onReview, writes, refresh, waitForCard }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('shows the scope immediately after answering the last card on a narrow Tower, even during invalidation', async ({ onTestFinished }) => {
  const task = { ...makeRunRecord({ id: 'r', status: RUN_STATUS.waiting, cards: [manual] }), cardUis: { [id]: checklist } }
  const active = makeRunRecord({ id: 'active', status: RUN_STATUS.running })
  const client = seedHealthCapabilities(createQueryClient())
  const key = activityQueryKey({ kind: 'project', projectId: 'acme' })
  client.setQueryData(key, snapshot(project({ projectId: 'acme', tasks: [run({ runId: active.id })] })))
  const routes = installApiRoutes([
    { path: base, respond: () => jsonResponse(task) },
    { path: `${base}/cards/${id}/submit`, method: 'POST', respond: () => jsonResponse({
      submitted: true, card: { ...manual, phase: phase.submitted }, resumed: true, delivered: true,
    }) },
    { path: /\/workspace\/activity/, respond: pendingResponse },
  ])
  onTestFinished(routes.restore)
  const runs = [toRunSummary(task), toRunSummary(active)]
  render(<MemoryRouter><QueryClientProvider client={client}>
    <NeedsYouPage projects={[{ id: 'acme', name: 'Acme', runs }]} refresh={vi.fn()} />
  </QueryClientProvider></MemoryRouter>)
  const answer = await screen.findByRole('button', { name: /Done: Verify rollout/ })
  expect(document.querySelector('[data-slot="tower-side"]')).toBeNull()
  fireEvent.click(answer)
  await screen.findByRole('heading', { name: 'Tasks in flight' })
  expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  expect(document.querySelector('[data-slot="flight-mark"]')).toBeTruthy()
})

it('opens one checklist item without a strip, sibling or blocking dismissal', async () => {
  const row = mount({ ...manual }, checklist, 'open')
  const submit = await screen.findByRole('button', { name: /Done: Verify rollout/ })
  expect(submit.closest('[data-slot="action-view"]')).toBeTruthy()
  expect(screen.queryByText('Sibling')).toBeNull()
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull()
  fireEvent.click(submit)
  await waitFor(() => expect(row.onResolved).toHaveBeenCalledOnce())
  expect(row.onStale).not.toHaveBeenCalled()
})

it.each(['manual', 'merge_pr'])('submits a closed %s through its project card endpoint', async kind => {
  const label = kind === 'manual' ? 'Done' : 'Merge'
  const row = mount({ ...manual, kind, payload: kind === 'manual' ? {} : { brief: settled }, authority: kind === 'manual' ? 'supervisor' : 'operator' }, { fields: [], submitLabel: label }, 'quick')
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(label) }))
  await waitFor(() => expect(row.onResolved).toHaveBeenCalledOnce())
  expect(row.writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, { updatedAt: ts })
  expect(row.onStale).not.toHaveBeenCalled()
})

it('offers no quick action when a required field blocks quick submit', async () => {
  const row = mount({ ...manual }, { ...checklist, fields: [{ type: 'text', id: 'reason', label: 'Reason', required: true }] }, 'quick')
  await row.waitForCard()
  expect(screen.queryByRole('button')).toBeNull()
  expect(row.writes).not.toHaveBeenCalled()
})

it('reports a closed item without falling through to its sibling', async () => {
  const row = mount({ ...manual, phase: phase.submitted }, checklist, 'open')
  await waitFor(() => expect(row.onStale).toHaveBeenCalledOnce())
  expect(screen.queryByText('Sibling')).toBeNull()
  expect(row.onResolved).not.toHaveBeenCalled()
})

it.each(['standalone', 'open'] as const)('sends Write a reply for the %s question only', async mode => {
  const card = mode === 'standalone' ? { ...manual } : { ...manual, kind: 'question', payload: { askSeq: 8, questions } }
  const row = mount(card, { view: { id: 'question' }, fields: [], submitLabel: 'Answer' }, mode)
  fireEvent.click(await screen.findByRole('button', { name: 'Write a reply' }))
  fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Wait' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
  await waitFor(() => expect(row.onResolved).toHaveBeenCalledOnce())
  expect(row.writes).toHaveBeenCalledWith(`${base}/messages`, expect.objectContaining({ text: 'Wait', askSeq: mode === 'standalone' ? 7 : 8 }))
})

it('never treats a card-backed ask as a standalone answer', async () => {
  const row = mount({ ...manual, kind: 'question', payload: { askSeq: 7, questions } }, { view: { id: 'question' }, fields: [], submitLabel: 'Answer' }, 'standalone')
  await waitFor(() => expect(row.onStale).toHaveBeenCalledOnce())
  expect(screen.queryByRole('button', { name: 'Write a reply' })).toBeNull()
})

const merge = { ...manual, kind: 'merge_pr', authority: 'operator', payload: { brief: settled }, pr: { owner: 'acme', repo: 'app', number: 12 } } satisfies SupervisorCard
const mergeUi = (target: string): CardUiDescriptor => ({
  fields: [{ type: 'text', id: 'prUrl', label: 'PR URL', required: true, defaultValue: target }],
  submitLabel: 'Merge',
})

it('accepts a required merge target only when prefilled for this PR', async () => {
  const prUrl = 'https://github.com/acme/app/pull/12'
  const row = mount({ ...merge }, mergeUi(prUrl), 'quick')
  fireEvent.click(await screen.findByRole('button', { name: /Merge/ }))
  await waitFor(() => expect(row.onResolved).toHaveBeenCalledOnce())
  expect(row.writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, { updatedAt: ts, values: { prUrl } })
})

it('renders no quick action when a prefilled merge target points at another repository', async () => {
  const row = mount({ ...merge }, mergeUi('https://github.com/acme/other/pull/12'), 'quick')
  await row.waitForCard()
  expect(screen.queryByRole('button')).toBeNull()
  expect(row.writes).not.toHaveBeenCalled()
})

it('keeps an operator refusal visible and does not advance the row', async () => {
  const row = mount({ ...merge }, checklist, 'quick', jsonResponse({ error: 'Forbidden' }, 403))
  fireEvent.click(await screen.findByRole('button', { name: /Done/ }))
  expect((await screen.findByRole('alert')).textContent).toContain('Only an operator')
  expect(row.onResolved).not.toHaveBeenCalled()
  expect(row.onStale).not.toHaveBeenCalled()
})

it('removes controls when another operator has already submitted the item', async () => {
  const row = mount({ ...manual }, checklist, 'quick', jsonResponse({ code: 'card_already_submitted' }, 409))
  fireEvent.click(await screen.findByRole('button', { name: /Done/ }))
  await waitFor(() => expect(row.onStale).toHaveBeenCalledOnce())
  expect(screen.queryByRole('button', { name: /Done/ })).toBeNull()
  expect(row.onResolved).not.toHaveBeenCalled()
})

it('offers Review if the merge defaults change while the row is mounted', async () => {
  const target = { ...merge, pr: undefined, payload: { prNumber: 12, brief: settled } }
  const descriptor = (number: number): CardUiDescriptor => ({
    fields: [{ type: 'text', id: 'prNumber', label: 'PR number', required: true, defaultValue: String(number) }],
  })
  const row = mount(target, descriptor(12), 'quick')
  expect(await screen.findByRole('button', { name: /Merge/ })).toBeTruthy()
  await row.refresh({ ...target, payload: { prNumber: 13, brief: settled } }, descriptor(13))
  await waitFor(() => expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: /Review/ }))
  expect(row.onReview).toHaveBeenCalledOnce()
  expect(row.writes).not.toHaveBeenCalled()
})

const later = '2026-12-10T10:00:01.000Z'
const changedCard = (card: SupervisorCard): SupervisorCard => ({ ...card, title: 'Verify rollout again', updatedAt: later })
const cardChanged = () => jsonResponse({ code: 'card_changed', error: 'This card changed after you read it.' }, 409)

it.each([
  ['manual', 'the row is older', { ...manual, updatedAt: later }, ts, 'Done'],
  ['manual', 'the full card is older', { ...manual }, later, 'Done'],
  ['manual', 'the saved row has no version', { ...manual }, undefined, 'Done'],
])('a closed %s names the version the person read: %s', async (_kind, _name, card, row, label) => {
  const { writes } = mount(card, { fields: [], submitLabel: label }, 'quick', undefined, row)
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(label) }))
  await waitFor(() => expect(writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, { updatedAt: ts }))
})

it.each([
  ['the row is older', { ...merge, updatedAt: later }, ts],
  ['the full card is older', { ...merge }, later],
])('a closed merge offers Review, not a merge that would be refused, when %s', async (_name, card, readUpdatedAt) => {
  const { writes, onReview } = mount(card, { fields: [], submitLabel: 'Merge' }, 'quick', undefined, readUpdatedAt)
  fireEvent.click(await screen.findByRole('button', { name: /Review/ }))
  expect(onReview).toHaveBeenCalledOnce()
  expect(writes).not.toHaveBeenCalled()
  expect(screen.getByRole('status').textContent).toBe('This card changed. Check it before you submit.')
})

it.each([
  ['merge_pr', merge, 'Merge', 'Review'],
  ['manual', manual, 'Done', 'Done'],
])('after a refused %s the closed row says that the card changed', async (_kind, card, label, next) => {
  const row = mount({ ...card }, { fields: [], submitLabel: label }, 'quick', cardChanged())
  const button = await screen.findByRole('button', { name: new RegExp(label) })
  button.focus()
  fireEvent.click(button)
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('This card changed. Check it before you submit.'))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: new RegExp(next) })).toBe(button)
  expect(row.onResolved).not.toHaveBeenCalled()
  expect(row.onStale).not.toHaveBeenCalled()
  expect(row.writes).toHaveBeenCalledOnce()
})

it.each([
  ['merge_pr', merge, 'Merge', 'Review'],
  ['manual', manual, 'Done', 'Done'],
])('a %s that changes while its closed row is shown gets the notice', async (_kind, card, label, next) => {
  const ui = { fields: [], submitLabel: label }
  const row = mount({ ...card }, ui, 'quick')
  const button = await screen.findByRole<HTMLButtonElement>('button', { name: new RegExp(label) })
  await row.refresh({ ...card, phase: phase.submitting }, ui)
  expect(button.disabled).toBe(true)
  await row.refresh({ ...card }, ui)
  expect(button.disabled).toBe(false)
  expect(screen.getByRole('status').textContent).toBe('')
  await row.refresh(changedCard(card), ui)
  expect(screen.getByRole('status').textContent).toContain('This card changed')
  expect(screen.getByRole('button', { name: `${next}: Verify rollout again` })).toBeTruthy()
})

it('shows the new quick answers with the notice after a refused answer', async () => {
  const question = (labels: string[]): SupervisorCard => ({
    ...manual, kind: 'question', payload: { questions: [{ header: 'Target', question: 'Deploy where?', options: labels.map((label) => ({ label })) }] },
  })
  const ui = { view: { id: 'question' }, fields: [], submitLabel: 'Answer' }
  const row = mount(question(['East', 'West']), ui, 'open', cardChanged())
  fireEvent.click(await screen.findByRole('option', { name: /East/ }))
  await waitFor(() => expect(row.writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, { updatedAt: ts, values: { q_0: 'East' } }))
  await row.refresh({ ...question(['North', 'South']), updatedAt: later }, ui)
  expect(await screen.findByRole('option', { name: /North/ })).toBeTruthy()
  expect(screen.queryByRole('option', { name: /East/ })).toBeNull()
  expect(screen.getByText('This card changed. Check it before you submit.')).toBeTruthy()
})

it.each([
  ['a decision for the operator', { brief: { ...settled, decide: ['The filter is on by default. Keep it on?'] } }],
  ['no brief', {}],
  ['a brief that cannot be read', { brief: { summary: '' } }],
])('offers Review, not a one-click merge, for %s', async (_name, payload) => {
  const row = mount({ ...merge, payload }, mergeUi('https://github.com/acme/app/pull/12'), 'quick')
  fireEvent.click(await screen.findByRole('button', { name: 'Review: Verify rollout' }))
  expect(row.onReview).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull()
  expect(row.writes).not.toHaveBeenCalled()
})

it('merges in one click when the brief leaves nothing to decide', async () => {
  const row = mount({ ...merge, payload: { brief: { ...settled, decide: [] } } }, mergeUi('https://github.com/acme/app/pull/12'), 'quick')
  fireEvent.click(await screen.findByRole('button', { name: 'Merge: Verify rollout' }))
  await waitFor(() => expect(row.onResolved).toHaveBeenCalledOnce())
  expect(row.onReview).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: /Review/ })).toBeNull()
})

it('keeps the Tower decision chip native and file links on the original project route', async () => {
  const url = 'https://github.com/acme/app/pull/12'
  mount({ ...merge, context: '[Notes](notes.md)' }, mergeUi(url), 'open')
  const chip = await screen.findByRole('link', { name: /Open the pull request #12/ })
  expect(chip.getAttribute('href')).toBe(url)
  expect(chip.getAttribute('target')).toBe('_blank')
  expect(fireEvent.click(chip)).toBe(true)
  expect(screen.getByRole('link', { name: 'Notes' }).getAttribute('href')).toBe('/p/acme/tasks/r/files?path=notes.md')
})
