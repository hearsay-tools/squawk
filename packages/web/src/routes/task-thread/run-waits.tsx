import type { ApiRun, Wait } from '@open-mercato/cezar-api-client'
import { computeWaitingOn, prWaitEndsAt } from '@open-mercato/cezar-api-client/contract/waiting-on'

import { shortSha } from '@/components/data-primitives'
import { deriveAttention } from '@/lib/attention'
import { formatPrWatchSummaryFacts, PENDING_FINISH_LABEL } from '@/lib/pr-watch-display'
import { canonicalRungLabel } from '@/lib/status-semantics'
import { isHttpUrl } from '@/lib/utils'
import type { TaskReference } from '@/lib/tasks-table'
import { WatchActions } from './standing-pr-watch'

/**
 * The run's wait details (spec 2026-10-17-unified-waits): every open CI, timer, worker, process,
 * peer, subagent and plugin wait, then the last settled CI observation or the retained recovery error, and the last settled
 * process wait's outcome. Snapshot-only status: none
 * of it starts a browser watcher. Lived in the run header until hearsay-tools/cezarion#1333 moved
 * it into the Session activity card's first row.
 */
type CiWait = Extract<Wait, { kind: 'pr' }>
type TimerWait = Extract<Wait, { kind: 'timer' }>
type TaskWait = Extract<Wait, { kind: 'task' }>
type RequestWait = Extract<Wait, { kind: 'request' }>
type ProcessWait = Extract<Wait, { kind: 'process' }>
type SubagentWait = Extract<Wait, { kind: 'subagent' }>
type PluginWait = Extract<Wait, { kind: 'plugin' }>
type ListedWait = CiWait | TimerWait | TaskWait | RequestWait | ProcessWait | SubagentWait | PluginWait

/** Only these statuses can have a wait in flight; a finished run's leftovers are history. */
const IN_FLIGHT_STATUSES: readonly ApiRun['status'][] = ['running', 'queued', 'waiting']

/** The kinds listed here: CI, timer, task, request, process, subagent and plugin waits. Streamed records were
 *  only checked for `id`. A human wait shows as Needs you and its question card, through the pill, never
 *  in this list. */
function renderableWaits(value: unknown): ListedWait[] {
  return Array.isArray(value)
    ? value.filter((wait): wait is ListedWait => wait?.kind === 'pr' || wait?.kind === 'timer' || wait?.kind === 'task' || wait?.kind === 'request' || wait?.kind === 'process' || wait?.kind === 'subagent' || wait?.kind === 'plugin')
    : []
}

function formatInstant(value: string | undefined) {
  const date = value ? new Date(value) : undefined
  return date && Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(date)
    : undefined
}

/** A resolved wait's result is owed to the agent: mid-turn it waits for the turn end, otherwise
 *  for the wake turn to be admitted. A failed run keeps it until Continue delivers it or Stop
 *  discards it (hearsay-tools/squawk#1238). */
function owedLabel(prefix: string, run: ApiRun) {
  const owed = run.status === 'failed' ? 'not delivered; Continue delivers it, Stop discards it'
    : run.status === 'running' ? 'current turn still working' : 'waiting for capacity'
  return `${prefix} — ${owed}`
}


/** A task, request or subagent wait shows only while open: its result is not owed in a line of its own. */
function owesResult(wait: ListedWait) {
  return wait.kind !== 'task' && wait.kind !== 'request' && wait.kind !== 'subagent'
}

/** What the details would show, or undefined when there is nothing. An in-flight run lists its open
 *  waits and the resolved ones it owes; a failed run lists the resolved ones it holds undelivered.
 *  The settled observation (or the retained recovery error) stays beside an open timer, and gives
 *  way only to a CI wait of its own. */
