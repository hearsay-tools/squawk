// @vitest-environment node
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { indexOwnership, indexOwnsWorker, mergeStationData, otherWaitingTasks, stableStationData, stationData, withOpenSignal, workerParentsByProject } from '@/lib/station-data'
import { makeProject } from '@/test/multi-host.testkit'
import { switchNav, waits } from '@/test/project-switch.testkit'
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

describe('the open workers of the workspace index', () => {
  const row = (projectId: string, id: string, over: Partial<RunRecord> = {}) => ({ ...run(id, over), projectId })
  const finished = { status: RUN_STATUS.done, finishedAt: AT, seenAt: AT }
  const index = {
    runs: [row('a', 'parent', finished), row('b', 'parent', finished), row('a', 'live'), row('a', 'constructor', finished)],
    referenceStatuses: {}, perProjectLimit: 200, truncated: [], generation: 'g', eventSeq: 0,
    openWorkers: { a: { parent: ['w'], live: ['w2'] }, b: {} },
  } satisfies RunsIndexResponse

  it('puts a finished task with an open worker in flight, and leaves the signal as it was', () => {
    const data = stationData(index.runs, indexOwnership(index))
    expect([data.counts.inMotion, data.signal.inMotion, data.workerParents]).toEqual([2, 1, 1])
    expect(workerParentsByProject(index)).toEqual(new Map([['a', 1]]))
  })

  it('has no count of them from an older server', () => {
    const { openWorkers: _, ...older } = index
    const data = stationData(older.runs, indexOwnership(older))
    expect([data.counts.inMotion, data.workerParents]).toEqual([1, undefined])
    expect(workerParentsByProject(older).size).toBe(0)
  })

  it('does not know them for a project without a key, and needs none for tasks that work anyway', () => {
    const gap = { ...index, openWorkers: { b: {} } }
    expect(workerParentsByProject(gap)).toEqual(new Map([['a', null]]))
    const [live] = index.runs.filter((entry) => entry.id === 'live')
    expect(workerParentsByProject({ ...gap, runs: [live!] }).size).toBe(0)
  })

  it('tells confirmed none from unknown', () => {
    const at = (projectId: string, id = 'parent') => indexOwnsWorker(index.openWorkers, { projectId, id })
    expect([at('a'), at('b'), at('c'), at('constructor'), at('a', 'constructor')]).toEqual([true, false, undefined, undefined, false])
  })

  it('counts the worker of a list from its own rows', () => {
    const list = [run('parent', finished), run('w', { status: RUN_STATUS.review, delegation: { role: 'worker', parentRunId: 'parent' } as RunRecord['delegation'] })]
    const data = stationData(list)
    expect([data.counts.inMotion, data.workerParents]).toEqual([1, 1])
  })
})

describe('mergeStationData', () => {
  const EARLIER = new Date(NOW - 60_000).toISOString()
  const failed = (id: string, finishedAt: string) => run(id, { status: RUN_STATUS.failed, finishedAt })
  const done = (id: string, over: Partial<RunRecord> = {}) => run(id, { status: RUN_STATUS.done, finishedAt: AT, ...over })

  it('takes In flight and the unread results from the list, and the decisions from the index', () => {
    const index = stationData([...RUNS, done('done')])
    const list = stationData([run('works'), run('works-too'), failed('failed', AT), failed('failed-first', EARLIER)])
    const unread = { failedUnread: 2, finishedUnread: 0, failedUnreadSince: EARLIER }
    expect(mergeStationData(index, list)).toEqual({
      ...index, counts: { ...index.counts, ...unread, inMotion: 2 }, signal: { ...index.signal, ...unread },
    })
  })

  it('has no unread result and no failure time once the list has every result read', () => {
    const merged = mergeStationData(stationData([failed('failed', AT), done('done')]), stationData([done('done', { seenAt: AT })]))
    for (const signal of [merged?.counts, merged?.signal]) {
      expect(signal).toStrictEqual({ needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0 })
    }
  })

  describe('the switch row of the open project', () => {
    const parent = done('parent', { seenAt: AT })
    const worker = run('w', { status: RUN_STATUS.review, delegation: { role: 'worker', parentRunId: 'parent' } as RunRecord['delegation'] })
    const list = stationData([parent, worker])
    const staleList = stationData([parent])
    const from = (owns: boolean | undefined, rows = [parent]) => stationData(rows, () => owns)
    const row = (index: ReturnType<typeof stationData>, project: ReturnType<typeof stationData> | undefined) => {
      const nav = withOpenSignal(switchNav({ projects: [makeProject('a')], signals: {} }), 'a', mergeStationData(index, project))
      return (nav.signals?.get('a')?.inMotion ?? 0) + (nav.workerParents?.get('a') ?? 0)
    }

    it('takes the worker from the list when the index does not know it', () => {
      expect(row(from(undefined), list)).toBe(1)
      expect(mergeStationData(from(undefined), list)?.counts.inMotion).toBe(1)
    })

    it('takes the index when it knows, also when it says none, over an older list', () => {
      expect(row(from(false), list)).toBe(0)
      expect(row(from(true), staleList)).toBe(1)
      // The bar agrees with the page of the project, which draws the list.
      expect(mergeStationData(from(true), staleList)?.counts.inMotion).toBe(0)
    })

    it('counts a task once when the index still has it running', () => {
      const other = done('other', { seenAt: AT })
      expect(row(from(undefined, [run('parent'), other]), stationData([parent, worker, other]))).toBe(1)
    })

    it('stays unknown without a list', () => {
      const nav = { ...switchNav({ projects: [makeProject('a')], signals: {} }), workerParents: new Map([['a', null]]) }
      expect(withOpenSignal(nav, 'a', from(undefined)).workerParents?.get('a')).toBeNull()
    })
  })

  it('has the one source that answered', () => {
    const data = stationData(RUNS)
    expect([mergeStationData(data, undefined), mergeStationData(undefined, data)]).toEqual([data, data])
  })
})

describe('withOpenSignal', () => {
  const projects = [makeProject('a'), makeProject('b')]
  const data = stationData(RUNS)

  it('gives the row of the open project what Tower counts, and leaves the other rows', () => {
    const nav = withOpenSignal({ ...switchNav({ projects, signals: { a: waits(1), b: waits(2) } }), unread: ['a'] }, 'a', data)
    expect([nav.signals?.get('a'), nav.signals?.get('b'), nav.unread]).toEqual([data.signal, waits(2), []])
  })

  it('knows only that row while the index has not answered', () => {
    const nav = withOpenSignal(switchNav({ projects, signals: null }), 'a', data)
    expect([[...nav.signals!.keys()], nav.unread]).toEqual([['a'], ['b']])
  })

  it.each([{ project: null, counts: data }, { project: 'a', counts: undefined }])('changes nothing without a project or its tasks', ({ project, counts }) => {
    const nav = switchNav({ projects, signals: null })
    expect(withOpenSignal(nav, project, counts)).toBe(nav)
  })
})

it('keeps the object while an unrelated event changes nothing in it', () => {
  const select = stableStationData()
  const first = select(RUNS)
  expect(select([...RUNS.map((entry) => ({ ...entry, tokensUsed: 9 }))])).toBe(first)
  expect(select(RUNS.slice(1))).not.toBe(first)
})
