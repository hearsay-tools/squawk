import type { ActivityCheckBucket, ActivityPrProgress, ActivityRun, ActivityWait, ActivityWorker } from '@open-mercato/cezar-api-client/contract/activity'

import { attentionOfRung, type AttentionTone } from '@/lib/attention'
import { formatPrWatchSnapshotFacts } from '@open-mercato/cezar-api-client/contract/ci-wait'

import { clockOf, counter, since, span } from './activity-format'

/**
 * The now box (spec 2026-11-05-live-activity-view, "What the user sees", the state table): what a
 * card says its task is doing or waiting for. Pure: the same snapshot and `now` give the same box.
 */

/** Which glyph leads the box. The view maps each to a lucide icon. */
export type NowIcon =
  | 'tool' | 'user' | 'workers' | 'reply' | 'peer' | 'subagents' | 'ci' | 'merge' | 'feedback' | 'command'
  | 'timer' | 'pause' | 'queued' | 'review' | 'failed' | 'done' | 'cancelled'

export interface NowBox {
  verb: string
  tone: AttentionTone
  icon: NowIcon
  main: string
  /** The main line is a tool call title, set in the mono face. */
  mono?: true
  detail?: string
  /** The base of the live age counter beside the verb. */
  since?: string
  /** Workers settled over workers named, 0 to 1. */
  bar?: number
  /** One segment for each check, in name order. */
  checks?: ActivityPrProgress['checks']
  /** A truncated check list: the checks outside it, as one more segment in the worst tone. */
  overflow?: CheckOverflow
  /** The segments in words, for screen readers: "6 passed, 1 failed, 2 pending". */
  checkSummary?: string
  /** True when the agent called `squawk_done` while a standing PR watch waits for merge. */
  pendingFinish?: true
  /** Concise live snapshot facts from a Standing PR Watch (review decision, threads, queue). */
  watchFacts?: string[]
  /** The button under the box: Answer opens the question, Open the task. */
  action?: 'answer' | 'open'
}

export interface NowContext {
  now: number
  /** A task's display title; the view falls back to "a task" for an id it cannot name. */
  titleOf: (runId: string) => string
}

/** A tool call that ended this long ago no longer names what the task is doing. */
export const THINKING_AFTER_MS = 10_000

const LIVE = new Set(['queued', 'running', 'waiting'])
const SETTLED_VERB: Record<string, string> = { review: 'Needs review', failed: 'Failed', done: 'Done', cancelled: 'Cancelled' }
const SETTLED_ICON: Record<string, NowIcon> = { review: 'review', failed: 'failed', done: 'done', cancelled: 'cancelled' }

export const isLiveStatus = (status: string) => LIVE.has(status)

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const toneOf = (run: Pick<ActivityRun, 'rung'>) => attentionOfRung(run.rung).tone
const deadlineDetail = (deadline: string | undefined, word = 'Deadline') => (deadline ? `${word} ${clockOf(deadline)}` : undefined)

/** "From <task>" or "From N tasks", and the peer wait's "For …". */
function namesLine(lead: string, runIds: readonly string[], ctx: NowContext): string {
  if (runIds.length === 1 && runIds[0] !== undefined) return `${lead} ${ctx.titleOf(runIds[0])}`
  return `${lead} ${plural(runIds.length, 'task')}`
}

function doing(run: ActivityRun, ctx: NowContext): NowBox {
  const tool = run.tool
  const base = { verb: 'Running', tone: toneOf(run), icon: 'tool' as const }
  const ended = tool?.endedAt !== undefined && since(tool.endedAt, ctx.now) > THINKING_AFTER_MS
  if (tool === undefined) return { ...base, main: 'Thinking', ...(run.startedAt ? { since: run.startedAt } : {}) }
  const detail = `Last tool ${span(since(tool.endedAt ?? tool.startedAt, ctx.now))} ago`
  if (ended) return { ...base, main: 'Thinking', detail, since: tool.endedAt ?? tool.startedAt }
  return { ...base, main: tool.title, mono: true, detail, since: tool.startedAt }
}

function needsYou(run: ActivityRun, wait: Extract<ActivityWait, { kind: 'human' | 'card' }> | undefined): NowBox {
  const base = { verb: 'Needs you', tone: toneOf(run), icon: 'user' as const, ...(wait ? { since: wait.since } : {}) }
  if (wait?.kind === 'card') {
    return { ...base, main: plural(wait.detail.count, 'action card'), action: 'open' }
  }
  if (wait?.detail.reason === 'question') {
    return wait.detail.question ? { ...base, main: wait.detail.question, action: 'answer' } : { ...base, main: 'Your turn', action: 'answer' }
  }
  if (wait?.detail.reason === 'budget') {
    const queued = wait.detail.queuedMessages
    return { ...base, main: queued ? `Automatic wakes used up · ${plural(queued, 'message')} queued` : 'Automatic wakes used up', action: 'open' }
  }
  return { ...base, main: 'Your turn', action: 'open' }
}