function waitView(run: ApiRun) {
  const listed = renderableWaits(run.waits)
  const inFlight = IN_FLIGHT_STATUSES.includes(run.status)
  const open = listed.filter(wait => wait.phase === 'open' ? inFlight : wait.phase === 'resolved' && owesResult(wait) && (inFlight || run.status === 'failed'))
  const ciOpen = open.some(wait => wait.kind === 'pr')
  // `lastWaits` is newest last; a settled entry still in `waits` is newer than all of them.
  const settled = [...renderableWaits(run.lastWaits), ...listed.filter(wait => !open.includes(wait) && wait.phase !== 'open')]
  const lastCi = ciOpen ? undefined : settled.filter((wait): wait is CiWait => wait.kind === 'pr').at(-1)
  const error = ciOpen ? undefined : run.lastWaitsError
  // The last process outcome is the agent's to act on; an open process wait takes its place.
  const lastProcess = open.some(wait => wait.kind === 'process') ? undefined
    : settled.filter((wait): wait is ProcessWait => wait.kind === 'process').at(-1)
  return open.length || lastCi || error || lastProcess ? { open, lastCi, error, lastProcess } : undefined
}

/** True when `RunWaitDetails` renders anything for this run. */
export function hasWaitDetails(run: ApiRun): boolean {
  return waitView(run) !== undefined
}

/** Only current CI waits belong beside the live status; settled observations stay in details. */
export function ciWaitReferences(run: ApiRun): TaskReference[] {
  return (waitView(run)?.open ?? []).filter((wait): wait is CiWait => wait.kind === 'pr')
    .map(wait => ({ kind: 'PR', number: wait.prNumber, url: wait.prUrl }))
}

export function RunWaitDetails({ run }: { run: ApiRun }) {
  const view = waitView(run)
  if (!view) return null
  const { open, lastCi, error, lastProcess } = view
  return (
    <div data-slot="open-waits" className="flex min-w-0 flex-col gap-1">
      {open.map(wait => wait.kind === 'pr'
        ? <CiWaitStatus key={wait.id} run={run} wait={wait} />
        : wait.kind === 'task'
          ? (wait.relation === 'peer' ? <PeerWaitStatus key={wait.id} wait={wait} /> : <WorkerWaitStatus key={wait.id} wait={wait} />)
          : wait.kind === 'request'
            ? <WorkerWaitStatus key={wait.id} wait={wait} />
            : wait.kind === 'process'
              ? <ProcessWaitStatus key={wait.id} run={run} wait={wait} />
              : wait.kind === 'subagent'
                ? <SubagentWaitStatus key={wait.id} wait={wait} />
                : wait.kind === 'plugin'
                  ? <PluginWaitStatus key={wait.id} run={run} wait={wait} />
                  : <TimerWaitStatus key={wait.id} run={run} wait={wait} />)}
      {error ? (
        <div data-slot="ci-wait-status" role="status" aria-live="polite" aria-atomic="true"
          className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {error}
        </div>
      ) : lastCi ? <CiWaitStatus run={run} wait={lastCi} settled /> : null}
      {lastProcess ? <ProcessWaitStatus run={run} wait={lastProcess} settled /> : null}
    </div>
  )
}

function openPrWaitLabel(run: ApiRun, wait: CiWait, merge: boolean, noun: string): string {
  if (wait.phase === 'resolved') return owedLabel(`${noun} result ready`, run)
  if (wait.watchId) {
    if (run.pendingFinish?.watchId === wait.watchId) return `Waiting for merge · ${PENDING_FINISH_LABEL}`
    // The rung the watch's stored observation gives, as the task list shows it (hearsay-tools/squawk#5288).
    if (wait.wakeOn?.length) {
      const attention = deriveAttention({ status: 'waiting', waits: [wait] })
      return canonicalRungLabel(attention.rung, attention.label)
    }
  }
  return merge ? 'Waiting for merge' : 'Waiting for CI'
}

