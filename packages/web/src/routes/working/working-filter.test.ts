// @vitest-environment node
// real-clock: fixed timestamps, no assertions about wall-clock age.
import { describe, expect, it } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ProjectListEntry, RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { deriveAttention } from '@/lib/attention'
import { filterGlobalTasks, NO_FILTERS, toGlobalTasks } from '@/lib/global-tasks'
import { isWorkingRoot, workingRoots } from '@/lib/working-run'
import { projectFlights, workspaceFlights } from './flight-model'
import { buildFlow } from '@/routes/activity/activity-flow-model'
import { summaryOf, openHumanWait } from '@/test/run-summary-fixture'
import { timerWait, workerWait } from '@/test/wait-fixtures'
import { ACTIVITY_WAIT_KIND, iso, project, request, run as activityRun, worker } from '@/routes/activity/activity.testkit'
import {
  allowedLocalProjectIds,
  filterProjectActivity,
  filterWorkspaceActivity,
} from './working-filter'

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

function registryEntry(id: string, tags?: string[]): ProjectListEntry {
  return {
    id,
    name: id,
    root: `/work/${id}`,
    addedAt: '2026-12-01T00:00:00.000Z',
    lastOpenedAt: '2026-12-17T00:00:00.000Z',
    source: 'local',
    status: 'ok',
    ...(tags ? { tags } : {}),
  }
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

describe('filterProjectActivity', () => {
  const a = activityRun({ runId: 'a', title: 'Porting SSE', status: RUN_STATUS.running })
  const b = activityRun({ runId: 'b', title: 'Fixing CSS', status: RUN_STATUS.running })
  const c = activityRun({
    runId: 'c',
    title: 'Waiting on SSE',
    status: RUN_STATUS.waiting,
    rung: 'waiting-on-workers',
    wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-1_000), detail: { owed: 1, total: 1, settled: 0, replies: true, recipientRunIds: ['a'] } },
  })
  const proj = project({ tasks: [a, b, c], requests: [request({ senderRunId: 'c', recipientRunId: 'a' })] })
  const runs = [
    runSummary({ id: 'a', title: 'Porting SSE', branch: 'feat/sse' }),
    runSummary({ id: 'b', title: 'Fixing CSS', cockpitFilters: ['automations'] }),
    runSummary({ id: 'c', title: 'Waiting on SSE', status: RUN_STATUS.waiting, waits: [workerWait({ workerIds: ['w1'] })] }),
  ]

  it('returns the snapshot unchanged when no query or origin filter is active', () => {
    const out = filterProjectActivity(proj, runs, '', 'all')
    expect(out.hasFilter).toBe(false)
    expect(out.project).toBe(proj)
  })

  it('filters live tasks by query (matching branch from joined run summary), preserves request context, and narrows requests', () => {
    const out = filterProjectActivity(proj, runs, 'feat/sse', 'all')
    expect(out.hasFilter).toBe(true)
    expect(out.project.tasks.map((t) => t.runId)).toEqual(['a', 'c'])
    expect(out.project.requests).toHaveLength(1)
  })

  it('preserves awaited peer dependency context when searching for a waiting task so buildFlow keeps it under Agents at work (B1)', () => {
    const out = filterProjectActivity(proj, runs, 'Waiting on SSE', 'all')
    expect(out.project.tasks.map((t) => t.runId)).toEqual(['a', 'c'])
    const flow = buildFlow([out.project])
    expect(flow.outside).toHaveLength(0)
    expect(flow.cards).toHaveLength(1)
    expect(flow.cards[0]?.head.task.runId).toBe('c')
    expect(flow.cards[0]?.head.branches.map((branch) => branch.task.runId)).toEqual(['a'])
  })

  it('keeps a completed parent with a live worker visible under project origin filtering (B2)', () => {
    const doneParent = activityRun({
      runId: 'done-parent',
      title: 'Finished parent with live worker',
      status: RUN_STATUS.done,
      rung: 'done',
      workers: [worker({ runId: 'w-live', title: 'Live worker' })],
    })
    const out = filterProjectActivity(
      project({ tasks: [doneParent, b] }),
      [
        runSummary({ id: 'done-parent', title: 'Finished parent with live worker', status: RUN_STATUS.done }),
        ...runs,
      ],
      '',
      'direct',
    )
    expect(out.project.tasks.map((t) => t.runId)).toEqual(['done-parent'])
  })

  it('filters live tasks by origin (direct vs automations)', () => {
    const auto = filterProjectActivity(proj, runs, '', 'automations')
    expect(auto.project.tasks.map((t) => t.runId)).toEqual(['b'])
    expect(auto.project.requests).toEqual([])

    const direct = filterProjectActivity(proj, runs, '', 'direct')
    expect(direct.project.tasks.map((t) => t.runId)).toEqual(['a', 'c'])
  })

  it('falls back to matching ActivityRun fields when a brand-new live task has not arrived in run summaries yet', () => {
    const fresh = activityRun({ runId: 'fresh', title: 'Fresh worker', squawkCode: '6044' })
    const out = filterProjectActivity(project({ tasks: [fresh, b] }), runs, '@6044', 'all')
    expect(out.project.tasks.map((t) => t.runId)).toEqual(['fresh'])
  })
})

