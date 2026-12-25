// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ActivityRun, ActivityWait } from '@open-mercato/cezar-api-client/contract/activity'

import { ACTIVITY_WAIT_KIND, NOW, RUN_STATUS, TOOL_STATUS, iso, run, worker } from './activity.testkit'
import { clockOf } from './activity-format'
import { rootNow, workerLine, type NowBox, type NowContext } from './now-box'

const TITLES: Record<string, string> = { 'peer-a': 'Porting upstream SSE', 'peer-b': 'Fixing flaky shard', 'w-1': 'Dedupe findings' }
const ctx: NowContext = { now: NOW, titleOf: (id) => TITLES[id] ?? 'a task' }

const waiting = (rung: ActivityRun['rung'], wait: ActivityWait, extra: Partial<ActivityRun> = {}) =>
  run({ status: RUN_STATUS.waiting, rung, wait, ...extra })

type Row = [name: string, input: ActivityRun, expected: Partial<NowBox>]

/** The spec's state table (2026-11-05-live-activity-view, "What the user sees"), one row each. */
const STATE_TABLE: Row[] = [
  ['running, a tool in flight', run({ tool: { title: 'Edit workers/spawn.ts', toolKind: 'edit', status: TOOL_STATUS.running, startedAt: iso(-6_000) } }),
    { verb: 'Running', main: 'Edit workers/spawn.ts', mono: true, detail: 'Last tool 6s ago', since: iso(-6_000) }],
  ['running, the last tool ended under 10 s ago', run({ tool: { title: 'Read lease.ts', toolKind: 'read', status: TOOL_STATUS.completed, startedAt: iso(-9_000), endedAt: iso(-8_000) } }),
    { verb: 'Running', main: 'Read lease.ts', detail: 'Last tool 8s ago' }],
  ['running, the last tool ended over 10 s ago', run({ tool: { title: 'Read lease.ts', toolKind: 'read', status: TOOL_STATUS.completed, startedAt: iso(-30_000), endedAt: iso(-12_000) } }),
    { verb: 'Running', main: 'Thinking', detail: 'Last tool 12s ago' }],
  ['running, before the first tool call', run(), { verb: 'Running', main: 'Thinking' }],
  ['needs you with a question', waiting('needs-you', { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'question', question: 'Accept the live activity prototype?' } }),
    { verb: 'Needs you', main: 'Accept the live activity prototype?', action: 'answer', tone: 'pending' }],
  ['needs you after a plain turn end', waiting('needs-you', { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'turn-end' } }),
    { verb: 'Needs you', main: 'Your turn', action: 'open' }],
  ['needs you with no wait entry', run({ status: RUN_STATUS.waiting, rung: 'needs-you' }), { verb: 'Needs you', main: 'Your turn', action: 'open' }],
  ['needs you: the wake budget is spent', waiting('needs-you', { kind: ACTIVITY_WAIT_KIND.human, since: iso(-60_000), detail: { reason: 'budget', queuedMessages: 2 } }),
    { verb: 'Needs you', main: 'Automatic wakes used up · 2 messages queued', action: 'open' }],
  ['needs permission', run({ rung: 'needs-permission', tool: { title: 'Bash rm -rf dist', toolKind: 'execute', status: TOOL_STATUS.pending, startedAt: iso(-2_000) } }),
    { verb: 'Needs permission', main: 'Approval required', action: 'open' }],
  ['waiting on workers, outcomes only, one entry', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-640_000), deadline: iso(1_080_000), detail: { owed: 2, total: 3, settled: 1, mode: 'any', recipientRunIds: [] } }),
    { verb: 'Waiting for workers', main: 'Any of 3 · 1 settled', bar: 1 / 3, detail: `Deadline ${clockOf(iso(1_080_000))}` }],
  ['waiting on workers, several entries', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-640_000), detail: { owed: 4, total: 5, settled: 1, recipientRunIds: [] } }),
    { verb: 'Waiting for workers', main: '4 owed', bar: 0.2 }],
  ['waiting on replies from one task', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-250_000), deadline: iso(600_000), detail: { owed: 1, total: 1, settled: 0, replies: true, recipientRunIds: ['peer-a'] } }),
    { verb: 'Waiting for reply', main: 'From Porting upstream SSE', detail: `Reply due ${clockOf(iso(600_000))}` }],
  ['waiting on replies from several tasks', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-250_000), detail: { owed: 2, total: 2, settled: 0, replies: true, recipientRunIds: ['peer-a', 'peer-b'] } }),
    { verb: 'Waiting for reply', main: 'From 2 tasks' }],
  ['waiting on workers, mixed with replies', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-250_000), detail: { owed: 3, total: 4, settled: 1, recipientRunIds: ['peer-a'] } }),
    { verb: 'Waiting for workers', main: '3 owed · 1 settled', bar: 0.25 }],
  ['waiting on subagents', waiting('waiting-on-subagents', { kind: ACTIVITY_WAIT_KIND.subagents, since: iso(-20_000), deadline: iso(300_000), detail: { running: 2 } }),
    { verb: 'Waiting for subagents', main: '2 native subagents' }],
  ['waiting for CI', waiting('waiting-for-ci', {
    kind: ACTIVITY_WAIT_KIND.pr, since: iso(-410_000), deadline: iso(900_000),
    detail: { number: 2724, target: 'checks', checks: [{ name: 'unit', bucket: 'pending' }, { name: 'e2e', bucket: 'pass' }, { name: 'lint', bucket: 'skipping' }], counts: { pass: 6, fail: 0, pending: 3, skipping: 1, cancel: 1 } },
  }), { verb: 'Waiting for CI', main: 'PR 2724 checks · 6 of 9 passed', checks: [{ name: 'e2e', bucket: 'pass' }, { name: 'lint', bucket: 'skipping' }, { name: 'unit', bucket: 'pending' }] }],
  ['waiting for CI before the first progress', waiting('waiting-for-ci', { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-10_000), deadline: iso(900_000), detail: { number: 7, target: 'checks' } }),
    { verb: 'Waiting for CI', main: 'PR 7 checks' }],
  ['waiting for merge', waiting('waiting-for-merge', { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-10_000), deadline: iso(900_000), detail: { number: 7, target: 'merge' } }),
    { verb: 'Waiting for merge', main: 'PR 7', detail: `Deadline ${clockOf(iso(900_000))}` }],
  ['waiting for a command with a note', waiting('waiting-for-command', { kind: ACTIVITY_WAIT_KIND.process, since: iso(-192_000), deadline: iso(600_000), detail: { pid: 4242, note: 'npm run test:e2e' } }),
    { verb: 'Waiting for command', main: 'npm run test:e2e', since: iso(-192_000), detail: `Deadline ${clockOf(iso(600_000))}` }],
  ['waiting for a command without a note', waiting('waiting-for-command', { kind: ACTIVITY_WAIT_KIND.process, since: iso(-1_000), deadline: iso(600_000), detail: { pid: 4242 } }),
    { main: 'Process 4242' }],
  ['monitoring a plugin with a deadline', waiting('monitoring', { kind: ACTIVITY_WAIT_KIND.plugin, since: iso(-1_000), deadline: iso(600_000), detail: { pluginKind: 'deploy', summary: 'Waiting for staging deployment' } }),
    { verb: 'Waiting', icon: 'timer', main: 'Waiting for staging deployment', detail: `Deadline ${clockOf(iso(600_000))}`, since: iso(-1_000) }],
  ['monitoring a plugin without a deadline', waiting('monitoring', { kind: ACTIVITY_WAIT_KIND.plugin, since: iso(-1_000), detail: { pluginKind: 'unregistered-deploy', summary: 'Waiting for deployment' } }),
    { verb: 'Waiting', main: 'Waiting for deployment' }],
  ['monitoring a timer', waiting('monitoring', { kind: ACTIVITY_WAIT_KIND.timer, since: iso(-1_500_000), deadline: iso(1_672_000), detail: { wakeAt: iso(1_672_000), note: 'Re-check npm advisories' } }),
    { verb: 'Monitoring', main: 'Re-check npm advisories', detail: `Wakes ${clockOf(iso(1_672_000))} · in 27:52` }],
  ['waiting for a peer', waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.peers, since: iso(-30_000), deadline: iso(600_000), detail: { peerRunIds: ['peer-b'] } }),
    { verb: 'Waiting for a peer', main: 'For Fixing flaky shard' }],
  ['paused on a usage limit', waiting('usage-limit', { kind: ACTIVITY_WAIT_KIND['usage-limit'], detail: { resumeAt: iso(480_000) } }),
    { verb: 'Usage limit', main: 'Paused until reset', detail: `Resumes ${clockOf(iso(480_000))} · in 8:00` }],
  ['queued', run({ status: RUN_STATUS.queued, rung: 'queued', startedAt: iso(-180_000) }), { verb: 'Queued', main: 'Waiting for a free slot', since: iso(-180_000) }],
  ['resuming', run({ status: RUN_STATUS.waiting, rung: 'waiting-for-capacity' }), { verb: 'Resuming', main: 'No action needed' }],
]

