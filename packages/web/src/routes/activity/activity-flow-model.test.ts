import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { describe, expect, it } from 'vitest'

import { buildFlow, type FlowBranch } from './activity-flow-model'
import { ACTIVITY_WAIT_KIND, iso, project, rate, request, run, RUN_STATUS, worker } from './activity.testkit'

const waitsFor = (runId: string, ...peerRunIds: string[]): ActivityRun =>
  run({ runId, status: RUN_STATUS.waiting, rung: 'waiting-on-workers', wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(-60_000), deadline: iso(600_000), detail: { peerRunIds } } })
const ciWait = (runId: string): ActivityRun =>
  run({ runId, status: RUN_STATUS.waiting, rung: 'waiting-for-ci', wait: { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-60_000), deadline: iso(600_000), detail: { number: 7, target: 'checks' } } })
const asks = (runId: string): ActivityRun =>
  run({ runId, status: RUN_STATUS.waiting, rung: 'needs-you', wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'question', question: 'Which one?' } } })
const coordinator = (runId: string, ...workerIds: string[]): ActivityRun =>
  run({ runId, status: RUN_STATUS.waiting, rung: 'waiting-on-workers', workers: workerIds.map((id) => worker({ runId: id })) })

const flowOf = (...tasks: ActivityRun[]) => buildFlow([project({ tasks })])
/** A branch as nested ids: `a(b(c),>d)`, where `>` marks a link to another card. */
const shape = (branch: FlowBranch): string => {
  const inner = [...branch.branches.map(shape), ...branch.links.map((link) => `>${link.runId}`)]
  return inner.length > 0 ? `${branch.task.runId}(${inner.join(',')})` : branch.task.runId
}
const cardsOf = (flow: ReturnType<typeof buildFlow>) =>
  flow.cards.map((card) => `${card.waiters.map((waiter) => `${waiter.link ? '>' : ''}${waiter.task.runId}`).join('+')}${card.waiters.length > 0 ? ' => ' : ''}${shape(card.head)}`)

