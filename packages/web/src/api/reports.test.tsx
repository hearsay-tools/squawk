// real-clock: the report timestamps are fixed row data; no code compares them with the current day.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { REPORTS_QUERY_MAX, type Report } from '@open-mercato/cezar-api-client/contract/reports'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { getReports, useReports } from './reports'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'

const SAMPLE_REPORT = (id: string, title: string): Report => ({
  id,
  runId: '93d9b907-7b9c-4cdb-bac4-414f40ab64eb',
  name: `${id}.html`,
  title,
  createdAt: '2026-11-01T12:00:00.000Z',
  size: 16,
  taskTitle: title,
  taskStatus: RUN_STATUS.done,
  groupKey: `path:/tmp/${id}.html`,
  versionCount: 1,
  versionIds: [id],
})

const jsonResponse = (reports: Report[]) => new Response(JSON.stringify({ reports, total: reports.length, nextCursor: null }))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); setApiScope(null) })
it('uses a project-owned key and encoded search, validates the response and fetches the next page', async () => {
  setApiScope('shop')
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ reports: [], total: 2, nextCursor: 'next' })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ reports: [], total: 2, nextCursor: null })))
  vi.stubGlobal('fetch', fetcher)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5 * 60_000 } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result } = renderHook(() => useReports('income & costs'), { wrapper })
  await waitFor(() => expect(result.current.isSuccess).toBe(true))
  expect(client.getQueryData(['shop', 'reports', 'income & costs'])).toBeTruthy()
  expect(result.current.isStale).toBe(true)
  expect(String(fetcher.mock.calls[0]![0])).toContain('/p/shop/reports?q=income+%26+costs')
  await result.current.fetchNextPage()
  expect(String(fetcher.mock.calls[1]![0])).toContain('before=next')
  client.clear()
})
it('rejects a malformed response instead of rendering an empty shelf', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ reports: [] }))))
  await expect(getReports('shop', '')).rejects.toThrow()
})
it('caps outgoing search and refuses a response cursor outside the request contract', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ reports: [], total: 0, nextCursor: null })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ reports: [], total: 0, nextCursor: 'a'.repeat(1025) })))
  vi.stubGlobal('fetch', fetcher)
  await getReports('shop', 'a'.repeat(REPORTS_QUERY_MAX + 1))
  expect(new URL(String(fetcher.mock.calls[0]![0]), 'http://localhost').searchParams.get('q')).toHaveLength(REPORTS_QUERY_MAX)
  await expect(getReports('shop', '')).rejects.toThrow()
})

it('keeps previous search pages while the next search loads within one project, and clears them across project or task changes', async () => {
  const first = SAMPLE_REPORT('a38758b1-daa2-48e0-a9ac-021da66a2601', 'Quarterly')
  const second = SAMPLE_REPORT('a38758b1-daa2-48e0-a9ac-021da66a2602', 'Source task nine')
  let resolveSearch!: (response: Response) => void
  let resolveOtherProject!: (response: Response) => void
  let resolveOtherTask!: (response: Response) => void
  const fetcher = vi.fn()
    .mockResolvedValueOnce(jsonResponse([first]))
    .mockReturnValueOnce(new Promise<Response>(resolve => { resolveSearch = resolve }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { resolveOtherProject = resolve }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { resolveOtherTask = resolve }))
  vi.stubGlobal('fetch', fetcher)
  setApiScope('shop')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result, rerender } = renderHook(
    ({ q, runId }: { q: string; runId?: string }) => useReports(q, runId ? { runId } : {}),
    { wrapper, initialProps: { q: 'quarterly' } as { q: string; runId?: string } },
  )
  await waitFor(() => expect(result.current.data?.pages[0]?.reports).toEqual([first]))

  rerender({ q: 'Source task nine' })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  expect(result.current.isPending).toBe(false)
  expect(result.current.isPlaceholderData).toBe(true)
  expect(result.current.data?.pages[0]?.reports).toEqual([first])

  await act(async () => { resolveSearch(jsonResponse([second])) })
  await waitFor(() => expect(result.current.isPlaceholderData).toBe(false))
  expect(result.current.data?.pages[0]?.reports).toEqual([second])

  setApiScope('other')
  rerender({ q: 'Source task nine' })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
  expect(result.current.isPending).toBe(true)
  expect(result.current.data).toBeUndefined()
  await act(async () => { resolveOtherProject(jsonResponse([first])) })
  await waitFor(() => expect(result.current.data?.pages[0]?.reports).toEqual([first]))

  rerender({ q: '', runId: first.runId })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4))
  expect(result.current.isPending).toBe(true)
  expect(result.current.data).toBeUndefined()
  await act(async () => { resolveOtherTask(jsonResponse([])) })
  client.clear()
})