function ciWaitLabel(run: ApiRun, wait: CiWait, settled: boolean) {
  const result = wait.result
  // A merge wait (hearsay-tools/cezarion#1425) waits for GitHub's merge, never for checks.
  const merge = wait.until !== 'checks'
  const noun = merge ? 'Merge' : 'CI'
  if (!settled) return openPrWaitLabel(run, wait, merge, noun)
  if (wait.phase === 'cancelled') return `${noun} wait cancelled`
  if (!result) return `${noun} wait unavailable`
  const outcomes: Record<NonNullable<typeof result>['outcome'], string> = {
    passed: 'CI checks passed — observed checks only; not merge approval',
    stuck: 'CI checks stuck in queue — inspect the PR checks',
    failed: 'CI checks failed — inspect the PR checks',
    conflicting: merge ? 'PR has merge conflicts — inspect the PR; not merged' : 'PR has merge conflicts — inspect the PR; not merge approval',
    cancelled: merge ? 'Merge wait cancelled' : 'CI wait cancelled',
    skipped: 'CI checks skipped — inspect the PR checks',
    no_checks: 'No CI checks found — inspect the PR workflows',
    startup_failure: 'CI workflow never started — inspect the PR workflows',
    deadline: merge ? 'Merge wait timed out — merge not confirmed' : 'CI wait timed out — inspect the PR checks',
    error: merge ? 'Merge wait unavailable — inspect access and the PR' : 'CI wait unavailable — inspect access and the PR checks',
    head_changed: `CI head changed — ${result.headSha ? shortSha(result.headSha) : 'unknown'} → ${result.observedHeadSha ? shortSha(result.observedHeadSha) : 'unknown'}`,
    merged: 'PR merged',
    closed: 'PR closed without merge — inspect the PR',
    blocked: 'Merge blocked — inspect the PR; not merged',
    feedback: 'New PR feedback received — inspect the PR',
    wake_cap: 'Standing PR watch reached its 20-wake safety cap — inspect the PR',
  }
  return outcomes[result.outcome]
}

/** The instant a CI wait line dates: when it ends while open (a standing watch's 7-day expiry), else when it was cancelled or observed. */
function ciWaitInstant(wait: CiWait, settled: boolean) {
  return !settled ? prWaitEndsAt(wait) : wait.phase === 'cancelled' ? wait.cancelledAt : wait.result?.observedAt
}

function CiWaitStatus({ run, wait, settled = false }: { run: ApiRun; wait: CiWait; settled?: boolean }) {
  const noun = wait.until === 'checks' ? 'CI' : 'Merge'
  const cancelled = settled && wait.phase === 'cancelled'
  const label = ciWaitLabel(run, wait, settled)
  const timestamp = ciWaitInstant(wait, settled)
  const dateLabel = formatInstant(timestamp)
  const prLabel = `${wait.repository}#${wait.prNumber}`
  const watchFacts = formatPrWatchSummaryFacts(wait.lastObservationSummary)
  return (
    <div data-slot="ci-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
        <dt className="font-medium text-foreground">Status</dt><dd>{label}</dd>
        <dt className="font-medium text-foreground">Pull request</dt><dd className="min-w-0">
        {isHttpUrl(wait.prUrl) ? (
          <a href={wait.prUrl} target="_blank" rel="noopener noreferrer"
            className="inline-flex min-h-tap min-w-tap max-w-full items-center rounded-sm px-1 font-medium text-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-muted">
            {prLabel}
          </a>
        ) : <span>{prLabel}</span>}
        </dd>
        {watchFacts.length > 0 ? <>
          <dt className="font-medium text-foreground">Snapshot</dt>
          <dd>{watchFacts.join(' · ')}</dd>
        </> : null}
        {dateLabel ? <>
          <dt className="font-medium text-foreground">{!settled ? 'Deadline' : cancelled ? 'Cancelled' : 'Observed'}</dt>
          <dd><time dateTime={timestamp}>{dateLabel}</time></dd>
        </> : !settled ? <><dt className="font-medium text-foreground">Deadline</dt><dd>{noun} deadline unavailable</dd></> : null}
      </dl>
      {!settled && !hasHeaderWait(run) && wait.phase === 'open' && wait.watchId ? (
        <WatchActions runId={run.id} watchId={wait.watchId} prNumber={wait.prNumber} url={wait.prUrl} />
      ) : null}
    </div>
  )
}

