// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { ApiRun, WaitDisplayRow } from '@open-mercato/cezar-api-client'
import { taskStageSchema } from '@open-mercato/cezar-api-client/contract/run-status'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { iso, NOW, run, worker } from '../activity/activity.testkit'
import { TASK_STAGES } from '@/lib/task-stages'
import { canShowStage, factRows, preferredPullRequest, stageFor } from './thread-facts'

const startedAt = iso(-27 * 60_000)
const active = makeRunRecord({ id: 'root', status: RUN_STATUS.running, startedAt, worktreePath: '/work', branch: 'task' })
const stage = taskStageSchema.enum
const tasks = [run({ runId: active.id, stage: stage.verify, workers: [worker({ runId: 'child', stage: stage.build })] })]
const wait: WaitDisplayRow = { id: 'checks', waitId: '00000000-0000-4000-8000-000000000001', label: 'PR #23 checks', kind: WAIT_KIND.pr, icon: WAIT_KIND.pr, slot: 'ci-wait-status', at: iso(7 * 60_000) }
const shared: ApiRun = {
  ...active, id: 'child', delegation: { role: 'worker', permissions: [], parentRunId: active.id,
    workspace: { kind: 'shared', hostRunId: active.id, ownerRunId: active.id, resourceId: active.id, path: '/work', baselineSha: 'a'.repeat(40) } },
}
const rows = (task: ApiRun, extra: Partial<Parameters<typeof factRows>[1]> = {}) => factRows(task, {
  now: NOW, stage: stageFor(task, tasks), status: 'Running', ...extra,
})

describe('The facts', () => {
  it('Running, one worker, no pull request', () => {
    expect(rows(active, { workers: '1 running' })).toEqual([
      { key: 'stage', stage: stage.verify, time: 'Started 27m ago' }, { key: 'workers', text: '1 running' },
      { key: 'workspace', prs: [], changes: undefined }, { key: 'usage' },
    ])
    expect(TASK_STAGES.map(item => item.label)).toEqual(['Plan', 'Build', 'Verify', 'Deliver'])
  })

  it('Holding for checks', () => {
    const task = { ...active, status: RUN_STATUS.waiting, waitDisplay: { open: [wait, { ...wait, id: 'two' }], settled: [] } }
    expect(rows(task).map(item => item.key)).toEqual(['stage', 'status', 'workspace', 'usage'])
    expect(rows(task)[1]).toMatchObject({ text: 'PR #23 checks · 7m left · +1' })
  })

  it('Queued, never started', () => {
    const task = makeRunRecord({ status: RUN_STATUS.queued, branch: 'planned' })
    expect(canShowStage(task)).toBe(false)
    expect(rows(task, { status: 'Queued #3' })).toEqual([{ key: 'stage', time: 'Queued #3' }, { key: 'usage' }])
  })

  it('Running, no report and no pull request', () => {
    const task = { ...active, worktree: false as const, worktreePath: undefined, id: 'in-place' }
    expect(rows(task)).toEqual([{ key: 'stage', time: 'Started 27m ago' }, { key: 'usage' }])
  })

  const terminal = [{ status: RUN_STATUS.done }, { status: RUN_STATUS.cancelled }, { archived: true }]
  it.each(terminal)('Done, cancelled or archived: %j', state => {
    const task = { ...active, ...state, finishedAt: iso(-60_000) }
    expect(rows(task)).toEqual([{ key: 'stage', time: 'Started 27m ago · Finished 1m ago' }, { key: 'workspace', prs: [] }, { key: 'usage' }])
  })

  it.each(terminal)('Done, cancelled or archived, no pull request: %j', state => {
    const task = { ...shared, ...state, finishedAt: iso(-60_000) }
    expect(rows(task)).toEqual([{ key: 'stage', time: 'Started 27m ago · Finished 1m ago' }, { key: 'usage' }])
  })

  it('Worker in a shared workspace', () => {
    const task = { ...shared, waitDisplay: { open: [wait], settled: [] } }
    expect(rows(task)).toEqual([{ key: 'stage', stage: stage.build, time: 'Started 27m ago' }, { key: 'status', text: 'PR #23 checks · 7m left' }, { key: 'usage' }])
    expect(stageFor(shared, [run({ runId: active.id, stage: stage.plan })])).toBeUndefined()
    if (shared.delegation?.role !== 'worker') throw new Error('expected worker')
    expect(canShowStage({ ...shared, delegation: { ...shared.delegation, supervisorRunId: 'another' } })).toBe(false)
  })

  it('Failed', () => {
    const task = { ...active, status: RUN_STATUS.failed }
    expect(rows(task).map(item => item.key)).toEqual(['stage', 'workspace', 'usage'])
    expect(rows(task)[0]).toMatchObject({ stage: stage.verify })
    expect(stageFor(task, [])).toBeUndefined()
  })

  it('Live data not available', () => {
    const facts = rows(active, { stage: undefined, workers: '1 waiting', subagents: '1 completed', plan: '2 of 3', workflow: 'Review', waitDetails: true })
    expect(facts[0]).toEqual({ key: 'stage', time: 'Started 27m ago' })
    expect(facts.map(item => item.key)).toEqual(['stage', 'status', 'workers', 'subagents', 'plan', 'workflow', 'workspace', 'usage'])
  })

  it('keeps a removed worktree and qualifies changes on another branch', () => {
    const task = { ...active, status: RUN_STATUS.done, worktreePath: undefined, worktreeReclaimedAt: iso(0), diffStat: { files: 3, adds: 0, dels: 3, repointed: true } }
    expect(rows(task)[1]).toMatchObject({ key: 'workspace', changes: '3 files changed on another branch' })
  })

  it('counts only created pull requests, including old records, never a declaration alone', () => {
    const task: ApiRun = { ...shared, pullRequests: [{ number: 12, source: 'declared' }], prNumber: 12 }
    expect(rows(task).map(item => item.key)).toEqual(['stage', 'usage'])
    const url = 'https://github.com/acme/app/pull/42'
    expect(rows({ ...task, pullRequestUrl: url })[1]).toMatchObject({ prs: [{ number: 42 }] })
    expect(rows({ ...task, pullRequests: [{ number: 6, source: 'created' }] })[1]).toMatchObject({ prs: [{ number: 6 }] })
  })

  it('prefers open, then merged, then closed, newest first', () => {
    const prs = [{ number: 6, status: 'ready' }, { number: 7, status: 'draft' }, { number: 9, status: 'merged' }, { number: 10, status: 'closed' }] as const
    expect(preferredPullRequest(prs)?.number).toBe(7)
    expect(preferredPullRequest(prs.slice(2))?.number).toBe(9)
    expect(preferredPullRequest(prs.slice(3))?.number).toBe(10)
  })
})
