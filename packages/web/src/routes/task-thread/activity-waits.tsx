import { useState, type ReactNode } from 'react'
import { BotIcon, CircleCheckIcon, CircleXIcon, GitBranchIcon, GitPullRequestIcon, MessagesSquareIcon, TerminalIcon } from '@/components/design-icons'
import { PlugIcon, TimerIcon } from 'lucide-react'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Count } from '@/components/data-primitives'
import { cn, isHttpUrl } from '@/lib/utils'
import { clockOf, fullTimeOf } from '@/routes/activity/activity-format'

import { WaitDeadline } from './run-relationships'
import { waitRows, type WaitRow } from './run-waits'

/** The open waits the card shows before the rest fold behind "Show all". */
export const WAIT_FOLD = 3

const KIND_ICON: Record<WaitRow['kind'], typeof TimerIcon> = {
  pr: GitPullRequestIcon, timer: TimerIcon, task: GitBranchIcon, request: MessagesSquareIcon,
  process: TerminalIcon, subagent: BotIcon, plugin: PlugIcon,
}

const GOOD = new Set<WaitRow['outcome']>(['passed', 'merged'])
const NEUTRAL = new Set<WaitRow['outcome']>([undefined, 'cancelled', 'head_changed'])

/**
 * Every wait of the run, one line each: what the task waits for, the pull request it concerns and
 * when the wait ends. Owed results come first, then the nearest deadline; more than `WAIT_FOLD`
 * fold behind one button. The last settled result is a line of its own under "Last result", so it
 * never reads as part of an open wait. The list is one polite live region, so a screen reader hears
 * a line that changes, as it does in the popover. `children` (the failed step, a worker's own wait note) share
 * the box. An open wait whose words are the card's heading (`heading`) shows only its deadline, so
 * the card does not say "Waiting for 1 worker" twice (hearsay-tools/squawk#5142).
 */
export function ActivityWaits({ run, heading, lead, children }: { run: ApiRun; heading?: string | undefined; lead?: ReactNode; children?: ReactNode }) {
  const rows = waitRows(run)
  const [all, setAll] = useState(false)
  const open = rows?.open ?? []
  const settled = rows?.settled ?? []
  if (!lead && !children && !rows) return null
  const shown = all ? open : open.slice(0, WAIT_FOLD)
  return (
    <div data-slot="activity-hero-note" className="flex min-w-0 flex-col gap-2 rounded-lg bg-muted/60 px-3 py-2.5 text-[13px] text-muted-foreground">
      {lead}
      {rows ? (
        <div data-slot="open-waits" role="status" aria-live="polite" className="flex min-w-0 flex-col gap-2">
          {open.length > 0 ? (
            <WaitGroup label="Waiting on" count={open.length}>
              {shown.map(row => <WaitLine key={row.id} row={row} echo={row.label === heading} />)}
              {open.length > WAIT_FOLD ? (
                <li>
                  <button
                    type="button"
                    data-slot="activity-waits-toggle"
                    aria-expanded={all}
                    onClick={() => setAll(value => !value)}
                    className="rounded-sm text-xs font-medium text-foreground underline-offset-2 hover:underline touch:min-h-tap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {all ? 'Show fewer' : `Show all ${open.length}`}
                  </button>
                </li>
              ) : null}
            </WaitGroup>
          ) : null}
          {settled.length > 0 || rows.error ? (
            <WaitGroup label="Last result">
              {rows.error ? <li data-slot="ci-wait-status" className="min-w-0 [overflow-wrap:anywhere]">{rows.error}</li> : null}
              {settled.map(row => <WaitLine key={row.id} row={row} settled />)}
            </WaitGroup>
          ) : null}
        </div>
      ) : null}
      {children}
    </div>
  )
}

function WaitGroup({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  return (
    <div data-slot="activity-wait-group" className="flex min-w-0 flex-col gap-1">
      <h4 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">{label}{count !== undefined && count > 1 ? <Count value={count} variant="badge" /> : null}</h4>
      <ul className="flex min-w-0 flex-col gap-1">{children}</ul>
    </div>
  )
}

function WaitLine({ row, settled = false, echo = false }: { row: WaitRow; settled?: boolean; echo?: boolean }) {
  const Icon = !settled || NEUTRAL.has(row.outcome) ? KIND_ICON[row.kind] : GOOD.has(row.outcome) ? CircleCheckIcon : CircleXIcon
  const ink = !settled || NEUTRAL.has(row.outcome) ? 'text-soft-foreground' : GOOD.has(row.outcome) ? 'text-success' : 'text-danger'
  return (
    <li data-slot={row.slot} data-wait-kind={row.kind} data-owed={row.owed ? 'true' : undefined} className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
      <span className="flex min-w-0 flex-[1_1_16rem] items-baseline gap-2">
        <Icon aria-hidden className={cn('size-3.5 shrink-0 translate-y-0.5', ink)} />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {echo ? <EchoedLabel row={row} /> : <span className="font-medium text-foreground">{row.label}</span>}
          {row.pr ? <>{' '}<PrLink pr={row.pr} /></> : null}
          {row.note ? <span> — {row.note}</span> : null}
        </span>
      </span>
      <WaitTime row={row} settled={settled} />
    </li>
  )
}

/** The words of a wait the heading already says: read aloud, not drawn. The line keeps its deadline. */
function EchoedLabel({ row }: { row: WaitRow }) {
  return (
    <>
      <span className="sr-only">{row.label}</span>
      {row.at ? <span data-slot="activity-wait-echo" aria-hidden className="font-medium text-foreground">Deadline</span> : null}
    </>
  )
}

function PrLink({ pr }: { pr: NonNullable<WaitRow['pr']> }) {
  return isHttpUrl(pr.url) ? (
    <a href={pr.url} target="_blank" rel="noopener noreferrer"
      className="rounded-sm underline underline-offset-2 hover:text-foreground touch:inline-flex touch:min-h-tap touch:min-w-tap touch:items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
      {pr.label}
    </a>
  ) : <span>{pr.label}</span>
}

/** When an open wait ends, or when a settled one was observed. An owed result has no time: its
 *  label says what holds it. */
function WaitTime({ row, settled }: { row: WaitRow; settled: boolean }) {
  if (row.owed) return null
  if (!row.at) return settled ? null : <span data-slot="activity-wait-time" className="shrink-0 text-xs text-soft-foreground">no deadline</span>
  return (
    <span data-slot="activity-wait-time" className="shrink-0 text-xs text-soft-foreground tabular-nums">
      {settled ? <time dateTime={row.at} title={fullTimeOf(row.at)}>{clockOf(row.at)}</time> : <WaitDeadline deadline={row.at} />}
    </span>
  )
}