describe('rootNow: the state table', () => {
  it.each(STATE_TABLE)('%s', (_name, input, expected) => {
    expect(rootNow(input, ctx)).toMatchObject(expected)
  })

  it('names no mode when several worker waits are open', () => {
    expect(rootNow(STATE_TABLE.find(([name]) => name === 'waiting on workers, several entries')![1], ctx).main).not.toMatch(/of/)
  })

  it('does not repeat elapsed running or waiting time in detail when since already drives the age', () => {
    const command = rootNow(STATE_TABLE.find(([name]) => name === 'waiting for a command with a note')![1], ctx)
    expect(command.since).toBe(iso(-192_000))
    expect(command.detail).toBe(`Deadline ${clockOf(iso(600_000))}`)
    expect(command.detail).not.toContain('Running')

    const queuedRun = rootNow(STATE_TABLE.find(([name]) => name === 'queued')![1], ctx)
    expect(queuedRun.since).toBe(iso(-180_000))
    expect(queuedRun.detail).toBeUndefined()
  })
})

describe('rootNow: a truncated check list', () => {
  const ci = (checks: { name: string; bucket: 'pass' | 'fail' | 'pending' }[], counts: { pass: number; fail: number; pending: number }) => waiting('waiting-for-ci', {
    kind: ACTIVITY_WAIT_KIND.pr, since: iso(-1_000), deadline: iso(900_000),
    detail: { number: 9, target: 'checks', checks, counts: { ...counts, skipping: 0, cancel: 0 }, truncated: true },
  })

  it('renders 100 segments and a "+1" segment in the pending tone for 101 checks with the last one pending', () => {
    const listed = Array.from({ length: 100 }, (_, i) => ({ name: `check-${String(i).padStart(3, '0')}`, bucket: 'pass' as const }))
    const box = rootNow(ci(listed, { pass: 100, fail: 0, pending: 1 }), ctx)
    expect(box.main).toBe('PR 9 checks · 100 of 101 passed')
    expect(box.checks).toHaveLength(100)
    expect(box.overflow).toEqual({ count: 1, bucket: 'pending' })
  })

  it('gives the overflow the worst unlisted bucket', () => {
    const listed = [{ name: 'a', bucket: 'fail' as const }, { name: 'b', bucket: 'pass' as const }]
    expect(rootNow(ci(listed, { pass: 3, fail: 2, pending: 0 }), ctx).overflow).toEqual({ count: 3, bucket: 'fail' })
    expect(rootNow(ci(listed, { pass: 4, fail: 1, pending: 0 }), ctx).overflow).toEqual({ count: 3, bucket: 'pass' })
  })

  it('adds no overflow to a list that holds every check', () => {
    expect(rootNow(STATE_TABLE.find(([name]) => name === 'waiting for CI')![1], ctx).overflow).toBeUndefined()
  })
})