/** "Waiting for N workers" / "N request replies": the ids not yet reported. */
function workerWaitText(wait: TaskWait | RequestWait) {
  const byWorker = wait.kind === 'task'
  const reported = new Set(byWorker ? wait.outcomes.map(outcome => outcome.taskId) : wait.requestOutcomes.map(outcome => outcome.requestId))
  const count = (byWorker ? wait.ids : wait.requestIds).filter(id => !reported.has(id)).length
  const noun = byWorker ? (count === 1 ? 'worker' : 'workers') : (count === 1 ? 'request reply' : 'request replies')
  return `Waiting for ${count} ${noun}`
}

function peerWaitText(wait: TaskWait) {
  const count = wait.ids.length
  return `Waiting for ${count} ${count === 1 ? 'task' : 'tasks'}`
}

function subagentWaitText(wait: SubagentWait) {
  const count = (Array.isArray(wait.children) ? wait.children : []).filter(child => child?.status === 'running').length
  return `Waiting for ${count} ${count === 1 ? 'subagent' : 'subagents'}`
}

/** "Waiting on N workers" / "N request replies", with the deadline. */
function WorkerWaitStatus({ wait }: { wait: TaskWait | RequestWait }) {
  const dateLabel = formatInstant(wait.deadline)
  return (
    <div data-slot="worker-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>{workerWaitText(wait)}</p>
      {dateLabel ? <p>Deadline{' '}<time dateTime={wait.deadline}>{dateLabel}</time></p> : <p>Worker wait deadline unavailable</p>}
    </div>
  )
}

/** "Waiting for N tasks": the peer tasks a peer wait names, with its deadline (hearsay-tools/cezarion#1995). */
function PeerWaitStatus({ wait }: { wait: TaskWait }) {
  const dateLabel = formatInstant(wait.deadline)
  return (
    <div data-slot="peer-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>{peerWaitText(wait)}</p>
      {dateLabel ? <p>Deadline{' '}<time dateTime={wait.deadline}>{dateLabel}</time></p> : <p>Peer wait deadline unavailable</p>}
    </div>
  )
}

/** "Waiting for N subagents": the native subagents the turn left running, and the safety deadline
 *  that each child event moves (hearsay-tools/cezarion#2431). */
function SubagentWaitStatus({ wait }: { wait: SubagentWait }) {
  const dateLabel = formatInstant(wait.deadline)
  return (
    <div data-slot="subagent-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>{subagentWaitText(wait)}</p>
      {dateLabel ? <p>Check by{' '}<time dateTime={wait.deadline}>{dateLabel}</time></p> : <p>Subagent wait deadline unavailable</p>}
    </div>
  )
}

/** A plugin supplies plain summary text; its details stay readable without plugin UI code. */
function PluginWaitStatus({ run, wait }: { run: ApiRun; wait: PluginWait }) {
  const dateLabel = wait.phase === 'open' ? formatInstant(wait.deadline) : undefined
  return (
    <div data-slot="plugin-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>{wait.phase === 'resolved' ? owedLabel(wait.summary, run) : wait.summary}</p>
      {dateLabel ? <p>Deadline{' '}<time dateTime={wait.deadline}>{dateLabel}</time></p> : null}
    </div>
  )
}

function TimerWaitStatus({ run, wait }: { run: ApiRun; wait: TimerWait }) {
  const dateLabel = formatInstant(wait.deadline)
  return (
    <div data-slot="monitoring-schedule" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {wait.phase === 'resolved' ? <p>{owedLabel('Automatic check due', run)}</p> : dateLabel ? (
        <p>
          Next automatic check{' '}
          <time dateTime={wait.deadline} className="font-medium text-foreground">
            {dateLabel}
          </time>
        </p>
      ) : <p>Automatic check time unavailable</p>}
      {wait.note ? <p>{wait.note}</p> : null}
    </div>
  )
}

