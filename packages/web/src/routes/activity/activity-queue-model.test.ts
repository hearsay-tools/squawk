import { describe, expect, it } from 'vitest'

import { ACTIVITY_WAIT_KIND, RUN_STATUS, iso, project, run } from './activity.testkit'
import { summarize } from './activity-model'
import { groupByProject, isAttentionTask, newAttentionAnnouncement, partitionActivity } from './activity-queue-model'

describe('activity-queue-model', () => {
  it('partitions human-blocking tasks into Attention and live non-blocking tasks into Working', () => {
    const failed = run({ runId: 'f1', title: 'Sync docs', status: RUN_STATUS.failed, rung: 'failed', error: 'Schema mismatch', finishedAt: iso(-30_000) })
    const review = run({ runId: 'r1', title: 'Fix padding', status: RUN_STATUS.review, rung: 'needs-review', finishedAt: iso(-60_000) })
    const askOlder = run({
      runId: 'a1', title: 'API contract', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-120_000), detail: { reason: 'question', question: 'Keep inReview field?' } },
    })
    const askNewer = run({
      runId: 'a2', title: 'Webhook status', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.human, since: iso(-20_000), detail: { reason: 'question', question: 'Return 200 or 409?' } },
    })
    const perm = run({ runId: 'p1', title: 'Run migration', status: RUN_STATUS.waiting, rung: 'needs-permission', startedAt: iso(-10_000) })
    const queued = run({ runId: 'q1', title: 'Queued job', status: RUN_STATUS.queued, rung: 'queued' })
    const waitingCi = run({
      runId: 'ci1', title: 'Harden SSE', status: RUN_STATUS.waiting, rung: 'waiting-for-ci',
      wait: { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-40_000), deadline: iso(600_000), detail: { number: 42, target: 'checks' } },
    })
    const working = run({ runId: 'w1', title: 'Implement queue', status: RUN_STATUS.running, rung: 'running' })

    const pAlpha = project({ projectId: 'alpha', name: 'alpha', tasks: [queued, failed, askNewer, working] })
    const pBeta = project({ projectId: 'beta', name: 'beta', tasks: [waitingCi, review, askOlder, perm] })

    const { attention, working: workRows } = partitionActivity([pAlpha, pBeta])

    expect(attention.map((item) => [item.runId, item.kind, item.projectName, item.actionLabel])).toEqual([
      ['p1', 'permission', 'beta', 'Open task'],
      ['a1', 'answer', 'beta', 'Answer'],
      ['a2', 'answer', 'alpha', 'Answer'],
      ['r1', 'review', 'beta', 'Review'],
      ['f1', 'failed', 'alpha', 'Inspect'],
    ])
    expect(attention[1]!.blockingReason).toBe('Keep inReview field?')
    expect(attention[4]!.blockingReason).toBe('Schema mismatch')
    expect(workRows.map((item) => [item.runId, item.tier, item.projectName])).toEqual([
      ['w1', 'running', 'alpha'],
      ['ci1', 'waiting', 'beta'],
      ['q1', 'queued', 'alpha'],
    ])
  })

  it('classifies review and failed roots as attention even when they still have live workers', () => {
    const rev = run({ runId: 'r1', status: RUN_STATUS.review, rung: 'needs-review' })
    const fail = run({ runId: 'f1', status: RUN_STATUS.failed, rung: 'failed' })
    const done = run({ runId: 'd1', status: RUN_STATUS.done, rung: 'done' })
    expect(isAttentionTask(rev)).toBe(true)
    expect(isAttentionTask(fail)).toBe(true)
    expect(isAttentionTask(done)).toBe(false)
  })

  it('groups records by project in rail order', () => {
    const pAlpha = project({ projectId: 'alpha', name: 'alpha', tasks: [run({ runId: 'a1', status: RUN_STATUS.review, rung: 'needs-review' })] })
    const pBeta = project({ projectId: 'beta', name: 'beta', tasks: [run({ runId: 'b1', status: RUN_STATUS.failed, rung: 'failed' })] })
    const { attention } = partitionActivity([pAlpha, pBeta])
    const grouped = groupByProject(attention, ['beta', 'alpha'])
    expect(grouped.map((g) => [g.projectId, g.items.map((i) => i.runId)])).toEqual([
      ['beta', ['b1']],
      ['alpha', ['a1']],
    ])
  })

  it('announces newly arriving Attention items only after mount', () => {
    const item = partitionActivity([project({ tasks: [run({ runId: 'a1', title: 'API contract', status: RUN_STATUS.review, rung: 'needs-review' })] })]).attention
    expect(newAttentionAnnouncement(undefined, item)).toBeUndefined()
    expect(newAttentionAnnouncement(new Set(['a1']), item)).toBeUndefined()
    expect(newAttentionAnnouncement(new Set(), item)).toBe('New item needs your decision: API contract')
  })

  it('surfaces card-only done runs in Attention, orders blocking cards before review, and counts them in summarize().needsYou', () => {
    const openPhase = 'open' as const
    const manual = run({
      runId: 'c-man', title: 'Deploy API', status: RUN_STATUS.done, rung: 'done', finishedAt: iso(-15_000),
      openCards: [{ id: '00000000-0000-4000-8000-000000000091', kind: 'manual', authority: 'supervisor', blocking: false, notify: 'always', phase: openPhase, title: 'Confirm DNS cutover' }],
    })
    const op = run({
      runId: 'c-op', title: 'Smoke suite', status: RUN_STATUS.done, rung: 'done', finishedAt: iso(-5_000),
      openCards: [{ id: '00000000-0000-4000-8000-000000000092', kind: 'start_task', authority: 'operator', blocking: false, notify: 'while-open', phase: openPhase, title: 'Start smoke' }],
    })
    const rev = run({ runId: 'c-rev', title: 'Review diff', status: RUN_STATUS.review, rung: 'needs-review', finishedAt: iso(-30_000) })
    const blk = run({
      runId: 'c-blk', title: 'Gate rollout', status: RUN_STATUS.done, rung: 'done', finishedAt: iso(-1_000),
      openCards: [{ id: '00000000-0000-4000-8000-000000000093', kind: 'manual', authority: 'supervisor', blocking: true, notify: 'always', phase: openPhase, title: 'Approve cutover' }],
    })
    const proj = project({ projectId: 'acme', name: 'acme', tasks: [manual, op, rev, blk] })
    expect(isAttentionTask(manual)).toBe(true)
    expect(summarize([proj]).needsYou).toBe(3)
    const { attention } = partitionActivity([proj])
    expect(attention.map((item) => item.runId)).toEqual(['c-blk', 'c-rev', 'c-op', 'c-man'])
    // oxlint-disable-next-line cez/test-enum-literal -- AttentionItem kind, not Wait kind
    expect(attention[3]).toMatchObject({ runId: 'c-man', kind: 'card', stateLabel: 'Action needed', actionLabel: 'Resolve', blockingReason: 'Confirm DNS cutover' })
  })

  // hearsay-tools/squawk#5226: a squawk_ask question lives in its open question card; the row still
  // says Needs answer, also beside another blocking card.
  it('shows a run whose open cards hold a blocking question as Needs answer', () => {
    const openPhase = 'open' as const
    const since = iso(-50_000)
    const asked = run({
      runId: 'q-card', title: 'Schema migration', status: RUN_STATUS.waiting, rung: 'needs-you',
      wait: { kind: ACTIVITY_WAIT_KIND.card, since, detail: { count: 2 } },
      openCards: [
        { id: '00000000-0000-4000-8000-000000000094', kind: 'manual', authority: 'supervisor', blocking: true, notify: 'always', phase: openPhase, title: 'Approve cutover' },
        { id: '00000000-0000-4000-8000-000000000095', kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: openPhase, title: 'Rollout' },
      ],
    })
    const { attention } = partitionActivity([project({ projectId: 'acme', name: 'acme', tasks: [asked] })])
    // oxlint-disable-next-line cez/test-enum-literal -- AttentionItem kind, not Wait kind
    expect(attention[0]).toMatchObject({ runId: 'q-card', kind: 'answer', stateLabel: 'Needs answer', actionLabel: 'Answer', blockingReason: 'Rollout', ageSince: since })
  })
})
