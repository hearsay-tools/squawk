import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RunEvent, RunHistoryContext, RunHistoryPage } from '@open-mercato/cezar-api-client'
import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { flushAnimationFrames, installAnimationFrameQueue } from '../test/animation-frames'
import { getRunHistory, getRunHistoryContext } from './client'
import { BesideProjectScope } from './project-scope-context'
import { applyThreadEvent } from '../routes/task-thread/thread-fold-reducers'
import { createFoldState } from '../routes/task-thread/thread-fold-state'
import { MAX_HISTORY_PAGES, orderedUnique, useRunHistory } from './run-history'

vi.mock('./client', () => ({
  getRunHistory: vi.fn(),
  getRunHistoryContext: vi.fn(),
}))

// Progressive-history tests inject the coordinator seam; transport lifecycle has its own suite.
vi.mock('./live-coordinator', () => ({ subscribeLive: (demand: { projectId: string; runId: string; cursor?: string | undefined; afterSeq: number }, handlers: { frame(frame: unknown): void }) => {
  const params = new URLSearchParams()
  if (demand.cursor) params.set('cursor', demand.cursor)
  if (demand.cursor || demand.afterSeq > 0) params.set('afterSeq', String(demand.afterSeq))
  const prefix = demand.projectId === 'default' ? '/api/v1' : `/api/v1/p/${demand.projectId}`
  const source = new FakeEventSource(`${prefix}/runs/${demand.runId}/events${params.size ? `?${params}` : ''}`, handlers)
  for (const name of ['run-event', 'ui-event', 'snapshot', 'replay-complete']) source.addEventListener(name, event => {
    if (name === 'replay-complete') {
      handlers.frame({ type: 'replay-complete', projectId: demand.projectId, runId: demand.runId })
      return
    }
    const data = JSON.parse((event as MessageEvent).data as string)
    const frame = name === 'snapshot' ? { type: 'snapshot', name: 'ui-event' } : { type: 'event', name }
    handlers.frame({ ...frame, projectId: demand.projectId, runId: demand.runId, event: data })
  })
  return () => source.close()
} }))

const TOOL_STATUS = Object.fromEntries(TOOL_STATUSES.map(status => [status, status])) as { [Status in (typeof TOOL_STATUSES)[number]]: Status }
const mockHistory = vi.mocked(getRunHistory)
const mockContext = vi.mocked(getRunHistoryContext)

class FakeEventSource {
  static instances: FakeEventSource[] = []
  private readonly listeners = new Map<string, Set<(event: Event) => void>>()
  readyState = 0

  constructor(readonly url: string, private readonly handlers?: { frame?(frame: unknown): void; reset?(reason: string, signal: AbortSignal): Promise<unknown> | unknown }) {
    FakeEventSource.instances.push(this)
  }

  addEventListener(name: string, listener: (event: Event) => void): void {
    const listeners = this.listeners.get(name) ?? new Set()
    listeners.add(listener)
    this.listeners.set(name, listeners)
  }

  close(): void {
    this.readyState = 2
  }

  async reset(reason = 'test reset'): Promise<void> {
    await this.handlers?.reset?.(reason, new AbortController().signal)
  }

  /** One frame, then the animation frame that applies it (#881). Call inside `act`. */
  emit(name: string, data: string): void {
    this.deliver(name, data)
    flushAnimationFrames()
  }

  /** One frame with no animation frame after it. */
  deliver(name: string, data: string): void {
    for (const listener of this.listeners.get(name) ?? []) listener(new MessageEvent(name, { data }))
  }
}

const page = (
  seq: number,
  extras: Partial<RunHistoryPage> = {},
): RunHistoryPage => ({
  events: [{ seq, ts: '2026-07-30T00:00:00.000Z', type: 'note', message: `event-${seq}` }],
  itemCount: 1,
  liveCursor: `live-${seq}`,
  asOfSeq: seq,
  hasOlder: false,
  ...extras,
})

const context = (seq = 90): RunHistoryContext => ({
  contextEvents: [{
    seq,
    ts: '2026-07-30T00:00:00.000Z',
    type: 'plan.updated',
    entries: [{ content: 'current plan', status: 'in_progress' }],
  }],
  asOfSeq: 100,
})

function harness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, wrapper }
}

beforeEach(() => {
  vi.clearAllMocks()
  // jsdom deliberately has no native EventSource; the stream hook degrades to no live frames.
  Reflect.deleteProperty(globalThis, 'EventSource')
  installAnimationFrameQueue()
})

const note = (seq: number) =>
  JSON.stringify({ seq, ts: '2026-07-30T00:00:00.000Z', type: 'note', message: `event-${seq}` })