describe('allowedLocalProjectIds & filterWorkspaceActivity', () => {
  const registry = [registryEntry('alpha', ['web']), registryEntry('beta', ['api'])]
  const alphaProj = project({ projectId: 'alpha', name: 'alpha', tasks: [activityRun({ runId: 'a1', title: 'Alpha task' })] })
  const betaProj = project({ projectId: 'beta', name: 'beta', tasks: [activityRun({ runId: 'b1', title: 'Beta task' })] })
  const unloadedProj = project({ projectId: 'gamma', name: 'gamma', loaded: false })
  const allLocal = toGlobalTasks(
    [
      { ...runSummary({ id: 'a1', title: 'Alpha task' }), projectId: 'alpha' },
      { ...runSummary({ id: 'b1', title: 'Beta task' }), projectId: 'beta' },
    ],
    registry,
  )

  it('excludes local activity when host filter targets only a remote host', () => {
    expect(allowedLocalProjectIds(registry, { ...NO_FILTERS, hosts: ['remote-1'] })).toBeNull()
    const out = filterWorkspaceActivity({
      projects: [alphaProj, betaProj, unloadedProj],
      registry,
      allLocalWorking: allLocal,
      visibleLocalWorking: [],
      filters: { ...NO_FILTERS, hosts: ['remote-1'] },
    })
    expect(out.includeLocal).toBe(false)
    expect(out.projects).toEqual([])
  })

  it('narrows workspace projects by tag and project facets and preserves notice panels', () => {
    const out = filterWorkspaceActivity({
      projects: [alphaProj, betaProj, unloadedProj],
      registry,
      allLocalWorking: allLocal,
      visibleLocalWorking: allLocal.filter((t) => t.run.projectId === 'alpha'),
      filters: { ...NO_FILTERS, tags: ['web'] },
    })
    expect(out.includeLocal).toBe(true)
    expect(out.projects.map((p) => p.projectId)).toEqual(['alpha'])

    const unfiltered = filterWorkspaceActivity({
      projects: [alphaProj, unloadedProj],
      registry,
      allLocalWorking: allLocal,
      visibleLocalWorking: allLocal,
      filters: NO_FILTERS,
    })
    expect(unfiltered.projects.map((p) => p.projectId)).toEqual(['alpha', 'gamma'])
  })

  it('preserves awaited peer dependency context and completed parents with live workers on workspace filters (B1 & B2)', () => {
    const peerB = activityRun({ runId: 'peer-b', title: 'Peer worker' })
    const waiterA = activityRun({
      runId: 'waiter-a',
      title: 'Schema migration',
      status: RUN_STATUS.waiting,
      rung: 'waiting-on-workers',
      wait: { kind: ACTIVITY_WAIT_KIND.workers, since: iso(-1_000), detail: { owed: 1, total: 1, settled: 0, replies: true, recipientRunIds: ['peer-b'] } },
    })
    const doneParent = activityRun({
      runId: 'done-parent',
      title: 'Coordinator done with live child',
      status: RUN_STATUS.done,
      rung: 'done',
      workers: [worker({ runId: 'child-1', title: 'Live child' })],
    })
    const alphaWithDeps = project({ projectId: 'alpha', name: 'alpha', tasks: [waiterA, peerB, doneParent] })
    const allRoots = toGlobalTasks(
      [
        { ...runSummary({ id: 'waiter-a', title: 'Schema migration', status: RUN_STATUS.waiting }), projectId: 'alpha' },
        { ...runSummary({ id: 'peer-b', title: 'Peer worker', status: RUN_STATUS.running }), projectId: 'alpha' },
        { ...runSummary({ id: 'done-parent', title: 'Coordinator done with live child', status: RUN_STATUS.done }), projectId: 'alpha' },
        { ...runSummary({ id: 'b1', title: 'Beta task', status: RUN_STATUS.running }), projectId: 'beta' },
      ],
      registry,
    )

    const queryFilters = { ...NO_FILTERS, query: 'Schema migration' }
    const byQuery = filterWorkspaceActivity({
      projects: [alphaWithDeps, betaProj],
      registry,
      allLocalWorking: allRoots,
      visibleLocalWorking: filterGlobalTasks(allRoots, queryFilters, 'active'),
      filters: queryFilters,
    })
    const alphaQuery = byQuery.projects.find((p) => p.projectId === 'alpha')!
    expect(alphaQuery.tasks.map((t) => t.runId)).toEqual(['waiter-a', 'peer-b'])
    const queryFlow = buildFlow([alphaQuery])
    expect(queryFlow.outside).toHaveLength(0)
    expect(queryFlow.cards).toHaveLength(1)

    const tagFilters = { ...NO_FILTERS, tags: ['web'] }
    const byTag = filterWorkspaceActivity({
      projects: [alphaWithDeps, betaProj],
      registry,
      allLocalWorking: allRoots,
      visibleLocalWorking: filterGlobalTasks(allRoots, tagFilters, 'active'),
      filters: tagFilters,
    })
    expect(byTag.projects.map((p) => p.projectId)).toEqual(['alpha'])
    expect(byTag.projects[0]?.tasks.map((t) => t.runId)).toEqual(['waiter-a', 'peer-b', 'done-parent'])
  })
})