/** The record holds only `hasPendingPermission`, never the tool it asks about. */
function permission(run: ActivityRun): NowBox {
  return { verb: 'Needs permission', tone: toneOf(run), icon: 'user', main: 'Approval required', action: 'open' }
}

function workers(run: ActivityRun, wait: Extract<ActivityWait, { kind: 'workers' }>, ctx: NowContext): NowBox {
  const { owed, total, settled, replies, mode, recipientRunIds } = wait.detail
  const bar = total > 0 ? settled / total : 0
  const base = { tone: toneOf(run), since: wait.since }
  if (replies) {
    // A reply wait whose requests name no recipient the read model could resolve says so plainly.
    const main = recipientRunIds.length > 0 ? namesLine('From', recipientRunIds, ctx) : 'Waiting for replies'
    return { ...base, verb: 'Waiting for reply', icon: 'reply', main, ...defined('detail', deadlineDetail(wait.deadline, 'Reply due')) }
  }
  const mixed = recipientRunIds.length > 0
  const main = mixed ? `${owed} owed · ${settled} settled` : mode ? `${MODE_WORD[mode]} of ${total} · ${settled} settled` : `${owed} owed`
  return { ...base, verb: 'Waiting for workers', icon: 'workers', main, bar, ...defined('detail', deadlineDetail(wait.deadline)) }
}

const MODE_WORD = { one: 'One', any: 'Any', all: 'All' } as const

function checksLine(wait: Extract<ActivityWait, { kind: 'pr' }>): string {
  const counts = wait.detail.counts
  if (counts === undefined) return `PR ${wait.detail.number} checks`
  const counted = counts.pass + counts.fail + counts.pending
  return `PR ${wait.detail.number} checks · ${counts.pass} of ${counted} passed`
}

export interface CheckOverflow {
  count: number
  /** The worst bucket among the unlisted checks: fail, then pending, then pass, then skipped. */
  bucket: ActivityCheckBucket
}

const WORST_FIRST: readonly ActivityCheckBucket[] = ['fail', 'pending', 'pass', 'skipping', 'cancel']

/** The "+N" segment of a truncated list: N from `counts` minus the listed checks. */
export function checkOverflow(wait: Extract<ActivityWait, { kind: 'pr' }>): CheckOverflow | undefined {
  const { counts, checks = [], truncated } = wait.detail
  if (!truncated || counts === undefined) return undefined
  const unlisted = (bucket: ActivityCheckBucket) => Math.max(0, counts[bucket] - checks.filter((check) => check.bucket === bucket).length)
  const count = WORST_FIRST.reduce((sum, bucket) => sum + unlisted(bucket), 0)
  const bucket = WORST_FIRST.find((candidate) => unlisted(candidate) > 0)
  return count > 0 && bucket ? { count, bucket } : undefined
}

const SUMMARY_WORDS: readonly (readonly [ActivityCheckBucket, string])[] = [['pass', 'passed'], ['fail', 'failed'], ['pending', 'pending'], ['skipping', 'skipped'], ['cancel', 'cancelled']]

/** Every check by bucket, in words, from `counts` (or the list before the first count), and the
 *  checks a truncated list leaves out. */
