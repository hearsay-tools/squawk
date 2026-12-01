import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { attachHostWorkspaceListeners, reconcileMainHosts } from './global-host-events'
import { HOSTS_REFRESH_MS, mainQueryKeys, useHostsRunsIndex, useMainHosts, useMainHostsProjects } from './hosts'
import { configureLiveSession, resetLiveSession, subscribeLive } from './live-coordinator'
import { LIVE_PROTOCOL } from './live-protocol'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { createQueryClient } from './query-client'
import { hostsRunsIndexSync } from './runs-index-sync'
import {
  jsonResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunsIndexState,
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

describe('hosts-changed replaces 30 s poll at root on topics transport while keeping retry and /h/<hostId> reads', () => {
  it.each([
    { label: 'root topics healthy stops 30 s poll', hostPrefix: null, warning: undefined, firstProjectsNull: false, expectedCallsAfter30s: 1 },
    { label: 'root topics warning keeps 30 s retry', hostPrefix: null, warning: 'corrupt hosts.json', firstProjectsNull: false, expectedCallsAfter30s: 2 },
    { label: 'root topics connected host projects:null retries until recovered', hostPrefix: null, warning: undefined, firstProjectsNull: true, expectedCallsAfter30s: 2 },
    { label: 'host prefix keeps 30 s finite read', hostPrefix: 'h1', warning: undefined, firstProjectsNull: false, expectedCallsAfter30s: 2 },
  ])('$label', async ({ hostPrefix, warning, firstProjectsNull, expectedCallsAfter30s }) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
    client = createQueryClient()
    vi.stubGlobal('SharedWorker', FakeWorker)
    if (hostPrefix) initHostContext({ pathname: `/h/${hostPrefix}/tasks` })
    configureLiveSession({ bootProject: 'p1', apiBase: hostPrefix ? `/api/v1/hosts/${hostPrefix}` : '' })
    const unsubscribe = subscribeLive({ kind: 'workspace' }, { ready: () => {}, reset: () => {}, frame: () => {} })
    let projectsCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === '/api/v1/hosts/projects') {
        projectsCalls += 1
        const projects = firstProjectsNull && projectsCalls === 1 ? null : [makeProject('p1')]
        return jsonResponse(makeHostsProjectsResponse({ hosts: [makeHostProjectsEntry('h1', 'connected', projects, 'Lab 1')], ...(warning ? { warning } : {}) }))
      }
      return jsonResponse({})
    }))
    const { result } = renderHook(() => useMainHostsProjects(), { wrapper })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(result.current.status).toBe('success')
    expect(projectsCalls).toBe(1)
    if (firstProjectsNull) expect(result.current.data?.hosts[0]?.projects).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
    expect(projectsCalls).toBe(expectedCallsAfter30s)
    if (firstProjectsNull) {
      expect(result.current.data?.hosts[0]?.projects).toHaveLength(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(HOSTS_REFRESH_MS + 1_000) })
      expect(projectsCalls).toBe(2)
    }
    unsubscribe()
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
