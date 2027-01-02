import type {
  CockpitTaskRowLabel,
  DiffStat,
  HostState,
  ProcessUsage,
  RunIndexEntry,
  RunStatePreview,
  RunSummary,
  RunnersResponse,
} from '@open-mercato/cezar-api-client'
import { attentionCardsOf } from '@open-mercato/cezar-api-client/contract/cards'
import { isUsageLimitHold } from '@open-mercato/cezar-api-client/contract/waits'

import { removedRunnerLabel } from '@open-mercato/cezar-api-client/contract/runner'
import { runnerDisplayName, runnerEntry } from '@/api/runners'
import { deriveAttention, needsYou, type Attention } from '@/lib/attention'
import { compactTokens } from '@/lib/format'
import type { GlobalTask } from '@/lib/global-tasks'
import { hostProjectHref, hostTaskHref } from '@/lib/host-context'
import { runningWatchingPrNumber } from '@/lib/pr-watch-display'
import { scopeTo } from '@/lib/project-router'
import { canBeUnread, isUnread } from '@/lib/read-state'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'
import { isOwnedWorker, runTitle } from '@/lib/task-groups'
import {
  formatCost,
  scheduledResume,
  taskReferences,
  usageCells,
  workflowLabel,
  type TaskReference,
} from '@/lib/tasks-table'

/**
 * Unified task row model shared by Project Tasks, Global Tasks, and mobile task cards
 * (hearsay-tools/squawk#4377). Every list surface projects into this shape once so field
 * derivation, urgent 1-line previews, automation badges, runner/model metadata, and telemetry
 * summaries never drift between routes or breakpoints.
 */
/**
 * Stable row key for lists, focus restoration, and cache lookups:
 * - remote host row: `host:<hostId>/<projectId>/<runId>`
 * - local cross-project row: `<projectId>/<runId>`
 * - single-project row: `<runId>`
 */
export function taskRowKey(projectId: string | undefined, runId: string, hostId?: string | undefined): string {
  if (hostId !== undefined) return `host:${hostId}/${projectId ?? ''}/${runId}`
  return projectId !== undefined ? `${projectId}/${runId}` : runId
}

export interface TaskRowModel {
  /** Stable key across single-project, local cross-project, and multi-host lists. */
  key: string
  runId: string
  /** Remote host id for rows fetched from a saved host; `undefined` for local rows. */
  hostId?: string | undefined
  /** Display label of the remote host; `undefined` for local rows. */
  hostLabel?: string | undefined
  /** True when the remote host is disconnected and showing cached rows. */
  hostStale?: boolean | undefined
  /** Supervisor state of the remote host. */
  hostState?: HostState | undefined
  /** True when `href`/`projectHref` navigate via a full page load (`/h/<hostId>/…`). */
  fullPageNav?: boolean | undefined
  projectId?: string | undefined
  projectName?: string | undefined
  projectHref?: string | undefined
  tags: readonly string[]
  run: RunSummary
  href: string
  title: string
  isWorker: boolean
  unread: boolean
  canToggleRead: boolean
  attention: Attention
  status: StatusPresentation
  urgent: boolean
  /** Open or submitting supervisor cards attached to the run (0 when none). */
  openCardCount: number
  /** Title of the lead open supervisor card for static badge tooltips. */
  firstOpenCardTitle?: string | undefined
  scheduled?: { label: string; title: string } | undefined
  pinned: boolean
  queuePosition: number | null
  /** Server-projected plugin task-row labels rendered as pills on this row. */
  rowLabels: readonly CockpitTaskRowLabel[]
  /** Canonical Runner · Model metadata line. */
  runnerModel?: string | undefined
  runnerEntry?: RunnersResponse['runners'][number] | undefined
  /** Concise 1-line preview for urgent (`Needs you`) or failed runs. */
  statePreview?: RunStatePreview | undefined
  workflow: string
  branch?: string | undefined
  diffStat?: DiffStat | undefined
  references: readonly TaskReference[]
  repoBase?: string | undefined
  startedAt: string
  /** Short explicit label for the row's telemetry trigger button. */
  usageSummary: string
  hasUsageData: boolean
  /** Snapshot usage attached to index rows (Project Tasks reads live SSE samples on open). */
  snapshotUsage?: ProcessUsage | undefined
  /** True when the run can be archived or restored from a row action. */
  canArchive: boolean
  /** True when the agent called `squawk_done` while a standing PR watch keeps the run open until merge. */
  pendingFinish: boolean
  /** PR number when a `running` task still has an active Standing PR Watch armed. */
  watchingPrNumber?: number | undefined
}

