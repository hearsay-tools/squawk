import { QueryClientProvider, QueryObserver, type QueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { vi } from 'vitest'
import type { HostRunsIndexState, HostsRunsIndexResponse, RunSummary } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { initHostContext } from '@/lib/host-context'
import { configureLiveSession, subscribeLive } from './live-coordinator'
import { LIVE_PROTOCOL } from './live-protocol'
import type { LiveWorkspaceSource } from './live-workspace-source'
import { createQueryClient } from './query-client'
import { HOSTS_RUNS_INDEX_QUERY_KEY, type HostsRunsIndexSync } from './runs-index-sync'
import {
  jsonResponse, makeHostRunEntry, makeHostRunSummary, makeHostRunsIndexState, makeHostsRunsIndexResponse,
} from '@/test/multi-host.testkit'

export {
  jsonResponse, makeHostProjectsEntry, makeHostRunEntry, makeHostRunSummary, makeHostRunsIndexState,
  makeHostsListResponse, makeHostsProjectsResponse, makeHostsRunsIndexResponse, makeHostSummary, makeProject,
} from '@/test/multi-host.testkit'

/** SharedWorker fake that answers lease pings so live-coordinator stays on topics transport. */
export class FakeWorker {
  port = {
    postMessage: vi.fn((msg: { type?: string; epoch?: number }) => {
      if (typeof msg?.epoch === 'number') {
        this.port.onmessage?.({ data: { type: 'alive', version: LIVE_PROTOCOL, epoch: msg.epoch } })
      }
    }),
    start: vi.fn(),
    close: vi.fn(),
    onmessage: null as ((event: { data: unknown }) => void) | null,
    onmessageerror: null,
  }
  addEventListener = vi.fn()
}

export function createQueryWrapper(getClient: () => QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={getClient()}>{children}</QueryClientProvider>
  )
}

export function createDeferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

export function hostSlice(
  hostId: string,
  runId: string | null,
  over: Partial<RunSummary> = {},
  opts: { host?: Partial<HostRunsIndexState>; project?: string; generation?: string; eventSeq?: number } = {},
): HostsRunsIndexResponse {
  return makeHostsRunsIndexResponse({
    hosts: [makeHostRunsIndexState(hostId, opts.host)],
    runs: runId === null ? [] : [makeHostRunEntry(hostId, opts.project ?? 'p', runId, over)],
    ...(opts.generation === undefined ? {} : { generation: opts.generation }),
    ...(opts.eventSeq === undefined ? {} : { eventSeq: opts.eventSeq }),
  })
}

type HostRowTuple = readonly [hostId: string, runId: string, over?: Partial<RunSummary>, project?: string]

export function twoHostIndex(first: HostRowTuple, second: HostRowTuple, eventSeq = 10, generation = 'g1'): HostsRunsIndexResponse {
  return makeHostsRunsIndexResponse({
    hosts: [makeHostRunsIndexState(first[0]), makeHostRunsIndexState(second[0])],
    runs: [
      makeHostRunEntry(first[0], first[3] ?? 'p', first[1], first[2]),
      makeHostRunEntry(second[0], second[3] ?? 'p', second[1], second[2]),
    ],
    generation,
    eventSeq,
  })
}

export function setupFakeRafEnv() {
  let frames: Array<() => void> = []
  vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => { frames.push(cb); return frames.length }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const client = createQueryClient()
  const flushFrames = () => { const due = frames; frames = []; for (const fn of due) fn() }
  return { client, flushFrames }
}

export function mountLiveTestSession(opts: { hostPrefix?: string | null; worker?: typeof FakeWorker | undefined } = {}) {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-30T13:00:00Z'))
  const client = createQueryClient()
  vi.stubGlobal('SharedWorker', 'worker' in opts ? opts.worker : FakeWorker)
  if (opts.hostPrefix) initHostContext({ pathname: `/h/${opts.hostPrefix}/tasks` })
  configureLiveSession({ bootProject: 'p1', apiBase: opts.hostPrefix ? `/api/v1/hosts/${opts.hostPrefix}` : '' })
  const unsubscribe = subscribeLive({ kind: 'workspace' }, { ready: () => {}, reset: () => {}, frame: () => {} })
  return { client, unsubscribe }
}

export function observeHostsIndex(
  client: QueryClient,
  sync: HostsRunsIndexSync,
  answer?: () => HostsRunsIndexResponse | Promise<HostsRunsIndexResponse>,
) {
  const queryFn = vi.fn(async () => (answer ? sync.merge(await answer()) : sync.fetchFull()))
  const observer = new QueryObserver(client, { queryKey: HOSTS_RUNS_INDEX_QUERY_KEY, queryFn, staleTime: Infinity })
  return { queryFn, unsubscribe: observer.subscribe(() => {}) }
}

export function stubFetchUrls(
  respond: (url: string, init?: RequestInit) => Response | Promise<Response>,
): string[] {
  const urls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    urls.push(url)
    return respond(url, init)
  }))
  return urls
}

export function emitHostEvent(source: LiveWorkspaceSource, name: string, payload: unknown): void {
  source.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(payload) }))
}

export function stubAskGatewayFetch() {
  const posted: string[] = []
  let messagesCalls = 0
  let continueAttempts = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'POST') posted.push(url)
    if (url.endsWith('/continue')) {
      continueAttempts += 1
      if (url.includes('/runs/r2/') && continueAttempts === 2) return jsonResponse({ error: 'run is still active' }, 409)
      return jsonResponse({ ...makeHostRunSummary('r', { status: RUN_STATUS.running }), task: 't', steps: [] })
    }
    if (url.endsWith('/messages')) {
      messagesCalls += 1
      return messagesCalls === 1
        ? jsonResponse({ code: 'host-paused', error: 'Host is paused' }, 409)
        : jsonResponse({ error: 'session closed' }, 409)
    }
    return jsonResponse({})
  }))
  return { posted, continueCount: () => continueAttempts }
}
