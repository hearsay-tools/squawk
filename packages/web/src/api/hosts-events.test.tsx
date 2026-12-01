import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { attachHostWorkspaceListeners, reconcileMainHosts } from './global-host-events'
import { HOSTS_REFRESH_MS, mainQueryKeys, useHostsRunsIndex, useMainHosts, useMainHostsProjects } from './hosts'
import { configureLiveSession, resetLiveSession, subscribeLive } from './live-coordinator'
import { LIVE_PROTOCOL } from './live-protocol'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { createQueryClient } from './query-client'
import { hostRunDetailKey } from './query-keys'
import { hostsRunsIndexSync } from './runs-index-sync'
import {
  jsonResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunSummary, makeHostRunsIndexState,
  makeHostsListResponse, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeHostSummary, makeProject,
} from '@/test/multi-host.testkit'

class FakeWorker {
  port = {
    postMessage: vi.fn((msg: { type?: string; epoch?: number }) => {
      if (typeof msg?.epoch === 'number') this.port.onmessage?.({ data: { type: 'alive', version: LIVE_PROTOCOL, epoch: msg.epoch } })
    }),
    start: vi.fn(),
    close: vi.fn(),
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onmessageerror: null,
  }
  addEventListener = vi.fn()
}
let client: QueryClient
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>

beforeEach(() => {
  client = createQueryClient()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  resetHostContextForTests()
  resetLiveSession()
})
afterEach(() => { cleanup(); resetHostContextForTests(); resetLiveSession(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('hosts-changed routing, prefix isolation, and zero-host request log', () => {
  it('stateChanged does not trigger unfiltered runs-index read; indexChanged refreshes hostsProjects and fetches ?hostId= only', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)
      if (url === '/api/v1/hosts') return jsonResponse(makeHostsListResponse([makeHostSummary('h1', 'connected', 'Lab 1')]))
      if (url === '/api/v1/hosts/projects') return jsonResponse(makeHostsProjectsResponse({ hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('p1')], 'Lab 1')] }))
      if (url.startsWith('/api/v1/hosts/runs-index')) {
        return jsonResponse(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p1', 'r1')], generation: 'g1', eventSeq: 11 }))
      }
      return jsonResponse({})
    }))
    const sync = hostsRunsIndexSync(client)
    sync.ready('g1')
    renderHook(() => { useMainHosts(); useMainHostsProjects(); useHostsRunsIndex(true) }, { wrapper })
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/runs-index'))
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)
    requests.length = 0

    source.dispatchEvent(new MessageEvent('hosts-changed', { data: JSON.stringify({ hostIds: ['h1'], stateChanged: true, indexChanged: false }) }))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts'))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/projects'))
    expect(requests.filter((u) => u.startsWith('/api/v1/hosts/runs-index'))).toEqual([])

    requests.length = 0
    source.dispatchEvent(new MessageEvent('hosts-changed', { data: JSON.stringify({ hostIds: ['h1'], stateChanged: false, indexChanged: true }) }))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/runs-index?hostId=h1'))
    await waitFor(() => expect(requests).toContain('/api/v1/hosts/projects'))
    expect(requests).not.toContain('/api/v1/hosts/runs-index')
    expect(requests).not.toContain('/api/v1/hosts')
    sync.stop()
  })

  it('zero saved hosts skips hosts/projects and hosts/runs-index across reconnect and periodic finite cycles', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      requests.push(url)
      return jsonResponse(url === '/api/v1/hosts/projects' ? makeHostsProjectsResponse({ localProjects: [makeProject('p1')], hosts: [] }) : {})
    }))
    renderHook(() => useMainHostsProjects(), { wrapper })
    await waitFor(() => expect(requests).toEqual(['/api/v1/hosts/projects']))
    requests.length = 0
    await Promise.all(reconcileMainHosts(client, false))
    await Promise.all(reconcileMainHosts(client, true))
    expect(requests).toEqual([])
  })

  it('periodic finite cycle never fetches /api/v1/hosts/runs-index even when hosts are saved', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      requests.push(String(input))
      return jsonResponse(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [] }))
    }))
    renderHook(() => useHostsRunsIndex(true), { wrapper })
    await waitFor(() => expect(requests).toEqual(['/api/v1/hosts/runs-index']))
    requests.length = 0
    expect(reconcileMainHosts(client, true)).toEqual([])
    expect(requests).toEqual([])
  })
})

