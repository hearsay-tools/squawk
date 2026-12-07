import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
// @vitest-environment node

import { summaryOf } from '@/test/run-summary-fixture'
import { describe, expect, it } from 'vitest'

import type { RunIndexEntry, RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { groupRuns, sortRuns } from '@/lib/task-groups'
import { groupIndexedTasks } from '@/lib/task-origin'

/** A fixed instant, `minute` minutes after the fixtures' first. Only the order matters. */
const at = (minute: number) => new Date(Date.UTC(2026, 6, 14, 10, minute)).toISOString()

function run(id: string, createdMinute: number, over: Partial<RunRecord> = {}): RunSummary {
  return summaryOf({
    id,
    title: id,
    workflow: 'default',
    task: id,
    status: RUN_STATUS.done,
    createdAt: at(createdMinute),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  })
}

/** Finished at minute 30 and not opened since. */
const unread = (id: string, createdMinute: number, over: Partial<RunRecord> = {}) =>
  run(id, createdMinute, { finishedAt: at(30), ...over })
/** Finished at minute 30 and opened after that. */
const read = (id: string, createdMinute: number, over: Partial<RunRecord> = {}) =>
  run(id, createdMinute, { finishedAt: at(30), seenAt: at(31), ...over })

const ids = (runs: readonly RunSummary[]) => runs.map((r) => r.id)

describe('unread tasks sort first inside Finished', () => {
  it('puts unread outcomes above read ones, newest first in each block', () => {
    const runs = [
      read('read-newest', 9),
      unread('unread-old', 1),
      read('read-old', 2),
      unread('unread-failed', 5, { status: RUN_STATUS.failed }),
      run('cancelled', 8, { status: RUN_STATUS.cancelled, finishedAt: at(30) }),
    ]
    // Unread done and unread failed share one block by recency; the read ones keep done → failed → cancelled.
    expect(ids(sortRuns(runs, 'active'))).toEqual(['unread-failed', 'unread-old', 'read-newest', 'read-old', 'cancelled'])
  })

  it('keeps a pin first and all active work above an unread outcome', () => {
    const runs = [
      unread('unread', 1),
      read('pinned-read', 2, { pinned: true }),
      run('queued', 3, { status: RUN_STATUS.queued }),
      run('running', 4, { status: RUN_STATUS.running }),
    ]
    expect(ids(sortRuns(runs, 'active'))).toEqual(['pinned-read', 'running', 'queued', 'unread'])
    const finished = groupRuns(runs, 'active').find((bucket) => bucket.label === 'Finished')
    expect(finished?.rows.map((row) => row.run.id)).toEqual(['pinned-read', 'unread'])
  })

  it('leaves the archived view in plain recency order', () => {
    const runs = [
      unread('older', 1, { archived: true }),
      read('newer', 2, { archived: true }),
    ]
    expect(ids(sortRuns(runs, 'archived'))).toEqual(['newer', 'older'])
  })

  it.each([
    ['an index that arrives newest first', (runs: RunSummary[]) => [...runs].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))],
    ['an index in any other order', (runs: RunSummary[]) => [...runs].reverse()],
  ])('orders All tasks the same way from %s', (_name, arrange) => {
    const runs = [
      read('read-newest', 9),
      unread('unread-old', 1),
      unread('unread-failed', 5, { status: RUN_STATUS.failed }),
      read('read-old', 2),
    ]
    const tasks = arrange(runs).map((summary) => ({ run: { ...summary, projectId: 'p1' } as RunIndexEntry }))
    const groups = groupIndexedTasks(tasks, 'active', tasks.map((task) => task.run))
    expect(groups.map((group) => group.rows.map((row) => row.run.run.id))).toEqual([ids(sortRuns(runs, 'active'))])
  })
})
