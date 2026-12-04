// real-clock: the report timestamps are fixed row data; no code compares them with the current day.
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { Report } from '@open-mercato/cezar-api-client/contract/reports'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { FeatureAvailability } from '@/lib/capabilities'
import { useTaskReports } from './reports'
const live = vi.hoisted(() => ({ topics: new Map<string, (value: unknown) => void>(), availability: 'available' as FeatureAvailability }))
vi.mock('./ws', () => ({ subscribeTopic: (topic: string, listener: (value: unknown) => void) => { live.topics.set(topic, listener); return () => live.topics.delete(topic) } }))
vi.mock('./live-coordinator', () => ({ liveTransport: () => 'topics', onLiveTransport: () => { return () => {} } }))
vi.mock('./live-reads', () => ({ subscribeLiveRead: () => { throw new Error('topics transport only') } }))
vi.mock('@/lib/capabilities', () => ({ useReportsAvailability: () => live.availability }))

const runId = '93d9b907-7b9c-4cdb-bac4-414f40ab64eb'
const state = { epoch: 'a38758b1-daa2-48e0-a9ac-021da66a264e', generation: 0, metadataGeneration: 0 }
const report = (id: string, createdAt: string, versionIds: string[] = [id]): Report => ({
  id, runId, name: `${id}.html`, title: id, createdAt, size: 1, taskTitle: 'Task', taskStatus: RUN_STATUS.running,
  groupKey: `path:/tmp/${id}.html`, versionCount: versionIds.length, versionIds,
})
const A = report('a38758b1-daa2-48e0-a9ac-021da66a2601', '2026-12-03T10:00:03.000Z')
const B = report('a38758b1-daa2-48e0-a9ac-021da66a2602', '2026-12-03T10:00:02.000Z')
const C = report('a38758b1-daa2-48e0-a9ac-021da66a2603', '2026-12-03T10:00:01.000Z')
const body = (reports: Report[], nextCursor: string | null = null) => new Response(JSON.stringify({ reports, total: reports.length, nextCursor }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); live.topics.clear(); live.availability = 'available'; setApiScope(null) })

function mount() {
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, ...renderHook(() => useTaskReports(runId), { wrapper }) }
}
const query = (call: unknown[]) => new URL(String(call[0]), 'http://localhost').searchParams

it('reads every page of one task\'s reports under the task-scoped shelf key', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(body([A, B], 'next')).mockResolvedValueOnce(body([C]))
  vi.stubGlobal('fetch', fetch)
  const { client, result } = mount()
  // bound: React must deliver both pages to the hook.
  await waitFor(() => expect(result.current.status).toBe('success'))
  expect(result.current.reports).toEqual([A, B, C])
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(query(fetch.mock.calls[0]!).get('runId')).toBe(runId)
  expect(query(fetch.mock.calls[0]!).get('q')).toBe('')
  expect(query(fetch.mock.calls[1]!).get('before')).toBe('next')
  expect(client.getQueryData(['P', 'reports', '', { runId }])).toBeTruthy()
  expect(client.getQueryData(['P', 'reports', ''])).toBeUndefined()
  client.clear()
})

it('adds a published report and drops a deleted one when the report topic says the content changed', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(body([B])).mockResolvedValueOnce(body([A, B])).mockResolvedValueOnce(body([A]))
  vi.stubGlobal('fetch', fetch)
  const { client, result } = mount()
  // bound: React must deliver the first page to the hook.
  await waitFor(() => expect(result.current.reports).toEqual([B]))
  const topic = live.topics.get('reports:project:P')!
  act(() => topic({ ...state, type: 'snapshot' }))
  // bound: React must deliver the snapshot reconciliation to the hook.
  await waitFor(() => expect(result.current.reports).toEqual([A, B]))
  act(() => topic({ ...state, type: 'content', generation: 1 }))
  // bound: React must deliver the content reconciliation to the hook.
  await waitFor(() => expect(result.current.reports).toEqual([A]))
  expect(result.current.status).toBe('success')
  client.clear()
})

it('reports a failed read as an error, not as a loaded empty list', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'store unavailable' }), { status: 409 })))
  const { client, result } = mount()
  // bound: React must deliver the failed read to the hook.
  await waitFor(() => expect(result.current.status).toBe('error'))
  expect(result.current.reports).toEqual([])
  client.clear()
})

