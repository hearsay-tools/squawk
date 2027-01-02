// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { cardOpenPhaseSchema, type SupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { runSummarySchema, toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, makeHumanWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { needsYouDecisionCount, needsYouGroups } from './needs-you-model.ts'
import { listCounts } from '@/lib/task-groups'

const early = new Date(0).toISOString()
const late = new Date(3600000).toISOString()

function run(id: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id, title: id, workflow: 'default', workflowLabel: 'Default', status: RUN_STATUS.waiting,
    archived: false, createdAt: early, tokensUsed: 0, ...overrides,
  }
}

function card(kind: string, overrides: Partial<SupervisorCardSummary> = {}): SupervisorCardSummary {
  return {
    id: `${kind}-id`, title: `${kind} title`, kind, blocking: false, authority: 'supervisor',
    phase: cardOpenPhaseSchema.enum.open, notify: 'while-open', ...overrides,
  }
}

const manual = card('manual')
const merge = card('merge_pr', { authority: 'operator' })
const question = card('question', { blocking: true })
const shown = { kind: WAIT_KIND.human, shown: true } as const

function rows(overrides: Partial<RunSummary>) {
  return needsYouGroups([run('task', overrides)]).flatMap(group => group.rows)
}

describe('needsYouGroups', () => {
  it('hides a pending review app alert, not other decisions, and shows it at the deadline', ({ onTestFinished }) => {
    vi.useFakeTimers({ now: 0 })
    onTestFinished(() => { vi.useRealTimers() })
    const deferred = card('review_threads', { authority: 'operator', attentionAfter: late })
    const status = RUN_STATUS.running
    expect(rows({ status, openCards: [deferred] })).toEqual([])
    expect(rows({ status, openCards: [deferred, manual] }).map(row => row.kind)).toEqual(['manual'])
    vi.setSystemTime(new Date(late))
    expect(rows({ status, openCards: [deferred] }).map(row => row.kind)).toEqual(['review_threads'])
  })

  it('orders root tasks by the five sidebar tiers then oldest state first, ignoring pins', () => {
    const runs = [
      run('failure', { status: RUN_STATUS.failed }),
      run('optional', { status: RUN_STATUS.done, openCards: [manual], pinned: true }),
      run('operator', { status: RUN_STATUS.running, openCards: [merge] }),
      run('review', { status: RUN_STATUS.review }),
      run('new reply', { startedAt: late }),
      run('question', { waitingOn: shown, hasHumanQuestion: true }),
      run('permission', { hasPendingPermission: true }),
      run('worker', { delegation: { role: 'worker', parentRunId: 'parent' } }),
      run('archived', { archived: true, status: RUN_STATUS.failed, openCards: [manual] }),
      run('working', { status: RUN_STATUS.running }),
      run('wake', { waitWakePending: true }),
    ]
    const groups = needsYouGroups(runs)
    expect(groups.map(group => group.run.id)).toEqual([
      'permission', 'question', 'new reply', 'review', 'operator', 'optional',
    ])
    expect(groups).toHaveLength(listCounts(runs).waiting)
    expect(groups.some(group => group.run.id === 'failure')).toBe(false)
  })

  it('distinguishes shown replies from parsed questions after summary serialization', () => {
    const shownWait = makeHumanWait({ askSeq: 7 })
    const parsedWait = makeHumanWait({ askSeq: 8, questions: [{ header: 'Scope', question: 'Which files?' }] })
    function decisions(waits: typeof shownWait[]) {
      const summary = toRunSummary(makeRunRecord({ status: RUN_STATUS.waiting, waits }))
      expect(summary.waitingOn).toEqual(shown)
      return rows(runSummarySchema.parse(summary))
    }
    expect(decisions([shownWait])).toMatchObject([{ kind: 'reply', required: true }])
    expect(decisions([shownWait, parsedWait])).toMatchObject([{ kind: 'question', title: 'Which files?' }])
  })

  it('does not duplicate a blocking question or invent a reply for a card barrier', () => {
    expect(rows({ waitingOn: shown, hasHumanQuestion: true, openCards: [question] })).toMatchObject([
      { kind: 'question', required: true, card: question, title: question.title },
    ])
    const blocking = card('manual', { blocking: true })
    expect(rows({ waitingOn: { kind: WAIT_KIND.card, count: 2 }, openCards: [blocking, question] }))
      .toMatchObject([{ card: question }, { card: blocking }])
  })

  it('keeps an uncovered ask after blocking tabs and before optional tabs and checklist items', () => {
    const blocking = card('start_task', { blocking: true, phase: 'submitting' })
    const other = card('plugin')
    const todo = card('manual', { id: 'todo', blocking: true })
    const result = rows({
      waitingOn: shown, hasHumanQuestion: true, statePreview: { kind: 'ask', text: 'Which branch?' },
      openCards: [manual, other, todo, merge, blocking],
    })
    expect(result).toMatchObject([
      { card: blocking, required: true }, { kind: 'question', required: true, title: 'Which branch?' },
      { card: merge, required: false }, { card: other }, { card: todo, required: true }, { card: manual },
    ])
    expect(result[1]?.card).toBeUndefined()
    expect(new Set(result.map(row => row.id)).size).toBe(result.length)
    expect(rows({ waitingOn: shown, hasHumanQuestion: true })[0]?.id).toBe(result[1]?.id)
    expect(rows({ status: RUN_STATUS.done, openCards: [manual] })[0]?.id).toBe(result.at(-1)?.id)
  })

  it('does not turn a blocking card into a reply while the agent runs or parks', () => {
    expect(rows({ status: RUN_STATUS.running, openCards: [question] })).toMatchObject([{ card: question }])
    expect(rows({ openCards: [question] })).toMatchObject([{ card: question }])
  })

  it('keeps independent decisions beside cards, with permission first', () => {
    expect(rows({ hasPendingPermission: true, openCards: [question] })).toMatchObject([
      { kind: 'permission', required: true }, { card: question },
    ])
    expect(rows({ status: RUN_STATUS.review, openCards: [manual] })).toMatchObject([
      { kind: 'review', required: true }, { card: manual, required: false },
    ])
    expect(rows({ waitingOn: { kind: WAIT_KIND.human }, statePreview: { kind: 'ask', text: 'Waiting for your reply' }, openCards: [merge] }))
      .toMatchObject([{ kind: 'reply', required: true }, { card: merge }])
    expect(rows({ status: RUN_STATUS.running, openCards: [manual] })).toMatchObject([{ card: manual }])
  })

  it('keeps failure with an open card in the main list', () => {
    const failed = run('failed', { status: RUN_STATUS.failed, finishedAt: late, error: 'Stopped', openCards: [manual] })
    expect(needsYouGroups([failed])).toMatchObject([{
      run: failed, since: late,
      rows: [{ kind: 'failed', title: 'Stopped', required: false }, { card: manual }],
    }])
  })
})

