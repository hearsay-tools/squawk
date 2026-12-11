import type { ActivityProject, ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { rungNeedsYou, type AttentionTone } from '@/lib/attention'

import { isLiveStatus } from './now-box'

/**
 * Shared supervision decision record and two-tier partitioning for Live Activity
 * (hearsay-tools/squawk#4376):
 *  - Tier 1 (Attention): human-blocking states (`Needs answer`, `Needs permission`,
 *    `Needs review`, `Failed`, and turn-end/budget `Needs you`) with unwrapped preview,
 *    project identity, age, and triage action.
 *  - Tier 2 (Working & active): compact live rows (`running`, non-human `waiting`,
 *    `queued`, and retained terminal roots with live workers).
 */

export type DecisionKind = 'permission' | 'answer' | 'respond' | 'review' | 'card' | 'failed'

export interface DecisionRecord {
  runId: string
  projectId: string
  projectName: string
  task: ActivityRun
  kind: DecisionKind
  stateLabel: string
  tone: AttentionTone
  /** Unwrapped blocking reason: full question, review summary, error line, or wait reason. */
  blockingReason: string
  /** Timestamp the blocking state started, for live waiting age. */
  ageSince?: string | undefined
  actionLabel: 'Answer' | 'Respond' | 'Review' | 'Resolve' | 'Inspect' | 'Open task'
}

export type WorkingTier = 'running' | 'waiting' | 'queued' | 'retained'

export interface WorkingRecord {
  runId: string
  projectId: string
  projectName: string
  task: ActivityRun
  tier: WorkingTier
}

export interface ActivityPartition {
  attention: DecisionRecord[]
  working: WorkingRecord[]
}

export interface ProjectGroup<T> {
  projectId: string
  projectName: string
  items: T[]
}

const WORKING_PRIORITY: Record<WorkingTier, number> = {
  running: 0,
  waiting: 1,
  queued: 2,
  retained: 3,
}

const QUEUED_RUNGS = new Set(['queued', 'waiting-for-capacity'])

/** True when a root task belongs in the top Attention queue rather than the compact Working list. */
export function isAttentionTask(task: ActivityRun): boolean {
  if ((task.openCards?.length ?? 0) > 0) return true
  if (task.status === 'review' || task.status === 'failed') return true
  if (task.rung === 'failed') return true
  return isLiveStatus(task.status) && rungNeedsYou(task.rung)
}

function decisionPriority(record: DecisionRecord): number {
  if (record.kind === 'permission') return 0
  if (record.kind === 'answer') return 1
  if (record.kind === 'respond') return 2
  if (record.kind === 'card') {
    const cards = record.task.openCards ?? []
    if (cards.some((card) => card.blocking)) return 3
    if (cards.some((card) => card.authority === 'operator')) return 5
    return 6
  }
  if (record.kind === 'review') return 4
  return 7
}

/** An open blocking `question` card is the agent's question (`squawk_ask` lives in its card,
 *  hearsay-tools/squawk#5226): the row says `Needs answer`, as a question wait did. */
function questionCardDecision(
  base: Pick<DecisionRecord, 'runId' | 'projectId' | 'projectName' | 'task'>,
  card: NonNullable<ActivityRun['openCards']>[number],
): DecisionRecord {
  const { task } = base
  return {
    ...base,
    kind: 'answer',
    stateLabel: 'Needs answer',
    tone: 'pending',
    blockingReason: card.title,
    ageSince: (task.wait && 'since' in task.wait ? task.wait.since : undefined) ?? task.startedAt ?? task.createdAt,
    actionLabel: 'Answer',
  }
}

function cardDecision(
  base: Pick<DecisionRecord, 'runId' | 'projectId' | 'projectName' | 'task'>,
): DecisionRecord {
  const cards = base.task.openCards ?? []
  const question = cards.find((card) => card.kind === 'question' && card.blocking)
  if (question) return questionCardDecision(base, question)
  const count = cards.length
  const lead = cards.find((card) => card.blocking)
    ?? cards.find((card) => card.authority === 'operator')
    ?? cards[0]
  const extra = count > 1 ? ` (+${count - 1} more)` : ''
  return {
    ...base,
    kind: 'card',
    stateLabel: count === 1 ? 'Action needed' : `${count} actions`,
    tone: 'pending',
    blockingReason: lead ? `${lead.title}${extra}` : 'Action item waiting for your confirmation.',
    ageSince: base.task.finishedAt ?? base.task.startedAt ?? base.task.createdAt,
    actionLabel: 'Resolve',
  }
}

function humanDecision(
  base: Pick<DecisionRecord, 'runId' | 'projectId' | 'projectName' | 'task'>,
): DecisionRecord {
  const { task } = base
  const humanWait = task.wait?.kind === 'human' ? task.wait : undefined
  if (humanWait?.detail.reason === 'question') {
    return {
      ...base,
      kind: 'answer',
      stateLabel: 'Needs answer',
      tone: 'pending',
      blockingReason: humanWait.detail.question ?? 'The agent asked a question and is waiting for your answer.',
      ageSince: humanWait.since,
      actionLabel: 'Answer',
    }
  }
  if (humanWait?.detail.reason === 'budget') {
    const queued = humanWait.detail.queuedMessages
    return {
      ...base,
      kind: 'respond',
      stateLabel: 'Needs you',
      tone: 'pending',
      blockingReason: queued
        ? `Automatic wakes used up · ${queued} queued ${queued === 1 ? 'message' : 'messages'} waiting.`
        : 'Automatic wakes used up.',
      ageSince: humanWait.since,
      actionLabel: 'Respond',
    }
  }
  return {
    ...base,
    kind: 'respond',
    stateLabel: 'Needs you',
    tone: 'pending',
    blockingReason: 'Your turn to reply or finish the task.',
    ageSince: humanWait?.since ?? task.startedAt ?? task.createdAt,
    actionLabel: 'Respond',
  }
}

function liveNeedsYouDecision(
  base: Pick<DecisionRecord, 'runId' | 'projectId' | 'projectName' | 'task'>,
): DecisionRecord {
  if (base.task.wait?.kind !== 'human' && (base.task.openCards?.length ?? 0) > 0) {
    return cardDecision(base)
  }
  return humanDecision(base)
}

function decisionFor(project: Pick<ActivityProject, 'projectId' | 'name'>, task: ActivityRun): DecisionRecord {
  const base = { runId: task.runId, projectId: project.projectId, projectName: project.name, task }
  const settledAge = task.finishedAt ?? task.startedAt ?? task.createdAt
  if (task.rung === 'needs-permission') {
    const waitSince = task.wait && 'since' in task.wait ? task.wait.since : undefined
    return {
      ...base,
      kind: 'permission',
      stateLabel: 'Needs permission',
      tone: 'pending',
      blockingReason: 'Waiting for permission approval before continuing.',
      ageSince: waitSince ?? task.startedAt ?? task.createdAt,
      actionLabel: 'Open task',
    }
  }
  if (task.status === 'review' || task.rung === 'needs-review') {
    return {
      ...base,
      kind: 'review',
      stateLabel: 'Needs review',
      tone: 'info',
      blockingReason: 'Changes are ready for review before anything lands.',
      ageSince: settledAge,
      actionLabel: 'Review',
    }
  }
  if (isLiveStatus(task.status) && task.rung === 'needs-you') {
    return liveNeedsYouDecision(base)
  }
  if ((task.openCards?.length ?? 0) > 0 && task.status !== 'failed' && task.rung !== 'failed') {
    return cardDecision(base)
  }
  if (task.status === 'failed' || task.rung === 'failed') {
    return {
      ...base,
      kind: 'failed',
      stateLabel: 'Failed',
      tone: 'danger',
      blockingReason: task.error ?? 'Task stopped with an error.',
      ageSince: settledAge,
      actionLabel: 'Inspect',
    }
  }
  return humanDecision(base)
}

function workingTierOf(task: ActivityRun): WorkingTier {
  if (!isLiveStatus(task.status)) return 'retained'
  if (task.rung === 'running') return 'running'
  if (QUEUED_RUNGS.has(task.rung)) return 'queued'
  return 'waiting'
}

const parsedTime = (iso: string | undefined): number => {
  if (!iso) return Number.POSITIVE_INFINITY
  const value = Date.parse(iso)
  return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value
}

/** Partition every readable project's tasks into priority-ordered Attention and compact Working lists. */
export function partitionActivity(projects: readonly ActivityProject[]): ActivityPartition {
  const attention: DecisionRecord[] = []
  const working: WorkingRecord[] = []
  for (const project of projects) {
    for (const task of project.tasks) {
      if (isAttentionTask(task)) {
        attention.push(decisionFor(project, task))
      } else {
        working.push({
          runId: task.runId,
          projectId: project.projectId,
          projectName: project.name,
          task,
          tier: workingTierOf(task),
        })
      }
    }
  }
  attention.sort((a, b) =>
    decisionPriority(a) - decisionPriority(b)
    || parsedTime(a.ageSince) - parsedTime(b.ageSince)
    || a.runId.localeCompare(b.runId),
  )
  working.sort((a, b) => WORKING_PRIORITY[a.tier] - WORKING_PRIORITY[b.tier])
  return { attention, working }
}

/** Group Attention or Working records by project, preserving the caller's project order. */
export function groupByProject<T extends { projectId: string; projectName: string }>(
  items: readonly T[],
  projectOrder: readonly string[],
): ProjectGroup<T>[] {
  const buckets = new Map<string, ProjectGroup<T>>()
  for (const item of items) {
    const existing = buckets.get(item.projectId)
    if (existing) existing.items.push(item)
    else buckets.set(item.projectId, { projectId: item.projectId, projectName: item.projectName, items: [item] })
  }
  const rank = new Map(projectOrder.map((id, index) => [id, index]))
  return [...buckets.values()].sort((a, b) => {
    const rankA = rank.get(a.projectId) ?? Number.MAX_SAFE_INTEGER
    const rankB = rank.get(b.projectId) ?? Number.MAX_SAFE_INTEGER
    return rankA - rankB || a.projectName.localeCompare(b.projectName)
  })
}

/** Polite announcement when new Attention items arrive after the initial mount, without shifting focus. */
export function newAttentionAnnouncement(
  previousIds: ReadonlySet<string> | undefined,
  next: readonly DecisionRecord[],
): string | undefined {
  if (previousIds === undefined) return undefined
  const added = next.filter((item) => !previousIds.has(item.runId))
  if (added.length === 0) return undefined
  if (added.length === 1) return `New item needs your decision: ${added[0]!.task.title}`
  return `${added.length} new items need your decision`
}
