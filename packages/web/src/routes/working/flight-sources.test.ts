// @vitest-environment node
// real-clock: fixed timestamps, no assertions about wall-clock age.
import { describe, expect, it } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { deriveAttention } from '@/lib/attention'
import { toGlobalTasks } from '@/lib/global-tasks'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'
import { projectFlights, workspaceFlights } from './flight-model'
import { summaryOf, openHumanWait } from '@/test/run-summary-fixture'
import { timerWait, workerWait } from '@/test/wait-fixtures'
import { iso, project, run as activityRun, worker } from './activity.testkit'
let seq = 0
function runSummary(over: Partial<RunRecord> & Partial<RunSummary> = {}): RunSummary {
  seq += 1
  return summaryOf({
    id: `r${seq}`,
    title: `Task ${seq}`,
    workflow: 'quick-task',
    task: `task ${seq}`,
    status: RUN_STATUS.running,
    createdAt: '2026-12-17T10:00:00.000Z',
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...over,
  } as never)
}

const openCard = (blocking: boolean) => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'manual',
  title: 'Approve',
  authority: 'supervisor' as const,
  blocking,
  notify: 'while-open' as const,
  phase: cardOpenPhaseSchema.enum.open,
  createdAt: iso(-500),
})

type Status = RunRecord['status']
interface MembershipCase {
  name: string
  root: Partial<RunRecord> & Partial<RunSummary>
  workers?: Status[]
  working: boolean
}

const MEMBERSHIP: MembershipCase[] = [
  { name: 'a running task', root: { status: RUN_STATUS.running }, working: true },
  { name: 'a queued task', root: { status: RUN_STATUS.queued }, working: true },
  { name: 'a task that waits for a timer', root: { status: RUN_STATUS.waiting, waits: [timerWait()] }, working: true },
  { name: 'a task that waits for its worker', root: { status: RUN_STATUS.waiting, waits: [workerWait({ workerIds: ['w1'] })] }, workers: [RUN_STATUS.running], working: true },
  { name: 'a task that waits for its usage limit', root: { status: RUN_STATUS.waiting, autoResumeAt: '2026-12-17T14:00:00.000Z' }, working: true },
  { name: 'a live task with an optional card', root: { status: RUN_STATUS.running, openCards: [openCard(false)] }, working: true },
  { name: 'a finished parent with a running worker', root: { status: RUN_STATUS.done }, workers: [RUN_STATUS.done, RUN_STATUS.running], working: true },
  { name: 'a finished parent with a queued worker', root: { status: RUN_STATUS.done }, workers: [RUN_STATUS.queued], working: true },
  { name: 'a finished parent with a waiting worker', root: { status: RUN_STATUS.done }, workers: [RUN_STATUS.waiting], working: true },
  { name: 'a finished parent with a worker in review', root: { status: RUN_STATUS.done }, workers: [RUN_STATUS.review], working: true },
  { name: 'a cancelled parent with a running worker', root: { status: RUN_STATUS.cancelled }, workers: [RUN_STATUS.running], working: true },
  { name: 'a finished parent whose workers all settled', root: { status: RUN_STATUS.done }, workers: [RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled], working: false },
  { name: 'a finished task', root: { status: RUN_STATUS.done }, working: false },
  { name: 'a finished task with an optional card', root: { status: RUN_STATUS.done, openCards: [openCard(false)] }, working: false },
  { name: 'a cancelled task', root: { status: RUN_STATUS.cancelled }, working: false },
  { name: 'a failed task', root: { status: RUN_STATUS.failed }, working: false },
  { name: 'a failed parent with a running worker', root: { status: RUN_STATUS.failed }, workers: [RUN_STATUS.running], working: false },
  { name: 'a task in review', root: { status: RUN_STATUS.review }, working: false },
  { name: 'a parent in review with a running worker', root: { status: RUN_STATUS.review }, workers: [RUN_STATUS.running], working: false },
  { name: 'a task that asks the user', root: { status: RUN_STATUS.waiting, waits: [openHumanWait()] }, working: false },
  { name: 'a task whose turn ended on the user', root: { status: RUN_STATUS.waiting }, working: false },
  { name: 'a task that needs permission', root: { status: RUN_STATUS.running, hasPendingPermission: true }, working: false },
  { name: 'a live task with a blocking card', root: { status: RUN_STATUS.running, openCards: [openCard(true)] }, working: false },
  { name: 'a finished parent with a blocking card and a running worker', root: { status: RUN_STATUS.done, openCards: [openCard(true)] }, workers: [RUN_STATUS.running], working: false },
]