/** What the process wait found, in the words of the agent's wake text (hearsay-tools/cezarion#1446). */
function processOutcome(wait: ProcessWait) {
  const result = wait.result
  if (!result) return `PID ${wait.pid} still running at the deadline`
  if (result.outcome === 'exit_file') {
    return result.exitCode !== undefined
      ? `PID ${wait.pid} exited with code ${result.exitCode}`
      : `PID ${wait.pid} wrote an exit file that is not an exit code`
  }
  if (result.outcome === 'exited') {
    // The agent's wake text says the same: the PID was already gone, so it may not be the command's.
    if (wait.startToken === undefined && result.observedAt === wait.registeredAt) return `PID ${wait.pid} was not running when the wait was registered`
    return `PID ${wait.pid} exited, code unknown`
  }
  if (result.outcome === 'deadline') return `PID ${wait.pid} still running at the deadline`
  return `PID ${wait.pid} could not be checked`
}

function processWaitLabel(run: ApiRun, wait: ProcessWait, settled: boolean) {
  return settled ? (wait.phase === 'cancelled' ? `Process wait on PID ${wait.pid} cancelled` : processOutcome(wait))
    : wait.phase === 'resolved' ? owedLabel(processOutcome(wait), run)
    : `Waiting for PID ${wait.pid}${wait.note ? ` — ${wait.note}` : ''}`
}

function ProcessWaitStatus({ run, wait, settled = false }: { run: ApiRun; wait: ProcessWait; settled?: boolean }) {
  const label = processWaitLabel(run, wait, settled)
  const dateLabel = !settled && wait.phase === 'open' ? formatInstant(wait.deadline) : undefined
  return (
    <div data-slot="process-wait-status" role="status" aria-live="polite" aria-atomic="true"
      className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>{label}</p>
      {dateLabel ? <p>Until{' '}<time dateTime={wait.deadline}>{dateLabel}</time></p> : null}
    </div>
  )
}

/** One wait as the Activity tab's status card lists it: one line. */
export interface WaitRow {
  id: string
  kind: ListedWait['kind']
  /** The same `data-slot` the popover's line for this kind carries. */
  slot: string
  label: string
  note?: string | undefined
  pr?: { label: string; url: string } | undefined
  /** The deadline of an open wait, or when a settled one was observed or cancelled. */
  at?: string | undefined
  /** A resolved wait whose result the agent has not read yet. */
  owed: boolean
  /** A settled CI wait's outcome, for its glyph. A cancelled wait has none: its label says cancelled. */
  outcome?: NonNullable<CiWait['result']>['outcome'] | undefined
}

/** The run's waits as rows, from the same view as `RunWaitDetails`: the open waits, owed results
 *  first and then the nearest deadline, and the last settled results. */
export function waitRows(run: ApiRun): { open: WaitRow[]; settled: WaitRow[]; error: string | undefined } | undefined {
  const view = waitView(run)
  if (!view) return undefined
  const order = (row: WaitRow) => row.owed ? Number.NEGATIVE_INFINITY : row.at ? Date.parse(row.at) || Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY
  return {
    open: view.open.map(wait => waitRow(run, wait, false)).sort((a, b) => order(a) - order(b)),
    settled: [view.error ? undefined : view.lastCi, view.lastProcess].filter(wait => wait !== undefined).map(wait => waitRow(run, wait, true)),
    error: view.error,
  }
}

const WAIT_SLOT: Record<ListedWait['kind'], string> = {
  pr: 'ci-wait-status', timer: 'monitoring-schedule', task: 'worker-wait-status', request: 'worker-wait-status',
  process: 'process-wait-status', subagent: 'subagent-wait-status', plugin: 'plugin-wait-status',
}

