import { useQuery, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostState } from '@open-mercato/cezar-api-client'
import { resetHostContextForTests } from '@/lib/host-context'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { getHostHealth } from './client-workspace'
import { createUsageStore } from './events'
import { useGlobalEvents } from './global-events'
import { HOSTS_REFRESH_MS, mainQueryKeys, useHostsRunsIndex, useMainHosts, useMainHostsProjects } from './hosts'
import {
  createDeferred, createQueryWrapper, hostSlice, jsonResponse, makeHostProjectsEntry, makeHostsListResponse,
  makeHostsProjectsResponse, makeHostSummary, mountLiveTestSession, stubFetchUrls,
} from './hosts-sync.testkit'
import { resetLiveSession } from './live-coordinator'

/** The workspace stream at the adapter seam: the test says when it opens and when it pings. */
const stream = vi.hoisted(() => ({ last: undefined as EventTarget | undefined }))
vi.mock('./live-workspace-source', () => ({ LiveWorkspaceSource: class extends EventTarget {
  readyState = 1
  constructor() { super(); stream.last = this }
  close() { this.readyState = 2 }
} }))

const HOSTS = '/api/v1/hosts'
const PROJECTS = '/api/v1/hosts/projects'
const HEALTH = '/api/v1/hosts/h1/api/v1/health'
const INDEX = '/api/v1/hosts/runs-index'

let client: QueryClient
let unsubscribe: () => void
const wrapper = createQueryWrapper(() => client)
const usage = createUsageStore()

beforeEach(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  resetHostContextForTests()
  resetLiveSession()
  ;({ client, unsubscribe } = mountLiveTestSession())
})
afterEach(() => {
  cleanup()
  unsubscribe()
  client.clear()
  resetHostContextForTests()
  resetLiveSession()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const settle = (ms = 100) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const open = () => act(() => { stream.last!.dispatchEvent(new Event('open')) })
/** The server writes a ping only after its listeners are attached. */
const ping = () => act(() => { stream.last!.dispatchEvent(new MessageEvent('ping', { data: '' })) })

/** Main-server host routes. Each answer holds the state at the time the request arrives. */
function serveHosts(server: { state: HostState; saved?: boolean; hold?: Promise<void> | undefined }): string[] {
  const requests = stubFetchUrls(async (url) => {
    const { state, saved = true, hold } = server
    await hold
    if (url === HOSTS) return jsonResponse(makeHostsListResponse(saved ? [makeHostSummary('h1', state)] : []))
    if (url === PROJECTS) return jsonResponse(makeHostsProjectsResponse({ hosts: saved ? [makeHostProjectsEntry('h1', state, [])] : [] }))
    if (url === HEALTH) return jsonResponse({ ...makeHealthResponse('p1'), version: state })
    if (url === INDEX) return jsonResponse(hostSlice('h1', null))
    return jsonResponse({})
  })
  return requests
}

const countOf = (requests: string[]) => Object.fromEntries([HOSTS, PROJECTS, HEALTH, INDEX].map((url) => [url, requests.filter((r) => r === url).length]))

function mountPage(enabled = true) {
  return renderHook(() => {
    useGlobalEvents(usage)
    const hosts = useMainHosts({ enabled })
    const projects = useMainHostsProjects({ enabled })
    const health = useQuery({ queryKey: mainQueryKeys.hostHealth('h1'), queryFn: ({ signal }) => getHostHealth('h1', { signal }), enabled, retry: false, staleTime: HOSTS_REFRESH_MS })
    useHostsRunsIndex(enabled)
    return { hosts: hosts.data?.hosts[0]?.state, projects: projects.data?.hosts[0]?.state, health: health.data?.version }
  }, { wrapper })
}

describe('a host that changes after the page reads it and before the stream attaches (hearsay-tools/squawk#5998)', () => {
  const all = (state: HostState) => ({ hosts: state, projects: state, health: state })

  it.each(['before', 'after'])('shows the new state when the first read lands %s the attachment, with one more read of each host query', async (order) => {
    const first = createDeferred()
    const server: Parameters<typeof serveHosts>[0] = { state: 'connecting', hold: first.promise }
    const requests = serveHosts(server)
    const { result } = mountPage()
    await settle()
    if (order === 'before') {
      first.resolve()
      await settle()
      expect(result.current).toEqual(all('connecting'))
    }
    // `hosts-changed` goes to nobody: the server has no listener for this page yet.
    server.state = 'unreachable'
    server.hold = undefined
    open()
    await settle()
    ping()
    await settle()
    first.resolve()
    await settle()
    expect(result.current).toEqual(all('unreachable'))
    // The index has its own fence and is not read again.
    expect(countOf(requests)).toEqual({ [HOSTS]: 2, [PROJECTS]: 2, [HEALTH]: 2, [INDEX]: 1 })

    ping()
    await settle(2 * HOSTS_REFRESH_MS)
    expect(countOf(requests)).toEqual({ [HOSTS]: 2, [PROJECTS]: 2, [HEALTH]: 2, [INDEX]: 1 })
  })

  it('reads the project list once more when no host is saved', async () => {
    const requests = serveHosts({ state: 'connected', saved: false })
    renderHook(() => { useGlobalEvents(usage); return useMainHostsProjects() }, { wrapper })
    await settle()
    open()
    ping()
    await settle(2 * HOSTS_REFRESH_MS)
    expect(countOf(requests)).toEqual({ [HOSTS]: 0, [PROJECTS]: 2, [HEALTH]: 0, [INDEX]: 0 })
  })

  it.each([
    { page: 'has no host query', mount: () => renderHook(() => { useGlobalEvents(usage) }, { wrapper }) },
    { page: 'has only disabled host queries', mount: () => mountPage(false) },
  ])('reads nothing when the page $page', async ({ mount }) => {
    const requests = serveHosts({ state: 'connected' })
    mount()
    await settle()
    open()
    ping()
    await settle(2 * HOSTS_REFRESH_MS)
    expect(requests.filter((url) => url.startsWith(HOSTS))).toEqual([])
  })
})
