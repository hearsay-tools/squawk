// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { toGlobalTasks } from '@/lib/global-tasks'
import { ACTIVITY_WAIT_KIND, NOW, RUN_STATUS, iso, project, run, worker } from './activity.testkit'
import { flightRows, projectFlights, workspaceFlights } from './flight-model'

const summary = (id: string, start: number, patch: Partial<RunSummary> = {}): RunSummary => ({
  ...toRunSummary(makeRunRecord({ id, startedAt: iso(start), status: RUN_STATUS.running })), ...patch,
})
const task = (runId: string, offset: number) => run({ runId, lastOutputAt: iso(offset), outputs: ['One', 'Two'] })
const timer = { kind: ACTIVITY_WAIT_KIND.timer, waitId: 'clock', at: iso(1000) }
const holding = { status: RUN_STATUS.waiting, waitingOn: timer }
const ids = (rows: ReturnType<typeof flightRows>) => rows.map(row => row.run.id)

describe('In flight order', () => {
  const runs = [summary('b', -800_000), summary('a', -900_000), summary('c', -8_000_000)]
  const list = (a: number, b: number) => projectFlights('p', runs, project({ tasks: [task('a', a), task('b', b), task('c', -720_000)] }))

  it('moves a task only at one minute, then returns it to start order on output', () => {
    const before = list(-20_000, -59_000)
    expect(ids(flightRows(before, NOW))).toEqual(['c', 'a', 'b'])
    expect(ids(flightRows(before, NOW + 1000))).toEqual(['c', 'b', 'a'])
    expect(ids(flightRows(list(-20_000, 0), NOW))).toEqual(['c', 'a', 'b'])
    expect(ids(flightRows(list(-10_000, 0), NOW))).toEqual(['c', 'a', 'b'])
  })

  it('puts the quietest first; uses now below one minute and bold from ten', () => {
    const rows = flightRows(list(-7_200_000, -20_000), NOW)
    expect(rows.map(({ age, bold }) => [age, bold])).toEqual([['2h', true], ['12m', true], ['now', false]])
    expect(rows[0]?.line).toBe('One')
    expect(flightRows(list(-600_000, -599_999), NOW).map(row => row.bold)).toEqual([true, true, false])
  })

  it('distinguishes starting, reasoning alone and a missing live read; ties use stable keys', () => {
    const tied = [summary('b', -1), summary('a', -1)]
    const first = projectFlights('p', tied, project({ tasks: [run({ runId: 'b' }), run({ runId: 'a', lastOutputAt: iso(-90_000) })] }))
    expect(flightRows(first, NOW)).toMatchObject([{ age: '1m', line: '' }, { age: 'now', line: 'Starting' }])
    const offline = flightRows(projectFlights('p', [...tied, summary('c', -3)], undefined), NOW)
    expect(ids(offline)).toEqual(['c', 'a', 'b'])
    expect(offline.every(row => !row.age && !row.line && !row.live)).toBe(true)
  })

  it('keeps worker counts and timer labels with or without live details', () => {
    const runs = [summary('w', -2, { status: RUN_STATUS.waiting, waitingOn: { kind: ACTIVITY_WAIT_KIND.workers, count: 2 } }), summary('t', -1, holding)]
    const data = project({ tasks: runs.map(item => run({ runId: item.id, status: item.status })) })
    const online = flightRows(projectFlights('p', runs, data), NOW)
    const offline = flightRows(projectFlights('p', runs, undefined), NOW)
    expect(online.map(row => row.line)).toEqual(['Waiting for 2 workers', expect.stringContaining('Timer · ')])
    expect(offline.map(row => row.state)).toEqual(online.map(row => row.line))
  })

  it('sorts holds by wait start, finish, queue creation and last output, unknown last', () => {
    const parent = summary('parent', -500, { status: RUN_STATUS.done, finishedAt: iso(-80) })
    const child = summary('worker', -600, { delegation: { role: 'worker', parentRunId: parent.id } })
    const queue = summary('q', -200, { status: RUN_STATUS.queued, createdAt: iso(-70) })
    const holds = [summary('old', -700, holding), summary('timer', -500, holding), summary('limit', -400, { status: RUN_STATUS.waiting, autoResumeAt: iso(1) }), queue, parent, child]
    const live = project({ tasks: [
      run({ runId: 'timer', status: RUN_STATUS.waiting, lastOutputAt: iso(-1), wait: { kind: timer.kind, since: iso(-90), deadline: timer.at, detail: { wakeAt: timer.at } } }),
      run({ runId: 'limit', status: RUN_STATUS.waiting, lastOutputAt: iso(-60) }),
      run({ runId: 'old', status: RUN_STATUS.waiting }), run({ runId: 'parent', status: RUN_STATUS.done }), run({ runId: 'q', status: RUN_STATUS.queued }),
    ] })
    const rows = flightRows(projectFlights('p', holds, live), NOW)
    expect(ids(rows)).toEqual(['timer', 'parent', 'q', 'limit', 'old'])
    expect(rows.every(row => row.group === 'Holding')).toBe(true)
    expect(rows[1]?.line).toBe('Waiting for workers')
    expect(rows[2]).toMatchObject({ line: 'Queued · #1', age: '' })
    expect(rows[4]).toMatchObject({ line: expect.stringContaining('Timer'), age: '' })
    expect(ids(flightRows(projectFlights('p', holds, undefined), NOW))).toEqual(['old', 'parent', 'timer', 'limit', 'q'])
  })

  it('counts earlier queued workers in the same project in both scopes before filtering', () => {
    const queued = { status: RUN_STATUS.queued, createdAt: iso(-300) }
    const root = summary('root', -500)
    const child = summary('child', -300, { ...queued, delegation: { role: 'worker', parentRunId: root.id } })
    const next = summary('next', -100, { ...queued, createdAt: iso(-100) })
    const data = project({ projectId: 'p', tasks: [run({ runId: 'root', workers: [worker({ runId: child.id, ...queued })] }), run({ runId: next.id, status: next.status })] })
    const index = toGlobalTasks([{ ...child, id: 'foreign', projectId: 'other' }, ...[root, next].map(row => ({ ...row, projectId: 'p' }))], [])
    for (const flights of [projectFlights('p', [root, child, next], data), workspaceFlights(index, [data])]) {
      expect(flightRows(flights.filter(row => row.run.id === 'next'), NOW)[0]?.line).toBe('Queued · #2')
    }
  })

  it('isolates queue positions and compares output ages across hosts with different clocks', () => {
    const queued = { status: RUN_STATUS.queued, createdAt: iso(-100) }
    const local = toGlobalTasks([summary('root', -500), summary('next', -100, queued)].map(row => ({ ...row, projectId: 'p' })), [])
    const lab = local.map(row => ({ ...row, hostId: 'lab' }))
    const next = run({ runId: 'next', status: RUN_STATUS.queued })
    const here = project({ projectId: 'p', tasks: [task('root', -60_000), next] })
    const offset = 3_600_000
    const there = project({ projectId: 'p', tasks: [next, {
      ...task('root', offset - 120_000), workers: [worker({ ...queued, createdAt: iso(-200) })],
    }] })
    const remote = new Map([['lab', { projects: [there], offset }]])
    const rows = flightRows(workspaceFlights([...local, ...lab], [here], { remote }), NOW)
    expect(rows.map(row => [row.key, row.age || row.line])).toEqual([
      ['lab/p/root', '2m'], ['p/root', '1m'], ['lab/p/next', 'Queued · #2'], ['p/next', 'Queued · #1'],
    ])
  })

  it('never promotes stale activity, missing summaries or decisions; only a real open worker counts in the index', () => {
    const completed = summary('root', -100, { status: RUN_STATUS.done })
    const index = toGlobalTasks([completed, summary('ask', -100, { status: RUN_STATUS.waiting }), summary('live', -100)]
      .map(row => ({ ...row, projectId: 'p' })), [])
    const live = (active: boolean) => project({ projectId: 'p', tasks: [run({ runId: 'new' }), run({ runId: 'ask' }), run({
      runId: 'root', status: active ? RUN_STATUS.done : RUN_STATUS.running, workers: [worker({ status: active ? RUN_STATUS.running : RUN_STATUS.done })],
    })] })
    expect(ids(flightRows(workspaceFlights(index, [live(false)]), NOW))).toEqual(['live'])
    expect(ids(flightRows(workspaceFlights(index, [live(true)]), NOW))).toEqual(['live', 'root'])
    const cached = workspaceFlights(index, [live(true)], { membershipOnly: true })
    expect(ids(flightRows(cached, NOW))).toEqual(['live', 'root'])
    expect(cached.every(row => !row.live)).toBe(true)
    expect(projectFlights('p', [completed], live(true))).toEqual([])
  })

  it('takes the open workers of the index before Activity, and Activity where the index does not know', () => {
    const rows = [summary('root', -100, { status: RUN_STATUS.done })].map(row => ({ ...row, projectId: 'p' }))
    const local = toGlobalTasks(rows, [])
    const remote = local.map(row => ({ ...row, hostId: 'lab' }))
    const activity = [project({ projectId: 'p', tasks: [run({ runId: 'root', status: RUN_STATUS.done, workers: [worker()] })] })]
    const count = (tasks: typeof local, answer: typeof activity, openWorkers?: Record<string, Record<string, string[]>>) =>
      workspaceFlights(tasks, answer, openWorkers ? { openWorkers } : {}).length
    expect(count(local, [], { p: { root: ['w'] } })).toBe(1)
    expect(count(local, activity, { p: {} })).toBe(0)
    expect(count(local, activity, {})).toBe(1)
    expect(count(local, activity)).toBe(1)
    expect(count(remote, activity, { p: { root: ['w'] } })).toBe(0)
    const stale = workspaceFlights(local, activity, { membershipOnly: true, openWorkers: { p: { root: ['w'] } } })
    expect(stale.map(row => row.live)).toEqual([undefined])
  })
})
