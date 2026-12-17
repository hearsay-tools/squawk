// @vitest-environment node
// real-clock: fixed timestamps, no assertions about wall-clock age.
import { describe, expect, it } from 'vitest'
import { cardOpenPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ProjectListEntry, RunRecord, RunSummary } from '@open-mercato/cezar-api-client'
import { filterGlobalTasks, NO_FILTERS, toGlobalTasks } from '@/lib/global-tasks'
import { buildFlow } from '@/routes/activity/activity-flow-model'
import { summaryOf, openHumanWait } from '@/test/run-summary-fixture'
import { timerWait, workerWait } from '@/test/wait-fixtures'
import { ACTIVITY_WAIT_KIND, iso, project, request, run as activityRun, worker } from '@/routes/activity/activity.testkit'
import {
  allowedLocalProjectIds,
  filterProjectActivity,
  filterWorkspaceActivity,
  isActivityWorkingRoot,
  isWorkingMember,
  isWorkingRun,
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

describe('isWorkingRun', () => {
  it('includes running, queued, and agent-waiting root tasks (timer/worker/auto-resume)', () => {
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.running }))).toBe(true)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.queued }))).toBe(true)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.waiting, waits: [timerWait()] }))).toBe(true)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.waiting, waits: [workerWait({ workerIds: ['w1'] })] }))).toBe(true)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.waiting, autoResumeAt: '2026-12-17T14:00:00.000Z' }))).toBe(true)
  })

  it('keeps a live task with only a non-blocking open card so it matches Activity live rows', () => {
    const withNonBlocking = runSummary({
      status: RUN_STATUS.running,
      openCards: [{
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'manual',
        authority: 'supervisor',
        blocking: false,
        notify: 'while-open',
        phase: cardOpenPhaseSchema.enum.open,
        title: 'FYI',
      }],
    })
    expect(isWorkingRun(withNonBlocking)).toBe(true)
  })

  it('excludes finished, archived, owned workers, human-blocked, permission-blocked, and blocking-card tasks', () => {
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.done }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.failed }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.cancelled }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.review }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.running, archived: true }))).toBe(false)
    expect(isWorkingRun({ ...runSummary({ status: RUN_STATUS.running }), delegation: { role: 'worker', parentRunId: 'p1' } })).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.waiting }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.waiting, waits: [openHumanWait()] }))).toBe(false)
    expect(isWorkingRun(runSummary({ status: RUN_STATUS.running, hasPendingPermission: true }))).toBe(false)
    expect(isWorkingRun(runSummary({
      status: RUN_STATUS.running,
      openCards: [{
        id: '00000000-0000-4000-8000-000000000002',
        kind: 'question',
        authority: 'supervisor',
        blocking: true,
        notify: 'while-open',
        phase: cardOpenPhaseSchema.enum.open,
        title: 'Question',
      }],
    }))).toBe(false)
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

describe('Working root membership state model (B4 class fix)', () => {
  it('distinguishes visible Working Activity roots from Needs-you, review, failed, blocking-card, and idle terminal roots', () => {
    expect(isActivityWorkingRoot(activityRun({ runId: 'live', status: RUN_STATUS.running, rung: 'running' }))).toBe(true)
    expect(
      isActivityWorkingRoot(
        activityRun({
          runId: 'done-with-worker',
          status: RUN_STATUS.done,
          rung: 'done',
          workers: [worker({ runId: 'w1' })],
        }),
      ),
    ).toBe(true)
    expect(isActivityWorkingRoot(activityRun({ runId: 'done-idle', status: RUN_STATUS.done, rung: 'done', workers: [] }))).toBe(false)
    expect(isActivityWorkingRoot(activityRun({ runId: 'in-review', status: RUN_STATUS.review, rung: 'needs-review' }))).toBe(false)
    expect(isActivityWorkingRoot(activityRun({ runId: 'failed', status: RUN_STATUS.failed, rung: 'failed' }))).toBe(false)
    expect(isActivityWorkingRoot(activityRun({ runId: 'asks-user', status: RUN_STATUS.waiting, rung: 'needs-you' }))).toBe(false)
    expect(
      isActivityWorkingRoot(
        activityRun({
          runId: 'blocked-card',
          status: RUN_STATUS.running,
          rung: 'running',
          openCards: [{ id: 'c1', kind: 'manual', title: 'Approve', authority: 'supervisor', blocking: true, notify: 'while-open', phase: cardOpenPhaseSchema.enum.open, createdAt: iso(-500) }],
        }),
      ),
    ).toBe(false)
  })

  it('never admits review, failed, Needs-you, blocking-card, archived, or owned-worker runs via activeActivityRootKeys', () => {
    const activeKeys = new Set(['done-with-worker', 'rev', 'fail', 'human', 'arch', 'worker'])
    expect(isWorkingMember(runSummary({ id: 'done-with-worker', status: RUN_STATUS.done }), activeKeys)).toBe(true)
    expect(isWorkingMember(runSummary({ id: 'done-without-worker', status: RUN_STATUS.done }), activeKeys)).toBe(false)
    expect(isWorkingMember(runSummary({ id: 'rev', status: RUN_STATUS.review }), activeKeys)).toBe(false)
    expect(isWorkingMember(runSummary({ id: 'fail', status: RUN_STATUS.failed }), activeKeys)).toBe(false)
    expect(isWorkingMember(runSummary({ id: 'human', status: RUN_STATUS.waiting, waits: [openHumanWait()] }), activeKeys)).toBe(false)
    expect(isWorkingMember(runSummary({ id: 'arch', status: RUN_STATUS.done, archived: true }), activeKeys)).toBe(false)
    expect(
      isWorkingMember(
        runSummary({
          id: 'worker',
          status: RUN_STATUS.running,
          delegation: {
            role: 'worker',
            parentRunId: 'parent-1',
            permissions: [],
            workspace: { ownerRunId: 'worker', resourceId: 'worker', kind: 'owned-isolated', path: '/worker', branch: 'worker', baselineSha: 'a'.repeat(40) },
          },
        }),
        activeKeys,
      ),
    ).toBe(false)
  })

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
