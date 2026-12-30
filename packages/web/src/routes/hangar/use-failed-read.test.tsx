import { QueryClientProvider, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { subscribeLive } from '@/api/live-coordinator'
import { useFailedRead } from './use-failed-read'

vi.mock('@/api/live-coordinator', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/live-coordinator')>(), subscribeLive: vi.fn(() => () => {}),
}))

const KEY = ['list']
const POLL = { path: '/api/v1/workspace/runs-index', intervalMs: 15_000 }
let client: QueryClient
let read: () => Promise<number>

beforeEach(() => {
  vi.mocked(subscribeLive).mockClear()
  client = createQueryClient()
  read = async () => 1
})

function open() {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(() => {
    const { data } = useQuery({ queryKey: KEY, queryFn: () => read(), retry: false })
    return { data, failure: useFailedRead(KEY, POLL)?.message }
  }, { wrapper })
}
const refetch = () => act(async () => { await client.refetchQueries({ queryKey: KEY }) })
const patch = (value: number) => act(async () => { client.setQueryData(KEY, value) })
const down = async () => { throw new Error('Down') }

it('keeps the failure over cache writes and a second failure, until a request succeeds', async () => {
  const { result } = open()
  await waitFor(() => expect(result.current).toEqual({ data: 1, failure: undefined }))
  for (const value of [2, 3]) {
    read = down
    await refetch()
    await waitFor(() => expect(result.current.failure).toBe('Down'))
    await patch(value)
    await waitFor(() => expect(result.current).toEqual({ data: value, failure: 'Down' }))
  }
  // The next request is on its way and has no answer yet.
  let answer!: (value: number) => void
  read = () => new Promise(resolve => { answer = resolve })
  act(() => { void client.refetchQueries({ queryKey: KEY }) })
  await patch(4)
  await waitFor(() => expect(result.current).toEqual({ data: 4, failure: 'Down' }))
  await act(async () => answer(5))
  await waitFor(() => expect(result.current).toEqual({ data: 5, failure: undefined }))
})

it('listens to the shared poll only during a failure, and only its answer clears it', async () => {
  const { result } = open()
  await waitFor(() => expect(result.current.data).toBe(1))
  expect(subscribeLive).not.toHaveBeenCalled()
  read = down
  await refetch()
  await waitFor(() => expect(subscribeLive).toHaveBeenCalledOnce())
  const { value } = vi.mocked(subscribeLive).mock.calls[0]![1]
  act(() => value?.({ error: 'Down' }, 'HTTP 500'))
  expect(result.current.failure).toBe('Down')
  await patch(2)
  act(() => value?.({ runs: [] }))
  expect(result.current.failure).toBeUndefined()
})

it('still knows the failure when the page opens after a cache write, and asks again', async () => {
  const first = open()
  await waitFor(() => expect(first.result.current.data).toBe(1))
  read = down
  await refetch()
  await patch(2)
  first.unmount()
  read = async () => 3
  const second = open()
  expect(second.result.current).toEqual({ data: 2, failure: 'Down' })
  await waitFor(() => expect(second.result.current).toEqual({ data: 3, failure: undefined }))
})