const ARCHIVABLE_STATUSES: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled'])

function clampOneLine(text: string, max = 240): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= max) return collapsed
  return `${collapsed.slice(0, max - 1).trimEnd()}…`
}

/** Resolve a concise 1-line preview from `run.statePreview`, with safe fallback for older summaries. */
export function resolveStatePreview(run: RunSummary, attention: Attention): RunStatePreview | undefined {
  if (run.statePreview) return run.statePreview
  if (!run.archived) {
    if (run.hasPendingPermission) return { kind: 'permission', text: 'Permission requested' }
    if (attention.rung === 'needs-you') return { kind: 'ask', text: 'Waiting for your reply' }
    if (run.status === 'review') return { kind: 'review', text: 'Ready for review' }
  }
  if (run.status === 'failed' && !isUsageLimitHold(run) && run.error) {
    const text = clampOneLine(run.error)
    if (text) return { kind: 'error', text }
  }
  return undefined
}

/** Canonical `Runner · Model` string, reading display names from `useRunners()` metadata. */
export function formatRunnerModel(
  run: Pick<RunSummary, 'runner' | 'model' | 'removedRunner'>,
  runners: RunnersResponse | undefined,
): string | undefined {
  const runner = run.removedRunner ? removedRunnerLabel(run.removedRunner) : run.runner && runnerDisplayName(runners, run.runner)
  const model = run.model?.trim() || undefined
  if (runner && model) return `${runner} · ${model}`
  return runner ?? model
}

function tokenAndCostSummary(
  run: RunSummary,
  opts: { showTokens: boolean; showCost: boolean },
): string[] {
  const parts: string[] = []
  const hasTokens = opts.showTokens && (run.inputTokens !== undefined || run.outputTokens !== undefined)
  const totalTokens = hasTokens ? (run.inputTokens ?? 0) + (run.outputTokens ?? 0) : 0
  if (totalTokens > 0) parts.push(compactTokens(totalTokens))
  const cost = opts.showCost ? formatCost(run.costUsd) : ''
  if (cost) parts.push(cost)
  return parts
}

function hasRecordedTelemetry(run: RunSummary, cpuText: string, memText: string): boolean {
  return (
    run.inputTokens !== undefined ||
    run.outputTokens !== undefined ||
    run.costUsd !== undefined ||
    Boolean(cpuText || memText || run.branch)
  )
}

/** Compact label for the explicit telemetry trigger button on a row. */
export function formatUsageSummary(
  run: RunSummary,
  sample: ProcessUsage | undefined,
  opts: { showTokens: boolean; showCost: boolean },
): { label: string; hasData: boolean } {
  const parts = tokenAndCostSummary(run, opts)
  const cells = usageCells(run, sample)
  if (parts.length < 2 && cells.cpu.kind === 'live' && cells.cpu.text) {
    parts.push(cells.cpu.text)
  } else if (parts.length === 0 && cells.mem.text) {
    parts.push(cells.mem.text)
  }
  return {
    label: parts.length > 0 ? parts.join(' · ') : 'Usage',
    hasData: parts.length > 0 || hasRecordedTelemetry(run, cells.cpu.text, cells.mem.text),
  }
}

export interface ProjectTaskModelOptions {
  run: RunSummary
  queuePosition?: number | null
  runners?: RunnersResponse | undefined
  repoBase?: string | undefined
  now?: number | undefined
  showTokens?: boolean
  showCost?: boolean
}

