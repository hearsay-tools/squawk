// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { resetCardDockMemoryForTests, TODO_TAB_ID, useCardDockState } from '@/lib/card-dock-state'
import { configureLiveSession, resetLiveSession } from './live-coordinator'
import { createQueryClient } from './query-client'
import { useDismissRunCard, useProjectRun, useSubmitRunCard } from './queries'
import { setApiTransport, type ApiTransport } from './transport'

// A card the server answered never reads as open while the run detail refetch is in flight
// (hearsay-tools/squawk#5328).
const fetchMock = vi.fn<ApiTransport>()

const PHASE = cardPhaseSchema.enum

const card = (id: string, over: Partial<SupervisorCard>): SupervisorCard => ({
  id,
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: PHASE.open,
  title: `Card ${id.slice(-1)}`,
  payload: {},
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  createdByRunId: 'r',
  ...over,
})

const Q_CARD = '00000000-0000-4000-8000-000000000001'
const Q_START = '00000000-0000-4000-8000-000000000002'
const Q_MANUAL = '00000000-0000-4000-8000-000000000003'
const Q_NOTE = '00000000-0000-4000-8000-000000000004'

const qCard = card(Q_CARD, { kind: 'question', blocking: true })
const qStart = card(Q_START, { kind: 'start_task', authority: 'operator' })
const qManual = card(Q_MANUAL, { blocking: true })
const qNote = card(Q_NOTE, {})

const cardUis: Record<string, CardUiDescriptor> = {
  [Q_CARD]: { view: { id: 'question' }, tabLabel: 'Question', submitLabel: 'Answer', fields: [] },
  [Q_START]: { tabLabel: 'Start task', submitLabel: 'Start', fields: [] },
  [Q_MANUAL]: { view: { id: 'checklist' }, submitLabel: 'Done', fields: [] },
  [Q_NOTE]: { tabLabel: 'Note', submitLabel: 'OK', fields: [] },
}

const runWith = (cards: SupervisorCard[]): ApiRun => ({
  ...makeRunRecord({ id: 'r', status: RUN_STATUS.waiting, cards }),
  cardUis,
})

const closed = (open: SupervisorCard, phase: SupervisorCard['phase']): SupervisorCard => ({ ...open, phase })

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** Answer card POSTs at once; hold every run detail GET until the test releases them. */
function serve() {
  const heldReads: ((response: Response) => void)[] = []
  fetchMock.mockImplementation((url, init) => {
    const method = init?.method ?? 'GET'
    const answered = /\/cards\/([^/]+)\/(submit|dismiss)$/.exec(url)
    if (method === 'POST' && answered) {
      const open = [qCard, qStart, qManual, qNote].find(entry => entry.id === decodeURIComponent(answered[1]!))!
      return Promise.resolve(json(answered[2] === 'submit'
        ? { submitted: true, card: closed(open, PHASE.submitted), resumed: true }
        : { dismissed: true, card: closed(open, PHASE.dismissed) }))
    }
    if (method === 'GET' && url.endsWith('/runs/r')) return new Promise(resolve => heldReads.push(resolve))
    return Promise.resolve(json({}))
  })
  return {
    release(run: ApiRun) {
      for (const resolve of heldReads.splice(0)) resolve(json(run))
    },
  }
}

function renderDock(cards: SupervisorCard[]) {
  const client = createQueryClient()
  client.setQueryData(['p', 'runs', 'detail', 'r'], runWith(cards))
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const hook = renderHook(() => {
    const run = useProjectRun('p', 'r', true, { staleTime: Number.POSITIVE_INFINITY }).data!
    return {
      run,
      submit: useSubmitRunCard('r', 'p'),
      dismiss: useDismissRunCard('r', 'p'),
      dock: useCardDockState(run, false),
    }
  }, { wrapper })
  /** Submit like the card stack does: the dock settles right after the answer. */
  const submit = (id: string) => act(async () => {
    await hook.result.current.submit.mutateAsync({ cardId: id, updatedAt: hook.result.current.run.cards!.find((card) => card.id === id)!.updatedAt })
    hook.result.current.dock.settleCard(id)
  })
  const dismiss = (id: string) => act(async () => {
    await hook.result.current.dismiss.mutateAsync(id)
    hook.result.current.dock.settleCard(id)
  })
  return { client, hook, submit, dismiss }
}

beforeEach(() => {
  setApiTransport(fetchMock)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  setApiScope('p')
})

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  resetLiveSession()
  fetchMock.mockReset()
  setApiScope(null)
})

describe('card answers in the run cache', () => {
  it('opens the next card when the user answers two cards before the run refetch lands', async () => {
    const server = serve()
    const { hook, submit } = renderDock([qCard, qStart, qManual])
    expect(hook.result.current.dock.activeTab?.id).toBe(Q_CARD)

    await submit(Q_CARD)
    expect(hook.result.current.dock.activeTab?.id).toBe(TODO_TAB_ID)

    await submit(Q_MANUAL)
    expect(hook.result.current.dock.activeTab?.id).toBe(Q_START)

    // Only the refetch can bring the new title. The answer writes already closed the other cards.
    const openCards = () => hook.result.current.run.cards?.filter(entry => entry.phase === PHASE.open)
    expect(openCards()).toEqual([qStart])
    const refreshed = { ...qStart, title: 'Start the follow-up task' }
    await act(async () => server.release(runWith([closed(qCard, PHASE.submitted), refreshed, closed(qManual, PHASE.submitted)])))
    await waitFor(() => expect(openCards()).toEqual([refreshed]))
    expect(hook.result.current.dock.activeTab?.id).toBe(Q_START)
  })

  it('drops a dismissed card from the dock before the run refetch lands', async () => {
    serve()
    const { hook, dismiss } = renderDock([qNote, qStart])
    await act(async () => hook.result.current.dock.clickTab(hook.result.current.dock.model.tabs.find(tab => tab.id === Q_NOTE)!))
    expect(hook.result.current.dock.activeTab?.id).toBe(Q_NOTE)

    await dismiss(Q_NOTE)
    expect(hook.result.current.dock.model.tabs.map(tab => tab.id)).toEqual([Q_START])
  })

  it('writes the answer into every scope the run is cached under, and nowhere else', async () => {
    serve()
    const { client, submit } = renderDock([qCard, qStart])
    client.setQueryData(['default', 'runs', 'detail', 'r'], runWith([qCard, qStart]))
    client.setQueryData(['boot', 'runs', 'detail', 'r'], runWith([qStart]))
    client.setQueryData(['other', 'runs', 'detail', 'r'], runWith([qCard, qStart]))

    await submit(Q_CARD)
    const phase = (scope: string) => client.getQueryData<ApiRun>([scope, 'runs', 'detail', 'r'])?.cards?.find(entry => entry.id === Q_CARD)?.phase
    expect(phase('p')).toBe(PHASE.submitted)
    // `default` belongs to the boot project, not to `p`; `boot` holds no such card.
    expect(phase('default')).toBe(PHASE.open)
    expect(phase('boot')).toBeUndefined()
    expect(phase('other')).toBe(PHASE.open)
  })
})