it('sends nothing when Reports is absent, and waits while availability is unknown', async () => {
  const fetch = vi.fn().mockResolvedValue(body([A]))
  vi.stubGlobal('fetch', fetch)
  live.availability = 'absent'
  const { client, result, rerender } = mount()
  expect(result.current).toEqual({ reports: [], status: 'success' })
  live.availability = 'unknown'
  rerender()
  // oxlint-disable-next-line cez/test-enum-literal -- the hook's own read status, not a run or step status
  expect(result.current).toEqual({ reports: [], status: 'pending' })
  expect(fetch).not.toHaveBeenCalled()
  expect(live.topics.size).toBe(0)
  live.availability = 'available'
  rerender()
  // bound: React must deliver the first read once availability is known.
  await waitFor(() => expect(result.current).toEqual({ reports: [A], status: 'success' }))
  expect([...live.topics.keys()]).toEqual(['reports:project:P'])
  client.clear()
})

it('stops paging when Reports turns absent while the first page is in flight', async () => {
  let resolve!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(yes => { resolve = yes })).mockResolvedValue(body([C]))
  vi.stubGlobal('fetch', fetch)
  const { client, result, rerender } = mount()
  expect(fetch).toHaveBeenCalledTimes(1)
  live.availability = 'absent'
  rerender()
  await act(async () => { resolve(body([A, B], 'next')) })
  // bound: React must deliver the settled first page to the hook's effects.
  await waitFor(() => expect(client.getQueryState(['P', 'reports', '', { runId }])?.fetchStatus).toBe('idle'))
  rerender()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(result.current).toEqual({ reports: [], status: 'success' })
  client.clear()
})

it('State restore row "a cached list refreshes": a cached list that lacks a new report stays pending until the fresh read answers', async () => {
  let resolve!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(yes => { resolve = yes }))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // The list as a visit before the publication cached it.
  client.setQueryData(['P', 'reports', '', { runId }], { pages: [{ reports: [B], total: 1, nextCursor: null }], pageParams: [undefined] })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTaskReports(runId), { wrapper })
  expect(fetch).toHaveBeenCalledTimes(1)
  // oxlint-disable-next-line cez/test-enum-literal -- the hook's own read status, not a run or step status
  expect(result.current).toEqual({ reports: [B], status: 'pending' })
  await act(async () => { resolve(body([A, B])) })
  // bound: React must deliver the fresh read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [A, B], status: 'success' }))
  client.clear()
})

it('State restore row "a cached list refreshes": offline, a cached list stays pending until a read answers after reconnect', async () => {
  const fetch = vi.fn().mockResolvedValue(body([A, B]))
  vi.stubGlobal('fetch', fetch)
  onlineManager.setOnline(false)
  try {
    setApiScope('P')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(['P', 'reports', '', { runId }], { pages: [{ reports: [B], total: 1, nextCursor: null }], pageParams: [undefined] })
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const { result } = renderHook(() => useTaskReports(runId), { wrapper })
    // The refetch is paused: no read answered since mount, so the cached list is not loaded.
    // oxlint-disable-next-line cez/test-enum-literal -- the hook's own read status, not a run or step status
    expect(result.current).toEqual({ reports: [B], status: 'pending' })
    expect(fetch).not.toHaveBeenCalled()
    act(() => onlineManager.setOnline(true))
    // bound: React must deliver the read that runs on reconnect to the hook.
    await waitFor(() => expect(result.current).toEqual({ reports: [A, B], status: 'success' }))
    client.clear()
  } finally {
    onlineManager.setOnline(true)
  }
})

it('State restore row "the read of the report list fails": a live patch after a failed read does not make the cached list loaded', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'store unavailable' }), { status: 409 }))
    .mockResolvedValueOnce(body([A, B]))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const key = ['P', 'reports', '', { runId }]
  client.setQueryData(key, { pages: [{ reports: [B], total: 1, nextCursor: null }], pageParams: [undefined] })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTaskReports(runId), { wrapper })
  // bound: React must deliver the failed read to the hook.
  await waitFor(() => expect(result.current.status).toBe('error'))
  // A metadata frame patches the cache by hand, as the live fence does; that is no read.
  act(() => { client.setQueryData(key, { pages: [{ reports: [{ ...B, taskTitle: 'Renamed' }], total: 1, nextCursor: null }], pageParams: [undefined] }) })
  // bound: React must deliver the patched cache to the hook.
  await waitFor(() => expect(result.current.reports).toEqual([{ ...B, taskTitle: 'Renamed' }]))
  // oxlint-disable-next-line cez/test-enum-literal -- the hook's own read status, not a run or step status
  expect(result.current.status).toBe('pending')
  await act(async () => { await client.refetchQueries({ queryKey: key }) })
  // bound: React must deliver the successful read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [A, B], status: 'success' }))
  client.clear()
})

