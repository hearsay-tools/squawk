// real-clock: fixed card timestamps, no assertions about age.
import { notifyManager, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { jsonResponse } from '@/test/fetch-routes'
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

function mount(card: SupervisorCard, ui: CardUiDescriptor, mode: 'quick' | 'open' | 'standalone', refusal?: Response) {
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
  let reads = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input instanceof Request ? input.url : input)
    if (path === base) {
      reads += 1
      return jsonResponse(run)
    }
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
    {mode === 'quick' ? <CardQuickAction {...props} onReview={onReview} /> : <CardDecision {...props} />}
  </QueryClientProvider></MemoryRouter>)
  const refresh = (next: SupervisorCard, descriptor: CardUiDescriptor) => act(async () => {
    run.cards = [next]
    run.cardUis = { [next.id]: descriptor }
    await client.invalidateQueries({ queryKey: ['acme', 'runs', 'detail', 'r'] })
    // The query tells its components one notification turn after it settles.
    await new Promise<void>((resolve) => notifyManager.schedule(resolve))
  })
  return { ...props, onReview, writes, refresh, client, reads: () => reads }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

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
  expect(row.writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, {})
  expect(row.onStale).not.toHaveBeenCalled()
})

it('renders nothing instead of an Open button when a required field blocks quick submit', async () => {
  const row = mount({ ...manual }, { ...checklist, fields: [{ type: 'text', id: 'reason', label: 'Reason', required: true }] }, 'quick')
  await waitFor(() => expect(row.reads()).toBeGreaterThanOrEqual(1))
  await waitFor(() => expect(row.client.isFetching()).toBe(0))
  expect(screen.queryByRole('button', { name: /Open/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /Done/ })).toBeNull()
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
  expect(row.writes).toHaveBeenCalledWith(`${base}/cards/${id}/submit`, { values: { prUrl } })
})

it('renders no quick action when a prefilled merge target points at another repository', async () => {
  const row = mount({ ...merge }, mergeUi('https://github.com/acme/other/pull/12'), 'quick')
  await waitFor(() => expect(row.reads()).toBeGreaterThanOrEqual(1))
  await waitFor(() => expect(row.client.isFetching()).toBe(0))
  expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /Open/ })).toBeNull()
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

it('hides the quick action if the merge defaults change while the row is mounted', async () => {
  const target = { ...merge, pr: undefined, payload: { prNumber: 12, brief: settled } }
  const descriptor = (number: number): CardUiDescriptor => ({
    fields: [{ type: 'text', id: 'prNumber', label: 'PR number', required: true, defaultValue: String(number) }],
  })
  const row = mount(target, descriptor(12), 'quick')
  expect(await screen.findByRole('button', { name: /Merge/ })).toBeTruthy()
  await row.refresh({ ...target, payload: { prNumber: 13, brief: settled } }, descriptor(13))
  await waitFor(() => expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull())
  expect(screen.queryByRole('button', { name: /Open/ })).toBeNull()
  expect(row.writes).not.toHaveBeenCalled()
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
