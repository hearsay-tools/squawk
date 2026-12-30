import { QueryClientProvider, QueryObserver, useQuery, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { subscribeLive } from '@/api/live-coordinator'
import { useFailedRead } from './use-failed-read'

const poll = vi.hoisted(() => ({ on: true }))
vi.mock('@/lib/live-refetch', () => ({ liveRefetchInterval: (interval: unknown) => poll.on && interval }))
vi.mock('@/api/live-coordinator', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/live-coordinator')>(), subscribeLive: vi.fn(),
}))

const KEY = ['list']
const POLL = { path: '/api/v1/workspace/runs-index', intervalMs: 15_000 }
let client: QueryClient
let answer: () => Promise<number>
const read = vi.fn(() => answer())
/** The callbacks of the shared poll that are not released. */
let listeners: Array<(value: unknown, error?: string) => void>

beforeEach(() => {
  vi.useFakeTimers()
  poll.on = true
  listeners = []
  vi.mocked(subscribeLive).mockImplementation((_demand, { value }) => {
    listeners.push(value!)
    return Object.assign(() => { listeners = listeners.filter(item => item !== value) }, { rotateChanges: () => {} })
  })
  client = createQueryClient()
  answer = async () => 1
  read.mockClear()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const pass = (ms = 1) => act(() => vi.advanceTimersByTimeAsync(ms))
const down = async () => { throw new Error('Down') }
const refetch = async () => { void client.refetchQueries({ queryKey: KEY }); await pass() }
const patch = async (value: number) => { client.setQueryData(KEY, value); await pass() }
/** What each reader of the poll does with an answer (`useLiveRead`). */
const write = (value: number) => void client.cancelQueries({ queryKey: KEY }).then(() => client.setQueryData(KEY, value))
const tell = (value: unknown, error?: string) => { for (const listener of listeners) listener(value, error) }

function open() {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return renderHook(() => {
    const { data } = useQuery({ queryKey: KEY, queryFn: read, retry: false })
    return { data, failure: useFailedRead(KEY, POLL)?.message }
  }, { wrapper })
}
async function openFailed() {
  const page = open()
  await pass()
  expect(page.result.current).toEqual({ data: 1, failure: undefined })
  expect(listeners).toHaveLength(0)
  answer = down
  await refetch()
  expect(page.result.current).toEqual({ data: 1, failure: 'Down' })
  read.mockClear()
  return page
}
/** Holds the next request until the test ends it. */
function hold() {
  let resolve!: (value: number) => void
  let reject!: (error: Error) => void
  answer = () => new Promise((onValue, onError) => { resolve = onValue; reject = onError })
  return { succeed: (value: number) => resolve(value), fail: () => reject(new Error('Down again')) }
}

it('keeps the failure over cache writes, a second failure and a cancelled request, until a request succeeds', async () => {
  const { result } = await openFailed()
  await patch(2)
  expect(result.current).toEqual({ data: 2, failure: 'Down' })
  await refetch()
  await patch(3)
  expect(result.current).toEqual({ data: 3, failure: 'Down' })
  const next = hold()
  await refetch()
  await patch(4)
  expect(result.current).toEqual({ data: 4, failure: 'Down' })
  await act(async () => { await client.cancelQueries({ queryKey: KEY }) })
  await patch(5)
  expect(result.current).toEqual({ data: 5, failure: 'Down' })
  await refetch()
  next.succeed(6)
  await pass()
  expect(result.current).toEqual({ data: 6, failure: undefined })
  expect(listeners).toHaveLength(0)
})

it.each(['before', 'after'])('asks again when the shared poll answers %s its reader writes, and recovers with that request', async (order) => {
  const { result } = await openFailed()
  answer = async () => 3
  if (order === 'after') { write(2); await pass() }
  tell({})
  await pass(500)
  if (order === 'before') { write(2); await pass() }
  expect(result.current).toEqual({ data: 2, failure: 'Down' })
  expect(read).not.toHaveBeenCalled()
  await pass(1_000)
  expect(read).toHaveBeenCalledOnce()
  expect(result.current).toEqual({ data: 3, failure: undefined })
})

it('keeps a failure that is newer than the write of the poll', async () => {
  const { result } = await openFailed()
  write(2)
  await pass()
  answer = async () => { throw new Error('Down again') }
  await refetch()
  tell({})
  await pass(2_000)
  expect(result.current).toEqual({ data: 2, failure: 'Down again' })
})

it('does not ask again for a failed answer of the poll', async () => {
  const { result } = await openFailed()
  tell({ error: 'Down' }, 'HTTP 500')
  await pass(60_000)
  expect(read).not.toHaveBeenCalled()
  expect(result.current.failure).toBe('Down')
})

it('asks again once in 15 seconds for a burst of answers and an opened page', async () => {
  const page = await openFailed()
  await patch(2)
  for (let count = 0; count < 5; count += 1) tell({})
  await pass(1_000)
  expect(read).toHaveBeenCalledTimes(1)
  await patch(3)
  page.unmount()
  open()
  for (let count = 0; count < 5; count += 1) tell({})
  await pass(14_900)
  expect(read).toHaveBeenCalledTimes(1)
  await pass(200)
  expect(read).toHaveBeenCalledTimes(2)
  await pass(60_000)
  expect(read).toHaveBeenCalledTimes(2)
})

it('joins a request that already runs', async () => {
  const { result } = await openFailed()
  const next = hold()
  await refetch()
  tell({})
  await pass(2_000)
  expect(read).toHaveBeenCalledOnce()
  next.succeed(2)
  await pass()
  expect(result.current).toEqual({ data: 2, failure: undefined })
})

it('does not listen where the reader of the poll is off', async () => {
  poll.on = false
  await openFailed()
  expect(listeners).toHaveLength(0)
})

it('asks nothing after the page closes, and asks again when it opens', async () => {
  const first = await openFailed()
  await patch(2)
  tell({})
  first.unmount()
  expect(listeners).toHaveLength(0)
  await pass(20_000)
  expect(read).not.toHaveBeenCalled()
  answer = async () => 3
  const second = open()
  expect(second.result.current).toEqual({ data: 2, failure: 'Down' })
  await pass(10)
  expect(second.result.current).toEqual({ data: 3, failure: undefined })
})

it.each(['known', 'before the first look'])('keeps a failure %s while the page opens during the next request', async (when) => {
  // The shell keeps the query active while the page is closed.
  const leave = new QueryObserver(client, { queryKey: KEY, queryFn: read, retry: false }).subscribe(() => {})
  await pass()
  const first = when === 'known' ? open() : undefined
  answer = down
  await refetch()
  first?.unmount()
  await patch(2)
  const next = hold()
  await refetch()
  expect(client.getQueryState(KEY)).toMatchObject({ error: null, fetchFailureReason: null, fetchStatus: 'fetching' })
  const { result } = open()
  expect(result.current).toEqual({ data: 2, failure: when === 'known' ? 'Down' : 'An earlier read failed.' })
  await pass(10)
  next.fail()
  await pass()
  expect(result.current.failure).toBe('Down again')
  answer = async () => 3
  await refetch()
  expect(result.current).toEqual({ data: 3, failure: undefined })
  leave()
})

it('keeps no failure of a list that left the cache', async () => {
  const { unmount } = await openFailed()
  unmount()
  client.removeQueries({ queryKey: KEY })
  answer = async () => 4
  const { result } = open()
  expect(result.current).toEqual({ data: undefined, failure: undefined })
  await pass()
  expect(result.current).toEqual({ data: 4, failure: undefined })
})
