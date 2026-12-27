import type { ApiRun, QueueReason } from '@open-mercato/cezar-api-client'
import { deriveAttention, type Attention } from '@/lib/attention'
import { checkTimeText } from '@/lib/format'
import { runStatusPresentation } from '@/lib/status-semantics'

export const QUEUE_REASON_LABELS = {
  'host-cpu': 'Waiting for host CPU',
  'host-memory': 'Waiting for host memory',
  'count-cap': 'Waiting for workspace slots',
  'project-cap': 'Waiting for project slots',
  'account-hold': 'Waiting for account access',
  'root-lease': 'Waiting for working folder',
} as const

/**
 * The one status line a run shows (hearsay-tools/cezarion#1333): the desktop header pill and the
 * Session activity card both read it, so the two can never disagree about what the run is doing.
 *
 * `nextCheck` is an OPEN TIMER's deadline and nothing else. A CI or worker wait's deadline is when
 * Squawk gives up, not when it looks again, so it is never presented as a next check.
 */
export interface RunStatusLine {
  attention: Attention
  label: string
  nextCheck?: { at: string; text: string }
  reason?: string
  shortReason?: string
}

/** Only these statuses can have a wait in flight; a finished run's leftovers are history. */
const IN_FLIGHT: readonly ApiRun['status'][] = ['running', 'queued', 'waiting']

export function runStatusLine(
  run: ApiRun,
  { queuePosition, queueReason, now = new Date() }: { queueReason?: QueueReason | null | undefined; queuePosition?: number | undefined; now?: Date },
): RunStatusLine {
  const attention = deriveAttention(run)
  const base = runStatusPresentation(run, attention).label
  const label = queuePosition !== undefined ? `${base} #${queuePosition}` : base
  const nextCheck = IN_FLIGHT.includes(run.status) ? earliestOpenTimer(run, now) : undefined
  const line: RunStatusLine = { attention, label }
  if (nextCheck) line.nextCheck = nextCheck
  if (queueReason && IN_FLIGHT.includes(run.status)) {
    line.reason = QUEUE_REASON_LABELS[queueReason]
    line.shortReason = line.reason.slice('Waiting for '.length)
  }
  return line
}

/** `Waiting for CI · Next check 2:30 PM`, or just the label. */
export function statusLineText(line: RunStatusLine): string {
  const reason = line.reason ? ` · ${line.reason}` : ''
  return `${line.label}${reason}${line.nextCheck ? ` · Next check ${line.nextCheck.text}` : ''}`
}

function earliestOpenTimer(run: ApiRun, now: Date): RunStatusLine['nextCheck'] {
  let earliest: Date | undefined
  for (const wait of Array.isArray(run.waits) ? run.waits : []) {
    if (wait?.kind !== 'timer' || wait.phase !== 'open') continue
    const at = new Date(wait.deadline)
    if (!Number.isFinite(at.getTime())) continue
    if (!earliest || at < earliest) earliest = at
  }
  if (!earliest) return undefined
  return { at: earliest.toISOString(), text: checkTimeText(earliest, now) }
}
