// @vitest-environment node
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { otherWaitingTasks, stableStationData, stationData } from '@/lib/station-data'
import { summaryOf } from '@/test/run-summary-fixture'

const NOW = Date.UTC(2026, 11, 25, 12)
const AT = new Date(NOW).toISOString()

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }) })
afterEach(() => { vi.useRealTimers() })
const run = (id: string, over: Partial<RunRecord> = {}): RunSummary => summaryOf({
  id, title: id, task: id, workflow: 'quick-task', status: RUN_STATUS.running, createdAt: AT, tokensUsed: 0, archived: false, steps: [], ...over,
} as RunRecord)

const RUNS = [run('works'), run('asks', { status: RUN_STATUS.waiting }), run('asks-too', { status: RUN_STATUS.waiting }), run('failed', { status: RUN_STATUS.failed, finishedAt: AT })]

describe('stationData', () => {
  it('has the counts, the decisions and the tasks that wait', () => {
    const data = stationData(RUNS)
    expect(data.counts).toMatchObject({ needsYou: 2, inMotion: 1, failedUnread: 1, finishedUnread: 0 })
    expect(data.decisions.map((decision) => decision.title)).toEqual(['asks', 'asks-too'])
    expect(data.waitingTaskIds).toEqual(['asks', 'asks-too'])
  })

  it('counts the other tasks that wait', () => {
    const data = stationData(RUNS)
    expect(['asks', 'works', null].map((open) => otherWaitingTasks(data, open))).toEqual([1, 2, 2])
    expect(otherWaitingTasks(undefined, 'asks')).toBe(0)
  })
})

it('keeps the object while an unrelated event changes nothing in it', () => {
  const select = stableStationData()
  const first = select(RUNS)
  expect(select([...RUNS.map((entry) => ({ ...entry, tokensUsed: 9 }))])).toBe(first)
  expect(select(RUNS.slice(1))).not.toBe(first)
})
