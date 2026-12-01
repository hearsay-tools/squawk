/** Unit tests for multi-host runs-index sync, cache, routing, and WeakMap invariants (hearsay-tools/squawk#4541). */
import { QueryClientProvider, QueryObserver, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun, HostsRunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'

import { ApiError, errorFor, formatApiError, registerHostLabels } from './client-core'
import { createWorkspaceSeqFence, parseHostWorkspaceEvent } from './events'
import { mainQueryKeys } from './hosts'
import { createQueryClient } from './query-client'
import { queryKeys } from './query-keys'
import { useMarkRunSeen, useMarkRunUnseen } from './queries-runs'
import { projectAddress, runAddress } from './run-address'
import { createRunCacheWriter } from './run-cache'
import { applyHostsIndexBatch, createIndexOverlay, overlayReady, overlayRecord, pruneOverlay } from './runs-index-cache'
import { createHostsRunsIndexSync, HOSTS_RUNS_INDEX_QUERY_KEY, runsIndexSync, RUNS_INDEX_QUERY_KEY, type HostsRunsIndexSync } from './runs-index-sync'
import { toGlobalTasks } from '@/lib/global-tasks'
import { globalTaskToTaskModel } from '@/lib/task-model'
import { groupIndexedTasks } from '@/lib/task-origin'
import { ownRepoReferences, taskReferences } from '@/lib/tasks-table'
import { resumeAfterIdleTeardown, useAskAnswer } from '@/routes/task-thread/ask-answer'
import { jsonResponse, makeHostRunEntry, makeHostRunSummary, makeHostRunsIndexState, makeHostsRunsIndexResponse, makeProject } from '@/test/multi-host.testkit'

let client: QueryClient
let frames: Array<() => void>
const flushFrames = () => { const due = frames; frames = []; for (const fn of due) fn() }
const cachedHosts = () => client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
  frames = []
  vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => { frames.push(cb); return frames.length }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  client = createQueryClient()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('parseHostWorkspaceEvent and seq fence', () => {
  it.each([
    ['host-run-summary', JSON.stringify({ hostId: 'h1', project: 'p1', seq: 1, run: makeHostRunSummary('r1') }), 'host-run-summary'],
    ['host-run-deleted', JSON.stringify({ hostId: 'h1', project: 'p1', seq: 2, id: 'r1' }), 'host-run-deleted'],
    ['host-usage', JSON.stringify({ hostId: 'h1', project: 'p1', usage: { r1: { cpuPct: 12, rssBytes: 1024, procCount: 1 } } }), 'host-usage'],
    ['hosts-changed', JSON.stringify({ hostIds: ['h1'], stateChanged: false, indexChanged: true }), 'hosts-changed'],
    ['host-run-summary', '{"hostId":"h1","seq":0}', null],
    ['unknown', '{}', null],
  ] as const)('parses %s -> %s', (name, raw, expectedType) => {
    expect(parseHostWorkspaceEvent(name, raw)?.type ?? null).toBe(expectedType)
  })

  it('seed ignores frames at or below seeded seq while keeping non-seeded repeat-seq gap detection', () => {
    const seededFence = createWorkspaceSeqFence()
    seededFence.seed(50)
    expect([49, 50, 51, 53].map((s) => seededFence.frame(s))).toEqual([false, false, false, true])
    const plainFence = createWorkspaceSeqFence()
    expect([5, 5].map((s) => plainFence.frame(s))).toEqual([false, true])
  })
})

describe('createHostsRunsIndexSync: deltas, slices, floors, retries, and overlay bounds', () => {
  const observeIndex = (sync: HostsRunsIndexSync, answer?: () => HostsRunsIndexResponse | Promise<HostsRunsIndexResponse>) => {
    const queryFn = vi.fn(async () => (answer ? sync.merge(await answer()) : sync.fetchFull()))
    const observer = new QueryObserver(client, { queryKey: HOSTS_RUNS_INDEX_QUERY_KEY, queryFn, staleTime: Infinity })
    return { queryFn, unsubscribe: observer.subscribe(() => {}) }
  }

  it('patches host-run-summary, host-usage, and host-run-deleted without HTTP reads', () => {
    const sync = createHostsRunsIndexSync(client, vi.fn())
    sync.ready('g1')
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p1', 'r1', { title: 'before' })], generation: 'g1', eventSeq: 10,
    }))
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    sync.run({ type: 'host-run-summary', hostId: 'h1', project: 'p1', seq: 11, summary: makeHostRunSummary('r1', { title: 'after' }) })
    sync.usage('h1', 'p1', { r1: { cpuPct: 42, rssBytes: 2048, procCount: 2 } })
    flushFrames()
    expect(cachedHosts()?.runs[0]).toMatchObject({ title: 'after', usage: { cpuPct: 42 } })
    vi.advanceTimersByTime(300)
    sync.run({ type: 'host-run-deleted', hostId: 'h1', project: 'p1', seq: 12, id: 'r1' })
    flushFrames()
    expect(cachedHosts()?.runs).toEqual([])
    expect(invalidate).not.toHaveBeenCalled()
    sync.stop()
  })

  it('serializes full reads and per-host slices so they never overlap (add, remove, update) and coalesces bursts', async () => {
    const events: string[] = []
    let releaseFull!: (value: HostsRunsIndexResponse) => void
    let onFullStarted: (() => void) | undefined
    let releaseSlice!: (value: HostsRunsIndexResponse) => void
    let blockSlice = false
    const slices: Record<string, HostsRunsIndexResponse> = {
      a: makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('a')], runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-101' })], generation: 'g1', eventSeq: 101 }),
      b: makeHostsRunsIndexResponse({ hosts: [], runs: [], generation: 'g1', eventSeq: 101 }),
      c: makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('c')], runs: [makeHostRunEntry('c', 'p', 'c1', { title: 'C-101' })], generation: 'g1', eventSeq: 101 }),
    }
    const fetchSlice = vi.fn(async (hostId: string) => {
      events.push(`slice:${hostId}`)
      if (blockSlice) {
        blockSlice = false
        return new Promise<HostsRunsIndexResponse>((resolve) => { releaseSlice = resolve })
      }
      return slices[hostId]!
    })
    const fetchFull = vi.fn(async () => {
      events.push('full')
      return new Promise<HostsRunsIndexResponse>((resolve) => {
        releaseFull = resolve
        onFullStarted?.()
      })
    })
    const sync = createHostsRunsIndexSync(client, fetchSlice, undefined, undefined, fetchFull)
    sync.ready('g1')
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('a'), makeHostRunsIndexState('b')],
      runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-90' }), makeHostRunEntry('b', 'p', 'b1', { title: 'B-90' })],
      generation: 'g1', eventSeq: 90,
    }))
    const { unsubscribe } = observeIndex(sync)

    // 1. Slices requested while a full read is in flight wait until the full answer is applied (removal + addition).
    const fullPromise = sync.reconcile()
    await Promise.resolve()
    const slicesPromise = sync.reconcileHosts(['b', 'c'])
    expect(fetchSlice).not.toHaveBeenCalled()
    releaseFull(makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('a'), makeHostRunsIndexState('b')],
      runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-100' }), makeHostRunEntry('b', 'p', 'b1', { title: 'B-100' })],
      generation: 'g1', eventSeq: 100,
    }))
    await fullPromise
    await slicesPromise
    expect(events).toEqual(['full', 'slice:b', 'slice:c'])
    expect(cachedHosts()?.hosts.map((h) => h.id)).toEqual(['a', 'c'])
    expect(cachedHosts()?.runs.map((r) => r.hostId)).toEqual(['a', 'c'])

    // 2. A full read requested while a slice is in flight waits for that slice and supersedes remaining queued hosts.
    events.length = 0
    blockSlice = true
    const secondFullStarted = new Promise<void>((resolve) => { onFullStarted = resolve })
    const inFlightSlice = sync.reconcileHosts(['a', 'c'])
    const queuedFull = sync.reconcile()
    expect(fetchFull).toHaveBeenCalledTimes(1)
    releaseSlice(slices.a!)
    await inFlightSlice
    await secondFullStarted
    releaseFull(makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('a'), makeHostRunsIndexState('c')],
      runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-102' }), makeHostRunEntry('c', 'p', 'c1', { title: 'C-102' })],
      generation: 'g1', eventSeq: 102,
    }))
    await queuedFull
    expect(events).toEqual(['slice:a', 'full'])
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'a')?.title).toBe('A-102')

    // 3. A burst of ten hosts-changed calls for the same host coalesces into two sequential reads (in-flight + one trailing).
    fetchSlice.mockClear()
    blockSlice = true
    let resolveTrailing!: () => void
    const trailingDone = new Promise<void>((resolve) => { resolveTrailing = resolve })
    fetchSlice.mockImplementation(async (hostId: string) => {
      if (blockSlice) {
        blockSlice = false
        return new Promise<HostsRunsIndexResponse>((resolve) => { releaseSlice = resolve })
      }
      resolveTrailing()
      return makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState(hostId)], runs: [makeHostRunEntry(hostId, 'p', 'a1', { title: 'A-104' })], generation: 'g1', eventSeq: 104 })
    })
    const first = sync.reconcileHosts(['a'])
    for (let i = 0; i < 9; i += 1) void sync.reconcileHosts(['a'])
    expect(fetchSlice).toHaveBeenCalledTimes(1)
    releaseSlice(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('a')], runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-103' })], generation: 'g1', eventSeq: 103 }))
    await first
    await trailingDone
    expect(fetchSlice).toHaveBeenCalledTimes(2)

    // 4. Interrupted two-host batch survives two rejected full reads (initial + retry): completed slice applies and untouched host recovers.
    let resolveHostC!: () => void
    const hostCRecovered = new Promise<void>((resolve) => { resolveHostC = resolve })
    blockSlice = true
    fetchSlice.mockImplementation(async (hostId: string) => {
      if (hostId === 'a' && blockSlice) {
        blockSlice = false
        return new Promise<HostsRunsIndexResponse>((resolve) => { releaseSlice = resolve })
      }
      if (hostId === 'c') resolveHostC()
      return makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState(hostId)], runs: [makeHostRunEntry(hostId, 'p', `${hostId}1`, { title: `${hostId.toUpperCase()}-105` })], generation: 'g1', eventSeq: 105 })
    })
    fetchFull.mockRejectedValue(new Error('full 503'))
    const batch = sync.reconcileHosts(['a', 'c'])
    const failedFull = sync.reconcile()
    releaseSlice(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('a')], runs: [makeHostRunEntry('a', 'p', 'a1', { title: 'A-105' })], generation: 'g1', eventSeq: 105 }))
    await batch
    await vi.advanceTimersByTimeAsync(2_000)
    await failedFull.catch(() => undefined)
    await hostCRecovered
    await Promise.resolve()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'a')?.title).toBe('A-105')
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'c')?.title).toBe('C-105')
    unsubscribe()
    sync.stop()
  })

  it('reconciles once on server restart, retries rejected slices with fast+slow backoff (B14), and refreshes hostsProjects on unknown project (B9)', async () => {
    let sliceCalls = 0
    const fetchSlice = vi.fn(async (hostId: string) => {
      sliceCalls += 1
      if (sliceCalls <= 3) throw new Error('gateway 502')
      return makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState(hostId, { stale: false })], runs: [makeHostRunEntry(hostId, 'p', 'r1', { title: 'recovered' })], generation: 'g2', eventSeq: 2 })
    })
    const sync = createHostsRunsIndexSync(client, fetchSlice, [100, 200], 500)
    let serverAnswer = makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p', 'r1')], generation: 'g1', eventSeq: 1 })
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, serverAnswer)
    const { queryFn, unsubscribe } = observeIndex(sync, () => serverAnswer)
    // First stream attachment after a cold HTTP snapshot reconciles once even on same generation.
    sync.ready('g1')
    await vi.advanceTimersByTimeAsync(450)
    expect(queryFn).toHaveBeenCalledTimes(1)
    queryFn.mockClear()

    serverAnswer = makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p', 'r1')], generation: 'g2', eventSeq: 1 })
    sync.detach()
    const inflight = sync.reconcile()
    sync.ready('g2')
    await inflight
    vi.advanceTimersByTime(500)
    expect(queryFn).toHaveBeenCalledTimes(1)

    await sync.reconcileHosts(['h1'])
    expect(cachedHosts()?.hosts[0]?.stale).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(200)
    expect(cachedHosts()?.hosts[0]?.stale).toBe(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(cachedHosts()?.hosts[0]?.stale).toBe(false)
    expect(cachedHosts()?.runs[0]?.title).toBe('recovered')

    client.setQueryData(mainQueryKeys.hostsProjects, { local: { projects: [], bootProject: null }, hosts: [{ id: 'h1', label: 'H1', state: 'connected', projects: [] }] })
    const inv = vi.spyOn(client, 'invalidateQueries')
    vi.advanceTimersByTime(300)
    sync.run({ type: 'host-run-summary', hostId: 'h1', project: 'brand-new', seq: 3, summary: makeHostRunSummary('r-new') })
    flushFrames()
    expect(cachedHosts()?.runs.some((r) => r.projectId === 'brand-new')).toBe(true)
    expect(inv).toHaveBeenCalledWith({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    unsubscribe()
    sync.stop()
  })

  it('coalesces a burst of hosts-changed slice requests to one in-flight batch and prunes overlay above cap', async () => {
    let release!: () => void
    const fetchSlice = vi.fn(() => new Promise<HostsRunsIndexResponse>((resolve) => {
      release = () => resolve(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [], generation: 'g1', eventSeq: 11 }))
    }))
    const sync = createHostsRunsIndexSync(client, fetchSlice)
    sync.ready('g1')
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [], generation: 'g1', eventSeq: 10 }))
    const { unsubscribe } = observeIndex(sync, () => cachedHosts()!)
    const first = sync.reconcileHosts(['h1'])
    void sync.reconcileHosts(['h1'])
    void sync.reconcileHosts(['h1'])
    expect(fetchSlice).toHaveBeenCalledTimes(1)
    release()
    await first
    expect(fetchSlice).toHaveBeenCalledTimes(2)
    release()
    await Promise.resolve()
    unsubscribe()
    sync.stop()
    const overlay = createIndexOverlay<{ type: 'deleted'; hostId: string; project: string; id: string; seq: number }>()
    overlayReady(overlay, 'g1')
    for (let i = 1; i <= 10; i += 1) overlayRecord(overlay, { type: 'deleted', hostId: 'h1', project: 'p', id: `r${i}`, seq: i })
    pruneOverlay(overlay, 4)
    expect(overlay.changes.size).toBe(4)
    expect(overlay.floor).toBe(6)
  })
})

