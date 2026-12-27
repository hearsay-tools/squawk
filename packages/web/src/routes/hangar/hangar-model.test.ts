// @vitest-environment node
// real-clock: fixed timestamps, no assertions about wall-clock age.
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { describe, expect, it } from 'vitest'

import { summaryOf } from '@/test/run-summary-fixture'
import { placeFinishedTask, partitionFinishedTasks, resultIdentity } from './hangar-model'

const row = (id: string, extra: Record<string, unknown> = {}, openCardCount = 0) => ({
  runId: id,
  projectId: 'p',
  hostId: undefined,
  openCardCount,
  run: summaryOf({ id, status: RUN_STATUS.done, createdAt: '2026-12-27T10:00:00.000Z', finishedAt: '2026-12-27T10:00:00.000Z', archived: false, steps: [], ...extra } as never),
}) as never

describe('Hangar placement', () => {
  it.each([
    ['open card', { openCardCount: 1 }, 'tower'],
    ['failed unread', { status: RUN_STATUS.failed }, 'unread'],
    ['done unread', {}, 'unread'],
    ['read failed', { status: RUN_STATUS.failed, seenAt: '2026-12-28T10:00:00.000Z' }, 'read'],
    ['cancelled', { status: RUN_STATUS.cancelled }, 'read'],
    ['archived', { archived: true }, 'archive'],
  ])('%s has one placement', (_name, extra, expected) => {
    expect(placeFinishedTask(row('r', extra, _name === 'open card' ? 1 : 0))).toBe(expected)
  })

  it('partitions every row once', () => {
    const rows = [row('a'), row('b', { status: RUN_STATUS.failed }), row('c', { archived: true })]
    const groups = partitionFinishedTasks(rows)
    expect(Object.values(groups).flat()).toHaveLength(rows.length)
    expect(new Set(Object.values(groups).flat().map((item) => item.runId)).size).toBe(rows.length)
  })

  it('includes the host in a result draft identity', () => {
    expect(resultIdentity({ hostId: 'lab', projectId: 'p', runId: 'same' })).not.toBe(resultIdentity({ hostId: 'other', projectId: 'p', runId: 'same' }))
  })
})
