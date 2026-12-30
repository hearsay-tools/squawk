import { QueryClientProvider, QueryObserver, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { subscribeLive } from '@/api/live-coordinator'
import { RUNS_INDEX_POLL } from '../workspace-tasks-bootstrap'
import { useFailedRead, type SharedPoll } from './use-failed-read'

const poll = vi.hoisted(() => ({ on: true }))
vi.mock('@/lib/live-refetch', () => ({ liveRefetchInterval: (interval: unknown) => poll.on && interval }))
vi.mock('@/api/live-coordinator', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/live-coordinator')>(), subscribeLive: vi.fn(() => () => {}),
}))

const KEY = ['list']
const POLL: SharedPoll = {
  path: '/api/v1/workspace/runs-index', intervalMs: 15_000,
  isWritten: (answer, cached) => answer === cached,
}
let client: QueryClient
let read: () => Promise<number>

beforeEach(() => {
  vi.mocked(subscribeLive).mockClear()
  poll.on = true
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

/** Holds the next request until the test gives its answer. */
function hold() {
  let answer!: (value: number) => void
  let fail!: (error: Error) => void
  read = () => new Promise((resolve, reject) => { answer = resolve; fail = reject })
  return { answer: (value: number) => answer(value), fail: () => fail(new Error('Down again')) }
}

const pollAnswers = () => vi.mocked(subscribeLive).mock.calls.at(-1)![1].value!
async function openFailed() {
  const page = open()
  await waitFor(() => expect(page.result.current.data).toBe(1))
  expect(subscribeLive).not.toHaveBeenCalled()
  read = down
  await refetch()
  await waitFor(() => expect(subscribeLive).toHaveBeenCalledOnce())
  return page
}

it('listens to the shared poll only during a failure, and only a written answer clears it', async () => {
  const { result } = await openFailed()
  for (const [value, error] of [[2, 'HTTP 500'], [undefined], [9]] as const) {
    await act(async () => { pollAnswers()(value, error); client.setQueryData(KEY, 2) })
    await waitFor(() => expect(result.current).toEqual({ data: 2, failure: 'Down' }))
  }
  await act(async () => { pollAnswers()(3); client.setQueryData(KEY, 3) })
  await waitFor(() => expect(result.current).toEqual({ data: 3, failure: undefined }))
})

it('keeps a failure that is newer than the answer of the poll', async () => {
  const { result } = await openFailed()
  const next = hold()
  act(() => { void client.refetchQueries({ queryKey: KEY }) })
  // The request fails before the answer gets its turn to clear.
  await act(async () => { pollAnswers()(1); next.fail() })
  await waitFor(() => expect(result.current.failure).toBe('Down again'))
  await patch(1)
  await waitFor(() => expect(result.current.failure).toBe('Down again'))
})

it('keeps the failure when the page closes before the answer is written', async () => {
  const { unmount } = await openFailed()
  await patch(1)
  act(() => { pollAnswers()(1); unmount() })
  read = () => new Promise(() => {})
  await patch(2)
  expect(open().result.current).toEqual({ data: 2, failure: 'Down' })
})

it('takes an answer for the task index only when the index took it', () => {
  const index = (eventSeq: number, generation = 'g1') => ({ runs: [], eventSeq, generation })
  const { isWritten } = RUNS_INDEX_POLL
  expect(isWritten(index(5), index(5))).toBe(true)
  for (const other of [index(4), index(5, 'g0'), undefined, null, { error: 'Down' }]) expect(isWritten(other, index(5))).toBe(false)
  expect(isWritten(index(5), undefined)).toBe(false)
})

it('does not listen where the reader of the poll is off', async () => {
  poll.on = false
  const { result } = open()
  await waitFor(() => expect(result.current.data).toBe(1))
  read = down
  await refetch()
  await waitFor(() => expect(result.current.failure).toBe('Down'))
  expect(subscribeLive).not.toHaveBeenCalled()
})

it('still knows the failure when the page opens again after a cache write, and asks again', async () => {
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

it.each(['known', 'before the first look'])('keeps a failure %s while the page opens during the next request', async (when) => {
  // The shell keeps the query active while the page is closed.
  const shell = new QueryObserver(client, { queryKey: KEY, queryFn: () => read(), retry: false })
  const leave = shell.subscribe(() => {})
  await waitFor(() => expect(shell.getCurrentResult().data).toBe(1))
  const first = when === 'known' ? open() : undefined
  read = down
  await refetch()
  first?.unmount()
  await patch(2)
  const next = hold()
  act(() => { void client.refetchQueries({ queryKey: KEY }) })
  expect(client.getQueryState(KEY)).toMatchObject({ error: null, fetchFailureReason: null, fetchStatus: 'fetching' })
  const { result } = open()
  expect(result.current).toEqual({ data: 2, failure: when === 'known' ? 'Down' : 'An earlier read failed.' })
  await act(async () => next.fail())
  await waitFor(() => expect(result.current.failure).toBe('Down again'))
  read = async () => 3
  await refetch()
  await waitFor(() => expect(result.current).toEqual({ data: 3, failure: undefined }))
  leave()
})

it('keeps the failure when the next request is cancelled', async () => {
  const { result } = open()
  await waitFor(() => expect(result.current.data).toBe(1))
  read = down
  await refetch()
  await patch(2)
  hold()
  act(() => { void client.refetchQueries({ queryKey: KEY }) })
  await act(async () => { await client.cancelQueries({ queryKey: KEY }) })
  await patch(3)
  await waitFor(() => expect(result.current).toEqual({ data: 3, failure: 'Down' }))
})