const tail = (from: number, to: number): RunHistoryPage => ({
  ...page(to),
  events: Array.from({ length: to - from + 1 }, (_, index) => JSON.parse(note(from + index))),
  itemCount: Math.min(100, to - from + 1),
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((settle) => { resolve = settle })
  return { promise, resolve }
}

describe('useRunHistory', () => {
  it('reads a task of another host on a timer, without a stream or a shared entry with this server', async () => {
    FakeEventSource.instances = []
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let newest = 100
      mockHistory.mockImplementation(async (_id, _cursor, options) => page(options?.hostId ? newest : 7))
      mockContext.mockImplementation(async (_id, options) => ({ ...context(), asOfSeq: options?.hostId ? newest : 7 }))
      const { client, wrapper } = harness()
      const remote = ({ children }: { children: ReactNode }) => wrapper({
        children: <BesideProjectScope projectId="acme" hostId="build-box">{children}</BesideProjectScope>,
      })
      const other = renderHook(() => useRunHistory('run-1', 'acme'), { wrapper: remote })
      await waitFor(() => expect(other.result.current.visibleEvents.map(({ seq }) => seq)).toEqual([100]))
      newest = 101
      await act(() => vi.advanceTimersByTimeAsync(2_500))
      await waitFor(() => expect(other.result.current.visibleEvents.map(({ seq }) => seq)).toContain(101))
      expect(mockHistory.mock.calls.every(([, , options]) => options?.hostId === 'build-box')).toBe(true)
      expect(FakeEventSource.instances).toHaveLength(0)

      const here = renderHook(() => useRunHistory('run-1', 'acme'), { wrapper })
      await waitFor(() => expect(here.result.current.visibleEvents.map(({ seq }) => seq)).toEqual([7]))
      expect(other.result.current.visibleEvents.map(({ seq }) => seq)).not.toContain(7)
      expect(FakeEventSource.instances).toHaveLength(1)
      client.clear()
      other.unmount()
      here.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it('hydrates the visible tail and current context independently, then prepends one older page', async () => {
    mockHistory.mockImplementation(async (_id, cursor) =>
      cursor === 'older-100'
        ? page(1)
        : page(100, { olderCursor: 'older-100', hasOlder: true }),
    )
    mockContext.mockResolvedValue(context())
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })

    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([100])
    expect(result.current.currentEvents.map(({ seq }) => seq)).toEqual([90])
    expect(result.current.hasOlder).toBe(true)

    await act(() => result.current.loadOlder())
    await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([1, 100]))
    expect(mockHistory).toHaveBeenLastCalledWith('run-1', 'older-100', expect.any(Object))
    expect(result.current.retainedPages).toBe(2)
  })

  it('falls back to the protected full replay when either optimized request cannot load', async () => {
    mockHistory.mockRejectedValue(new Error('old server'))
    mockContext.mockResolvedValue(context())
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })

    await waitFor(() => expect(result.current.fallback).toBe(true))
    expect(result.current.isPending).toBe(false)
    expect(result.current.hasOlder).toBe(false)
  })

  it.each(['history', 'context'] as const)('fallback jump preserves full replay and its live SSE when %s is unavailable', async unavailable => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    if (unavailable === 'history') {
      mockHistory.mockRejectedValue(new Error('optimized history unavailable'))
      mockContext.mockResolvedValue(context())
    } else {
      mockHistory.mockResolvedValue(page(100))
      mockContext.mockRejectedValue(new Error('optimized context unavailable'))
    }
    const { client, wrapper } = harness()
    let observe = false
    const transitions: Array<{ pending: boolean; seqs: number[] }> = []
    const { result, unmount } = renderHook(() => {
      const state = useRunHistory('fallback-jump')
      if (observe) transitions.push({ pending: state.isPending, seqs: state.visibleEvents.map(event => event.seq) })
      return state
    }, { wrapper })
    try {
      await waitFor(() => expect(result.current.fallback).toBe(true))
      const source = FakeEventSource.instances.at(-1)!
      await act(() => source.emit('run-event', JSON.stringify(page(1).events[0])))
      expect(result.current.visibleEvents.map(event => event.seq)).toEqual([1])
      const requestCount = mockHistory.mock.calls.length
      const streamCount = FakeEventSource.instances.length
      observe = true
      await act(() => result.current.jumpToLatest())
      expect(mockHistory).toHaveBeenCalledTimes(requestCount)
      expect(FakeEventSource.instances).toHaveLength(streamCount)
      expect(source.readyState).not.toBe(2)
      expect(transitions.every(state => !state.pending && state.seqs[0] === 1)).toBe(true)
      expect(result.current.currentEvents.map(event => event.seq)).toEqual([1])
      await act(() => source.emit('run-event', JSON.stringify(page(2).events[0])))
      expect(result.current.visibleEvents.map(event => event.seq)).toEqual([1, 2])
      expect(result.current.currentEvents.map(event => event.seq)).toEqual([1, 2])
    } finally {
      unmount(); client.clear(); vi.unstubAllGlobals()
    }
  })

  it('clears fallback completion before recovery resets the stream', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const recovery = deferred<RunHistoryPage>()
    mockHistory.mockRejectedValue(new Error('optimized history unavailable'))
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('same-run', 'project-a'), { wrapper })
    try {
      await waitFor(() => expect(result.current.fallback).toBe(true))
      const source = FakeEventSource.instances.at(-1)!
      act(() => source.emit('replay-complete', ''))
      expect(result.current.currentComplete).toBe(true)

      mockHistory.mockReturnValue(recovery.promise)
      let reset!: Promise<void>
      act(() => { reset = source.reset() })
      expect(result.current.currentComplete).toBe(false)
      await act(async () => {
        recovery.resolve(page(2))
        await reset
      })
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('does not reuse fallback completion for the same run in another project scope', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    mockHistory.mockRejectedValue(new Error('optimized history unavailable'))
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    const hook = renderHook(({ scope }: { scope: string }) => useRunHistory('same-run', scope), {
      wrapper, initialProps: { scope: 'project-a' },
    })
    try {
      await waitFor(() => expect(hook.result.current.fallback).toBe(true))
      const first = FakeEventSource.instances.at(-1)!
      act(() => first.emit('replay-complete', ''))
      expect(hook.result.current.currentComplete).toBe(true)

      hook.rerender({ scope: 'project-b' })
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
      expect(hook.result.current.currentComplete).toBe(false)
      act(() => FakeEventSource.instances.at(-1)!.emit('replay-complete', ''))
      expect(hook.result.current.currentComplete).toBe(true)
    } finally {
      hook.unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('does not reuse completion after fallback recovers and fails again', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    mockHistory.mockRejectedValue(new Error('optimized history unavailable'))
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('cycle-run', 'project-a'), { wrapper })
    try {
      await waitFor(() => expect(result.current.fallback).toBe(true))
      const source = FakeEventSource.instances.at(-1)!
      act(() => source.emit('replay-complete', ''))
      expect(result.current.currentComplete).toBe(true)

      mockHistory.mockResolvedValue(page(2))
      mockContext.mockResolvedValue({ ...context(), asOfSeq: 2 })
      await act(async () => { await source.reset('recover') })
      await waitFor(() => expect(result.current.fallback).toBe(false))

      mockContext.mockRejectedValue(new Error('context unavailable again'))
      await act(async () => { await client.invalidateQueries({ queryKey: ['run-history-context', 'project-a', 'cycle-run'] }) })
      await waitFor(() => expect(result.current.fallback).toBe(true))
      expect(result.current.currentComplete).toBe(false)
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('re-entry refreshes the newest page before the stream opens, showing the cached page meanwhile', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const refreshed = deferred<RunHistoryPage>()
    const answers: Array<() => Promise<RunHistoryPage>> = [
      async () => page(100), // first entry
      async () => tail(100, 105), // fold on exit
      () => refreshed.promise, // refresh on re-entry
    ]
    mockHistory.mockImplementation(() => answers.shift()!())
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    try {
      const first = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      act(() => {
        for (let seq = 101; seq <= 105; seq += 1) FakeEventSource.instances[0]!.emit('run-event', note(seq))
      })
      expect(first.result.current.visibleEvents.at(-1)?.seq).toBe(105)
      first.unmount()
      await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(2))

      const transitions: Array<{ pending: boolean; seqs: number[] }> = []
      const second = renderHook(() => {
        const state = useRunHistory('run-1')
        transitions.push({ pending: state.isPending, seqs: state.visibleEvents.map(({ seq }) => seq) })
        return state
      }, { wrapper })
      await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(3))
      // The previous visit's frames are already in the cached page, and no stream opened yet.
      expect(second.result.current.visibleEvents.at(-1)?.seq).toBe(105)
      expect(FakeEventSource.instances).toHaveLength(1)

      await act(async () => refreshed.resolve(tail(101, 150)))
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
      const stream = new URL(FakeEventSource.instances[1]!.url, 'http://localhost')
      expect(stream.searchParams.get('afterSeq')).toBe('150')
      expect(stream.searchParams.get('cursor')).toBe('live-150')
      expect(second.result.current.visibleEvents.at(-1)?.seq).toBe(150)
      // No flash: every render of the re-entry had the transcript and was never pending.
      expect(transitions.every(({ pending, seqs }) => !pending && seqs.includes(105))).toBe(true)
      second.unmount()
    } finally {
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('a failed refresh on re-entry opens the stream from the cached page', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    mockHistory.mockResolvedValueOnce(page(100)).mockRejectedValue(new Error('offline'))
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    try {
      const first = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      first.unmount()

      const second = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
      expect(new URL(FakeEventSource.instances[1]!.url, 'http://localhost').searchParams.get('afterSeq')).toBe('100')
      expect(second.result.current.fallback).toBe(false)
      expect(second.result.current.visibleEvents.map(({ seq }) => seq)).toEqual([100])
      second.unmount()
    } finally {
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('keeps a late refresh from replacing a newer cached page', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const late = deferred<RunHistoryPage>()
    const answers: Array<() => Promise<RunHistoryPage>> = [async () => page(100), () => late.promise]
    mockHistory.mockImplementation(() => answers.shift()!())
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    try {
      const first = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(first.result.current.isPending).toBe(false))
      first.unmount()
      const second = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(2))
      // Something newer (jump-to-latest, a compaction) wrote the cache while the refresh was out.
      act(() => client.setQueryData(['run-history', 'default', 'run-1'], { pages: [page(200)], pageParams: [undefined] }))
      await act(async () => late.resolve(page(150)))
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
      expect(second.result.current.visibleEvents.map(({ seq }) => seq)).toEqual([200])
      expect(new URL(FakeEventSource.instances[1]!.url, 'http://localhost').searchParams.get('afterSeq')).toBe('200')
      second.unmount()
    } finally {
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('renders the thread at most 20 times for 1,000 replayed frames', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    // Compaction at 200 frames stays in flight, so one socket carries the whole replay.
    mockHistory.mockResolvedValueOnce(page(0)).mockReturnValue(new Promise(() => {}))
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    let renders = 0
    const { result, unmount } = renderHook(() => {
      renders += 1
      return useRunHistory('run-1')
    }, { wrapper })
    try {
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      await waitFor(() => expect(result.current.contextPending).toBe(false))
      const source = FakeEventSource.instances[0]!
      renders = 0
      // Every SSE message is its own task; ten animation frames pass during the replay.
      for (let seq = 1; seq <= 1_000; seq += 1) {
        act(() => source.deliver('run-event', note(seq)))
        if (seq % 100 === 0) act(() => flushAnimationFrames())
      }
      expect(result.current.visibleEvents.at(-1)?.seq).toBe(1_000)
      expect(renders).toBeLessThanOrEqual(20)
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('jump-to-latest keeps retained pages without refetching, unmounting, or restarting SSE when the tail is loaded', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    mockHistory.mockImplementation(async (_id, cursor) =>
      cursor === 'older-100'
        ? page(1, { newerCursor: 'newer-1' })
        : page(100, { olderCursor: 'older-100', hasOlder: true }),
    )
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    let observe = false
    const transitions: Array<{ pending: boolean; pages: number }> = []
    const { result, unmount } = renderHook(() => {
      const state = useRunHistory('run-1')
      if (observe) transitions.push({ pending: state.isPending, pages: state.retainedPages })
      return state
    }, { wrapper })
    try {
      await waitFor(() => expect(result.current.hasOlder).toBe(true))
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      await act(() => result.current.loadOlder())
      await waitFor(() => expect(result.current.retainedPages).toBe(2))

      const historyCalls = mockHistory.mock.calls.length
      const contextCalls = mockContext.mock.calls.length
      const streamCount = FakeEventSource.instances.length
      observe = true
      await act(() => result.current.jumpToLatest())
      expect(result.current.retainedPages).toBe(2)
      expect(mockHistory).toHaveBeenCalledTimes(historyCalls)
      expect(mockContext).toHaveBeenCalledTimes(contextCalls)
      expect(FakeEventSource.instances).toHaveLength(streamCount)
      expect(transitions.every((state) => !state.pending)).toBe(true)
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('pins the live tail across deep older-page eviction and jumps back synchronously without reloading', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const totalPages = MAX_HISTORY_PAGES + 2
    const topSeq = totalPages * 100
    const pagesByCursor: Record<string, RunHistoryPage> = {}
    for (let index = 0; index < totalPages; index += 1) {
      const seq = (totalPages - index) * 100
      const olderSeq = seq - 100
      const cursorKey = index === 0 ? '' : `older-${seq}`
      pagesByCursor[cursorKey] = page(seq, {
        ...(olderSeq > 0 ? { olderCursor: `older-${olderSeq}`, hasOlder: true } : { hasOlder: false }),
        ...(index > 0 ? { newerCursor: `newer-${seq}` } : {}),
      })
    }
    mockHistory.mockImplementation(async (_id, cursor) => pagesByCursor[cursor ?? '']!)
    mockContext.mockResolvedValue({ ...context(), asOfSeq: topSeq })
    const { client, wrapper } = harness()
    const pendingFlags: boolean[] = []
    let observe = false
    const { result, unmount } = renderHook(() => {
      const state = useRunHistory('run-1')
      if (observe) pendingFlags.push(state.isPending)
      return state
    }, { wrapper })
    try {
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      await waitFor(() => expect(result.current.currentComplete).toBe(true))
      const source = FakeEventSource.instances[0]!
      act(() => source.emit('run-event', note(topSeq + 1)))
      expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([topSeq, topSeq + 1])

      // Load past MAX_HISTORY_PAGES so the newest page is evicted from the sliding window.
      for (let step = 0; step < totalPages - 1; step += 1) {
        await act(() => result.current.loadOlder())
      }
      const expectedOldWindow = Array.from({ length: MAX_HISTORY_PAGES }, (_, index) => (index + 1) * 100)
      await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual(expectedOldWindow))
      // Live SSE never restarted, context was never re-read, and live frames survived in currentEvents without leaking a gap into visibleEvents.
      expect(FakeEventSource.instances).toHaveLength(1)
      expect(source.readyState).not.toBe(2)
      expect(mockContext).toHaveBeenCalledTimes(1)
      expect(result.current.visibleEvents.map(({ seq }) => seq)).not.toContain(topSeq + 1)
      expect(result.current.currentEvents.map(({ seq }) => seq)).toContain(topSeq + 1)

      act(() => source.emit('run-event', note(topSeq + 2)))
      expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual(expectedOldWindow)
      expect(result.current.currentEvents.map(({ seq }) => seq)).toContain(topSeq + 2)

      const historyCalls = mockHistory.mock.calls.length
      const contextCalls = mockContext.mock.calls.length
      observe = true
      await act(() => result.current.jumpToLatest())
      await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([topSeq, topSeq + 1, topSeq + 2]))
      expect(result.current.retainedPages).toBe(1)
      expect(mockHistory).toHaveBeenCalledTimes(historyCalls)
      expect(mockContext).toHaveBeenCalledTimes(contextCalls)
      expect(FakeEventSource.instances).toHaveLength(1)
      expect(pendingFlags.every((flag) => !flag)).toBe(true)
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('compaction while browsing evicted older history updates the pinned tail without disturbing the reader', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    let newestReads = 0
    const totalPages = MAX_HISTORY_PAGES + 1
    const topSeq = totalPages * 100
    const pagesByCursor: Record<string, RunHistoryPage> = {}
    for (let index = 1; index < totalPages; index += 1) {
      const seq = (totalPages - index) * 100
      const olderSeq = seq - 100
      pagesByCursor[`older-${seq}`] = page(seq, {
        ...(olderSeq > 0 ? { olderCursor: `older-${olderSeq}`, hasOlder: true } : { hasOlder: false }),
        newerCursor: `newer-${seq}`,
      })
    }
    mockHistory.mockImplementation(async (_id, cursor) => {
      if (cursor !== undefined) return pagesByCursor[cursor]!
      newestReads += 1
      return newestReads === 1
        ? page(topSeq, { olderCursor: `older-${topSeq - 100}`, hasOlder: true })
        : tail(topSeq + 101, topSeq + 200)
    })
    mockContext.mockImplementation(async () => ({ ...context(), asOfSeq: newestReads <= 1 ? topSeq : topSeq + 200 }))
    const { client, wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('run-1'), { wrapper })
    try {
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      for (let step = 0; step < MAX_HISTORY_PAGES; step += 1) {
        await act(() => result.current.loadOlder())
      }
      const expectedOldWindow = Array.from({ length: MAX_HISTORY_PAGES }, (_, index) => (index + 1) * 100)
      await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual(expectedOldWindow))

      // Deliver 200 live frames to trigger compaction while the reader is still on the evicted older window.
      act(() => {
        for (let seq = topSeq + 1; seq <= topSeq + 200; seq += 1) FakeEventSource.instances[0]!.emit('run-event', note(seq))
      })
      await waitFor(() => expect(newestReads).toBe(2))
      await waitFor(() => expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2))
      // Reader's visible window was NOT shifted or evicted by compaction.
      expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual(expectedOldWindow)

      // Jumping to latest switches synchronously to the compacted pinned tail.
      await act(() => result.current.jumpToLatest())
      await waitFor(() => expect(result.current.visibleEvents[0]?.seq).toBe(topSeq + 101))
      expect(result.current.visibleEvents.at(-1)?.seq).toBe(topSeq + 200)
    } finally {
      unmount()
      client.clear()
      vi.unstubAllGlobals()
    }
  })

  it('prefetchOlder stages the next older page so loadOlder commits it without a second request', async () => {
    const staged = deferred<RunHistoryPage>()
    mockHistory.mockImplementation(async (_id, cursor) =>
      cursor === 'older-100'
        ? staged.promise
        : page(100, { olderCursor: 'older-100', hasOlder: true }),
    )
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('run-1'), { wrapper })
    try {
      await waitFor(() => expect(result.current.hasOlder).toBe(true))
      expect(mockHistory).toHaveBeenCalledTimes(1)

      act(() => result.current.prefetchOlder?.())
      // Repeated prefetch calls for the same cursor are deduplicated.
      act(() => result.current.prefetchOlder?.())
      expect(mockHistory).toHaveBeenCalledTimes(2)
      // Staging does not mutate visibleEvents before loadOlder commits through the scroller.
      await act(async () => {
        staged.resolve(page(50, { newerCursor: 'newer-50', hasOlder: false }))
        await staged.promise
      })
      expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([100])

      // loadOlder consumes the staged page immediately without another network call.
      await act(() => result.current.loadOlder())
      await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([50, 100]))
      expect(mockHistory).toHaveBeenCalledTimes(2)
    } finally {
      unmount()
      client.clear()
    }
  })

  it('recovers cleanly when a background prefetchOlder fails and retries on loadOlder', async () => {
    let olderAttempts = 0
    mockHistory.mockImplementation(async (_id, cursor) => {
      if (cursor !== 'older-100') return page(100, { olderCursor: 'older-100', hasOlder: true })
      olderAttempts += 1
      if (olderAttempts === 1) throw new Error('transient network error')
      return page(50, { newerCursor: 'newer-50', hasOlder: false })
    })
    mockContext.mockResolvedValue(context())
    const { client, wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('run-1'), { wrapper })
    try {
      await waitFor(() => expect(result.current.hasOlder).toBe(true))
      await act(async () => {
        result.current.prefetchOlder?.()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(olderAttempts).toBe(1)
      expect(result.current.olderError).toBeUndefined()

      await act(() => result.current.loadOlder())
      await waitFor(() => expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([50, 100]))
      expect(olderAttempts).toBe(2)
    } finally {
      unmount()
      client.clear()
    }
  })

  it('compacts a long live prefix into a fresh persisted tail page', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const compactedTail: RunHistoryPage = {
      ...page(300),
      events: Array.from({ length: 100 }, (_, index) => ({
        seq: 201 + index,
        ts: '2026-07-30T00:00:00.000Z',
        type: 'note',
        message: `event-${201 + index}`,
      })),
      itemCount: 100,
    }
    mockHistory
      .mockResolvedValueOnce(page(100))
      .mockResolvedValue(compactedTail)
    mockContext.mockResolvedValue(context())
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) {
        FakeEventSource.instances[0]!.emit(
          'run-event',
          JSON.stringify({
            seq,
            ts: '2026-07-30T00:00:00.000Z',
            type: 'note',
            message: `event-${seq}`,
          }),
        )
      }
    })

    await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.visibleEvents.at(-1)?.seq).toBe(300))
    expect(result.current.visibleEvents).toHaveLength(100)
    expect(result.current.visibleEvents[0]?.seq).toBe(201)
    expect(result.current.retainedPages).toBe(1)
    expect(FakeEventSource.instances.length).toBeGreaterThanOrEqual(2)
    vi.unstubAllGlobals()
  })

  describe('a window with older pages has no hole after the newest page is read again', () => {
    /** A transcript of notes that grows, served in pages of 100 as the history route does. */
    function growingTranscript(end: number) {
      const transcript = { end }
      const read = (cursor?: string): RunHistoryPage => {
        const after = cursor?.startsWith('newer-') ? Number(cursor.slice('newer-'.length)) : undefined
        const last = after !== undefined ? Math.min(transcript.end, after + 100)
          : cursor === undefined ? transcript.end : Number(cursor) - 1
        const first = after !== undefined ? after + 1 : Math.max(1, last - 99)
        return {
          ...tail(first, last),
          hasOlder: first > 1,
          ...(first > 1 ? { olderCursor: String(first) } : {}),
          ...(cursor === undefined || last === transcript.end ? {} : { newerCursor: `newer-${last}` }),
        }
      }
      mockHistory.mockImplementation(async (_id, cursor) => read(cursor))
      mockContext.mockImplementation(async () => ({ ...context(), asOfSeq: transcript.end }))
      return { transcript, read }
    }
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)
    const seqs = (state: { visibleEvents: RunEvent[] }) => state.visibleEvents.map(({ seq }) => seq)

    async function openWithOlderPage(end: number) {
      FakeEventSource.instances = []
      vi.stubGlobal('EventSource', FakeEventSource)
      const server = growingTranscript(end)
      const { client, wrapper } = harness()
      const hook = renderHook(() => useRunHistory('run-1'), { wrapper })
      await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
      await act(() => hook.result.current.loadOlder())
      await waitFor(() => expect(seqs(hook.result.current)).toEqual(range(end - 199, end)))
      /** 200 live frames start a compaction; the transcript can be further ahead than the stream. */
      const compact = (nextEnd: number) => {
        server.transcript.end = nextEnd
        act(() => {
          for (let seq = end + 1; seq <= end + 200; seq += 1) FakeEventSource.instances[0]!.emit('run-event', note(seq))
        })
      }
      return { ...hook, ...server, client, compact }
    }

    afterEach(() => { vi.unstubAllGlobals() })

    it('reads the pages between the window and the new page', async () => {
      const { result, compact } = await openWithOlderPage(1_000)
      compact(1_250)
      await waitFor(() => expect(seqs(result.current)).toEqual(range(801, 1_250)))
      expect(result.current.hasOlder).toBe(true)
    })

    it('starts again from the newest pages when the distance is too long', async () => {
      const { result, compact } = await openWithOlderPage(1_000)
      compact(3_000)
      await waitFor(() => expect(seqs(result.current).at(-1)).toBe(3_000))
      const first = seqs(result.current)[0]!
      expect(first).toBeGreaterThan(1_000)
      expect(seqs(result.current)).toEqual(range(first, 3_000))
      await act(() => result.current.loadOlder())
      await waitFor(() => expect(seqs(result.current)).toEqual(range(first - 100, 3_000)))
    })

    it('waits for an older page that is still loading', async () => {
      const { result, compact, read } = await openWithOlderPage(1_000)
      const older = deferred<RunHistoryPage>()
      mockHistory.mockImplementation(async (_id, cursor) => cursor === '801' ? older.promise : read(cursor))
      let loading!: Promise<void>
      act(() => { loading = result.current.loadOlder() })
      const contextReads = mockContext.mock.calls.length
      compact(1_250)
      await waitFor(() => expect(mockContext.mock.calls.length).toBeGreaterThan(contextReads))
      await act(async () => { older.resolve(read('801')); await loading })
      await waitFor(() => expect(seqs(result.current)).toEqual(range(701, 1_250)))
    })

    it('shows the newest page when a page before it cannot be read', async () => {
      const { result, compact, read } = await openWithOlderPage(1_000)
      mockHistory.mockImplementation(async (_id, cursor) => {
        if (cursor !== undefined) throw new Error('timeout')
        return read(cursor)
      })
      compact(1_250)
      await waitFor(() => expect(seqs(result.current)).toEqual(range(1_151, 1_250)))
      expect(result.current.hasOlder).toBe(true)
    })

    it('stays at the newest page when every query is invalidated', async () => {
      const { result, client, compact } = await openWithOlderPage(1_000)
      compact(1_250)
      await waitFor(() => expect(seqs(result.current)).toEqual(range(801, 1_250)))
      await act(() => client.invalidateQueries())
      act(() => FakeEventSource.instances.at(-1)!.emit('run-event', note(1_251)))
      expect(seqs(result.current)).toEqual(range(801, 1_251))
    })

    it('does not take the opening of an old turn for a connection', async () => {
      const { result, compact, read } = await openWithOlderPage(1_000)
      const opening = { ...JSON.parse(note(1_000)), type: 'turn.started' }
      mockHistory.mockImplementation(async (_id, cursor) => {
        const page = read(cursor)
        return cursor === undefined ? { ...page, events: [opening, ...page.events] } : page
      })
      compact(1_250)
      await waitFor(() => expect(seqs(result.current)).toEqual(range(801, 1_250)))
    })
  })

  // hearsay-tools/cezarion#2588: until the context lands, the current state is the newest page
  // alone, and a reader that counts agents must know it is partial.
  it('reports the current state incomplete until the context reaches the newest page', async () => {
    const late = deferred<RunHistoryContext>()
    mockHistory.mockResolvedValue(tail(51, 100))
    mockContext.mockReturnValue(late.promise)
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })

    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.currentComplete).toBe(false)
    await act(async () => late.resolve(context()))
    await waitFor(() => expect(result.current.currentComplete).toBe(true))
  })

  // A page opens with its turn's boundary, which can be far older than its first item: the
  // events between are only in a context read at or after the page.
  it('reads the context again when it was read before the page, even if the page opens with an old turn boundary', async () => {
    const agentStart = { seq: 110, ts: '2026-07-30T00:00:00.000Z', type: 'item.started', item: { kind: 'tool', id: 'agent-1', toolKind: 'task', status: TOOL_STATUS.running, title: 'Agent: one' } }
    const opened: RunHistoryPage = { ...tail(151, 250), events: [{ seq: 1, ts: '2026-07-30T00:00:00.000Z', type: 'turn.started', turnId: 't1' }, ...tail(151, 250).events] }
    const late = deferred<RunHistoryContext>()
    mockHistory.mockResolvedValue(opened)
    mockContext.mockResolvedValueOnce(context()).mockReturnValueOnce(late.promise)
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })

    await waitFor(() => expect(mockContext).toHaveBeenCalledTimes(2))
    expect(result.current.currentComplete).toBe(false)
    expect(result.current.currentEvents.map(({ seq }) => seq)).not.toContain(110)
    await act(async () => late.resolve({ contextEvents: [...context().contextEvents, agentStart] as RunHistoryContext['contextEvents'], asOfSeq: 250 }))
    await waitFor(() => expect(result.current.currentComplete).toBe(true))
    expect(result.current.currentEvents.map(({ seq }) => seq)).toContain(110)
    expect(mockContext).toHaveBeenCalledTimes(2)
  })

  it('catches each task up on its own when the next task has the same page sequence', async () => {
    mockHistory.mockResolvedValue(tail(151, 250))
    mockContext.mockImplementation(async (id) => ({ ...context(), asOfSeq: mockContext.mock.calls.filter(([called]) => called === id).length > 1 ? 250 : 100 }))
    const { wrapper } = harness()
    const { result, rerender } = renderHook(({ id }) => useRunHistory(id), { wrapper, initialProps: { id: 'run-a' } })
    await waitFor(() => expect(result.current.currentComplete).toBe(true))

    rerender({ id: 'run-b' })
    await waitFor(() => expect(mockContext.mock.calls.filter(([id]) => id === 'run-b')).toHaveLength(2))
    await waitFor(() => expect(result.current.currentComplete).toBe(true))
    mockContext.mockReset()
  })

  it('keeps a streaming item through compaction and folds the stream snapshot without duplicate text', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const at = (seq: number, type: string, rest: Record<string, unknown> = {}) =>
      JSON.stringify({ seq, ts: page(seq).events[0]!.ts, type, ...rest })
    const message = (text: string) => ({ kind: 'message', id: 'm1', role: 'assistant', text })
    const started = JSON.parse(at(100, 'item.started', { item: message('') })) as RunHistoryPage['events'][number]
    const usage = JSON.parse(at(301, 'usage.updated', { tokensUsed: 5 })) as RunHistoryPage['events'][number]
    mockHistory.mockResolvedValueOnce({ ...page(100), events: [started] })
      .mockResolvedValue({ ...page(301), events: [started, usage] })
    mockContext.mockResolvedValue(context())
    const textOf = (events: RunEvent[]) => {
      const fold = createFoldState()
      for (const event of events) applyThreadEvent(fold, event)
      return (fold.itemsById.get('m1')?.entry.entry as { text?: string } | undefined)?.text
    }
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) FakeEventSource.instances[0]!.emit('ui-event', at(seq, 'item.delta', { itemId: 'm1', field: 'text', delta: 'a' }))
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    // The new stream has sent nothing yet, and the streamed text is still there.
    expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual([100, 300, 301])
    expect(textOf(result.current.visibleEvents)).toBe('a'.repeat(200))

    act(() => {
      const source = FakeEventSource.instances[1]!
      source.emit('snapshot', at(300, 'item.updated', { item: message('a'.repeat(200)) }))
      source.emit('ui-event', at(302, 'item.delta', { itemId: 'm1', field: 'text', delta: 'b' }))
    })
    expect(textOf(result.current.visibleEvents)).toBe(`${'a'.repeat(200)}b`)
    act(() => FakeEventSource.instances[1]!.emit('ui-event', at(303, 'item.completed', { item: message(`${'a'.repeat(200)}b`) })))
    expect(textOf(result.current.visibleEvents)).toBe(`${'a'.repeat(200)}b`)
    vi.unstubAllGlobals()
  })

  it.each([
    { label: 'carries an item whose start the refreshed page evicted', closed: false, expected: [300, 302] },
    { label: 'drops an item the refreshed page completes', closed: true, expected: [301, 302] },
  ])('$label', async ({ closed, expected }) => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const at = (seq: number, type: string, rest: Record<string, unknown> = {}) =>
      ({ seq, ts: page(seq).events[0]!.ts, type, ...rest }) as RunHistoryPage['events'][number]
    const tool = (output: string) => ({ kind: 'tool', id: 't1', name: 'Bash', toolKind: 'execute', title: 'Run', status: TOOL_STATUS.running, output })
    const done = at(301, 'item.completed', { item: { ...tool('x'.repeat(200)), status: TOOL_STATUS.completed } })
    mockHistory.mockResolvedValueOnce({ ...page(100), events: [at(100, 'item.started', { item: tool('') })] })
      .mockResolvedValue({ ...page(302), events: [...(closed ? [done] : []), at(302, 'note')] })
    mockContext.mockResolvedValue(context())
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))
    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) FakeEventSource.instances[0]!.emit('ui-event', JSON.stringify(at(seq, 'item.delta', { itemId: 't1', field: 'output', delta: 'x' })))
    })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(2))
    expect(result.current.visibleEvents.map(({ seq }) => seq)).toEqual(expected)
    if (!closed) expect(result.current.visibleEvents[0]).toMatchObject({ type: 'item.updated', item: { id: 't1', output: 'x'.repeat(200) } })
    vi.unstubAllGlobals()
  })

  it('refreshes the context with each compaction, so frames before the new page stay current', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const agentStart = { seq: 110, ts: '2026-07-30T00:00:00.000Z', type: 'item.started', item: { kind: 'tool', id: 'agent-1', toolKind: 'task', status: TOOL_STATUS.running, title: 'Agent: one' } }
    mockHistory.mockResolvedValueOnce(page(100)).mockResolvedValue(tail(201, 300))
    mockContext.mockResolvedValueOnce(context())
      .mockResolvedValue({ contextEvents: [...context().contextEvents, agentStart] as RunHistoryContext['contextEvents'], asOfSeq: 300 })
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) {
        FakeEventSource.instances[0]!.emit('run-event', seq === 110 ? JSON.stringify(agentStart) : note(seq))
      }
    })

    await waitFor(() => expect(result.current.visibleEvents[0]?.seq).toBe(201))
    expect(mockContext).toHaveBeenCalledTimes(2)
    expect(result.current.currentEvents.map(({ seq }) => seq)).toContain(110)
    expect(result.current.currentComplete).toBe(true)
    vi.unstubAllGlobals()
  })

  it('keeps the newer context when an older context answer lands last', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    const late = deferred<RunHistoryContext>()
    mockHistory.mockResolvedValueOnce(page(100)).mockResolvedValue(tail(201, 300))
    mockContext.mockReturnValueOnce(late.promise).mockResolvedValue({ ...context(), asOfSeq: 300 })
    const { wrapper } = harness()
    const { result } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) FakeEventSource.instances[0]!.emit('run-event', note(seq))
    })
    await waitFor(() => expect(result.current.visibleEvents[0]?.seq).toBe(201))
    await waitFor(() => expect(result.current.currentComplete).toBe(true))
    // The first context request, read before the compaction, answers now.
    await act(async () => {
      late.resolve(context())
      await late.promise
    })
    expect(mockContext).toHaveBeenCalledTimes(2)
    expect(result.current.currentComplete).toBe(true)
    vi.unstubAllGlobals()
  })

  /**
   * The compaction call is fire-and-forget, so it has no query to carry a rejection (#827).
   * Since the client now REJECTS a malformed history page instead of casting it, this path can
   * be reached by a bad body as well as by a transport error — and must stay a silent no-op
   * rather than an unhandled rejection that fails the surrounding render.
   */
  it('survives a failed compaction: the live transcript stands and the guard reopens', async () => {
    FakeEventSource.instances = []
    vi.stubGlobal('EventSource', FakeEventSource)
    mockHistory
      .mockResolvedValueOnce(page(100))
      .mockRejectedValue(new Error('the cezar server answered /runs/run-1/history with an unexpected body'))
    mockContext.mockResolvedValue(context())
    const { wrapper } = harness()
    const { result, unmount } = renderHook(() => useRunHistory('run-1'), { wrapper })
    await waitFor(() => expect(FakeEventSource.instances).toHaveLength(1))

    act(() => {
      for (let seq = 101; seq <= 300; seq += 1) {
        FakeEventSource.instances[0]!.emit(
          'run-event',
          JSON.stringify({ seq, ts: '2026-07-30T00:00:00.000Z', type: 'note', message: `event-${seq}` }),
        )
      }
    })

    await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(2))
    // Nothing was compacted, so the events the SSE already delivered are still what renders.
    expect(result.current.visibleEvents.at(-1)?.seq).toBe(300)
    // A failed compaction is not a load failure: the transcript must NOT drop to full replay.
    expect(result.current.fallback).toBe(false)
    // Leaving the transcript retries compaction. Vitest reports any unhandled rejection.
    mockHistory.mockResolvedValue(tail(201, 300))
    unmount()
    await waitFor(() => expect(mockHistory).toHaveBeenCalledTimes(3))
    vi.unstubAllGlobals()
  })
})

describe('history event ordering', () => {
  const event = (seq: number, message = String(seq)) => ({ seq, message, ts: '2026-07-30T00:00:00.000Z', type: 'note' as const })
  it('appends ordered nonoverlapping groups, including empty inputs', () => {
    expect(orderedUnique()).toEqual([])
    expect(orderedUnique([], [event(1), event(2)], [], [event(3)])).toEqual([event(1), event(2), event(3)])
  })
  it('sorts disordered groups and keeps the last event for an overlapping sequence', () => {
    expect(orderedUnique([event(3), event(1)], [event(2), event(3, 'latest')])).toEqual([
      event(1), event(2), event(3, 'latest'),
    ])
  })
})
