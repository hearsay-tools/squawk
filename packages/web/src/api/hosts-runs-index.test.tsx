/** Unit tests for multi-host runs-index sync, cache, routing, and WeakMap invariants (hearsay-tools/squawk#4541). */
import type { QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun, HostProjectsEntry, HostsRunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'

import { ApiError, errorFor, formatApiError, registerHostLabels } from './client-core'
import { createWorkspaceSeqFence, parseHostWorkspaceEvent } from './events'
import { mainQueryKeys, useRootHostsDirectory } from './hosts'
import { queryKeys } from './query-keys'
import { useMarkRunSeen, useMarkRunUnseen } from './queries-runs'
import { projectAddress, runAddress } from './run-address'
import { createRunCacheWriter } from './run-cache'
import { applyHostsIndexBatch, createIndexOverlay, overlayReady, overlayRecord, pruneOverlay } from './runs-index-cache'
import {
  createHostsRunsIndexSync, HOSTS_RUNS_INDEX_QUERY_KEY, hostsRunsIndexSync, RUNS_INDEX_QUERY_KEY,
  RUNS_INDEX_RECONCILE_HOLD_MS, runsIndexSync,
} from './runs-index-sync'
import { toGlobalTasks } from '@/lib/global-tasks'
import { globalTaskToTaskModel } from '@/lib/task-model'
import { groupTaskRows } from '@/lib/task-origin'
import { ownRepoReferences, taskReferences } from '@/lib/tasks-table'
import { resolveRunOnTargets } from '@/routes/new-task-run-on'
import { resumeAfterIdleTeardown, useAskAnswer } from '@/routes/task-thread/ask-answer'
import {
  createDeferred, createQueryWrapper, hostSlice, jsonResponse, makeHostRunEntry, makeHostRunSummary,
  makeHostRunsIndexState, makeHostsRunsIndexResponse, makeHostProjectsEntry, makeHostsProjectsResponse, makeProject, observeHostsIndex,
  setupFakeRafEnv, stubAskGatewayFetch, stubFetchUrls, twoHostIndex,
} from './hosts-sync.testkit'

let client: QueryClient
let flushFrames: () => void
const cachedHosts = () => client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)
const wrapper = createQueryWrapper(() => client)

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-30T13:00:00Z')); ({ client, flushFrames } = setupFakeRafEnv()) })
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

describe('useRootHostsDirectory: the index tells the host states', () => {
  const app = makeProject('p1', 'App', { repoIdentity: 'github.com/acme/app' })
  const fast = makeHostProjectsEntry('fast', 'connected', [app])
  const answer = (lab: HostProjectsEntry) => act(() => {
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ hosts: [fast, lab] }))
    vi.advanceTimersByTime(10)
  })
  const states = { fast: 'connected', lab: 'connected' } as const
  const mount = (lab: HostProjectsEntry) => {
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, makeHostsRunsIndexResponse({ hosts: Object.entries(states).map(([id, state]) => makeHostRunsIndexState(id, { state })) }))
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ hosts: [fast, lab] }))
    const { result } = renderHook(() => useRootHostsDirectory(false), { wrapper })
    return () => result.current.savedHosts.find(({ id }) => id === 'lab')
  }
  const targets = (lab: HostProjectsEntry | undefined) => {
    const { connected, unavailable } = resolveRunOnTargets(app, [fast, lab!])
    return [connected.map(({ hostId }) => hostId), unavailable.map(({ id }) => id)]
  }

  it('keeps a host without an earlier project list connecting until its list is read, so Run on does not hide it', () => {
    const lab = mount(makeHostProjectsEntry('lab', 'unreachable', []))
    expect(lab()).toEqual(makeHostProjectsEntry('lab', 'connecting', []))
    expect(targets(lab())).toEqual([['fast'], ['lab']])
    answer(makeHostProjectsEntry('lab', 'connected', [app]))
    expect(targets(lab())).toEqual([['fast', 'lab'], []])
  })

  it('offers the earlier project list of a host at once when it is connected again', () => {
    const lab = mount(makeHostProjectsEntry('lab', 'unreachable', [app]))
    expect(targets(lab())).toEqual([['fast', 'lab'], []])
  })
})