export function checkSummary(wait: Extract<ActivityWait, { kind: 'pr' }>): string | undefined {
  const { counts, checks } = wait.detail
  const count = (bucket: ActivityCheckBucket) => counts ? counts[bucket] : (checks ?? []).filter((check) => check.bucket === bucket).length
  const parts = SUMMARY_WORDS.filter(([bucket]) => count(bucket) > 0).map(([bucket, word]) => `${count(bucket)} ${word}`)
  const overflow = checkOverflow(wait)
  if (overflow) parts.push(`+${overflow.count} more not listed`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function sortedChecks(wait: Extract<ActivityWait, { kind: 'pr' }>): ActivityPrProgress['checks'] | undefined {
  return wait.detail.checks ? [...wait.detail.checks].sort((a, b) => a.name.localeCompare(b.name)) : undefined
}

function checkFields(wait: Extract<ActivityWait, { kind: 'pr' }>): Pick<NowBox, 'checks' | 'overflow' | 'checkSummary'> {
  return {
    ...defined('checks', sortedChecks(wait)),
    ...defined('overflow', checkOverflow(wait)),
    ...defined('checkSummary', checkSummary(wait)),
  }
}

function isStandingPrWait(wait: Extract<ActivityWait, { kind: 'pr' }>): boolean {
  return Boolean(wait.detail.watchId || (wait.detail.wakeOn && wait.detail.wakeOn.length > 0) || wait.detail.pendingFinish)
}

function pullRequest(run: ActivityRun, wait: Extract<ActivityWait, { kind: 'pr' }>): NowBox {
  const base = { tone: toneOf(run), since: wait.since, ...defined('detail', deadlineDetail(wait.deadline)) }
  if (!isStandingPrWait(wait)) {
    if (wait.detail.target !== 'checks') return { ...base, verb: 'Waiting for merge', icon: 'merge', main: `PR ${wait.detail.number}` }
    return { ...base, verb: 'Waiting for CI', icon: 'ci', main: checksLine(wait), ...checkFields(wait) }
  }
  const checks = checkFields(wait)
  if (wait.detail.pendingFinish) {
    const facts = formatPrWatchSnapshotFacts(wait.detail, { includeChecks: true })
    return {
      ...base,
      verb: 'Waiting for merge',
      icon: 'merge',
      main: `PR #${wait.detail.number}`,
      pendingFinish: true,
      ...(facts.length > 0 ? { watchFacts: facts } : {}),
      ...checks,
    }
  }
  // A standing watch's verb follows the rung its stored observation gives (hearsay-tools/squawk#5288).
  const watched = STANDING_PR_VERB[run.rung]
  if (!watched) return wait.detail.target === 'checks'
    ? { ...base, verb: 'Waiting for CI', icon: 'ci', main: checksLine(wait), ...checks }
    : { ...base, verb: 'Waiting for merge', icon: 'merge', main: `PR #${wait.detail.number}`, ...checks }
  const facts = formatPrWatchSnapshotFacts(wait.detail, { includeChecks: watched.icon !== 'ci' })
  return {
    ...base,
    verb: watched.verb,
    icon: watched.icon,
    main: watched.icon === 'ci' ? checksLine(wait) : `PR #${wait.detail.number}`,
    ...(facts.length > 0 ? { watchFacts: facts } : {}),
    ...checks,
  }
}

/** The Activity verb and icon of each rung a standing PR watch can sit on. */
const STANDING_PR_VERB: Partial<Record<ActivityRun['rung'], { verb: string, icon: NowIcon }>> = {
  'waiting-for-ci': { verb: 'Waiting for CI', icon: 'ci' },
  'waiting-for-merge': { verb: 'Waiting for merge', icon: 'merge' },
  'waiting-for-feedback': { verb: 'Waiting for feedback', icon: 'feedback' },
  monitoring: { verb: 'Watching PR', icon: 'timer' },
}

function defined<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
}

/** A task parked on a timer: the word its task row uses. */
const TIMER_VERB = 'Monitoring'

function parked(run: ActivityRun, wait: ActivityWait, ctx: NowContext): NowBox | undefined {
  const tone = toneOf(run)
  switch (wait.kind) {
    case 'workers': return workers(run, wait, ctx)
    case 'peers': return { verb: 'Waiting for a peer', tone, icon: 'peer', since: wait.since, main: namesLine('For', wait.detail.peerRunIds, ctx), detail: `Deadline ${clockOf(wait.deadline)}` }
    case 'subagents': return { verb: 'Waiting for subagents', tone, icon: 'subagents', since: wait.since, main: plural(wait.detail.running, 'native subagent'), detail: `Deadline ${clockOf(wait.deadline)}` }
    case 'pr': return pullRequest(run, wait)
    case 'process': return { verb: 'Waiting for command', tone, icon: 'command', since: wait.since, main: wait.detail.note ?? `Process ${wait.detail.pid}`, detail: `Deadline ${clockOf(wait.deadline)}` }
    case 'plugin': return { verb: 'Waiting', tone, icon: 'timer', since: wait.since, main: wait.detail.summary, ...defined('detail', deadlineDetail(wait.deadline)) }
    case 'timer': return { verb: TIMER_VERB, tone, icon: 'timer', since: wait.since, main: wait.detail.note ?? 'Timer', detail: `Wakes ${clockOf(wait.detail.wakeAt)} · in ${counter(-since(wait.detail.wakeAt, ctx.now))}` }
    case 'usage-limit': return paused(run, wait.detail.resumeAt, ctx)
    case 'human':
    case 'card': return undefined
  }
}

function paused(run: ActivityRun, resumeAt: string, ctx: NowContext): NowBox {
  const at = Date.parse(resumeAt)
  const detail = Number.isNaN(at) ? `Resumes ${resumeAt}` : `Resumes ${clockOf(resumeAt)} · in ${counter(at - ctx.now)}`
  return { verb: 'Usage limit', tone: toneOf(run), icon: 'pause', main: 'Paused until reset', detail }
}

function queued(run: ActivityRun): NowBox {
  const start = run.wait && 'since' in run.wait ? run.wait.since : run.startedAt
  return { verb: 'Queued', tone: toneOf(run), icon: 'queued', main: 'Waiting for a free slot', ...(start ? { since: start } : {}) }
}

function settledBox(run: ActivityRun | ActivityWorker, main: string): NowBox {
  return { verb: SETTLED_VERB[run.status] ?? run.status, tone: toneOf(run), icon: SETTLED_ICON[run.status] ?? 'done', main }
}

/** The open workers of a settled root: "1 live worker", "1 worker in review" or "1 live worker · 1 in review". */
function openWorkersText(workers: readonly ActivityWorker[]): string {
  const live = workers.filter((worker) => isLiveStatus(worker.status)).length
  const inReview = workers.filter((worker) => worker.status === 'review').length
  if (inReview === 0) return plural(live, 'live worker')
  return live === 0 ? `${plural(inReview, 'worker')} in review` : `${plural(live, 'live worker')} · ${inReview} in review`
}

/** The root card's box: one row of the state table, or the retained-root row (D8). */
export function rootNow(run: ActivityRun, ctx: NowContext): NowBox {
  if (!isLiveStatus(run.status)) return settledBox(run, openWorkersText(run.workers))
  return liveNow(run, ctx)
}

function liveNow(run: ActivityRun, ctx: NowContext): NowBox {
  const wait = run.wait
  switch (run.rung) {
    case 'running': return doing(run, ctx)
    case 'needs-permission': return permission(run)
    case 'needs-you': return needsYou(run, wait?.kind === 'human' || wait?.kind === 'card' ? wait : undefined)
    case 'usage-limit': return wait?.kind === 'usage-limit' ? paused(run, wait.detail.resumeAt, ctx) : { verb: 'Usage limit', tone: toneOf(run), icon: 'pause', main: 'Paused until reset' }
    case 'queued': return queued(run)
    case 'waiting-for-capacity': return { verb: 'Resuming', tone: toneOf(run), icon: 'queued', main: 'No action needed' }
    default: return (wait && parked(run, wait, ctx)) ?? queued(run)
  }
}

/** The one line of a worker row: the state table's short form, a settled worker's row, or the
 *  worker-only "Asks parent" when it has an open request to its parent. */
export interface WorkerLine {
  verb: string
  tone: AttentionTone
  main: string
  mono?: true
  /** Tinted in the family tone: the worker asks its parent. */
  asks?: true
  /** When this state began: the base of the tile's time in state. */
  since?: string
}

export function workerLine(worker: ActivityWorker, ctx: NowContext, askText?: string): WorkerLine {
  const box = workerBox(worker, ctx)
  if (askText !== undefined && isLiveStatus(worker.status)) return { verb: 'Asks parent', tone: toneOf(worker), main: `“${askText}”`, asks: true, ...(box.since ? { since: box.since } : {}) }
  return { verb: box.verb, tone: box.tone, main: box.main, ...(box.mono ? { mono: true as const } : {}), ...(box.since ? { since: box.since } : {}) }
}

function workerBox(worker: ActivityWorker, ctx: NowContext): NowBox {
  switch (worker.status) {
    case 'done': return settledBox(worker, worker.collected ? 'Collected' : 'Ready to collect')
    case 'review': return settledBox(worker, 'Waiting for the parent’s review')
    case 'failed':
    case 'cancelled': return settledBox(worker, worker.error ?? SETTLED_VERB[worker.status] ?? worker.status)
    default: return workerVerb(liveNow({ ...worker, workers: [] }, ctx))
  }
}

/** A worker parked on a timer reads `Waiting`, as the task's Workers roster names it; only a
 *  task's own card says `Monitoring` (hearsay-tools/squawk#5125). */
function workerVerb(box: NowBox): NowBox {
  return box.verb === TIMER_VERB ? { ...box, verb: 'Waiting' } : box
}