it('State restore row "a cached list refreshes": paging a partly cached list waits for the whole list\'s read and never cancels it', async () => {
  let resolve!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(yes => { resolve = yes })).mockResolvedValueOnce(body([C]))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // A visit left before its next page arrived: the first page and a cursor stay cached.
  client.setQueryData(['P', 'reports', '', { runId }], { pages: [{ reports: [B], total: 2, nextCursor: 'next' }], pageParams: [undefined] })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTaskReports(runId), { wrapper })
  // Only the first page's read runs; paging waits for it instead of cancelling it.
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(query(fetch.mock.calls[0]!).get('before')).toBeNull()
  // oxlint-disable-next-line cez/test-enum-literal -- the hook's own read status, not a run or step status
  expect(result.current.status).toBe('pending')
  await act(async () => { resolve(body([A, B], 'next')) })
  // bound: React must deliver both pages to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [A, B, C], status: 'success' }))
  expect(fetch).toHaveBeenCalledTimes(2)
  client.clear()
})

it('State restore row "the read of the report list fails": a failed further page holds the list, and its retry loads it', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(body([A, B], 'next'))
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'store unavailable' }), { status: 409 }))
    .mockResolvedValueOnce(body([C]))
  vi.stubGlobal('fetch', fetch)
  const { client, result } = mount()
  // bound: React must deliver the failed further page to the hook.
  await waitFor(() => expect(result.current.status).toBe('error'))
  // A metadata frame patches the cache by hand and clears the error, so paging retries the page.
  const key = ['P', 'reports', '', { runId }]
  act(() => { client.setQueryData(key, (cached: unknown) => cached) })
  // bound: React must deliver the retried page to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [A, B, C], status: 'success' }))
  expect(fetch).toHaveBeenCalledTimes(3)
  client.clear()
})

it('State restore row "a cached list lacks it": a list loaded before the route named a new report reads once more, and only that read answers', async () => {
  let resolve!: (response: Response) => void
  const fetch = vi.fn().mockResolvedValueOnce(body([B])).mockReturnValueOnce(new Promise<Response>(yes => { resolve = yes }))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  // Session first: the list loads with B only.
  const { result, rerender } = renderHook(({ reportId }: { reportId?: string }) => useTaskReports(runId, reportId), { wrapper, initialProps: {} })
  // bound: React must deliver the first read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [B], status: 'success', has: undefined }))
  // The agent published A; Read report names it before any live frame arrives.
  rerender({ reportId: A.id })
  // bound: React must start the read the miss asks for.
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(result.current.has).toBeUndefined()
  await act(async () => { resolve(body([A, B])) })
  // bound: React must deliver that read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [A, B], status: 'success', has: true }))
  client.clear()
})

it('State restore row "the task has no report with that id": a whole-list read after the route named it answers without it', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(body([B])).mockResolvedValueOnce(body([B]))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result, rerender } = renderHook(({ reportId }: { reportId?: string }) => useTaskReports(runId, reportId), { wrapper, initialProps: {} })
  // bound: React must deliver the first read to the hook.
  await waitFor(() => expect(result.current.status).toBe('success'))
  rerender({ reportId: C.id })
  // bound: React must deliver the second read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [B], status: 'success', has: false }))
  expect(fetch).toHaveBeenCalledTimes(2)
  client.clear()
})

it('a route that names a report on a first visit answers from the first read, with no second read', async () => {
  const fetch = vi.fn().mockResolvedValue(body([B]))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTaskReports(runId, C.id), { wrapper })
  // bound: React must deliver the first read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [B], status: 'success', has: false }))
  expect(fetch).toHaveBeenCalledTimes(1)
  client.clear()
})

it('recognizes an older snapshot id belonging to a grouped report versionIds without triggering a missing redirect', async () => {
  const olderId = 'a38758b1-daa2-48e0-a9ac-021da66a2609'
  const grouped = report(A.id, A.createdAt, [olderId, A.id])
  const fetch = vi.fn().mockResolvedValue(body([grouped]))
  vi.stubGlobal('fetch', fetch)
  setApiScope('P')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useTaskReports(runId, olderId), { wrapper })
  // bound: React must deliver the first read to the hook.
  await waitFor(() => expect(result.current).toEqual({ reports: [grouped], status: 'success', has: true }))
  expect(fetch).toHaveBeenCalledTimes(1)
  client.clear()
})