/** One task as both sources show it: rows of the run list, and a root of the Activity snapshot. */
function bothViews({ name, root, workers = [] }: MembershipCase) {
  const summary = runSummary({ id: `root of ${name}`, title: name, ...root })
  const workerRuns = workers.map((status, n) => ({
    ...runSummary({ id: `worker ${n} of ${name}`, status }),
    delegation: { role: 'worker' as const, parentRunId: summary.id },
  }))
  const task = activityRun({
    runId: summary.id,
    title: name,
    status: summary.status,
    rung: deriveAttention(summary).rung,
    ...(summary.openCards ? { openCards: [...summary.openCards] as never } : {}),
    workers: workerRuns.map((run) => worker({ runId: run.id, status: run.status, rung: deriveAttention(run).rung })),
  })
  return { list: [summary, ...workerRuns], task }
}

describe('Working membership', () => {
  it.each(MEMBERSHIP)('$name: the run list and both scopes agree ($working)', (entry) => {
    const { list, task } = bothViews(entry)
    expect(workingRoots(list).map((run) => run.id)).toEqual(entry.working ? [task.runId] : [])
    const index = toGlobalTasks(list.filter(run => !run.delegation).map(run => ({ ...run, projectId: 'p' })), [])
    const data = project({ projectId: 'p', tasks: [task] })
    expect(workspaceFlights(index, [data]).map(row => row.run.id)).toEqual(entry.working ? [task.runId] : [])
    expect(projectFlights('p', list, data).map(row => row.run.id)).toEqual(entry.working ? [task.runId] : [])
  })

  it('counts from the run list exactly the roots the project page draws', () => {
    const views = MEMBERSHIP.map(bothViews)
    const list = views.flatMap((view) => view.list)
    const page = projectFlights('p', list, project({ tasks: views.map((view) => view.task) }))
    const counted = workingRoots(list).map((run) => run.title)
    expect(counted).toEqual(MEMBERSHIP.filter((entry) => entry.working).map((entry) => entry.name))
    expect(page.map(row => row.run.title)).toEqual(counted)
  })

  it('takes an open worker the list does not show as a fact, and never lets it admit an excluded run', () => {
    const owns = () => true
    expect(isWorkingRoot(runSummary({ status: RUN_STATUS.done }))).toBe(false)
    expect(isWorkingRoot(runSummary({ status: RUN_STATUS.done }), true)).toBe(true)
    expect(workingRoots([runSummary({ id: 'lone', status: RUN_STATUS.done })], owns).map((run) => run.id)).toEqual(['lone'])
    expect(workingRoots([
      runSummary({ status: RUN_STATUS.review }),
      runSummary({ status: RUN_STATUS.failed }),
      runSummary({ status: RUN_STATUS.waiting, waits: [openHumanWait()] }),
      runSummary({ status: RUN_STATUS.done, openCards: [openCard(true)] }),
      runSummary({ status: RUN_STATUS.done, archived: true }),
      { ...runSummary({ status: RUN_STATUS.running }), delegation: { role: 'worker', parentRunId: 'p1' } },
    ], owns)).toEqual([])
  })

  it('leaves out an archived task and an archived worker', () => {
    expect(workingRoots([runSummary({ status: RUN_STATUS.running, archived: true })])).toEqual([])
    expect(workingRoots([
      runSummary({ id: 'parent', status: RUN_STATUS.done }),
      { ...runSummary({ status: RUN_STATUS.running, archived: true }), delegation: { role: 'worker', parentRunId: 'parent' } },
    ])).toEqual([])
  })
})