describe('hidden Activity roots', () => {
  it('ignores hidden Activity roots as direct search matches while still allowing awaited context', () => {
    const reviewTask = activityRun({ runId: 'rev', title: 'Needs review task', status: RUN_STATUS.review, rung: 'needs-review' })
    const failedTask = activityRun({ runId: 'fail', title: 'Broken build', status: RUN_STATUS.failed, rung: 'failed' })
    const proj = project({ tasks: [reviewTask, failedTask] })
    const out = filterProjectActivity(
      proj,
      [
        runSummary({ id: 'rev', title: 'Needs review task', status: RUN_STATUS.review }),
        runSummary({ id: 'fail', title: 'Broken build', status: RUN_STATUS.failed }),
      ],
      'Needs review',
      'all',
    )
    expect(out.project.tasks).toEqual([])
  })

  it('excludes completed tasks with non-blocking open cards from Working even when unfiltered in both scopes', () => {
    const nonBlockingCard = {
      id: 'c-nb',
      kind: 'manual',
      title: 'Follow-up note',
      authority: 'supervisor' as const,
      blocking: false,
      notify: 'while-open' as const,
      phase: cardOpenPhaseSchema.enum.open,
      createdAt: iso(-500),
    }
    const doneWithCard = activityRun({
      runId: 'done-nb',
      title: 'Completed with non-blocking card',
      status: RUN_STATUS.done,
      rung: 'done',
      openCards: [nonBlockingCard],
    })
    const liveTask = activityRun({ runId: 'live-1', title: 'Live task', status: RUN_STATUS.running, rung: 'running' })
    const proj = project({ projectId: 'alpha', name: 'alpha', tasks: [doneWithCard, liveTask] })

    const unfilteredProject = filterProjectActivity(proj, undefined, '', 'all')
    expect(unfilteredProject.hasFilter).toBe(false)
    expect(unfilteredProject.project.tasks.map((t) => t.runId)).toEqual(['live-1'])
    expect(buildFlow([unfilteredProject.project]).outside).toEqual([])

    const unfilteredWorkspace = filterWorkspaceActivity({
      projects: [proj],
      registry: [registryEntry('alpha')],
      allLocalWorking: [],
      visibleLocalWorking: [],
      filters: NO_FILTERS,
    })
    expect(unfilteredWorkspace.hasFilter).toBe(false)
    expect(unfilteredWorkspace.projects[0]?.tasks.map((t) => t.runId)).toEqual(['live-1'])
    expect(buildFlow(unfilteredWorkspace.projects).outside).toEqual([])
  })
})
