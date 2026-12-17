import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createUsageStore } from './events'
import { useGlobalEvents } from './global-events'
import { configureLiveSession, resetLiveSession } from './live-coordinator'
import { createQueryClient } from './query-client'
import { queryKeys, useArtifacts, useCockpitTaskItems } from './queries'

class Worker {
  static all: Worker[] = []
  port = { postMessage: vi.fn(), start: vi.fn(), close: vi.fn(), onmessage: null, onmessageerror: null }
  addEventListener = vi.fn()
  constructor() { Worker.all.push(this) }
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-17T00:00:00.000Z') })
  Worker.all = []
  vi.stubGlobal('SharedWorker', Worker)
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
})
afterEach(() => { cleanup(); resetLiveSession(); vi.useRealTimers(); vi.unstubAllGlobals() })

it.each([true, false].flatMap(shared => ['visibility', 'bfcache', 'freeze'].map(lifecycle => ({ shared, lifecycle }))))(
  'reconciles once after fresh authentication on $lifecycle restoration (shared worker: $shared)', async ({ shared, lifecycle }) => {
  const client = createQueryClient()
  const usage = createUsageStore()
  if (!shared) vi.stubGlobal('SharedWorker', undefined)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  renderHook(() => useGlobalEvents(usage), {
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(Worker.all).toHaveLength(shared ? 1 : 0)
  const invalidation = vi.spyOn(client, 'invalidateQueries')
  let authenticate!: (response: Response) => void
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { authenticate = resolve })))
  act(() => {
    if (lifecycle === 'visibility') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    } else if (lifecycle === 'bfcache') window.dispatchEvent(new Event('pagehide'))
    else document.dispatchEvent(new Event('freeze'))
  })
  if (shared) expect(Worker.all[0]!.port.close).toHaveBeenCalledTimes(1)
  act(() => {
    if (lifecycle === 'visibility') {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    } else if (lifecycle === 'bfcache') window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    else document.dispatchEvent(new Event('resume'))
  })
  expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/v1/health', expect.objectContaining({ credentials: 'include' }))
  expect(invalidation).not.toHaveBeenCalled()
  expect(Worker.all).toHaveLength(shared ? 1 : 0)
  await act(async () => {
    authenticate(new Response(JSON.stringify({ bootProject: 'boot', capabilities: {
      localHandoff: true, automations: false,
      preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true,
    } })))
    await vi.advanceTimersByTimeAsync(0)
  })
  const runInvalidations = invalidation.mock.calls.map(([filters]) => filters?.queryKey)
    .filter(key => key?.length === 2 && key[1] === 'runs')
  expect(runInvalidations).toEqual([queryKeys.runs.all])
  expect(Worker.all).toHaveLength(shared ? 2 : 0)
  if (!shared) {
    invalidation.mockClear()
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(invalidation.mock.calls.filter(([filters]) => filters?.queryKey?.[1] === 'runs')).toHaveLength(1)
  }
  client.clear()
})

it('refreshes cockpit-items and artifact version lists during finite periodic polling', async () => {
  const client = createQueryClient()
  const usage = createUsageStore()
  vi.stubGlobal('SharedWorker', undefined)
  configureLiveSession({ bootProject: 'boot', apiBase: '' })
  const artifact = (id: string, createdAt: string) => ({
    id, runId: 'r1', name: 'report.html', groupKey: 'report', mime: 'text/html', size: 120, createdAt,
  })
  const v1 = artifact('a1', '2026-12-17T00:00:00.000Z')
  const v2 = artifact('a2', '2026-12-17T00:01:00.000Z')
  let versions = [v1]
  let artifactReads = 0
  let itemReads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/runs/r1/artifacts')) {
      artifactReads += 1
      return new Response(JSON.stringify({ artifacts: versions }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.endsWith('/runs/r1/cockpit-items')) {
      itemReads += 1
      const latest = versions[versions.length - 1]!
      return new Response(JSON.stringify({
        lines: [],
        tabGroups: [{ id: 'reports', label: 'Reports', targetKind: 'artifact', tabs: [{ id: latest.id, title: 'Report', matchIds: versions.map(v => v.id), target: { kind: 'artifact', artifactId: latest.id } }] }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }))

  client.setQueryData(queryKeys.runs.diff('r1'), { files: [] })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => {
    useGlobalEvents(usage)
    return { items: useCockpitTaskItems('r1'), artifacts: useArtifacts('r1') }
  }, { wrapper })

  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(result.current.artifacts.data?.artifacts.map(item => item.id)).toEqual(['a1'])
  expect(result.current.items.data?.tabGroups[0]?.tabs[0]?.id).toBe('a1')
  const beforeArtifacts = artifactReads
  const beforeItems = itemReads

  versions = [v1, v2]
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.advanceTimersByTimeAsync(1)
  })
  expect(artifactReads).toBeGreaterThan(beforeArtifacts)
  expect(itemReads).toBeGreaterThan(beforeItems)
  expect(result.current.artifacts.data?.artifacts.map(item => item.id)).toEqual(['a1', 'a2'])
  expect(result.current.items.data?.tabGroups[0]?.tabs[0]?.id).toBe('a2')
  expect(client.getQueryState(queryKeys.runs.diff('r1'))?.isInvalidated).toBe(false)
  client.clear()
})