describe('rootNow: a root that is not active work but has live workers (D8)', () => {
  it.each([
    ['review', 'needs-review', 'Needs review'],
    ['failed', 'failed', 'Failed'],
    ['done', 'done', 'Done'],
    ['cancelled', 'cancelled', 'Cancelled'],
  ] as const)('%s', (status, rung, verb) => {
    const root = run({ status, rung, workers: [worker(), worker({ status: RUN_STATUS.done, rung: 'done' })] })
    expect(rootNow(root, ctx)).toMatchObject({ verb, main: '1 live worker' })
  })

  it('names a worker in review, which the root still owes a decision', () => {
    const inReview = worker({ status: RUN_STATUS.review, rung: 'needs-review' })
    const root = (workers: ActivityRun['workers']) => run({ status: RUN_STATUS.done, rung: 'done', workers })
    expect(rootNow(root([inReview]), ctx).main).toBe('1 worker in review')
    expect(rootNow(root([worker(), inReview]), ctx).main).toBe('1 live worker · 1 in review')
  })
})

describe('workerLine', () => {
  it('uses the short form of the state table', () => {
    const line = workerLine(worker({ tool: { title: 'Read workflows/run.ts', toolKind: 'read', status: TOOL_STATUS.running, startedAt: iso(-1_000) } }), ctx)
    expect(line).toEqual({ verb: 'Running', tone: 'running', main: 'Read workflows/run.ts', mono: true, since: iso(-1_000) })
  })

  it('says "Asks parent" with the question, tinted, while the worker asks its parent', () => {
    const line = workerLine(worker({ status: RUN_STATUS.waiting, rung: 'waiting-on-workers' }), ctx, 'Keep 5 cards or show 7?')
    expect(line).toMatchObject({ verb: 'Asks parent', main: '“Keep 5 cards or show 7?”', asks: true })
    const parked = worker({ status: RUN_STATUS.waiting, rung: 'waiting-on-workers', wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-640_000), detail: { owed: 1, total: 1, settled: 0, recipientRunIds: [] } } })
    expect(workerLine(parked, ctx, 'Keep 5 cards?').since).toBe(iso(-640_000))
  })

  it.each([
    ['done, not collected', worker({ status: RUN_STATUS.done, rung: 'done' }), { verb: 'Done', main: 'Ready to collect', tone: 'success' }],
    ['done, collected', worker({ status: RUN_STATUS.done, rung: 'done', collected: true }), { verb: 'Done', main: 'Collected' }],
    ['review', worker({ status: RUN_STATUS.review, rung: 'needs-review' }), { verb: 'Needs review', main: 'Waiting for the parent’s review', tone: 'info' }],
    ['failed, with its error line', worker({ status: RUN_STATUS.failed, rung: 'failed', error: 'npm test exited 1' }), { verb: 'Failed', main: 'npm test exited 1', tone: 'danger' }],
    ['cancelled', worker({ status: RUN_STATUS.cancelled, rung: 'cancelled' }), { verb: 'Cancelled', main: 'Cancelled', tone: 'neutral' }],
  ] as const)('a settled worker: %s', (_name, input, expected) => {
    expect(workerLine(input, ctx)).toMatchObject(expected)
  })

  it('says "Waiting", as the Workers roster does, for a worker parked on a timer (hearsay-tools/squawk#5125)', () => {
    const timer = { kind: ACTIVITY_WAIT_KIND.timer, since: iso(-60_000), deadline: iso(300_000), detail: { wakeAt: iso(300_000), note: 'Recheck the suite' } }
    expect(workerLine(worker({ status: RUN_STATUS.waiting, rung: 'monitoring', wait: timer }), ctx)).toMatchObject({ verb: 'Waiting', main: 'Recheck the suite', since: iso(-60_000) })
  })

  it('never says "Asks parent" for a settled worker', () => {
    expect(workerLine(worker({ status: RUN_STATUS.done, rung: 'done' }), ctx, 'late question').verb).toBe('Done')
  })
})

