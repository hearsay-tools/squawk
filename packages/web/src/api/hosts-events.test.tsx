import type { QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { HostsRunsIndexResponse } from '@open-mercato/cezar-api-client'
import { resetHostContextForTests } from '@/lib/host-context'
import { attachHostWorkspaceListeners, reconcileMainHosts } from './global-host-events'
import { HOSTS_REFRESH_MS, mainQueryKeys, useHostManagement, useHostsRunsIndex, useMainHosts, useMainHostsProjects, useMainHostsRunsSearch } from './hosts'
import { resetLiveSession } from './live-coordinator'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { createQueryClient } from './query-client'
import { hostRunDetailKey } from './query-keys'
import { HOSTS_RUNS_INDEX_QUERY_KEY, hostsRunsIndexSync } from './runs-index-sync'
import { setApiTransport } from './transport'
import {
  createDeferred, createQueryWrapper, emitHostEvent, hostSlice, jsonResponse, makeHostProjectsEntry,
  makeHostRunSummary, makeHostsListResponse, makeHostsProjectsResponse, makeHostSummary, makeProject,
  mountLiveTestSession, stubFetchUrls, twoHostIndex,
} from './hosts-sync.testkit'

let client: QueryClient
const wrapper = createQueryWrapper(() => client)

beforeEach(() => {
  client = createQueryClient()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  resetHostContextForTests()
  resetLiveSession()
})
afterEach(() => { cleanup(); resetHostContextForTests(); resetLiveSession(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('hosts-changed routing, prefix isolation, and zero-host request log', () => {
  it('replaces obsolete Hosts page reads on changes and does not start them off page', async () => {
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    const sync = hostsRunsIndexSync(client)
    attachHostWorkspaceListeners(source, client, sync)
    const change = (stateChanged: boolean) => emitHostEvent(source, 'hosts-changed', {
      hostIds: ['h1'], stateChanged, indexChanged: false, projectsChanged: true,
    })
    const hold = createDeferred()
    let lists = 0
    let projects = 0
    const requests = stubFetchUrls(async url => {
      if (url === '/api/v1/health') return jsonResponse({ capabilities: { settingsAdmin: true } })
      if (url === '/api/v1/hosts') {
        const first = ++lists === 1
        if (first) await hold.promise
        return jsonResponse({ hosts: [makeHostSummary('h1', 'connected', first ? 'Old' : 'New')], sshSuggestions: [] })
      }
      if (url === '/api/v1/hosts/projects') {
        const first = ++projects === 1
        if (first) await hold.promise
        return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject(first ? 'old' : 'new')], hosts: [] }))
      }
      return jsonResponse({ local: { known: true, signals: {}, inFlight: 0 }, hosts: [] })
    })
    const { result, unmount } = renderHook(useHostManagement, { wrapper })
    await waitFor(() => expect(lists).toBe(1))
    change(true)
    await waitFor(() => expect(projects).toBe(1))
    change(false)
    await waitFor(() => expect(result.current.projects?.local.projects[0]?.id).toBe('new'))
    await act(async () => { hold.resolve(); await hold.promise })
    expect(result.current.directory.data?.hosts[0]?.label).toBe('New')
    expect(result.current.projects?.local.projects[0]?.id).toBe('new')
    unmount()
    requests.length = 0
    change(true)
    await Promise.all(reconcileMainHosts(client, false))
    expect(requests).toEqual([])
    sync.stop()
  })

  it('stateChanged skips runs-index; indexChanged refreshes hostsProjects and fetches ?hostId= only', async () => {
    const requests = stubFetchUrls((url) => {
      if (url === '/api/v1/hosts') return jsonResponse(makeHostsListResponse([makeHostSummary('h1', 'connected', 'Lab 1')]))
      if (url === '/api/v1/hosts/projects') return jsonResponse(makeHostsProjectsResponse({ hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('p1')], 'Lab 1')] }))
      if (url.startsWith('/api/v1/hosts/runs-index')) return jsonResponse(hostSlice('h1', 'r1', {}, { project: 'p1', generation: 'g1', eventSeq: 11 }))
      return jsonResponse({})
    })
    const sync = hostsRunsIndexSync(client)
    sync.ready('g1')
    renderHook(() => { useMainHosts(); useMainHostsProjects(); useHostsRunsIndex(true) }, { wrapper })
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/runs-index'))
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)
    requests.length = 0

    emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: true, indexChanged: false })
    await waitFor(() => expect(requests).toContain('/api/v1/hosts'))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/projects'))
    expect(requests.filter((u) => u.startsWith('/api/v1/hosts/runs-index'))).toEqual([])

    requests.length = 0
    emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: false, indexChanged: true })
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/runs-index?hostId=h1'))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/projects'))
    expect(requests).not.toContain('/api/v1/hosts/runs-index')
    expect(requests).not.toContain('/api/v1/hosts')
    sync.stop()
  })

  it('zero saved hosts refreshes /hosts/projects on reconnect, skips periodic cycles, and recovers hosts-changed during cold load', async () => {
    let call = 0
    const coldHold = createDeferred()
    const requests = stubFetchUrls(async (url) => {
      if (url !== '/api/v1/hosts/projects') return jsonResponse({})
      call += 1
      if (call === 1) {
        await coldHold.promise
        return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('p1')], hosts: [] }))
      }
      if (call === 2) {
        return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('p1')], hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('p2')], 'Lab 1')] }))
      }
      return jsonResponse(makeHostsProjectsResponse({ localProjects: [makeProject('p1')], hosts: [] }))
    })
    const sync = hostsRunsIndexSync(client)
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)

    const { result } = renderHook(() => useMainHostsProjects(), { wrapper })
    await waitFor(() => expect(requests).toEqual(['/api/v1/hosts/projects']))
    emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: true, indexChanged: false })
    coldHold.resolve()
    await waitFor(() => expect(result.current.data?.hosts.map((h) => h.id)).toEqual(['h1']))
    expect(requests).toEqual(['/api/v1/hosts/projects', '/api/v1/hosts/projects'])

    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ localProjects: [makeProject('p1')], hosts: [] }))
    requests.length = 0
    await Promise.all(reconcileMainHosts(client, false))
    expect(requests).toEqual(['/api/v1/hosts/projects'])
    requests.length = 0
    await Promise.all(reconcileMainHosts(client, true))
    expect(requests).toEqual([])
    sync.stop()
  })

  it('periodic finite cycle never fetches /api/v1/hosts/runs-index even when hosts are saved', async () => {
    const requests = stubFetchUrls(() => jsonResponse(hostSlice('h1', null)))
    renderHook(() => useHostsRunsIndex(true), { wrapper })
    await waitFor(() => expect(requests).toEqual(['/api/v1/hosts/runs-index']))
    requests.length = 0
    expect(reconcileMainHosts(client, true)).toEqual([])
    expect(requests).toEqual([])
  })
})