describe('createHostsRunsIndexSync: deltas, slices, floors, retries, and overlay bounds', () => {
  it('patches host-run-summary, host-usage, and host-run-deleted without HTTP reads and prunes overlay above cap', () => {
    const sync = createHostsRunsIndexSync(client, vi.fn())
    sync.ready('g1')
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, hostSlice('h1', 'r1', { title: 'before' }, { project: 'p1', generation: 'g1', eventSeq: 10 }))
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

    const overlay = createIndexOverlay<{ type: 'deleted'; hostId: string; project: string; id: string; seq: number }>()
    overlayReady(overlay, 'g1')
    for (let i = 1; i <= 10; i += 1) overlayRecord(overlay, { type: 'deleted', hostId: 'h1', project: 'p', id: `r${i}`, seq: i })
    pruneOverlay(overlay, 4)
    expect(overlay.changes.size).toBe(4)
    expect(overlay.floor).toBe(6)
  })

  it('serializes full reads and per-host slices so they never overlap (add, remove, update) and coalesces bursts', async () => {
    const events: string[] = []
    let releaseFull!: (value: HostsRunsIndexResponse) => void
    let onFullStarted: (() => void) | undefined
    let releaseSlice!: (value: HostsRunsIndexResponse) => void
    let blockSlice = false
    const slices: Record<string, HostsRunsIndexResponse> = {
      a: hostSlice('a', 'a1', { title: 'A-101' }, { generation: 'g1', eventSeq: 101 }),
      b: makeHostsRunsIndexResponse({ hosts: [], runs: [], generation: 'g1', eventSeq: 101 }),
      c: hostSlice('c', 'c1', { title: 'C-101' }, { generation: 'g1', eventSeq: 101 }),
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
      return new Promise<HostsRunsIndexResponse>((resolve) => { releaseFull = resolve; onFullStarted?.() })
    })
    const sync = createHostsRunsIndexSync(client, fetchSlice, undefined, undefined, fetchFull)
    sync.ready('g1')
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, twoHostIndex(['a', 'a1', { title: 'A-90' }], ['b', 'b1', { title: 'B-90' }], 90))
    const { unsubscribe } = observeHostsIndex(client, sync)

    // 1. Slices requested while a full read is in flight wait until the full answer is applied (removal + addition).
    const fullPromise = sync.reconcile()
    await Promise.resolve()
    const slicesPromise = sync.reconcileHosts(['b', 'c'])
    expect(fetchSlice).not.toHaveBeenCalled()
    releaseFull(twoHostIndex(['a', 'a1', { title: 'A-100' }], ['b', 'b1', { title: 'B-100' }], 100))
    await fullPromise
    await slicesPromise
    expect(events).toEqual(['full', 'slice:b', 'slice:c'])
    expect(cachedHosts()?.hosts.map((h) => h.id)).toEqual(['a', 'c'])
    expect(cachedHosts()?.runs.map((r) => r.hostId)).toEqual(['a', 'c'])

    // 2. A full read requested while a slice is in flight waits for that slice and supersedes remaining queued hosts.
    events.length = 0
    blockSlice = true
    const secondFullStarted = createDeferred()
    onFullStarted = secondFullStarted.resolve
    const inFlightSlice = sync.reconcileHosts(['a', 'c'])
    const queuedFull = sync.reconcile()
    expect(fetchFull).toHaveBeenCalledTimes(1)
    releaseSlice(slices.a!)
    await inFlightSlice
    await secondFullStarted.promise
    releaseFull(twoHostIndex(['a', 'a1', { title: 'A-102' }], ['c', 'c1', { title: 'C-102' }], 102))
    await queuedFull
    expect(events).toEqual(['slice:a', 'full'])
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'a')?.title).toBe('A-102')

    // 3. A burst of ten hosts-changed calls for the same host coalesces into two sequential reads (in-flight + one trailing).
    fetchSlice.mockClear()
    blockSlice = true
    const trailingDone = createDeferred()
    fetchSlice.mockImplementation(async (hostId: string) => {
      if (blockSlice) {
        blockSlice = false
        return new Promise<HostsRunsIndexResponse>((resolve) => { releaseSlice = resolve })
      }
      trailingDone.resolve()
      return hostSlice(hostId, 'a1', { title: 'A-104' }, { generation: 'g1', eventSeq: 104 })
    })
    const first = sync.reconcileHosts(['a'])
    for (let i = 0; i < 9; i += 1) void sync.reconcileHosts(['a'])
    expect(fetchSlice).toHaveBeenCalledTimes(1)
    releaseSlice(hostSlice('a', 'a1', { title: 'A-103' }, { generation: 'g1', eventSeq: 103 }))
    await first
    await trailingDone.promise
    expect(fetchSlice).toHaveBeenCalledTimes(2)

    // 4. Mid-batch slice-forced full read (generation mismatch) survives rejected full read (Single 3) and stop() halts pending full reads (Single 4).
    const hostCRecovered = createDeferred()
    blockSlice = true
    fetchSlice.mockImplementation(async (hostId: string) => {
      if (hostId === 'a' && blockSlice) {
        blockSlice = false
        return new Promise<HostsRunsIndexResponse>((resolve) => { releaseSlice = resolve })
      }
      if (hostId === 'c') hostCRecovered.resolve()
      return hostSlice(hostId, `${hostId}1`, { title: `${hostId.toUpperCase()}-105` }, { generation: 'g1', eventSeq: 105 })
    })
    fetchFull.mockRejectedValue(new Error('full 503'))
    const batch = sync.reconcileHosts(['a', 'c'])
    releaseSlice(hostSlice('a', 'a1', { title: 'A-g2' }, { generation: 'g2', eventSeq: 1 }))
    await batch
    await vi.advanceTimersByTimeAsync(1_100)
    await hostCRecovered.promise
    await Promise.resolve()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'c')?.title).toBe('C-105')

    // stop() halts pending full reads both behind a slice and while fetchFullIndex is in flight (Single 4).
    const sync2 = createHostsRunsIndexSync(client, fetchSlice, undefined, undefined, fetchFull)
    fetchFull.mockClear()
    blockSlice = true
    const beforeStop = sync2.reconcileHosts(['a'])
    const stoppedQueued = sync2.fetchFull()
    sync2.stop()
    releaseSlice(hostSlice('a', 'a1', { title: 'A-after-stop' }, { generation: 'g1', eventSeq: 106 }))
    await beforeStop
    await expect(stoppedQueued).rejects.toThrow()
    expect(fetchFull).not.toHaveBeenCalled()

    const heldFull = createDeferred<HostsRunsIndexResponse>()
    const sync3 = createHostsRunsIndexSync(client, fetchSlice, [100], 500, vi.fn(() => heldFull.promise))
    const inFlightFull = sync3.fetchFull()
    sync3.stop()
    heldFull.resolve(hostSlice('a', 'a1', { title: 'A-stale-after-stop' }, { host: { stale: true }, generation: 'g1', eventSeq: 107 }))
    await expect(inFlightFull).rejects.toThrow()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'a')?.title).not.toBe('A-stale-after-stop')
    unsubscribe()
    sync.stop()
  })

  it('reconciles on restart, retries rejected/stale full & slice answers (T3), refills truncated archived windows (P1), and refreshes hostsProjects', async () => {
    let sliceCalls = 0
    const fetchSlice = vi.fn(async (hostId: string) => {
      sliceCalls += 1
      if (sliceCalls <= 3) throw new Error('gateway 502')
      if (sliceCalls === 4) return hostSlice(hostId, 'r1', { title: 'recovered' }, { host: { stale: false }, generation: 'g2', eventSeq: 2 })
      if (sliceCalls === 5) return hostSlice(hostId, 'r1', {}, { host: { state: 'connected', stale: true }, generation: 'g2', eventSeq: 5 })
      if (sliceCalls === 6) return hostSlice(hostId, 'r1', { archived: true, title: 'after-stale' }, { host: { state: 'connected', stale: false, truncated: ['p'] }, generation: 'g2', eventSeq: 6 })
      if (sliceCalls === 7) return hostSlice(hostId, 'r1', { archived: true }, { host: { truncated: ['p'] }, generation: 'g2', eventSeq: 6 })
      return hostSlice(hostId, 'r-refill', { archived: true }, { host: { truncated: [] }, generation: 'g2', eventSeq: 8 })
    })
    const sync = createHostsRunsIndexSync(client, fetchSlice, [100, 200], 500)
    let serverAnswer = hostSlice('h1', 'r1', {}, { generation: 'g1', eventSeq: 1 })
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, serverAnswer)
    const { queryFn, unsubscribe } = observeHostsIndex(client, sync, () => serverAnswer)
    sync.ready('g1')
    await vi.advanceTimersByTimeAsync(450)
    expect(queryFn).toHaveBeenCalledTimes(1)
    queryFn.mockClear()

    serverAnswer = hostSlice('h1', 'r1', {}, { generation: 'g2', eventSeq: 1 })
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

    // Full snapshot reporting a connected host still stale keeps/arms slice retry until healthy (T3).
    serverAnswer = hostSlice('h1', 'r1', {}, { host: { state: 'connected', stale: true }, generation: 'g2', eventSeq: 4 })
    await sync.reconcile()
    expect(cachedHosts()?.hosts[0]?.stale).toBe(true)
    await vi.advanceTimersByTimeAsync(100)
    expect(sliceCalls).toBe(5)
    expect(cachedHosts()?.hosts[0]?.stale).toBe(true)
    await vi.advanceTimersByTimeAsync(200)
    expect(sliceCalls).toBe(6)
    expect(cachedHosts()?.hosts[0]?.stale).toBe(false)
    expect(cachedHosts()?.runs[0]?.title).toBe('after-stale')

    // Overlay archived-row delete replayed during slice merge queues a follow-up host refill (P1).
    serverAnswer = hostSlice('h1', 'r-refill', { archived: true }, { host: { truncated: [] }, generation: 'g2', eventSeq: 8 })
    sync.run({ type: 'host-run-deleted', hostId: 'h1', project: 'p', seq: 7, id: 'r1' })
    await sync.reconcileHosts(['h1'])
    expect(sliceCalls).toBe(7)
    await vi.advanceTimersByTimeAsync(RUNS_INDEX_RECONCILE_HOLD_MS + 50)
    expect(sliceCalls).toBe(8)
    expect(cachedHosts()?.runs.map((r) => r.id)).toEqual(['r-refill'])

    // A host that did not answer the last read is asked again by the 30 s retry, not by each task event.
    const h1 = { id: 'h1', label: 'H1', state: 'connected', projects: [] }
    client.setQueryData(mainQueryKeys.hostsProjects, { local: { projects: [], bootProject: null }, hosts: [{ ...h1, projectsSaved: true }] })
    const inv = vi.spyOn(client, 'invalidateQueries')
    vi.advanceTimersByTime(300)
    sync.run({ type: 'host-run-summary', hostId: 'h1', project: 'unread', seq: 9, summary: makeHostRunSummary('r-unread') })
    flushFrames()
    expect(cachedHosts()?.runs.some((r) => r.projectId === 'unread')).toBe(true)
    expect(inv).not.toHaveBeenCalled()

    client.setQueryData(mainQueryKeys.hostsProjects, { local: { projects: [], bootProject: null }, hosts: [h1] })
    vi.advanceTimersByTime(300)
    sync.run({ type: 'host-run-summary', hostId: 'h1', project: 'brand-new', seq: 10, summary: makeHostRunSummary('r-new') })
    flushFrames()
    expect(cachedHosts()?.runs.some((r) => r.projectId === 'brand-new')).toBe(true)
    expect(inv).toHaveBeenCalledWith({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    unsubscribe()
    sync.stop()
  })
})