it('orders human decisions by the wait, not by the age of the task', () => {
  const groups = needsYouGroups([
    run('old task', { waitingOn: shown, humanWaitSince: late }),
    run('first wait', { waitingOn: shown, humanWaitSince: early }),
  ])
  expect(groups.map(group => group.run.id)).toEqual(['first wait', 'old task'])
  expect(groups[1]?.since).toBe(late)
})

it('dates a permission and a review from their own wait, not from the age of the task', () => {
  const groups = needsYouGroups([
    run('permission', { hasPendingPermission: true, permissionSince: late, startedAt: early }),
    run('review', { status: RUN_STATUS.review, finishedAt: late, startedAt: early }),
  ])
  expect(groups.map(group => [group.run.id, group.since])).toEqual([['permission', late], ['review', late]])
})

it('orders a plain reply by the end of its turn, not by the age of a long task', () => {
  const groups = needsYouGroups([
    run('long task', { replySince: late, startedAt: early }),
    run('first wait', { waitingOn: shown, humanWaitSince: new Date(1800000).toISOString(), startedAt: early }),
  ])
  expect(groups.map(group => group.run.id)).toEqual(['first wait', 'long task'])
  expect(groups[1]).toMatchObject({ since: late, rows: [{ kind: 'reply' }] })
})

it('dates a permission without a recorded start as before', () => {
  expect(needsYouGroups([run('older record', { hasPendingPermission: true, startedAt: late })])[0]?.since).toBe(late)
})

describe('needsYouDecisionCount', () => {
  it('counts every decision row in non-failed groups and excludes cardless failures', () => {
    const startA = card('start_task', { id: 'start-a', title: 'Start A' })
    const startB = card('start_task', { id: 'start-b', title: 'Start B' })
    const runs = [
      run('two-cards', { status: RUN_STATUS.running, openCards: [startA, startB] }),
      run('perm-and-card', { status: RUN_STATUS.waiting, hasPendingPermission: true, openCards: [question] }),
      run('cardless-failure', { status: RUN_STATUS.failed }),
      run('failure-with-card', { status: RUN_STATUS.failed, openCards: [manual] }),
      run('archived', { archived: true, openCards: [merge] }),
      run('worker', { delegation: { role: 'worker', parentRunId: 'parent' }, openCards: [merge] }),
      run('running', { status: RUN_STATUS.running }),
    ]
    // two-cards (2) + perm-and-card (2) + failure-with-card (2: failed state + manual card) = 6
    expect(needsYouDecisionCount(runs)).toBe(6)
  })
})
