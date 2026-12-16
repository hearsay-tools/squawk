import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { summaryOf } from '@/test/run-summary-fixture'
import { afterEach, describe, expect, it } from 'vitest'

import type { RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import {
  readStoredSidebarOrigin,
  SIDEBAR_ORIGIN_STORAGE_KEY,
  sidebarBuckets,
  sidebarSectionPath,
  sidebarHidesRun,
  sidebarSweepRuns,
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
  run({ id: 'manual', status: RUN_STATUS.running }),
  run({ id: 'autonomous', autonomous: true }),
  run({ id: 'manual-asks', status: RUN_STATUS.waiting }),
  auto({ id: 'scheduled' }),
  auto({ id: 'busy', status: RUN_STATUS.running }),
  auto({ id: 'asks', status: RUN_STATUS.waiting }),
  auto({ id: 'gone', archived: true }),
  run({ id: 'archived', archived: true }),
  worker({ id: 'worker', status: RUN_STATUS.waiting }),
]

const sorted = (buckets: QuickListBucket[]) => shape(buckets).map((line) => {
  const [label, ids] = line.split(': ')
  return `${label}: ${(ids ?? '').split(', ').sort().join(', ')}`
})

describe('sidebarBuckets', () => {
  it('lists every unarchived task of every origin in the sidebar section order, without workers', () => {
    expect(sorted(sidebarBuckets(fixture(), 'all'))).toEqual([
      'Needs you: asks, manual-asks',
      'Working: busy, manual',
      'Finished: autonomous, scheduled',
    ])
  })

  it('filters Working and Finished by recorded origin, never by autonomy, and never Needs you', () => {
    expect(sorted(sidebarBuckets(fixture(), 'direct'))).toEqual([
      'Needs you: asks, manual-asks',
      'Working: manual',
      'Finished: autonomous',
    ])
    expect(sorted(sidebarBuckets(fixture(), 'automations'))).toEqual([
      'Needs you: asks, manual-asks',
      'Working: busy',
      'Finished: scheduled',
    ])
  })

  it('drops a section the filter empties', () => {
    expect(shape(sidebarBuckets([run({ id: 'manual' }), auto({ id: 'asks', status: RUN_STATUS.waiting })], 'automations'))).toEqual(['Needs you: asks'])
    expect(sidebarBuckets([run({ id: 'manual' })], 'automations')).toEqual([])
  })

  it('keeps the queue numbers of the whole list under a filter', () => {
    const queued = [auto({ id: 'first', status: RUN_STATUS.queued }), run({ id: 'second', status: RUN_STATUS.queued })]
    const position = (buckets: QuickListBucket[]) => buckets.flatMap((bucket) => bucket.rows).find((row) => row.run.id === 'second')?.queuePosition
    expect(position(sidebarBuckets(queued, 'direct'))).toBe(position(sidebarBuckets(queued, 'all')))
  })
})

describe('sidebarSweepRuns', () => {
  it('takes the unarchived runs of the origin the list shows', () => {
    const ids = (origin: 'all' | 'direct' | 'automations') => sidebarSweepRuns(fixture(), origin).map((r) => r.id)
    expect(ids('all')).toEqual(['manual', 'autonomous', 'manual-asks', 'scheduled', 'busy', 'asks', 'worker'])
    expect(ids('direct')).toEqual(['manual', 'autonomous', 'manual-asks'])
    expect(ids('automations')).toEqual(['scheduled', 'busy', 'asks', 'worker'])
  })
})

describe('sidebarHidesRun', () => {
  it('is true only for an unarchived task of the other origin, under a filter', () => {
    const hidden = (origin: 'all' | 'direct' | 'automations') => fixture().map((r) => r.id).filter((id) => sidebarHidesRun(fixture(), origin, id))
    expect(hidden('all')).toEqual([])
    expect(hidden('direct')).toEqual(['scheduled', 'busy', 'asks', 'worker'])
    expect(hidden('automations')).toEqual(['manual', 'autonomous', 'manual-asks'])
    expect(sidebarHidesRun(fixture(), 'direct', 'unknown')).toBe(false)
  })
})

describe('sidebarSectionPath', () => {
  it('opens Working and Finished on the filter, and Needs you on every origin', () => {
    expect(sidebarSectionPath('Finished', 'all')).toBe('/?section=finished')
    expect(sidebarSectionPath('Finished', 'direct')).toBe('/?origin=direct&section=finished')
    expect(sidebarSectionPath('Working', 'automations')).toBe('/?origin=automations&section=working')
    expect(sidebarSectionPath('Needs you', 'direct')).toBe('/?section=needs-you')
    expect(sidebarSectionPath('Needs you', 'automations')).toBe('/?section=needs-you')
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
