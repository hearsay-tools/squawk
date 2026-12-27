import type { RunSummary } from '@open-mercato/cezar-api-client'
import { resolveWaitingOn } from '@open-mercato/cezar-api-client/contract/waits'
import type { Attention, AttentionRung } from '@/lib/attention'
import { checkTimeText, resumeLabel, shortAge } from '@/lib/format'
import { PENDING_FINISH_LABEL, runningWatchingPrNumber, watchingPrLabel } from '@/lib/pr-watch-display'
import { canonicalRungLabel } from '@/lib/status-semantics'

/** What each rung adds in words to the glyph of a row in a thread's task list: nothing where the
 *  glyph is the whole story, the label, or the label with the detail the glyph cannot carry.
 *  Exhaustive: a new rung fails to compile until it says (hearsay-tools/cezarion#1496). */
const STATE_WORD: Record<AttentionRung, 'none' | 'label' | 'queue-position' | 'resume' | 'next-check' | 'until'> = {
  'needs-permission': 'label',
  failed: 'none',
  'needs-you': 'none',
  'needs-review': 'label',
  running: 'none',
  'usage-limit': 'resume',
  'waiting-on-workers': 'label',
  'waiting-on-subagents': 'label',
  'waiting-for-ci': 'label',
  'waiting-for-merge': 'label',
  'waiting-for-feedback': 'label',
  'waiting-for-command': 'until',
  monitoring: 'next-check',
  'waiting-for-capacity': 'label',
  queued: 'queue-position',
  done: 'none',
  cancelled: 'none',
  unseen: 'none',
}

/** Tower shows the countdown beside this label instead of appending the clock. */
export function nextCheckLabel(label: string) {
  return `${label}, next check`
}

/** The wait word of a row (hearsay-tools/cezarion#617): the attention label for the states the glyph alone cannot
 *  say, with the queue position (`queued #2`), the resume (`usage limit, resumes in 12m`), the
 *  timer's next check or the command's deadline where the rung has one. */
export function metaStateWord(attention: Attention, queuePosition: number | null, run: RunSummary, now: number): string | undefined {
  if (attention.rung === 'waiting-for-merge' && run.pendingFinish) {
    return PENDING_FINISH_LABEL
  }
  const label = canonicalRungLabel(attention.rung, attention.label, run.autoResumeReason)
  switch (STATE_WORD[attention.rung]) {
    case 'none':
      return undefined
    case 'queue-position':
      return queuePosition !== null ? `Queued #${queuePosition}` : label
    case 'resume': {
      // When, not just that (hearsay-tools/cezarion#617 01b): `Usage limit, resumes in 12m`, or `Usage limit` once due.
      const resume = resumeLabel(run.autoResumeAt, now)
      return resume === 'scheduled' ? label : `${label}, ${resume}`
    }
    case 'next-check': {
      // The same detail for a timer: `Monitoring, next check 15:05` (phase 4b, hearsay-tools/cezarion#1236).
      const waitingOn = resolveWaitingOn(run)
      const at = waitingOn?.kind === 'timer' ? new Date(waitingOn.at) : undefined
      return at && Number.isFinite(at.getTime()) ? `${nextCheckLabel(label)} ${checkTimeText(at, new Date(now))}` : label
    }
    case 'until': {
      // And for a process wait: `Waiting for command, until 15:40` (hearsay-tools/cezarion#1446).
      const waitingOn = resolveWaitingOn(run)
      const until = waitingOn?.kind === 'process' ? new Date(waitingOn.deadline) : undefined
      return until && Number.isFinite(until.getTime()) ? `${label}, until ${checkTimeText(until, new Date(now))}` : label
    }
    case 'label':
      return label
  }
}

/** The one fact of a row: its wait word, else the time since the task started or finished. */
export function runRowFact({ run, attention, queuePosition, now }: {
  run: RunSummary
  attention: Attention
  queuePosition: number | null
  now: number
}): string {
  const watchingPr = attention.rung === 'running' ? runningWatchingPrNumber(run) : undefined
  if (watchingPr !== undefined) return watchingPrLabel(watchingPr)
  return metaStateWord(attention, queuePosition, run, now) ?? shortAge(run.finishedAt ?? run.createdAt, now)
}
