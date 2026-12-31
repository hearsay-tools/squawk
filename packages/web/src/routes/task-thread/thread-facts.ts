import type { ApiRun, ReferenceStatus } from '@open-mercato/cezar-api-client'
import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { ownsDirectory } from '@open-mercato/cezar-api-client/contract/delegation'
import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { worktreeRemoved } from './preview/preview-state'
import { span } from '../activity/activity-format'
import { shortAge, withAgo } from '@/lib/format'
import type { RepoBase } from '@/lib/github-repo-base'
import { prNumber, taskReferences, type TaskReference } from '@/lib/tasks-table'

/** A failed task can still have a stage. The topic only includes direct workers. */
export function canShowStage(run: ApiRun): boolean {
  if (run.archived || run.status === 'done' || run.status === 'cancelled') return false
  if (run.status === 'queued' && !run.startedAt) return false
  const family = run.delegation
  return family?.role !== 'worker' || !family.supervisorRunId || family.supervisorRunId === family.parentRunId
}

export function stageFor(run: ApiRun, tasks: readonly ActivityRun[]): TaskStage | undefined {
  if (!canShowStage(run)) return undefined
  const family = run.delegation
  if (family?.role !== 'worker') return tasks.find(task => task.runId === run.id)?.stage
  const root = tasks.find(task => task.runId === family.parentRunId)
  return root?.workers.find(worker => worker.runId === run.id)?.stage
}

/** The launch writes both the descriptor and run.startedAt before git creates the directory. */
export function worktreeState(run: ApiRun): 'none' | 'present' | 'removed' {
  const worker = run.delegation?.role === 'worker' ? run.delegation : undefined
  const owned = worker ? ownsDirectory(worker.workspace) : run.workspace ? run.workspace.kind === 'owned' : run.worktree !== false
  if (!owned || run.delegation?.role === 'invalid') return 'none'
  if (run.worktreePath) return worktreeRemoved(run) ? 'removed' : 'present'
  if (run.worktreeReclaimedAt || worker?.destroy?.phase === 'complete') return 'removed'
  // Legacy removal cleared both path and branch. Match taskWorkspaceOf for plain tasks.
  if (!worker && !run.workspace) return run.status === 'queued' ? 'none' : 'removed'
  return run.worktreeSetup || run.diffStat || run.steps.some(step => step.startedAt) ? 'removed' : 'none'
}

type Pr = { number: number; status?: ReferenceStatus | undefined }
const priority = (pr: Pr) => pr.status === 'closed' ? 0 : pr.status === 'merged' ? 1 : pr.status ? 3 : 2

/** The record accumulates references oldest first. Prefer the last one in each state. */
export function preferredPullRequest<T extends Pr>(prs: readonly T[]): T | undefined {
  return prs.reduce<T | undefined>((best, pr) => !best || priority(pr) >= priority(best) ? pr : best, undefined)
}

function branchFact(run: ApiRun, repoBase: RepoBase | undefined): FactRow | undefined {
  // taskReferences keeps the first copy. Preserve creation order even if the scalar names
  // the latest creation rather than the first one, and keep scalar-only records readable.
  const pullRequests = run.pullRequests?.filter(pr => pr.source === 'created') ?? []
  const url = run.pullRequestUrl
  if (url) pullRequests.push({ number: Number(prNumber(url)), source: 'created', url })
  const prs = taskReferences({ pullRequests }, repoBase)
  if (worktreeState(run) === 'none' && !prs.length) return undefined
  const stat = run.diffStat
  const changes = stat && `${stat.files} ${stat.files === 1 ? 'file' : 'files'} changed${stat.repointed ? ' on another branch' : ''}`
  return { key: 'workspace', prs, changes }
}

/** A cached empty list stays empty after a refresh error. A failed first read needs a retry. */
export function workerCounts(counts: string[], known: number, missing: number, query: { isError: boolean; fetchStatus: string; data: unknown }): string | undefined {
  if (!known) return query.isError && !query.data ? 'Status unavailable' : undefined
  if (query.isError || query.fetchStatus === 'paused') return `${known} unavailable`
  if (!missing) return counts.join(', ')
  return [...counts, `${missing} ${query.data ? 'unavailable' : 'loading'}`].join(', ')
}

interface FactInput {
  now: number
  status: string
  stagePending?: boolean
  stage: TaskStage | undefined
  repoBase?: RepoBase | undefined
  waitDetails?: boolean
  workers?: string | undefined
  subagents?: string | undefined
  plan?: string | undefined
  workflow?: string | undefined
}

export type FactRow =
  | { key: 'stage'; stage: TaskStage | undefined; time: string }
  | { key: 'status' | 'workers' | 'subagents' | 'plan' | 'workflow'; text: string }
  | { key: 'workspace'; prs: TaskReference[]; changes: string | undefined }
  | { key: 'usage' }

function timeLeft(at: string | undefined, now: number): string | undefined {
  if (!at) return undefined
  const ms = Date.parse(at) - now
  if (!Number.isFinite(ms)) return undefined
  return ms > 0 ? `${span(Math.ceil(ms / 60_000) * 60_000)} left` : 'Overdue'
}

function waitText(run: ApiRun, input: FactInput): string | undefined {
  const display = run.waitDisplay
  const first = display?.open[0]
  if (!first || !display) {
    if (display?.error) return 'Wait details unavailable'
    if (display?.settled[0]) return `Last result: ${display.settled[0].label}`
    return input.waitDetails ? input.status : undefined
  }
  const more = display.open.length - 1 + (display.openTruncated ?? 0)
  const left = first.owed ? undefined : timeLeft(first.at, input.now)
  return [first.label, left, more && `+${more}`].filter(Boolean).join(' · ')
}

function timeText(run: ApiRun, { now, status }: FactInput): string {
  const start = withAgo(shortAge(run.startedAt, now))
  const finish = withAgo(shortAge(run.finishedAt, now))
  return [start && `Started ${start}`, run.status === 'queued' && status, finish && `Finished ${finish}`].filter(Boolean).join(' · ')
}

/** Order and presence belong here. The section components own the contents of an open row. */
export function factRows(run: ApiRun, input: FactInput): FactRow[] {
  const rows: FactRow[] = []
  const time = timeText(run, input)
  if (input.stage || input.stagePending || time) rows.push({ key: 'stage', stage: input.stage, time })
  const wait = waitText(run, input)
  if (wait) rows.push({ key: 'status', text: wait })
  for (const key of ['workers', 'subagents', 'plan', 'workflow'] as const) {
    const text = input[key]
    if (text) rows.push({ key, text })
  }
  const branch = branchFact(run, input.repoBase)
  if (branch) rows.push(branch)
  rows.push({ key: 'usage' })
  return rows
}