describe('topics transport polling, cold bootstrap retry, detail invalidation, and finite sequential refresh', () => {
  it.each([
    { label: 'root topics replaces both polls with events', hostPrefix: null, warning: undefined, expectedHostsCalls: 1, expectedProjectsCalls: 1 },
    { label: 'root topics warning keeps 30 s /hosts retry', hostPrefix: null, warning: 'corrupt hosts.json', expectedHostsCalls: 2, expectedProjectsCalls: 2 },
    { label: 'host prefix keeps 30 s finite reads', hostPrefix: 'h1', warning: undefined, expectedHostsCalls: 2, expectedProjectsCalls: 2 },
  ])('$label', async ({ hostPrefix, warning, expectedHostsCalls, expectedProjectsCalls }) => {
    const session = mountLiveTestSession({ hostPrefix })
    client = session.client
    let hostsCalls = 0
    let projectsCalls = 0
    stubFetchUrls((url) => {
      if (url === '/api/v1/hosts') {
        hostsCalls += 1
        return jsonResponse(makeHostsListResponse([makeHostSummary('h1', 'connected', 'Lab 1')], warning))
      }
      if (url === '/api/v1/hosts/projects') {
        projectsCalls += 1
        const projects = [makeProject('p1', 'p1', { tags: projectsCalls === 1 ? ['old'] : ['new'] })]
        return jsonResponse(makeHostsProjectsResponse({ hosts: [makeHostProjectsEntry('h1', 'connected', projects, 'Lab 1')], ...(warning ? { warning } : {}) }))
      }
      return jsonResponse({})
    })
    const { result } = renderHook(() => ({ hosts: useMainHosts(), projects: useMainHostsProjects() }), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(result.current.hosts.status).toBe('success')
    expect(result.current.projects.data?.hosts[0]?.projects?.[0]?.tags).toEqual(['old'])
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(hostsCalls).toBe(expectedHostsCalls)
    expect(projectsCalls).toBe(expectedProjectsCalls)
    if (expectedProjectsCalls === 1) {
      const source = new EventTarget() as unknown as LiveWorkspaceSource
      attachHostWorkspaceListeners(source, client, hostsRunsIndexSync(client))
      emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: false, indexChanged: false, projectsChanged: true })
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(hostsCalls).toBe(1)
    }
    expect(result.current.projects.data?.hosts[0]?.projects?.[0]?.tags).toEqual(['new'])
    session.unsubscribe()
  })

  it.each([
    { name: 'missing', failed: makeHostProjectsEntry('h1', 'connected', null) },
    { name: 'saved', failed: { ...makeHostProjectsEntry('h1', 'connected', [makeProject('p1')]), projectsSaved: true as const } },
  ])('retries a $name project list once and stops when the connected host answers', async ({ failed }) => {
    const session = mountLiveTestSession()
    client = session.client
    let reads = 0
    stubFetchUrls(() => jsonResponse(makeHostsProjectsResponse({
      hosts: [++reads === 1 ? failed : makeHostProjectsEntry('h1', 'connected', [])],
    })))
    renderHook(() => useMainHostsProjects(), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * HOSTS_REFRESH_MS + 100) })
    expect(reads).toBe(2)
    session.unsubscribe()
  })

  it('retries failed cold and warm reconnect /hosts/runs-index reads with bounded backoff and stops once recovered', async () => {
    const session = mountLiveTestSession()
    client = session.client
    let indexCalls = 0
    stubFetchUrls((url) => {
      if (url === '/api/v1/hosts/runs-index') {
        indexCalls += 1
        if (indexCalls <= 2 || indexCalls === 4) return jsonResponse({ error: 'temporary' }, 500)
        return jsonResponse(hostSlice('h1', indexCalls >= 5 ? 'r2' : 'r1', {}, { project: 'p1', generation: 'g1', eventSeq: indexCalls }))
      }
      return jsonResponse({})
    })
    const { result } = renderHook(() => useHostsRunsIndex(true), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(result.current.status).toBe('error')
    expect(result.current.data).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100) })
    expect(result.current.status).toBe('success')
    expect(result.current.data?.runs.map((r) => r.id)).toEqual(['r1'])
    const callsAfterCold = indexCalls
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(indexCalls).toBe(callsAfterCold)

    // Warm reconnect failure with cached rows also retries via bounded backoff until recovered.
    await act(async () => { await Promise.all(reconcileMainHosts(client, false)) })
    expect(result.current.data?.runs.map((r) => r.id)).toEqual(['r1'])
    await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })
    expect(result.current.data?.runs.map((r) => r.id)).toEqual(['r2'])
    const callsAfterWarm = indexCalls
    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(indexCalls).toBe(callsAfterWarm)
    session.unsubscribe()
    hostsRunsIndexSync(client).stop()
  })

  it('invalidates cached remote detail unless mutating, and always evicts detail on host-run-deleted', async () => {
    const sync = hostsRunsIndexSync(client)
    sync.ready('g1')
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)
    const [key1, key2, otherKey] = [hostRunDetailKey('h1', 'p1', 'r1'), hostRunDetailKey('h1', 'p1', 'r2'), hostRunDetailKey('h2', 'p1', 'r1')]
    for (const [key, id] of [[key1, 'r1'], [key2, 'r2'], [otherKey, 'r1']] as const) {
      client.setQueryData(key, { ...makeHostRunSummary(id, { status: RUN_STATUS.review }), task: 't', steps: [] })
    }
    const pendingHold = createDeferred()
    const mutationPromise = client.getMutationCache().build(client, { mutationKey: key2, mutationFn: () => pendingHold.promise }).execute(undefined)
    await Promise.resolve()

    emitHostEvent(source, 'host-run-summary', { hostId: 'h1', project: 'p1', seq: 1, run: makeHostRunSummary('r1', { status: RUN_STATUS.running }) })
    emitHostEvent(source, 'host-run-summary', { hostId: 'h1', project: 'p1', seq: 2, run: makeHostRunSummary('r2', { status: RUN_STATUS.running }) })
    expect(client.getQueryState(key1)?.isInvalidated).toBe(true)
    expect(client.getQueryState(key2)?.isInvalidated).toBe(false)
    expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false)

    emitHostEvent(source, 'host-run-deleted', { hostId: 'h1', project: 'p1', seq: 3, id: 'r1' })
    emitHostEvent(source, 'host-run-deleted', { hostId: 'h1', project: 'p1', seq: 4, id: 'r2' })
    expect(client.getQueryState(key1)).toBeUndefined()
    expect(client.getQueryState(key2)).toBeUndefined()
    expect(client.getQueryState(otherKey)).toBeDefined()
    pendingHold.resolve()
    await mutationPromise
    sync.stop()
  })

  it('refreshes host rows sequentially on a 30 s timer under finite transport at the root (B1)', async () => {
    const session = mountLiveTestSession({ worker: undefined })
    client = session.client
    const h1Hold = createDeferred()
    const urls = stubFetchUrls(async (url) => {
      if (url === '/api/v1/hosts/runs-index') return jsonResponse(twoHostIndex(['h1', 'r1', { title: 'H1 old' }, 'p1'], ['h2', 'r2', { title: 'H2 old' }, 'p2'], 1))
      if (url === '/api/v1/hosts/runs-index?hostId=h1') {
        await h1Hold.promise
        return jsonResponse(hostSlice('h1', 'r1', { title: 'H1 fresh' }, { project: 'p1', generation: 'g1', eventSeq: 2 }))
      }
      if (url === '/api/v1/hosts/runs-index?hostId=h2') {
        return jsonResponse(hostSlice('h2', 'r2', { title: 'H2 fresh' }, { project: 'p2', generation: 'g1', eventSeq: 3 }))
      }
      return jsonResponse({})
    })
    renderHook(() => useHostsRunsIndex(true), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(urls).toContain('/api/v1/hosts/runs-index')
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({
      hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('p1')]), makeHostProjectsEntry('h2', 'connected', [makeProject('p2')])],
    }))
    urls.length = 0
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 100) })
    expect(urls).toEqual(['/api/v1/hosts/runs-index?hostId=h1'])
    await act(async () => { h1Hold.resolve(); await vi.advanceTimersByTimeAsync(10) })
    expect(urls).toEqual(['/api/v1/hosts/runs-index?hostId=h1', '/api/v1/hosts/runs-index?hostId=h2'])
    const runs = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.runs
    expect(runs?.find((r) => r.hostId === 'h1')?.title).toBe('H1 fresh')
    expect(runs?.find((r) => r.hostId === 'h2')?.title).toBe('H2 fresh')
    session.unsubscribe()
  })

  it('refreshes active host search on reconnect and stateChanged without cancelling an in-flight search across a burst of 10 hosts-changed events', async () => {
    const sync = hostsRunsIndexSync(client)
    sync.ready('g1')
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)
    let searchCalls = 0
    let aborted = 0
    let hold: ReturnType<typeof createDeferred> | null = null
    setApiTransport((url, init) => {
      if (!url.startsWith('/api/v1/hosts/runs-search?')) return Promise.resolve(jsonResponse({}))
      searchCalls += 1
      const callNum = searchCalls
      init?.signal?.addEventListener('abort', () => { aborted += 1 })
      if (hold) {
        const pending = hold
        return pending.promise.then(() => jsonResponse({ runs: [], truncated: [], unanswered: [] }))
      }
      return Promise.resolve(jsonResponse({
        runs: [],
        truncated: [],
        unanswered: callNum === 1 ? [{ hostId: 'h1', label: 'Lab 1', state: 'unreachable', reason: 'not-connected' }] : [],
      }))
    })

    const { result } = renderHook(() => useMainHostsRunsSearch('needle', true), { wrapper })
    await waitFor(() => expect(result.current.data?.unanswered).toHaveLength(1))
    expect(searchCalls).toBe(1)

    // Reconnect refreshes active search by exact key.
    await act(async () => { await Promise.all(reconcileMainHosts(client, false)) })
    await waitFor(() => expect(result.current.data?.unanswered).toEqual([]))
    expect(searchCalls).toBe(2)

    // indexChanged-only event does not refetch search.
    emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: false, indexChanged: true })
    await act(async () => { await Promise.resolve() })
    expect(searchCalls).toBe(2)

    // Burst of 10 stateChanged events while refetch is in flight triggers 0 aborts and 1 trailing refresh after it lands.
    hold = createDeferred()
    for (let i = 0; i < 10; i += 1) {
      emitHostEvent(source, 'hosts-changed', { hostIds: ['h1'], stateChanged: true, indexChanged: false })
    }
    await waitFor(() => expect(searchCalls).toBe(3))
    expect(aborted).toBe(0)
    await act(async () => { hold!.resolve(undefined); hold = null; await Promise.resolve() })
    await waitFor(() => expect(searchCalls).toBe(4))
    expect(aborted).toBe(0)
    sync.stop()
  })

  it('refreshes active search once under finite transport only when /hosts/projects reports a host state transition', async () => {
    const session = mountLiveTestSession({ worker: undefined })
    client = session.client
    let projectsCalls = 0
    let searchCalls = 0
    stubFetchUrls((url) => {
      if (url === '/api/v1/hosts/projects') {
        projectsCalls += 1
        const state = projectsCalls < 3 ? 'unreachable' : 'connected'
        return jsonResponse(makeHostsProjectsResponse({ hosts: [makeHostProjectsEntry('h1', state, state === 'connected' ? [makeProject('p1', 'p1')] : null, 'Lab 1')] }))
      }
      if (url.startsWith('/api/v1/hosts/runs-search?')) {
        searchCalls += 1
        return jsonResponse({ runs: [], truncated: [], unanswered: projectsCalls < 3 ? [{ hostId: 'h1', label: 'Lab 1', state: 'unreachable', reason: 'not-connected' }] : [] })
      }
      return jsonResponse({})
    })
    const { result } = renderHook(() => ({ projects: useMainHostsProjects(), search: useMainHostsRunsSearch('needle', true) }), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(searchCalls).toBe(1)
    expect(result.current.search.data?.unanswered).toHaveLength(1)
    // Poll 2: host still unreachable -> search does not re-run.
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(projectsCalls).toBe(2)
    expect(searchCalls).toBe(1)
    // Poll 3: host transitioned to connected -> active search refreshes once.
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(projectsCalls).toBe(3)
    expect(searchCalls).toBe(2)
    expect(result.current.search.data?.unanswered).toEqual([])
    session.unsubscribe()
  })
})