describe('rootNow: the check summary', () => {
  it('summarizes the checks in words for screen readers, with the unlisted ones', () => {
    expect(rootNow(STATE_TABLE.find(([name]) => name === 'waiting for CI')![1], ctx).checkSummary).toBe('6 passed, 3 pending, 1 skipped, 1 cancelled')
    const listed = Array.from({ length: 100 }, (_, i) => ({ name: `c${String(i).padStart(3, '0')}`, bucket: 'pass' as const }))
    const truncated = waiting('waiting-for-ci', { kind: ACTIVITY_WAIT_KIND.pr, since: iso(-1_000), deadline: iso(900_000), detail: { number: 9, target: 'checks', checks: listed, counts: { pass: 100, fail: 1, pending: 1, skipping: 0, cancel: 0 }, truncated: true } })
    expect(rootNow(truncated, ctx).checkSummary).toBe('100 passed, 1 failed, 1 pending, +2 more not listed')
  })
})

describe('rootNow: a reply wait that names no recipient', () => {
  it('says "Waiting for replies" for a reply wait that names no recipient', () => {
    const box = rootNow(waiting('waiting-on-workers', { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-1_000), detail: { owed: 2, total: 2, settled: 0, replies: true, recipientRunIds: [] } }), ctx)
    expect(box).toMatchObject({ verb: 'Waiting for reply', main: 'Waiting for replies' })
  })
})