describe('buildFlow', () => {
  it('draws a chain as one card: each task sits under its one waiter', () => {
    const flow = flowOf(waitsFor('epic', 'coord'), coordinator('coord', 'w1'))
    expect(cardsOf(flow)).toEqual(['epic(coord)'])
    expect(flow.outside).toEqual([])
  })

  it('forks one task that waits for two tasks', () => {
    const flow = flowOf(waitsFor('epic', 'a', 'b'), run({ runId: 'a' }), coordinator('b', 'w1'))
    expect(cardsOf(flow)).toEqual(['epic(a,b)'])
  })

  it('joins two tasks that wait for one task as stops of its card', () => {
    const flow = flowOf(waitsFor('docs', 'wave'), waitsFor('notes', 'wave'), coordinator('wave', 'w1'))
    expect(cardsOf(flow)).toEqual(['docs+notes => wave'])
    expect(flow.home.get('docs')).toBe(0)
  })

  it('draws a task with waiters in two cards once, and links it from the other card', () => {
    const flow = flowOf(
      waitsFor('epic', 'coord'),
      { ...coordinator('coord', 'w1'), wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(0), deadline: iso(1), detail: { peerRunIds: ['wave'] } } },
      waitsFor('docs', 'wave'),
      coordinator('wave', 'w2'),
    )
    expect(cardsOf(flow)).toEqual(['epic(coord(>wave))', 'docs+>coord => wave'])
    expect(flow.home.get('wave')).toBe(1)
    expect(flow.home.get('coord')).toBe(0)
  })

  it('draws a working cycle as one card, and the task that closes it links back to the first', () => {
    const a = { ...coordinator('a', 'w1'), wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(0), deadline: iso(1), detail: { peerRunIds: ['b'] } } } satisfies ActivityRun
    const b = { ...coordinator('b', 'w2'), wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(0), deadline: iso(1), detail: { peerRunIds: ['a'] } } } satisfies ActivityRun
    const flow = flowOf(a, b)
    expect(cardsOf(flow)).toEqual(['a(b(>a))'])
  })

  it('puts a task that waits on CI under Waiting outside, with the tasks behind it', () => {
    const flow = flowOf(ciWait('pr'), waitsFor('next', 'pr'), waitsFor('last', 'next'))
    expect(flow.cards).toEqual([])
    expect(flow.outside.map((row) => row.runId)).toEqual(['pr'])
    expect(flow.behind.get('pr')?.map((entry) => entry.task.runId)).toEqual(['next', 'last'])
  })

  it('lists the tasks behind a question, and marks one that also has agents at work', () => {
    const busy = { ...coordinator('busy', 'w1'), wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(0), deadline: iso(1), detail: { peerRunIds: ['ask'] } } } satisfies ActivityRun
    const flow = flowOf(asks('ask'), waitsFor('idle', 'ask'), busy)
    expect(flow.attention.map((item) => item.runId)).toEqual(['ask'])
    expect(flow.behind.get('ask')).toEqual([{ task: expect.objectContaining({ runId: 'idle' }), placed: false }, { task: expect.objectContaining({ runId: 'busy' }), placed: 'work' }])
    expect(cardsOf(flow)).toEqual(['busy'])
    expect(flow.outside).toEqual([])
  })

  it('shows one row for a cycle of tasks that only wait', () => {
    const flow = flowOf(waitsFor('a', 'b'), waitsFor('b', 'a'))
    expect(flow.outside.map((row) => row.runId)).toEqual(['a'])
    expect(flow.behind.get('a')?.map((entry) => entry.task.runId)).toEqual(['b'])
  })

  it('shows a task that waits for a waiting cycle once, behind the cycle row', () => {
    const flow = flowOf(waitsFor('upstream', 'a'), waitsFor('a', 'b'), waitsFor('b', 'a'))
    expect(flow.outside.map((row) => row.runId)).toEqual(['a'])
    expect([...flow.behind.keys()]).toEqual(['a'])
    expect(flow.behind.get('a')?.map((entry) => entry.task.runId)).toEqual(['upstream', 'b'])
  })

  it('keeps a task whose awaited task left the view as its own outside row', () => {
    const flow = flowOf(waitsFor('alone', 'gone'))
    expect(flow.outside.map((row) => row.runId)).toEqual(['alone'])
    expect(flow.behind.size).toBe(0)
  })

  it('counts the agents that run now and sums their tool calls', () => {
    const flow = flowOf(
      run({ runId: 'solo', rate: rate(1, 2) }),
      { ...coordinator('coord'), workers: [worker({ rate: rate(3) }), worker({ status: RUN_STATUS.waiting, rung: 'waiting-on-workers' }), worker({ status: RUN_STATUS.done, rung: 'done' })] },
    )
    expect(flow.agents).toBe(2)
    expect(flow.rate.slice(-2)).toEqual([1, 5])
  })

  it('counts running native subagents as agents, and a subagent wait with none left waits outside', () => {
    const parked = (runId: string, running: number): ActivityRun =>
      run({ runId, status: RUN_STATUS.waiting, rung: 'waiting-on-workers', wait: { kind: ACTIVITY_WAIT_KIND.subagents, since: iso(-60_000), deadline: iso(600_000), detail: { running } } })
    const flow = flowOf(parked('busy', 2), parked('empty', 0))
    expect(flow.agents).toBe(2)
    expect(cardsOf(flow)).toEqual(['busy'])
    expect(flow.outside.map((row) => row.runId)).toEqual(['empty'])
  })

  it('points from a held row to the tasks with an open request to it, and they keep their own place', () => {
    const tasks = [asks('ask'), run({ runId: 'runner' }), ciWait('pr')]
    const requests = [request({ senderRunId: 'runner', recipientRunId: 'ask' }), request({ senderRunId: 'pr', recipientRunId: 'ask' })]
    const flow = buildFlow([project({ tasks, requests })])
    expect(flow.behind.get('ask')).toEqual([{ task: expect.objectContaining({ runId: 'runner' }), placed: 'work' }, { task: expect.objectContaining({ runId: 'pr' }), placed: 'elsewhere' }])
    expect(cardsOf(flow)).toEqual(['runner'])
    expect(flow.outside.map((row) => row.runId)).toEqual(['pr'])
  })

  it('keeps linked cards next to each other', () => {
    const flow = flowOf(
      run({ runId: 'solo' }),
      { ...coordinator('coord', 'w1'), wait: { kind: ACTIVITY_WAIT_KIND.peers, since: iso(0), deadline: iso(1), detail: { peerRunIds: ['wave'] } } },
      run({ runId: 'other' }),
      waitsFor('docs', 'wave'),
      coordinator('wave', 'w2'),
    )
    expect(flow.cards.map((card) => card.head.task.runId)).toEqual(['solo', 'other', 'coord', 'wave'])
  })

  it('places waiting-for-feedback and Pending Finish under Waiting outside, never in Needs you', () => {
    const feedback = run({
      runId: 'fb',
      status: RUN_STATUS.waiting,
      rung: 'waiting-for-feedback',
      wait: {
        kind: ACTIVITY_WAIT_KIND.pr,
        since: iso(-60_000),
        deadline: iso(3_600_000),
        detail: { number: 41, target: 'merge', watchId: '00000000-0000-4000-8000-000000000041', wakeOn: ['feedback'] },
      },
    })
    const pendingFinish = run({
      runId: 'pf',
      status: RUN_STATUS.waiting,
      rung: 'waiting-for-merge',
      wait: {
        kind: ACTIVITY_WAIT_KIND.pr,
        since: iso(-30_000),
        deadline: iso(3_600_000),
        detail: { number: 42, target: 'merge', watchId: '00000000-0000-4000-8000-000000000042', wakeOn: ['check_failed'], pendingFinish: true },
      },
    })
    const flow = flowOf(feedback, pendingFinish)
    expect(flow.attention).toEqual([])
    expect(flow.cards).toEqual([])
    expect(flow.outside.map((row) => row.runId)).toEqual(['fb', 'pf'])
  })
})
