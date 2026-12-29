import type { ApiRun, ReferenceStatus } from '@open-mercato/cezar-api-client'
import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { ownsDirectory } from '@open-mercato/cezar-api-client/contract/delegation'
import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { shortAge, withAgo } from '@/lib/format'
import { taskReferences, type TaskReference } from '@/lib/tasks-table'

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

/** An owned workspace descriptor alone can be an intent, before git created the directory. */
function hadWorktree(run: ApiRun): boolean {
  if (run.delegation?.role === 'worker') return ownsDirectory(run.delegation.workspace)
  if (run.worktree === false || (run.workspace && run.workspace.kind !== 'owned')) return false
  return Boolean(run.worktreePath || run.worktreeReclaimedAt || run.workspaceRemoval || (run.startedAt && run.branch))
}

type Pr = { number: number; status?: ReferenceStatus | undefined }
const priority = (pr: Pr) => pr.status === 'closed' ? 0 : pr.status === 'merged' ? 1 : pr.status ? 3 : 2

/** The record accumulates references oldest first. Prefer the last one in each state. */
export function preferredPullRequest<T extends Pr>(prs: readonly T[]): T | undefined {
  return prs.reduce<T | undefined>((best, pr) => !best || priority(pr) >= priority(best) ? pr : best, undefined)
}

function branchFact(run: ApiRun, repoBase: string | undefined): FactRow | undefined {
  const prs = taskReferences({
    pullRequestUrl: run.pullRequestUrl,
    pullRequests: run.pullRequests?.filter(pr => pr.source === 'created'),
  }, repoBase)
  if (!hadWorktree(run) && !prs.length) return undefined
  const stat = run.diffStat
  const changes = stat && `${stat.files} ${stat.files === 1 ? 'file' : 'files'} changed${stat.repointed ? ' on another branch' : ''}`
  return { key: 'workspace', prs, changes }
}

interface FactInput {
  now: number
  status: string
  stage: TaskStage | undefined
  repoBase?: string | undefined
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

function waitText(run: ApiRun, input: FactInput): string | undefined {
  const display = run.waitDisplay
  const first = display?.open[0]
  if (!first || !display) {
    if (display?.error || display?.settled.length) return 'Last result'
    return input.waitDetails ? input.status : undefined
  }
  const more = display.open.length - 1 + (display.openTruncated ?? 0)
  const minutes = first.at && !first.owed ? Math.ceil((Date.parse(first.at) - input.now) / 60_000) : undefined
  const left = minutes === undefined ? undefined : minutes > 0 ? `${minutes}m left` : 'Overdue'
  return [first.label, left, more && `+${more}`].filter(Boolean).join(' · ')
}

function timeText(run: ApiRun, { now, status }: FactInput): string {
  if (run.status === 'queued' && !run.startedAt) return status
  const start = withAgo(shortAge(run.startedAt, now))
  const finish = withAgo(shortAge(run.finishedAt, now))
  return [start && `Started ${start}`, finish && `Finished ${finish}`].filter(Boolean).join(' · ')
}

/** Order and presence belong here. The section components own the contents of an open row. */
export function factRows(run: ApiRun, input: FactInput): FactRow[] {
  const rows: FactRow[] = []
  const time = timeText(run, input)
  if (input.stage || time) rows.push({ key: 'stage', stage: input.stage, time })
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
