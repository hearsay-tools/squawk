import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// real-clock: the events' timestamps are fixed strings that no assertion reads.

import type { RunEvent, RunHistoryContext, RunHistoryPage } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

import { flushAnimationFrames, installAnimationFrameQueue } from '@/test/animation-frames'

const live = vi.hoisted(() => ({
  /** Every run-event subscription the history opened: its run and its frame handler. */
  subscriptions: [] as Array<{ runId: string; frame: (frame: unknown) => void; open: boolean }>,
  /** Every `reduceThread` pass: the events array it reduced. */
  reductions: [] as unknown[][],
}))

vi.mock('@/api/client', () => ({
  getRunHistory: vi.fn(async (): Promise<RunHistoryPage> => ({
    events: [event(100)], itemCount: 1, liveCursor: 'live-100', asOfSeq: 100, hasOlder: false,
  })),
  getRunHistoryContext: vi.fn(async (): Promise<RunHistoryContext> => ({ contextEvents: [], asOfSeq: 100 })),
}))
vi.mock('@/api/live-coordinator', () => ({
  subscribeLive: (demand: { runId: string }, handlers: { frame: (frame: unknown) => void }) => {
    const subscription = { runId: demand.runId, frame: handlers.frame, open: true }
    live.subscriptions.push(subscription)
    return () => { subscription.open = false }
  },
}))
vi.mock('@/api/queries', () => ({
  useRun: (id: string | undefined) => ({ data: id ? { id, status: RUN_STATUS.running } : undefined, isPending: false, isError: false }),
}))
vi.mock('./thread-state', async (original) => {
  const actual = await original<typeof import('./thread-state')>()
  return {
    ...actual,
    reduceThread: (events: RunEvent[], options?: Parameters<typeof actual.reduceThread>[1]) => {
      live.reductions.push(events)
      return actual.reduceThread(events, options)
    },
  }
})

import { useTaskThreads } from './activity-tab'
import { TaskHistoryProvider } from './task-history'

function event(seq: number): RunEvent {
  return { seq, ts: '2026-12-06T00:00:00.000Z', type: 'note', message: `event-${seq}` } as RunEvent
}

/** A view that reads the task's reduced history, as Session, Activity and Question do. */
function View({ name, runId }: { name: string; runId: string }) {
  const { history, thread } = useTaskThreads(runId)
  return <p data-testid={name}>{`${history.visibleEvents.length} events, ${thread.turns.length} turns`}</p>
}

function Page({ session = true, activity = true, supervised }: { session?: boolean; activity?: boolean; supervised?: string }) {
  return (
    <TaskHistoryProvider runId="r1">
      {session ? <View name="session" runId="r1" /> : null}
      {activity ? <View name="activity" runId="r1" /> : null}
      {supervised ? <View name="supervised" runId={supervised} /> : null}
    </TaskHistoryProvider>
  )
}

function harness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (node: ReactNode) => <QueryClientProvider client={client}>{node}</QueryClientProvider>
  return { client, wrap }
}

function emit(runId: string, seq: number) {
  act(() => {
    for (const subscription of live.subscriptions) {
      if (subscription.open && subscription.runId === runId) subscription.frame({ type: 'event', name: 'run-event', projectId: 'default', runId, event: event(seq) })
    }
    flushAnimationFrames()
  })
}

const openFor = (runId: string) => live.subscriptions.filter(subscription => subscription.open && subscription.runId === runId)

beforeEach(() => {
  live.subscriptions = []
  live.reductions = []
  installAnimationFrameQueue()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the task layout\'s shared history (hearsay-tools/squawk#4794)', () => {
  it('reduces one history change once for the visible and once for the current events, with Session and Activity both mounted', async () => {
    const { wrap } = harness()
    render(wrap(<Page />))
    await waitFor(() => expect(openFor('r1')).toHaveLength(1))

    live.reductions = []
    emit('r1', 101)

    expect(screen.getByTestId('session').textContent).toBe('2 events, 1 turns')
    expect(screen.getByTestId('activity').textContent).toBe('2 events, 1 turns')
    // One pass for `visibleEvents` and one for `currentEvents`: never one per view.
    expect(live.reductions).toHaveLength(2)
    expect(new Set(live.reductions).size).toBe(2)
  })

  it('opens no new subscription when the Activity side tab goes to Changes and back while Session stays', async () => {
    const { wrap } = harness()
    const view = render(wrap(<Page />))
    await waitFor(() => expect(openFor('r1')).toHaveLength(1))

    view.rerender(wrap(<Page activity={false} />))
    view.rerender(wrap(<Page />))
    emit('r1', 101)

    expect(live.subscriptions.filter(subscription => subscription.runId === 'r1')).toHaveLength(1)
    expect(screen.getByTestId('activity').textContent).toBe('2 events, 1 turns')
  })

  it('keeps the whole-page Activity tab live with Session not mounted', async () => {
    const { wrap } = harness()
    render(wrap(<Page session={false} />))
    await waitFor(() => expect(openFor('r1')).toHaveLength(1))

    emit('r1', 101)
    emit('r1', 102)

    expect(screen.getByTestId('activity').textContent).toBe('3 events, 1 turns')
  })

  it('gives a supervised task\'s transcript its own history beside the shared one', async () => {
    const { wrap } = harness()
    render(wrap(<Page supervised="w1" />))
    await waitFor(() => expect(openFor('w1')).toHaveLength(1))

    expect(openFor('r1')).toHaveLength(1)
  })
})
