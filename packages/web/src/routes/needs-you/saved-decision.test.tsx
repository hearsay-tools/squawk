// real-clock: fixed card timestamps; the age of a saved read is set as an offset from now.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHumanWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/query-keys'
import { SyncMark } from '@/components/sync-mark'
import { stateVersion } from '@/lib/decision-drafts'
import { needsYouGroups } from '@/lib/needs-you-model'
import { deliverQueries } from '@/test/deliver-queries'
import { installApiRoutes, jsonResponse, pendingResponse } from '@/test/fetch-routes'
import { CardDecision, CardQuickAction } from './card-decision'
import { StateDecision } from './state-decision'

const ts = '2026-12-10T10:00:00.000Z'
const later = '2026-12-10T11:00:00.000Z'
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000001', kind: 'manual', title: 'Verify rollout', payload: {}, blocking: true,
  authority: 'supervisor', phase: cardPhaseSchema.enum.open, notify: 'while-open', createdAt: ts, updatedAt: ts, createdByRunId: 'r',
}
const base = '/api/v1/p/acme/runs/r'
const key = queryKeys.runs.detail('r', 'acme')
const task = (over: Partial<ApiRun>): ApiRun => ({ ...makeRunRecord({ id: 'r', status: RUN_STATUS.waiting }), ...over })
const withCard = (over: Partial<SupervisorCard> = {}) =>
  task({ cards: [{ ...card, ...over }], cardUis: { [card.id]: { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' } } })

const restores: Array<() => void> = []
afterEach(() => { cleanup(); for (const restore of restores.splice(0)) restore() })

/** Open `element` with `saved` in the cache. The new read of the task waits for `answer`. */
function open(element: ReactElement, saved: ApiRun | undefined, ageMs = 60_000) {
  const client = createQueryClient()
  if (saved) client.setQueryData(key, saved, { updatedAt: Date.now() - ageMs })
  let respond!: (response: Response) => void
  const detail = new Promise<Response>(resolve => { respond = resolve })
  const histories: Array<(response: Response) => void> = []
  const routes = installApiRoutes([
    { path: base, respond: () => detail },
    { path: `${base}/history-context`, respond: () => new Promise<Response>(resolve => { histories.push(resolve) }) },
  ], { unmatched: pendingResponse })
  restores.push(routes.restore)
  const page = (shown: ReactElement | null) => <MemoryRouter><QueryClientProvider client={client}>{shown}</QueryClientProvider></MemoryRouter>
  const view = render(page(element))
  return {
    histories,
    show: (shown: ReactElement | null) => view.rerender(page(shown)),
    answer: (run: ApiRun) => deliverQueries(async () => { respond(jsonResponse(run)); await detail }),
  }
}

const props = () => ({ projectId: 'acme', runId: 'r', onResolved: vi.fn(), onStale: vi.fn() })
const done = () => screen.queryByRole('button', { name: /Done: Verify rollout/ })

describe('a saved card', () => {
  it('shows at once with the syncing mark, which goes when the new read arrives', async () => {
    const page = open(<><SyncMark projectId="acme" runId="r" /><CardDecision {...props()} cardId={card.id} rowVersion={ts} /></>, withCard())
    expect(done()).toBeTruthy()
    expect(await screen.findByText('Syncing…')).toBeTruthy()
    await page.answer(withCard())
    await waitFor(() => expect(screen.queryByText('Syncing…')).toBeNull())
    expect(done()).toBeTruthy()
  })

  it('shows no syncing mark when the saved copy is only seconds old', () => {
    open(<><SyncMark projectId="acme" runId="r" /><CardDecision {...props()} cardId={card.id} rowVersion={ts} /></>, withCard(), 1_000)
    expect(done()).toBeTruthy()
    expect(screen.queryByText('Syncing…')).toBeNull()
  })

  it.each([
    ['the row shows a newer version', withCard()],
    ['the saved task does not have the card yet', task({})],
    ['the saved card is closed', withCard({ updatedAt: later, phase: cardPhaseSchema.enum.submitted })],
  ])('waits, and does not call the item gone, when %s', async (_name, saved) => {
    const item = props()
    const page = open(<CardDecision {...item} cardId={card.id} rowVersion={later} />, saved)
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(done()).toBeNull()
    expect(item.onStale).not.toHaveBeenCalled()
    await page.answer(withCard({ updatedAt: later }))
    await waitFor(() => expect(done()).toBeTruthy())
    expect(item.onStale).not.toHaveBeenCalled()
  })

  it('does not enable the one-click button of a closed row', async () => {
    const page = open(<CardQuickAction {...props()} cardId={card.id} readUpdatedAt={ts} onReview={vi.fn()} />, withCard())
    expect(screen.queryByRole('button')).toBeNull()
    await page.answer(withCard())
    await waitFor(() => expect(done()).toBeTruthy())
  })
})

describe('a saved question', () => {
  const questions = [{ header: 'Target', question: 'Deploy where?', options: [{ label: 'East' }, { label: 'West' }] }]
  const asking = () => task({ waits: [makeHumanWait({ registeredAt: ts, askSeq: 7, questions })] })
  const history = () => jsonResponse({ asOfSeq: 7, contextEvents: [{ type: 'ask.requested', ts, seq: 7, requestId: 'q7', questions }] })

  it('waits when the row shows a newer question', async () => {
    const element = (since: string) => <CardDecision {...props()} cardId={undefined} rowVersion={since} />
    const page = open(element(ts), asking())
    await deliverQueries(async () => { page.histories[0]!(history()) })
    expect(await screen.findByText('Deploy where?')).toBeTruthy()
    page.show(null)
    page.show(element(later))
    expect(screen.queryByText('Deploy where?')).toBeNull()
    expect(screen.getByText('Loading…')).toBeTruthy()
  })

  it('shows at once when the operator comes back to it', async () => {
    const element = <CardDecision {...props()} cardId={undefined} rowVersion={ts} />
    const page = open(element, asking())
    expect(screen.getByText('Loading question…')).toBeTruthy()
    await deliverQueries(async () => { page.histories[0]!(history()) })
    await page.answer(asking())
    expect(await screen.findByText('Deploy where?')).toBeTruthy()
    page.show(null)
    expect(screen.queryByText('Deploy where?')).toBeNull()
    page.show(element)
    expect(screen.getByText('Deploy where?')).toBeTruthy()
    // It is still read again.
    await waitFor(() => expect(page.histories).toHaveLength(2))
  })
})

describe('a saved review', () => {
  const review = (finishedAt: string) => task({ status: RUN_STATUS.review, finishedAt })
  const decision = (run: ApiRun, setDetailStale = vi.fn()) => {
    const row = needsYouGroups([toRunSummary(run)])[0]!.rows.find(item => item.kind === 'review')!
    return <StateDecision projectName="Project" projectId="acme" runId="r" row={row} version={stateVersion(toRunSummary(run), 'review')} onResolved={vi.fn()} dismiss={vi.fn()} setDetailStale={setDetailStale} />
  }

  it('shows at once when it is the review of the row', () => {
    open(decision(review(ts)), review(ts))
    expect(screen.queryByText('Loading task details…')).toBeNull()
    expect(screen.queryAllByRole('button').length).toBeGreaterThan(0)
  })

  it('waits when the row shows a newer review', () => {
    const setDetailStale = vi.fn()
    open(decision(review(later), setDetailStale), review(ts))
    expect(screen.getByText('Loading task details…')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(setDetailStale).not.toHaveBeenCalled()
  })
})

describe('a saved task that waits for a reply', () => {
  const waiting = (over: Partial<ApiRun> = {}) => task({ replySince: ts, finishBlocked: null, ...over })
  const row = needsYouGroups([toRunSummary(waiting())])[0]!.rows.find(item => item.kind === 'reply')!
  const decision = (version: string, setDetailStale = vi.fn()) => (
    <StateDecision projectName="Project" projectId="acme" runId="r" row={row} version={version} onResolved={vi.fn()} dismiss={vi.fn()} setDetailStale={setDetailStale} />
  )

  it('takes a reply at once, but offers Finish only after the new read', async () => {
    const page = open(decision(ts), waiting())
    expect(screen.getByRole('textbox', { name: 'Reply to task' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Finish task' })).toBeNull()
    await page.answer(waiting())
    expect(await screen.findByRole('button', { name: 'Finish task' })).toBeTruthy()
  })

  it('waits, and does not call the item gone, when the saved copy is of an earlier wait', () => {
    const setDetailStale = vi.fn()
    open(decision(later, setDetailStale), waiting())
    expect(screen.getByText('Loading task details…')).toBeTruthy()
    expect(setDetailStale).not.toHaveBeenCalled()
  })
})