describe('rootNow: Standing PR Watch snapshots', () => {
  it('projects waiting-for-feedback with feedback icon and live review/thread facts', () => {
    const box = rootNow(waiting('waiting-for-feedback', {
      kind: ACTIVITY_WAIT_KIND.pr,
      since: iso(-60_000),
      deadline: iso(3_600_000),
      detail: {
        number: 5191,
        target: 'merge',
        watchId: '00000000-0000-4000-8000-000000005191',
        wakeOn: ['feedback'],
        reviewDecision: 'CHANGES_REQUESTED',
        unresolvedThreads: 2,
        answeredThreads: 1,
        counts: { pass: 4, fail: 0, pending: 0, skipping: 0, cancel: 0 },
      },
    }), ctx)
    expect(box).toMatchObject({
      verb: 'Waiting for feedback',
      icon: 'feedback',
      tone: 'running',
      main: 'PR #5191',
      watchFacts: ['4/4 checks passed', 'Changes requested', '2 unresolved', '1 answered'],
    })
  })

  it('projects Pending Finish with explicit Will finish on merge copy and merge-queue facts', () => {
    const box = rootNow(waiting('waiting-for-merge', {
      kind: ACTIVITY_WAIT_KIND.pr,
      since: iso(-30_000),
      deadline: iso(3_600_000),
      detail: {
        number: 5191,
        target: 'merge',
        watchId: '00000000-0000-4000-8000-000000005192',
        wakeOn: ['check_failed'],
        pendingFinish: true,
        isInMergeQueue: true,
        reviewDecision: 'APPROVED',
        counts: { pass: 5, fail: 0, pending: 0, skipping: 0, cancel: 0 },
      },
    }), ctx)
    expect(box).toMatchObject({
      verb: 'Waiting for merge',
      icon: 'merge',
      tone: 'running',
      main: 'PR #5191',
      pendingFinish: true,
      watchFacts: ['In merge queue', '5/5 checks passed', 'Approved'],
    })
  })

  it('overlays review decision on standing waiting-for-ci without duplicating check counts', () => {
    const box = rootNow(waiting('waiting-for-ci', {
      kind: ACTIVITY_WAIT_KIND.pr,
      since: iso(-30_000),
      deadline: iso(3_600_000),
      detail: {
        number: 5191,
        target: 'checks',
        watchId: '00000000-0000-4000-8000-000000005193',
        wakeOn: ['checks_settled', 'feedback'],
        reviewDecision: 'REVIEW_REQUIRED',
        unresolvedThreads: 1,
        counts: { pass: 2, fail: 0, pending: 1, skipping: 0, cancel: 0 },
      },
    }), ctx)
    expect(box).toMatchObject({
      verb: 'Waiting for CI',
      icon: 'ci',
      main: 'PR 5191 checks · 2 of 3 passed',
      watchFacts: ['Review required', '1 unresolved'],
    })
  })

  // hearsay-tools/squawk#5288: a watch on a green pull request nobody queued is watching, not waiting.
  it('projects a monitoring watch as Watching PR with its facts', () => {
    const box = rootNow(waiting('monitoring', {
      kind: ACTIVITY_WAIT_KIND.pr, since: iso(-30_000), deadline: iso(3_600_000),
      detail: { number: 5280, target: 'merge', watchId: '00000000-0000-4000-8000-000000005280', wakeOn: ['check_failed', 'feedback', 'conflict'], counts: { pass: 3, fail: 0, pending: 0, skipping: 0, cancel: 0 } },
    }), ctx)
    expect(box).toMatchObject({ verb: 'Watching PR', icon: 'timer', main: 'PR #5280', watchFacts: ['3/3 checks passed'] })
  })

  it('surfaces cancelled checks instead of claiming all checks passed', () => {
    const box = rootNow(waiting('waiting-for-feedback', {
      kind: ACTIVITY_WAIT_KIND.pr, since: iso(-30_000), deadline: iso(3_600_000),
      detail: { number: 5191, target: 'merge', watchId: '00000000-0000-4000-8000-000000005194', wakeOn: ['feedback'], counts: { pass: 1, fail: 0, pending: 0, skipping: 0, cancel: 1 } },
    }), ctx)
    expect(box.watchFacts).toEqual(['1/2 checks (1 cancelled)'])
  })
})