describe('per-host cache isolation, read routing, error prefixing, and WeakMap/bucketing invariants', () => {
  it('failed host mutations roll back one row and centrally queue one held slice read (Class B: patchIndex + patchRead)', async () => {
    const urls = stubFetchUrls((url) => {
      if (url === '/api/v1/hosts/runs-index?hostId=h1') {
        return jsonResponse(hostSlice('h1', 'r1', { archived: true, seenAt: '2026-11-30T13:05:00Z', title: 'concurrent-h1' }, { generation: 'g1', eventSeq: 11 }))
      }
      if (url.endsWith('/read')) return jsonResponse({ error: 'temporary' }, 503)
      return jsonResponse({})
    })
    client.setQueryData(HOSTS_RUNS_INDEX_QUERY_KEY, twoHostIndex(['h1', 'r1', { archived: false, status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' }], ['h2', 'r2', { title: 'before' }], 10))
    const { unsubscribe } = observeHostsIndex(client, hostsRunsIndexSync(client), () => cachedHosts()!)
    const cancelSpy = vi.spyOn(client, 'cancelQueries')
    const patch = await createRunCacheWriter(client).patchIndex(runAddress('r1', { projectId: 'p', hostId: 'h1' }), () => (r) => ({ ...r, archived: true }))
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h1')?.archived).toBe(true)

    client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, (cur) => cur && ({
      ...cur,
      runs: cur.runs.map((r) => (r.hostId === 'h2' ? { ...r, title: 'concurrent-h2' } : { ...r, title: 'concurrent-h1' })),
    }))
    patch.rollback()
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h1')).toMatchObject({ archived: false, title: 'concurrent-h1' })
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h2')?.title).toBe('concurrent-h2')

    // A failed remote read-receipt mutation passes through MutationCache.onError -> held host slice reconcile.
    const { result: seen } = renderHook(() => useMarkRunSeen(projectAddress({ projectId: 'p', hostId: 'h1' })), { wrapper })
    await act(async () => { await seen.current.mutateAsync('r1').catch(() => undefined) })
    await vi.advanceTimersByTimeAsync(RUNS_INDEX_RECONCILE_HOLD_MS + 50)
    expect(urls).toContain('/api/v1/hosts/runs-index?hostId=h1')
    expect(cachedHosts()?.runs.find((r) => r.hostId === 'h1')).toMatchObject({ archived: true, seenAt: '2026-11-30T13:05:00Z', title: 'concurrent-h1' })
    unsubscribe()
    hostsRunsIndexSync(client).stop()
  })

  it('useMarkRunSeen and useMarkRunUnseen route via host gateway without touching local run lists', async () => {
    const calls = stubFetchUrls(() => jsonResponse({ ...makeHostRunSummary('same-id', { status: RUN_STATUS.done, seenAt: '2026-11-30T13:00:00Z' }), task: 't', steps: [] }))
    const localDone = makeHostRunSummary('same-id', { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' })
    client.setQueryData(queryKeys.runs.list('same-proj'), [localDone])
    client.setQueryData(mainQueryKeys.hostsRunsIndex, hostSlice('h1', 'same-id', { status: RUN_STATUS.done, finishedAt: '2026-11-30T12:00:00Z' }, { project: 'same-proj' }))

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

  it('keeps ApiError.message raw for logic (idle-teardown retry), formats host label on display, and blocks /continue only on gateway 409', async () => {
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

    const { posted, continueCount } = stubAskGatewayFetch()
    const run = { ...makeHostRunSummary('r1', { status: RUN_STATUS.running }), task: 't', steps: [{ id: 's1', status: STEP_STATUS.running, sessionId: 'sess-run' }] } as unknown as ApiRun
    const { result } = renderHook(() => useAskAnswer(run, 'p1', 'lab-1'), { wrapper })
    const failure = await act(() => result.current.send('hello'))
    expect(posted).toEqual(['/api/v1/hosts/lab-1/api/v1/p/p1/runs/r1/messages'])
    expect(failure).toBe('Lab One: Host is paused')
    const fallbackResult = await act(() => result.current.send('retry after close'))
    expect(fallbackResult).toBeUndefined()
    expect(posted.slice(1)).toEqual(['/api/v1/hosts/lab-1/api/v1/p/p1/runs/r1/messages', '/api/v1/hosts/lab-1/api/v1/p/p1/runs/r1/continue'])

    const closedRun = { ...makeHostRunSummary('r2', { status: RUN_STATUS.review }), task: 't', steps: [{ id: 's1', status: STEP_STATUS.done, sessionId: 'sess-1' }] } as unknown as ApiRun
    const { result: resumeHook } = renderHook(() => useAskAnswer(closedRun, 'p1', 'lab-1'), { wrapper })
    let resumeResult: string | undefined = 'pending'
    await act(async () => {
      const promise = resumeHook.current.send('resolve conflicts')
      await vi.advanceTimersByTimeAsync(100)
      resumeResult = await promise
    })
    expect(resumeResult).toBeUndefined()
    expect(continueCount()).toBe(3)
    expect(posted.slice(3)).toEqual(['/api/v1/hosts/lab-1/api/v1/p/p1/runs/r2/continue', '/api/v1/hosts/lab-1/api/v1/p/p1/runs/r2/continue'])
  })

  it('preserves identity on polls (B2), updates WeakMap across deltas & midnight (P6), and matches full sort on active & archived (B10, P7)', () => {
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
    const beforeModel = globalTaskToTaskModel({ task: beforeTasks[0]!, queuePosition: null, runners: undefined, now: 0, showTokens: true, showCost: true })
    expect(beforeModel.title).toBe('Old title')
    expect(ownRepoReferences(beforeTasks[0]!.run, project.repoUrl)).toHaveLength(1)
    expect(taskReferences(beforeTasks[0]!.run, project.repoUrl)[0]?.number).toBe(7)

    const resumeAt = new Date(2026, 11, 1, 10, 0, 0).toISOString()
    const beforeMidnight = new Date(2026, 10, 30, 23, 30, 0).getTime()
    const afterMidnight = new Date(2026, 11, 1, 0, 30, 0).getTime()
    const heldTask = toGlobalTasks([], [], {
      hosts: base.hosts, projectsByHost,
      runs: [makeHostRunEntry('h1', 'p1', 'r-hold', { status: RUN_STATUS.waiting, autoResumeAt: resumeAt })],
    })[0]!
    const prevDayLabel = globalTaskToTaskModel({ task: heldTask, queuePosition: null, runners: undefined, now: beforeMidnight }).scheduled?.label
    const sameDayLabel = globalTaskToTaskModel({ task: heldTask, queuePosition: null, runners: undefined, now: afterMidnight }).scheduled?.label
    expect(prevDayLabel).toBeTruthy()
    expect(sameDayLabel).toBeTruthy()
    expect(sameDayLabel).not.toBe(prevDayLabel)

    const next = applyHostsIndexBatch(base, [
      { type: 'change', change: { type: 'run', hostId: 'h1', project: 'p1', seq: 11, run: makeHostRunSummary('r-new', { createdAt: '2026-11-30T12:03:00Z', title: 'New title', pullRequestUrl: 'https://github.com/acme/api/pull/9' }) } },
      { type: 'change', change: { type: 'run', hostId: 'h1', project: 'p1', seq: 12, run: makeHostRunSummary('r-mid', { createdAt: '2026-11-30T12:02:00Z', title: 'Inserted middle' }) } },
    ]).index
    const afterTasks = toGlobalTasks([], [], { runs: next.runs, hosts: next.hosts, projectsByHost })
    const afterModel = globalTaskToTaskModel({ task: afterTasks[0]!, queuePosition: null, runners: undefined, now: 0, showTokens: true, showCost: true })
    expect(afterModel.title).toBe('New title')
    expect(ownRepoReferences(afterTasks[0]!.run, project.repoUrl)[0]?.number).toBe(9)
    const grouped = groupTaskRows(afterTasks, 'active')
    expect(grouped[0]?.rows.map((r) => r.run.id)).toEqual(['r-pin', 'r-new', 'r-mid', 'q1', 'q2'])
    const unsorted = groupTaskRows([afterTasks[4]!, afterTasks[0]!, afterTasks[1]!, afterTasks[2]!, afterTasks[3]!], 'active')
    expect(unsorted[0]?.rows.map((r) => r.run.id)).toEqual(['r-pin', 'r-new', 'r-mid', 'q1', 'q2'])

    const archivedRuns = [
      makeHostRunEntry('h1', 'p1', 'a-fail', { archived: true, status: RUN_STATUS.failed, createdAt: '2026-11-30T12:05:00Z', finishedAt: '2026-11-30T12:05:00Z' }),
      makeHostRunEntry('h1', 'p1', 'a-done', { archived: true, status: RUN_STATUS.done, createdAt: '2026-11-30T12:04:00Z', finishedAt: '2026-11-30T12:06:00Z' }),
    ]
    const archivedTasks = toGlobalTasks([], [], { runs: archivedRuns, hosts: base.hosts, projectsByHost })
    for (const tasks of [archivedTasks, [archivedTasks[1]!, archivedTasks[0]!]]) {
      const groups = groupTaskRows(tasks, 'archived')
      expect(groups.map(group => group.label)).toEqual(['Archived'])
      expect(groups[0]!.rows.map(row => row.run.id)).toEqual(['a-done', 'a-fail'])
    }
  })
})