describe('hosts-changed replaces 30 s /hosts poll at root on topics transport while keeping /hosts/projects metadata refresh, cold bootstrap retry, and detail invalidation', () => {
  it.each([
    { label: 'root topics healthy stops 30 s /hosts poll', hostPrefix: null, warning: undefined, expectedHostsCalls: 1, expectedProjectsCalls: 2 },
    { label: 'root topics warning keeps 30 s /hosts retry', hostPrefix: null, warning: 'corrupt hosts.json', expectedHostsCalls: 2, expectedProjectsCalls: 2 },
    { label: 'host prefix keeps 30 s finite reads', hostPrefix: 'h1', warning: undefined, expectedHostsCalls: 2, expectedProjectsCalls: 2 },
  ])('$label', async ({ hostPrefix, warning, expectedHostsCalls, expectedProjectsCalls }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
    client = createQueryClient()
    vi.stubGlobal('SharedWorker', FakeWorker)
    if (hostPrefix) initHostContext({ pathname: `/h/${hostPrefix}/tasks` })
    configureLiveSession({ bootProject: 'p1', apiBase: hostPrefix ? `/api/v1/hosts/${hostPrefix}` : '' })
    const unsubscribe = subscribeLive({ kind: 'workspace' }, { ready: () => {}, reset: () => {}, frame: () => {} })
    let hostsCalls = 0
    let projectsCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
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
    }))
    const { result } = renderHook(() => ({ hosts: useMainHosts(), projects: useMainHostsProjects() }), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(result.current.hosts.status).toBe('success')
    expect(result.current.projects.data?.hosts[0]?.projects?.[0]?.tags).toEqual(['old'])
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(hostsCalls).toBe(expectedHostsCalls)
    expect(projectsCalls).toBe(expectedProjectsCalls)
    expect(result.current.projects.data?.hosts[0]?.projects?.[0]?.tags).toEqual(['new'])
    unsubscribe()
  })

  it('retries failed cold /hosts/runs-index bootstrap on topics transport and stops polling once loaded', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
    client = createQueryClient()
    vi.stubGlobal('SharedWorker', FakeWorker)
    configureLiveSession({ bootProject: 'p1', apiBase: '' })
    const unsubscribe = subscribeLive({ kind: 'workspace' }, { ready: () => {}, reset: () => {}, frame: () => {} })
    let indexCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/hosts/runs-index') {
        indexCalls += 1
        if (indexCalls <= 2) return jsonResponse({ error: 'temporary' }, 500)
        return jsonResponse(makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p1', 'r1')], generation: 'g1', eventSeq: 1 }))
      }
      return jsonResponse({})
    }))
    const { result } = renderHook(() => useHostsRunsIndex(true), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(result.current.status).toBe('error')
    expect(result.current.data).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(result.current.status).toBe('success')
    expect(result.current.data?.runs.map((r) => r.id)).toEqual(['r1'])
    const callsAfterRecovery = indexCalls
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(indexCalls).toBe(callsAfterRecovery)
    unsubscribe()
  })

  it('invalidates or removes exact cached remote detail on host run deltas unless a mutation for that run is pending', async () => {
    const sync = hostsRunsIndexSync(client)
    sync.ready('g1')
    const source = new EventTarget() as unknown as LiveWorkspaceSource
    attachHostWorkspaceListeners(source, client, sync)
    const key1 = hostRunDetailKey('h1', 'p1', 'r1')
    const key2 = hostRunDetailKey('h1', 'p1', 'r2')
    const otherKey = hostRunDetailKey('h2', 'p1', 'r1')
    client.setQueryData(key1, { ...makeHostRunSummary('r1', { status: RUN_STATUS.review }), task: 't', steps: [] })
    client.setQueryData(key2, { ...makeHostRunSummary('r2', { status: RUN_STATUS.review }), task: 't', steps: [] })
    client.setQueryData(otherKey, { ...makeHostRunSummary('r1', { status: RUN_STATUS.review }), task: 't', steps: [] })
    let releaseMutation: (() => void) | undefined
    const pendingMutation = client.getMutationCache().build(client, {
      mutationKey: key2,
      mutationFn: () => new Promise<void>((resolve) => { releaseMutation = resolve }),
    })
    const mutationPromise = pendingMutation.execute(undefined)
    await Promise.resolve()

    source.dispatchEvent(new MessageEvent('host-run-summary', { data: JSON.stringify({ hostId: 'h1', project: 'p1', seq: 1, run: makeHostRunSummary('r1', { status: RUN_STATUS.running }) }) }))
    source.dispatchEvent(new MessageEvent('host-run-summary', { data: JSON.stringify({ hostId: 'h1', project: 'p1', seq: 2, run: makeHostRunSummary('r2', { status: RUN_STATUS.running }) }) }))
    expect(client.getQueryState(key1)?.isInvalidated).toBe(true)
    expect(client.getQueryState(key2)?.isInvalidated).toBe(false)
    expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false)

    source.dispatchEvent(new MessageEvent('host-run-deleted', { data: JSON.stringify({ hostId: 'h1', project: 'p1', seq: 3, id: 'r1' }) }))
    expect(client.getQueryState(key1)).toBeUndefined()
    expect(client.getQueryState(otherKey)).toBeDefined()
    releaseMutation?.()
    await mutationPromise
    sync.stop()
  })

  it('refreshes host rows sequentially on a 30 s timer under finite transport at the root (B1)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
    client = createQueryClient()
    vi.stubGlobal('SharedWorker', undefined)
    configureLiveSession({ bootProject: 'p1', apiBase: '' })
    const unsubscribe = subscribeLive({ kind: 'workspace' }, { ready: () => {}, reset: () => {}, frame: () => {} })
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      return jsonResponse(url.startsWith('/api/v1/hosts/runs-index')
        ? makeHostsRunsIndexResponse({ hosts: [makeHostRunsIndexState('h1')], runs: [makeHostRunEntry('h1', 'p1', 'r1')], generation: 'g1', eventSeq: 1 })
        : {})
    }))
    renderHook(() => useHostsRunsIndex(true), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(urls).toContain('/api/v1/hosts/runs-index')
    client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({
      hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('p1')]), makeHostProjectsEntry('h2', 'connected', [makeProject('p2')])],
    }))
    urls.length = 0
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 100) })
    expect(urls).toEqual(['/api/v1/hosts/runs-index?hostId=h1', '/api/v1/hosts/runs-index?hostId=h2'])
    unsubscribe()
  })
})
