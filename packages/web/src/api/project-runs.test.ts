// @vitest-environment node

import { QueryObserver, type QueryClient } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { nextProjectRuns } from './project-runs'
import { createQueryClient } from './query-client'

const KEY = ['shop', 'runs', 'list']
const runs = (...ids: string[]) => ids.map((id) => ({ id })) as RunSummary[]
const settle = () => vi.advanceTimersByTimeAsync(0)
let client: QueryClient
let answers: ((list: RunSummary[]) => void)[]
let stop: () => void

beforeEach(() => {
  vi.useFakeTimers()
  client = createQueryClient()
  answers = []
  stop = new QueryObserver(client, { queryKey: KEY, queryFn: () => new Promise<RunSummary[]>((resolve) => { answers.push(resolve) }) }).subscribe(() => {})
})
afterEach(() => {
  stop()
  client.clear()
  vi.useRealTimers()
})

it.each([['the first read', false], ['a later read', true]])('takes no answer of %s that began before', async (_name, loaded) => {
  if (loaded) {
    answers[0]!(runs('old'))
    await settle()
    void client.invalidateQueries({ queryKey: KEY })
    await settle()
  }
  const landed = vi.fn()
  void nextProjectRuns(client, 'shop').then(landed)
  answers.at(-1)!(runs('older'))
  await settle()
  expect(landed).not.toHaveBeenCalled()
  answers.at(-1)!(runs('new'))
  await settle()
  expect(landed).toHaveBeenCalledExactlyOnceWith(runs('new'))
})

it('takes no write of the page into the cache, and no list of another project', async () => {
  answers[0]!(runs('old'))
  await settle()
  const landed = vi.fn()
  void nextProjectRuns(client, 'shop').then(landed)
  await settle()
  client.setQueryData(KEY, runs('guess'))
  await client.fetchQuery({ queryKey: ['other', 'runs', 'list'], queryFn: () => runs('other') })
  await settle()
  expect(landed).not.toHaveBeenCalled()
  answers.at(-1)!(runs('new'))
  await settle()
  expect(landed).toHaveBeenCalledExactlyOnceWith(runs('new'))
})
