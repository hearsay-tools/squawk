// @vitest-environment node
// real-clock: fixed timestamps, no assertions about wall-clock age.
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { projectSignal } from '@open-mercato/cezar-api-client/contract/project-signal'
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { describe, expect, it } from 'vitest'

import { projectRunToTaskModel, type TaskRowModel } from '@/lib/task-model'
import { summaryOf } from '@/test/run-summary-fixture'
import { failedStepName, hostIsOffline, resultPlace, unreadResults } from './hangar-model'

const AT = '2026-12-27T10:00:00.000Z'
const SEEN = '2026-12-27T11:00:00.000Z'
const card = { id: 'c', kind: 'manual', title: 'Look', blocking: false, authority: 'supervisor', phase: cardPhaseSchema.enum.open, createdAt: AT, updatedAt: AT }
const run = (id: string, extra: Record<string, unknown> = {}): RunSummary =>
  ({ ...summaryOf({ id, title: id, status: RUN_STATUS.done, createdAt: AT, finishedAt: AT, archived: false, steps: [] } as never), ...extra }) as RunSummary
const row = (id: string, extra: Record<string, unknown> = {}, host: Partial<TaskRowModel> = {}): TaskRowModel =>
  ({ ...projectRunToTaskModel({ run: run(id, extra) }), projectId: 'p', ...host })

describe('the case table "A result"', () => {
  it.each([
    ['failed with an open card', { status: RUN_STATUS.failed, openCards: [card] }, 'tower'],
    ['done with an open card, also after it was seen', { openCards: [card], seenAt: SEEN }, 'tower'],
    ['cancelled with an open card', { status: RUN_STATUS.cancelled, openCards: [card] }, 'tower'],
    ['failed, not seen', { status: RUN_STATUS.failed }, 'unread'],
    ['done, not seen', {}, 'unread'],
    ['failed, seen', { status: RUN_STATUS.failed, seenAt: SEEN }, 'read'],
    ['done, seen', { seenAt: SEEN }, 'read'],
    ['done, seen before it finished again', { seenAt: AT, finishedAt: SEEN }, 'unread'],
    ['cancelled, never seen', { status: RUN_STATUS.cancelled }, 'read'],
    ['archived', { archived: true }, 'archive'],
    ['archived with an open card', { archived: true, openCards: [card] }, 'archive'],
    ['waiting after a usage limit, with a time to continue', { status: RUN_STATUS.waiting, finishedAt: undefined, autoResumeAt: '2126-12-27T10:00:00.000Z' }, 'other'],
  ])('%s', (_name, extra, expected) => {
    expect(resultPlace(run('r', extra))).toBe(expected)
  })

  it('has as many unread results as the bar counts, without the finished workers of a task', () => {
    const runs = [run('a'), run('b', { status: RUN_STATUS.failed }), run('w', { delegation: { role: 'worker', parentRunId: 'a' } }), run('s', { seenAt: SEEN })]
    const { failedUnread, finishedUnread } = projectSignal(runs)
    expect(runs.filter(item => resultPlace(item) === 'unread').map(item => item.id)).toEqual(['a', 'b'])
    expect(failedUnread + finishedUnread).toBe(2)
  })
})

describe('the order of unread results', () => {
  it('has failed ones first, then the newest finish, and no lift for a pin', () => {
    const old = { finishedAt: '2026-12-01T10:00:00Z', pinned: true }
    const rows = [row('old', old), row('new'), row('broken', { ...old, status: RUN_STATUS.failed }), row('recent', { status: RUN_STATUS.failed }), row('seen', { seenAt: SEEN })]
    expect(unreadResults(rows).map(item => item.runId)).toEqual(['recent', 'broken', 'new', 'old'])
  })

  it('has every result of this host before those of other hosts', () => {
    const rows = [row('far', { status: RUN_STATUS.failed }, { hostId: 'lab' }), row('near')]
    expect(unreadResults(rows).map(item => item.runId)).toEqual(['near', 'far'])
  })

  it('tells apart the same task of two hosts and two finishes of one task', () => {
    const rows = [row('same'), row('same', {}, { hostId: 'lab' }), row('same', { finishedAt: SEEN })]
    expect(new Set(unreadResults(rows).map(item => item.key)).size).toBe(3)
  })
})

it.each([
  [{}, false],
  [{ hostId: 'lab', hostState: 'connected', hostStale: false }, false],
  [{ hostId: 'lab', hostState: 'connected', hostStale: true }, true],
  [{ hostId: 'lab', hostState: 'unreachable' }, true],
] as const)('knows when the owning host is offline (%#)', (host, offline) => {
  expect(hostIsOffline(host)).toBe(offline)
})

describe('failedStepName', () => {
  const step = (id: string, name: string, status: string, extra = {}) => ({ id, name, status, ...extra })
  it.each([
    ['one step', [step('a', 'Work', STEP_STATUS.failed)], undefined],
    ['several steps', [step('a', 'Work', STEP_STATUS.done), step('b', 'Verify', STEP_STATUS.failed)], 'Verify'],
    ['no name in an old run', [step('a', 'Work', STEP_STATUS.done), { id: 'b', status: STEP_STATUS.failed }], undefined],
    ['no failed step', [step('a', 'Work', STEP_STATUS.done), step('b', 'Verify', STEP_STATUS.done)], undefined],
    ['a continuation of a step', [step('a', 'Work', STEP_STATUS.done), step('b', 'Verify', STEP_STATUS.done), step('c', 'Continue', STEP_STATUS.failed, { synthetic: 'continuation', continuesStepId: 'b' })], 'Verify'],
  ])('%s', (_name, steps, expected) => {
    expect(failedStepName({ status: RUN_STATUS.failed, steps: steps as never })).toBe(expected)
  })
})
