// @vitest-environment node

import { QueryObserver, type QueryClient } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { isRunListed } from './project-runs'
import { createQueryClient } from './query-client'
import { workspaceQueryKeys } from './query-keys'

const KEY = ['shop', 'runs', 'list']
const runs = (...ids: string[]) => ids.map((id) => ({ id })) as RunSummary[]
const settle = () => vi.advanceTimersByTimeAsync(0)
let client: QueryClient
let reads: { answer: (list: RunSummary[]) => void; fail: (error: Error) => void }[]
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  client = createQueryClient()
  reads = []
  stop = new QueryObserver(client, { queryKey: KEY, retry: false, queryFn: () => new Promise<RunSummary[]>((answer, fail) => { reads.push({ answer, fail }) }) }).subscribe(() => {})
})
afterEach(() => {
  stop()
  client.clear()
  vi.useRealTimers()
})

it.each([['the first read', false], ['a later read', true]])('takes no answer of %s that began before the start', async (_name, loaded) => {
  if (loaded) {
    reads[0]!.answer(runs('old'))
    await settle()
    void client.invalidateQueries({ queryKey: KEY })
    await settle()
  }
  const listed = vi.fn()
  const earlier = reads.at(-1)!
  void isRunListed(client, 'shop', 'new').then(listed)
  earlier.answer(runs('old'))
  await settle()
  expect(listed).not.toHaveBeenCalled()
  reads.at(-1)!.answer(runs('old', 'new'))
  await settle()
  expect(listed).toHaveBeenCalledExactlyOnceWith(true)
})

it('says no when a later read does not have the task, and waits for one when a read fails', async () => {
  reads[0]!.answer(runs('old'))
  await settle()
  const listed = vi.fn()
  void isRunListed(client, 'shop', 'new').then(listed)
  reads.at(-1)!.fail(new Error('offline'))
  await settle()
  expect(client.getQueryState(KEY)?.status).toBe('error')
  client.setQueryData(KEY, runs('a write of the page'))
  await client.fetchQuery({ queryKey: ['other', 'runs', 'list'], queryFn: () => runs('other') })
  await settle()
  expect(listed).not.toHaveBeenCalled()
  void client.invalidateQueries({ queryKey: KEY })
  reads.at(-1)!.answer(runs('old'))
  await settle()
  expect(listed).toHaveBeenCalledExactlyOnceWith(false)
})

it('takes the task from a live event, before and after the answer to the start', async () => {
  reads[0]!.answer(runs('old'))
  await settle()
  const listed = vi.fn()
  void isRunListed(client, 'shop', 'new').then(listed)
  client.setQueryData(KEY, runs('new', 'old'))
  await settle()
  expect(listed).toHaveBeenCalledExactlyOnceWith(true)
  await expect(isRunListed(client, 'shop', 'new')).resolves.toBe(true)
})

it('keeps the live events that came during a read of the list', async () => {
  reads[0]!.answer(runs('old'))
  await settle()
  void client.invalidateQueries({ queryKey: KEY })
  client.setQueryData(KEY, runs('live', 'old'))
  void isRunListed(client, 'shop', 'new')
  await settle()
  expect(client.getQueryData(KEY)).toEqual(runs('live', 'old'))
})

it('reads the list under the other name of the first project too', async () => {
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'boot', projects: [] })
  const other = new QueryObserver(client, { queryKey: ['default', 'runs', 'list'], queryFn: () => runs('new') }).subscribe(() => {})
  await settle()
  client.setQueryData(['default', 'runs', 'list'], runs('old'))
  await expect(isRunListed(client, 'boot', 'new')).resolves.toBe(true)
  other()
})