export function projectRunToTaskModel({
  run,
  queuePosition = null,
  runners,
  repoBase,
  now,
  showTokens = true,
  showCost = true,
}: ProjectTaskModelOptions): TaskRowModel {
  const attention = deriveAttention(run)
  const status = runStatusPresentation(run, attention)
  const scheduled = scheduledResume(run, now === undefined ? undefined : new Date(now))
  const usage = formatUsageSummary(run, run.usage, { showTokens, showCost })
  const openCards = run.archived ? [] : attentionCardsOf(run)
  const leadCard = openCards.find((card) => card.blocking)
    ?? openCards.find((card) => card.authority === 'operator')
    ?? openCards[0]
  return {
    key: run.id,
    runId: run.id,
    tags: [],
    run,
    href: `/tasks/${run.id}`,
    title: runTitle(run),
    isWorker: isOwnedWorker(run),
    unread: isUnread(run),
    canToggleRead: canBeUnread(run),
    attention,
    status,
    urgent: needsYou(run),
    openCardCount: openCards.length,
    firstOpenCardTitle: leadCard?.title,
    scheduled,
    pinned: Boolean(run.pinned),
    queuePosition,
    rowLabels: run.cockpitRowLabels?.filter(label => !label.sidebarOnly) ?? [],
    runnerModel: formatRunnerModel(run, runners),
    runnerEntry: run.runner && !run.removedRunner ? runnerEntry(runners, run.runner) : undefined,
    statePreview: resolveStatePreview(run, attention),
    workflow: workflowLabel(run),
    branch: run.branch,
    diffStat: run.diffStat,
    references: taskReferences(run, repoBase),
    repoBase,
    startedAt: run.startedAt ?? run.createdAt,
    usageSummary: usage.label,
    hasUsageData: usage.hasData,
    snapshotUsage: run.usage,
    canArchive: run.archived || ARCHIVABLE_STATUSES.has(run.status),
    pendingFinish: Boolean(run.pendingFinish),
    watchingPrNumber: runningWatchingPrNumber(run),
  }
}

export interface GlobalTaskModelOptions {
  task: GlobalTask
  queuePosition?: number | null
  runners?: RunnersResponse | undefined
  now?: number | undefined
  showTokens?: boolean
  showCost?: boolean
}

function toPathString(to: ReturnType<typeof scopeTo>): string {
  return typeof to === 'string' ? to : (to.pathname ?? '')
}

interface CachedGlobalTaskModel {
  queuePosition: number | null
  runners: RunnersResponse | undefined
  showTokens: boolean
  showCost: boolean
  dayKey: string
  model: TaskRowModel
}

const globalTaskModelCache = new WeakMap<GlobalTask, CachedGlobalTaskModel>()

/** Midnight of a local day. A row reads the clock only to tell today's resume time from another
 *  day's, so models built from this stay the same between two ticks of the page's clock. */
export function startOfLocalDay(ms: number): number {
  return new Date(ms).setHours(0, 0, 0, 0)
}

function localDayKey(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function cachedGlobalModelMatches(
  cached: CachedGlobalTaskModel | undefined,
  inputs: Omit<CachedGlobalTaskModel, 'model'>,
): cached is CachedGlobalTaskModel {
  return Boolean(
    cached &&
    cached.queuePosition === inputs.queuePosition &&
    cached.runners === inputs.runners &&
    cached.showTokens === inputs.showTokens &&
    cached.showCost === inputs.showCost &&
    cached.dayKey === inputs.dayKey,
  )
}

function hostModelFields(task: GlobalTask): Partial<TaskRowModel> {
  if (task.hostId === undefined) return {}
  return {
    hostId: task.hostId,
    hostLabel: task.hostLabel ?? task.hostId,
    hostStale: Boolean(task.hostStale),
    hostState: task.hostState,
    fullPageNav: true,
  }
}

export function globalTaskToTaskModel({
  task,
  queuePosition = null,
  runners,
  now,
  showTokens = true,
  showCost = true,
}: GlobalTaskModelOptions): TaskRowModel {
  const run: RunIndexEntry = task.run
  const effectiveNow = isUsageLimitHold(run) ? (now ?? Date.now()) : undefined
  const dayKey = effectiveNow === undefined ? '' : localDayKey(effectiveNow)
  const inputs = { queuePosition, runners, showTokens, showCost, dayKey }
  const cached = globalTaskModelCache.get(task)
  if (cachedGlobalModelMatches(cached, inputs)) return cached.model

  const base = projectRunToTaskModel({
    run,
    queuePosition,
    runners: task.hostId === undefined ? runners : undefined,
    repoBase: task.project?.repoUrl,
    now: effectiveNow,
    showTokens,
    showCost,
  })
  const remoteHost = task.hostId !== undefined
  const model: TaskRowModel = {
    ...base,
    key: taskRowKey(run.projectId, run.id, task.hostId),
    ...hostModelFields(task),
    projectId: run.projectId,
    projectName: task.projectName,
    projectHref: remoteHost ? hostProjectHref(task.hostId!, run.projectId) : toPathString(scopeTo(run.projectId, '/')),
    tags: task.tags,
    href: remoteHost
      ? hostTaskHref(task.hostId!, run.projectId, run.id)
      : toPathString(scopeTo(run.projectId, `/tasks/${run.id}`)),
    references: taskReferences(run, task.project?.repoUrl, run.projectId),
  }
  globalTaskModelCache.set(task, { ...inputs, model })
  return model
}
