// @vitest-environment jsdom -- uses localStorage
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { summaryOf } from '@/test/run-summary-fixture'
import { afterEach, describe, expect, it } from 'vitest'

import type { RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import {
  readStoredSidebarOrigin,
  SIDEBAR_ORIGIN_STORAGE_KEY,
  sidebarBuckets,
  sidebarHidesRun,
  writeStoredSidebarOrigin,
} from './sidebar-origin'
import type { QuickListBucket } from './task-groups'

function run(over: Partial<RunRecord> = {}): RunSummary {
  return summaryOf({
    id: 'r',
    title: 'Task',
    workflow: 'default',
    task: 'task',
    status: RUN_STATUS.done,
    createdAt: new Date(1_784_000_000_000).toISOString(),
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  })
}
const auto = (over: Partial<RunRecord> = {}): RunSummary => ({ ...run(over), automationId: 'auto-1', cockpitFilters: ['automations'] })
const worker = (over: Partial<RunRecord> = {}): RunSummary => ({ ...auto(over), delegation: { role: 'worker', parentRunId: 'parent' } as RunSummary['delegation'] })
const shape = (buckets: QuickListBucket[]) => buckets.map((bucket) => `${bucket.label}: ${bucket.rows.map((row) => row.run.id).join(', ')}`)

const fixture = () => [
  run({ id: 'manual', status: RUN_STATUS.running, pinned: true }),
  run({ id: 'manual-unpinned', status: RUN_STATUS.running }),
  run({ id: 'autonomous', autonomous: true, pinned: true }),
  run({ id: 'done-unpinned' }),
  run({ id: 'manual-asks', status: RUN_STATUS.waiting }),
  run({ id: 'pinned-asks', status: RUN_STATUS.review, pinned: true }),
  auto({ id: 'scheduled', pinned: true }),
  auto({ id: 'scheduled-unpinned' }),
  auto({ id: 'busy', status: RUN_STATUS.running, pinned: true }),
  auto({ id: 'busy-unpinned', status: RUN_STATUS.running }),
  auto({ id: 'asks', status: RUN_STATUS.waiting }),
  auto({ id: 'gone', archived: true, pinned: true }),
  run({ id: 'archived', archived: true, pinned: true }),
  worker({ id: 'worker', status: RUN_STATUS.waiting, pinned: true }),
]

const sorted = (buckets: QuickListBucket[]) => shape(buckets).map((line) => {
  const [label, ids] = line.split(': ')
  return `${label}: ${(ids ?? '').split(', ').sort().join(', ')}`
})

describe('sidebarBuckets', () => {
  it('shows every Needs you task (pinned or unpinned) and all Working tasks plus pinned history, without workers or a Pinned group', () => {
    const buckets = sidebarBuckets(fixture(), 'all')
    expect(sorted(buckets)).toEqual([
      'Needs you: asks, manual-asks, pinned-asks',
      'Working: busy, busy-unpinned, manual, manual-unpinned',
      'Finished: autonomous, scheduled',
    ])
    // A pinned task that needs attention appears once, under Needs you (never duplicated).
    const allIds = buckets.flatMap((bucket) => bucket.rows.map((row) => row.run.id))
    expect(allIds.filter((id) => id === 'pinned-asks')).toEqual(['pinned-asks'])
    expect(buckets.some((bucket) => (bucket.label as string) === 'Pinned')).toBe(false)
  })

  it('keeps failures after opening, but only unread successes unless pinned', () => {
    const finishedAt = run().createdAt
    const seenAt = finishedAt
    const failed = { status: RUN_STATUS.failed, finishedAt }
    const runs = [
      run({ ...failed, id: 'unread' }), auto({ ...failed, id: 'read', seenAt }),
      run({ ...failed, id: 'archived', archived: true }), worker({ ...failed, id: 'worker' }),
      run({ id: 'success', finishedAt }), run({ id: 'opened', finishedAt, seenAt }),
      run({ id: 'pinned', finishedAt, seenAt, pinned: true }),
    ]
    expect(sorted(sidebarBuckets(runs, 'all'))).toEqual(['Finished: pinned, read, success, unread'])
    expect(sorted(sidebarBuckets(runs, 'automations'))).toEqual(['Finished: read'])
  })

  it('never caps Needs you even with more than ten unpinned attention tasks', () => {
    const many = Array.from({ length: 14 }, (_, i) =>
      run({ id: `need-${i}`, status: RUN_STATUS.waiting, createdAt: new Date(1_784_000_000_000 + i * 1_000).toISOString() }),
    )
    const buckets = sidebarBuckets(many, 'all')
    expect(buckets).toHaveLength(1)
    expect(buckets[0]?.label).toBe('Needs you')
    expect(buckets[0]?.rows).toHaveLength(14)
  })

  it('filters Working and Finished by recorded origin, never by autonomy, and never Needs you', () => {
    expect(sorted(sidebarBuckets(fixture(), 'direct'))).toEqual([
      'Needs you: asks, manual-asks, pinned-asks',
      'Working: manual, manual-unpinned',
      'Finished: autonomous',
    ])
    expect(sorted(sidebarBuckets(fixture(), 'automations'))).toEqual([
      'Needs you: asks, manual-asks, pinned-asks',
      'Working: busy, busy-unpinned',
      'Finished: scheduled',
    ])
  })

  it('drops sections emptied by pin filtering or the origin filter', () => {
    expect(shape(sidebarBuckets([run({ id: 'manual', pinned: true }), auto({ id: 'asks', status: RUN_STATUS.waiting })], 'automations'))).toEqual(['Needs you: asks'])
    expect(sidebarBuckets([run({ id: 'manual', pinned: true })], 'automations')).toEqual([])
    expect(sidebarBuckets([run({ id: 'unpinned-done' })], 'all')).toEqual([])
  })

  it('keeps the queue numbers of the whole list for pinned queued tasks under a filter', () => {
    const queued = [
      auto({ id: 'first', status: RUN_STATUS.queued, pinned: true }),
      run({ id: 'second', status: RUN_STATUS.queued, pinned: true }),
    ]
    const position = (buckets: QuickListBucket[]) => buckets.flatMap((bucket) => bucket.rows).find((row) => row.run.id === 'second')?.queuePosition
    expect(position(sidebarBuckets(queued, 'direct'))).toBe(2)
    expect(position(sidebarBuckets(queued, 'direct'))).toBe(position(sidebarBuckets(queued, 'all')))
  })
})

describe('sidebarHidesRun', () => {
  it('is true only for an otherwise visible task of the other origin, under a filter', () => {
    const hidden = (origin: 'all' | 'direct' | 'automations') => fixture().map((r) => r.id).filter((id) => sidebarHidesRun(fixture(), origin, id))
    expect(hidden('all')).toEqual([])
    expect(hidden('direct')).toEqual(['scheduled', 'busy', 'busy-unpinned'])
    expect(hidden('automations')).toEqual(['manual', 'manual-unpinned', 'autonomous'])
    expect(sidebarHidesRun(fixture(), 'direct', 'unknown')).toBe(false)
    expect(sidebarHidesRun(fixture(), 'direct', 'busy-unpinned')).toBe(true)
  })
})

describe('the stored sidebar origin', () => {
  afterEach(() => localStorage.clear())

  it('reads All when nothing, or invalid filter syntax, is stored, and preserves valid plugin filter ids', () => {
    expect(readStoredSidebarOrigin()).toBe('all')
    localStorage.setItem(SIDEBAR_ORIGIN_STORAGE_KEY, 'Bad ID!')
    expect(readStoredSidebarOrigin()).toBe('all')
    localStorage.setItem(SIDEBAR_ORIGIN_STORAGE_KEY, 'nightly')
    expect(readStoredSidebarOrigin()).toBe('nightly')
  })

  it('stores a filter and clears it for All', () => {
    writeStoredSidebarOrigin('automations')
    expect(localStorage.getItem(SIDEBAR_ORIGIN_STORAGE_KEY)).toBe('automations')
    expect(readStoredSidebarOrigin()).toBe('automations')
    writeStoredSidebarOrigin('all')
    expect(localStorage.getItem(SIDEBAR_ORIGIN_STORAGE_KEY)).toBeNull()
  })
})