function waitRow(run: ApiRun, wait: ListedWait, settled: boolean): WaitRow {
  const owed = !settled && wait.phase === 'resolved'
  const row = { id: wait.id, kind: wait.kind, slot: WAIT_SLOT[wait.kind], owed, at: owed ? undefined : wait.deadline }
  switch (wait.kind) {
    case 'pr': return {
      ...row, label: ciWaitLabel(run, wait, settled), at: ciWaitInstant(wait, settled), outcome: settled && wait.phase !== 'cancelled' ? wait.result?.outcome : undefined,
      pr: { label: `${wait.repository}#${wait.prNumber}`, url: wait.prUrl },
    }
    case 'task': return wait.relation === 'peer' ? { ...row, slot: 'peer-wait-status', label: peerWaitText(wait) } : { ...row, label: workerWaitText(wait) }
    case 'request': return { ...row, label: workerWaitText(wait) }
    case 'process': return { ...row, label: processWaitLabel(run, wait, settled), at: settled ? undefined : row.at }
    case 'subagent': return { ...row, label: subagentWaitText(wait) }
    case 'plugin': return { ...row, label: owed ? owedLabel(wait.summary, run) : wait.summary }
    case 'timer': return { ...row, label: owed ? owedLabel('Automatic check due', run) : 'Next automatic check', note: wait.note }
  }
}

export interface HeaderRow extends WaitRow {
  details: string[]
  link?: { label: string; url: string }
  actions?: React.ReactNode
}

/** Group by the contract's summary identity, not by the number of wait registrations. */
function summaryKey(summary: ReturnType<typeof computeWaitingOn>) {
  return summary && ('waitId' in summary ? summary.waitId : summary.kind)
}

function hasHeaderWait(run: ApiRun) {
  if (run.status !== 'waiting') return false
  const primary = computeWaitingOn(run)
  return primary && !['human', 'card', 'usage-limit'].includes(primary.kind)
}

export function headerRows(run: ApiRun): HeaderRow[] {
  if (run.status !== 'waiting') return []
  const primary = summaryKey(computeWaitingOn(run))
  const open = renderableWaits(run.waits).filter(wait => wait.phase === 'open')
  const groups = new Map<string, [ListedWait, ...ListedWait[]]>()
  for (const wait of open) {
    const key = summaryKey(computeWaitingOn({ waits: [wait] })) ?? wait.id
    const entries = groups.get(key)
    if (entries) entries.push(wait)
    else groups.set(key, [wait])
  }
  if (!primary) return []
  const first = groups.get(primary)
  if (!first) return [] // Questions, blocking cards and usage holds own their existing surfaces.
  groups.delete(primary)
  return [first, ...groups.values()].map(group => headerRow(run, group))
}

function headerRow(run: ApiRun, group: [ListedWait, ...ListedWait[]]): HeaderRow {
  const wait = group[0]
  const row = waitRow(run, wait, false)
  const details = new Set<string>()
  if (row.note) details.add(row.note)
  for (const entry of group) {
    const deadline = formatInstant(entry.kind === 'pr' ? prWaitEndsAt(entry) : entry.deadline)
    if (deadline) details.add(`Deadline: ${deadline}`)
  }
  if (wait.kind === 'pr') return prHeaderRow(run, wait, row, [...details])
  if (wait.kind !== 'task' && wait.kind !== 'request' && wait.kind !== 'subagent') return { ...row, details: [...details] }
  const attention = deriveAttention({ status: 'waiting', waits: group, delegation: run.delegation })
  return { ...row, label: canonicalRungLabel(attention.rung, attention.label), details: [...details] }
}

function prHeaderRow(run: ApiRun, wait: CiWait, row: WaitRow, details: string[]): HeaderRow {
  const pending = wait.watchId && run.pendingFinish?.watchId === wait.watchId
  const facts = formatPrWatchSummaryFacts(wait.lastObservationSummary)
  if (facts.length) details.unshift(facts.join(' · '))
  const label = pending ? PENDING_FINISH_LABEL : row.label
  const linkLabel = `PR #${wait.prNumber}`
  return {
    ...row, label: label === `Watching ${linkLabel}` ? 'Watching' : label, details,
    link: { label: linkLabel, url: wait.prUrl },
    actions: wait.watchId && <WatchActions runId={run.id} watchId={wait.watchId} prNumber={wait.prNumber} url={wait.prUrl} />,
  }
}