describe('per-host cache isolation, read routing, error prefixing, and WeakMap/bucketing invariants', () => {
  it('host patchIndex does not cancel index reads and rolls back only the one mutated row', async () => {
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('h1'), makeHostRunsIndexState('h2')],
      runs: [makeHostRunEntry('h1', 'p', 'r1', { archived: false }), makeHostRunEntry('h2', 'p', 'r2', { title: 'before' })],
    }))
    const cancelSpy = vi.spyOn(client, 'cancelQueries')
    const writer = createRunCacheWriter(client)
    const patch = await writer.patchIndex(runAddress('r1', { projectId: 'p', hostId: 'h1' }), () => (r) => ({ ...r, archived: true }))
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h1')?.archived).toBe(true)

    // Concurrent events update BOTH host h2 AND another field on h1/r1 before h1's archive fails and rolls back (B4).
    client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, (cur) => cur && ({
      ...cur,
      runs: cur.runs.map((r) => (r.hostId === 'h2' ? { ...r, title: 'concurrent-h2' } : { ...r, title: 'concurrent-h1' })),
    }))
    patch.rollback()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h1')).toMatchObject({ archived: false, title: 'concurrent-h1' })
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h2')?.title).toBe('concurrent-h2')
  })

  it('useMarkRunSeen and useMarkRunUnseen route via host gateway without touching local run lists', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return jsonResponse({ ...makeHostRunSummary('same-id', { status: RUN_STATUS.done, seenAt: '2026-11-30T13:00:00Z' }), task: 't', steps: [] })
    }))
    const localDone = makeHostRunSummary('same-id', { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' })
    client.setQueryData(queryKeys.runs.list('same-proj'), [localDone])
    client.setQueryData(mainQueryKeys.hostsRunsIndex, makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('h1')],
      runs: [makeHostRunEntry('h1', 'same-proj', 'same-id', { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' })],
    }))

    const addr = projectAddress({ projectId: 'same-proj', hostId: 'h1' })
    const { result: seen } = renderHook(() => useMarkRunSeen(addr), { wrapper })
    await act(async () => { await seen.current.mutateAsync('same-id') })
    expect(calls[0]).toBe('/api/v1/hosts/h1/api/v1/p/same-proj/runs/same-id/read')
    expect(client.getQueryData<RunSummary[]>(queryKeys.runs.list('same-proj'))?.[0]?.seenAt).toBeUndefined()
    expect(cachedHosts()?.runs[0]?.seenAt).toBeDefined()

    const { result: unseen } = renderHook(() => useMarkRunUnseen(addr), { wrapper })
    await act(async () => { await unseen.current.mutateAsync('same-id') })
    expect(calls[1]).toBe('/api/v1/hosts/h1/api/v1/p/same-proj/runs/same-id/unread')
    expect(client.getQueryData<RunSummary[]>(queryKeys.runs.list('same-proj'))?.[0]?.seenAt).toBeUndefined()
  })

  it('keeps ApiError.message raw for logic (idle-teardown retry), formats host label on display, and blocks /continue on gateway 409', async () => {
    registerHostLabels([{ id: 'lab-1', label: 'Lab One' }])
    const err = errorFor(503, 'Service Unavailable', JSON.stringify({ code: 'host-unreachable', error: 'tunnel for lab-1 down' }), 'lab-1')
    expect(err).toBeInstanceOf(ApiError)
    expect(err.hostId).toBe('lab-1')
    expect(err.hostLabel).toBe('Lab One')
    expect(err.message).toBe('tunnel for lab-1 down')
    expect(formatApiError(err)).toBe('Lab One: tunnel for lab-1 down')

    let attempts = 0
    await expect(resumeAfterIdleTeardown(async () => {
      attempts += 1
      if (attempts === 1) throw errorFor(409, 'Conflict', JSON.stringify({ error: 'run is still active' }), 'lab-1')
      return 'reopened'
    }, async () => {})).resolves.toBe('reopened')
    expect(attempts).toBe(2)

    const posted: string[] = []
    let continueAttempts = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method === 'POST') posted.push(url)
      if (url.endsWith('/continue')) {
        continueAttempts += 1
        return continueAttempts === 1
          ? jsonResponse({ error: 'run is still active' }, 409)
          : jsonResponse({ ...makeHostRunSummary('r2', { status: RUN_STATUS.running }), task: 't', steps: [] })
      }
      return jsonResponse({ code: 'host-paused', error: 'Host is paused' }, 409)
    }))
    const run = { ...makeHostRunSummary('r1', { status: RUN_STATUS.running }), task: 't', steps: [] } as unknown as ApiRun
    const { result } = renderHook(() => useAskAnswer(run, 'p1', 'lab-1'), { wrapper })
    const failure = await act(() => result.current.send('hello'))
    expect(posted).toEqual(['/api/v1/hosts/lab-1/api/v1/p/p1/runs/r1/messages'])
    expect(failure).toBe('Lab One: Host is paused')

    const closedRun = { ...makeHostRunSummary('r2', { status: RUN_STATUS.review }), task: 't', steps: [{ id: 's1', status: STEP_STATUS.done, sessionId: 'sess-1' }] } as unknown as ApiRun
    const { result: resumeHook } = renderHook(() => useAskAnswer(closedRun, 'p1', 'lab-1'), { wrapper })
    let resumeResult: string | undefined = 'pending'
    await act(async () => {
      const promise = resumeHook.current.send('resolve conflicts')
      await vi.advanceTimersByTimeAsync(100)
      resumeResult = await promise
    })
    expect(resumeResult).toBeUndefined()
    expect(continueAttempts).toBe(2)
    expect(posted.slice(1)).toEqual([
      '/api/v1/hosts/lab-1/api/v1/p/p1/runs/r2/continue',
      '/api/v1/hosts/lab-1/api/v1/p/p1/runs/r2/continue',
    ])
  })

  it('preserves row identity on unchanged polls (B2), invalidates WeakMap caches on deltas, and matches full sort on pins/queued ties/unsorted (B10)', () => {
    const project = makeProject('p1', 'API', { repoUrl: 'https://github.com/acme/api' })
    const localSeed = { runs: [{ projectId: 'p1', ...makeHostRunSummary('l1') }], referenceStatuses: {}, perProjectLimit: 200, truncated: [], generation: 'g1', eventSeq: 1 }
    client.setQueryData(RUNS_INDEX_QUERY_KEY, localSeed)
    const localMerged = runsIndexSync(client).merge({ ...structuredClone(localSeed), eventSeq: 2 })
    expect(localMerged.runs).toBe(localSeed.runs)
    expect(localMerged.runs[0]).toBe(localSeed.runs[0])
    expect(localMerged.referenceStatuses).toBe(localSeed.referenceStatuses)

    const base = makeHostsRunsIndexResponse({
      hosts: [makeHostRunsIndexState('h1', { label: 'Lab 1' })],
      runs: [
        makeHostRunEntry('h1', 'p1', 'r-new', { createdAt: '2026-11-30T12:03:00Z', title: 'Old title', pullRequestUrl: 'https://github.com/acme/api/pull/7' }),
        makeHostRunEntry('h1', 'p1', 'q1', { createdAt: '2026-11-30T12:01:00Z', status: RUN_STATUS.queued }),
        makeHostRunEntry('h1', 'p1', 'q2', { createdAt: '2026-11-30T12:01:00Z', status: RUN_STATUS.queued }),
        makeHostRunEntry('h1', 'p1', 'r-pin', { createdAt: '2026-11-30T12:00:00Z', pinned: true }),
      ],
    })
    const projectsByHost = new Map([['h1', [project]]])
    const beforeTasks = toGlobalTasks([], [], { runs: base.runs, hosts: base.hosts, projectsByHost })
    const beforeModel = globalTaskToTaskModel({ task: beforeTasks[0]!, queuePosition: null, runners: undefined, automationName: () => undefined, now: 0, showTokens: true, showCost: true })
    expect(beforeModel.title).toBe('Old title')
    expect(ownRepoReferences(beforeTasks[0]!.run, project.repoUrl)).toHaveLength(1)
    expect(taskReferences(beforeTasks[0]!.run, project.repoUrl)[0]?.number).toBe(7)

    const next = applyHostsIndexBatch(base, [
      { type: 'change', change: { type: 'run', hostId: 'h1', project: 'p1', seq: 11, run: makeHostRunSummary('r-new', { createdAt: '2026-11-30T12:03:00Z', title: 'New title', pullRequestUrl: 'https://github.com/acme/api/pull/9' }) } },
      { type: 'change', change: { type: 'run', hostId: 'h1', project: 'p1', seq: 12, run: makeHostRunSummary('r-mid', { createdAt: '2026-11-30T12:02:00Z', title: 'Inserted middle' }) } },
    ]).index
    const afterTasks = toGlobalTasks([], [], { runs: next.runs, hosts: next.hosts, projectsByHost })
    const afterModel = globalTaskToTaskModel({ task: afterTasks[0]!, queuePosition: null, runners: undefined, automationName: () => undefined, now: 0, showTokens: true, showCost: true })
    expect(afterModel.title).toBe('New title')
    expect(ownRepoReferences(afterTasks[0]!.run, project.repoUrl)[0]?.number).toBe(9)
    // Pre-sorted path keeps pinned first and equal-createdAt queued ties (q1 before q2), matching unsorted fallback.
    const grouped = groupIndexedTasks(afterTasks, 'active', next.runs)
    expect(grouped[0]?.rows.map((r) => r.run.run.id)).toEqual(['r-pin', 'r-new', 'r-mid', 'q1', 'q2'])
    const unsorted = groupIndexedTasks([afterTasks[4]!, afterTasks[0]!, afterTasks[1]!, afterTasks[2]!, afterTasks[3]!], 'active', next.runs)
    expect(unsorted[0]?.rows.map((r) => r.run.run.id)).toEqual(['r-pin', 'r-new', 'r-mid', 'q1', 'q2'])
  })
})
