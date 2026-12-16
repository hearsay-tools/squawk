import { useState, type ReactNode } from 'react'
import { BotIcon, CircleCheckIcon, CircleXIcon, GitBranchIcon, GitPullRequestIcon, MessagesSquareIcon, TerminalIcon } from '@/components/design-icons'
import { PlugIcon, TimerIcon } from 'lucide-react'

import type { ApiRun, WaitDisplayIcon, WaitDisplayLink, WaitDisplayRow } from '@open-mercato/cezar-api-client'
import { Count } from '@/components/data-primitives'
import { Link } from '@/lib/project-router'
import { cn, isHttpUrl } from '@/lib/utils'
import { clockOf, fullTimeOf } from '@/routes/activity/activity-format'

import { activityTaskPath } from './activity-route'
import { WaitDeadline } from './run-relationships'

/** The open waits the card shows before the rest fold behind "Show all". */
export const WAIT_FOLD = 3

const ICON_BY_NAME: Record<WaitDisplayIcon, typeof TimerIcon> = {
  pr: GitPullRequestIcon,
  timer: TimerIcon,
  task: GitBranchIcon,
  request: MessagesSquareIcon,
  process: TerminalIcon,
  subagent: BotIcon,
  plugin: PlugIcon,
}

const LINK_STYLE = 'rounded-sm underline decoration-foreground/35 underline-offset-2 hover:text-foreground hover:decoration-foreground touch:inline-flex touch:min-h-tap touch:min-w-tap touch:items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

/**
 * Every wait of the run, rendered directly from server-projected `run.waitDisplay` rows
 * (hearsay-tools/squawk#5421). Each wait kind describes its own concrete target rows on the server,
 * so this component does no wait-kind branching and never substitutes "Deadline" for a label.
 * More than `WAIT_FOLD` open rows fold behind one button. The list is one polite live region.
 */
export function ActivityWaits({ run, lead, children }: { run: ApiRun; lead?: ReactNode; children?: ReactNode }) {
  const display = run.waitDisplay
  const open = display?.open ?? []
  const openTruncated = display?.openTruncated ?? 0
  const settled = display?.settled ?? []
  const error = display?.error
  const hasWaits = open.length > 0 || settled.length > 0 || Boolean(error)
  if (!lead && !children && !hasWaits) return null
  return (
    <div data-slot="activity-hero-note" className="flex min-w-0 flex-col gap-2 rounded-lg bg-muted/60 px-3 py-2.5 text-[13px] text-muted-foreground">
      {lead}
      {hasWaits ? (
        <div data-slot="open-waits" role="status" aria-live="polite" className="flex min-w-0 flex-col gap-2">
          {open.length > 0 ? <OpenWaitList runId={run.id} open={open} openTruncated={openTruncated} /> : null}
          {settled.length > 0 || error ? (
            <WaitGroup label="Last result">
              {error ? <li data-slot="ci-wait-status" className="min-w-0 [overflow-wrap:anywhere]">{error}</li> : null}
              {settled.map(row => <WaitLine key={row.id} runId={run.id} row={row} settled />)}
            </WaitGroup>
          ) : null}
        </div>
      ) : null}
      {children}
    </div>
  )
}

function OpenWaitList({ runId, open, openTruncated }: { runId: string; open: readonly WaitDisplayRow[]; openTruncated: number }) {
  const [all, setAll] = useState(false)
  const openTotal = open.length + openTruncated
  const shown = all ? open : open.slice(0, WAIT_FOLD)
  return (
    <WaitGroup label="Waiting on" count={openTotal}>
      {shown.map(row => <WaitLine key={row.id} runId={runId} row={row} />)}
      {all && openTruncated > 0 ? (
        <li data-slot="activity-waits-truncated" className="text-xs text-soft-foreground">
          +{openTruncated} more not shown
        </li>
      ) : null}
      {open.length > WAIT_FOLD ? (
        <li>
          <button
            type="button"
            data-slot="activity-waits-toggle"
            aria-expanded={all}
            onClick={() => setAll(value => !value)}
            className="rounded-sm text-xs font-medium text-foreground underline-offset-2 hover:underline touch:min-h-tap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            {all ? 'Show fewer' : `Show all ${openTotal}`}
          </button>
        </li>
      ) : null}
    </WaitGroup>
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

function WaitLine({ runId, row, settled = false }: { runId: string; row: WaitDisplayRow; settled?: boolean }) {
  const Icon = !settled || !row.tone ? ICON_BY_NAME[row.icon] : row.tone === 'success' ? CircleCheckIcon : CircleXIcon
  const ink = !settled || !row.tone ? 'text-soft-foreground' : row.tone === 'success' ? 'text-success' : 'text-danger'
  return (
    <li data-slot={row.slot} data-wait-kind={row.kind} data-owed={row.owed ? 'true' : undefined} className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
      <span className="flex min-w-0 flex-[1_1_16rem] items-baseline gap-2">
        <Icon aria-hidden className={cn('size-3.5 shrink-0 translate-y-0.5', ink)} />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          <WaitLabel runId={runId} label={row.label} link={row.link} />
          {row.detail ? <span> — {row.detail}</span> : null}
        </span>
      </span>
      <WaitTime row={row} settled={settled} />
    </li>
  )
}

function WaitLabel({ runId, label, link }: { runId: string; label: string; link?: WaitDisplayLink | undefined }) {
  if (!link) return <span className="font-medium text-foreground">{label}</span>
  if (link.kind === 'run') {
    const to = link.inActivity ? activityTaskPath(runId, link.runId) : `/tasks/${link.runId}`
    return <Link to={to} className={cn('font-medium text-foreground', LINK_STYLE)}>{label}</Link>
  }
  if (!link.label) {
    return isHttpUrl(link.url)
      ? <a href={link.url} target="_blank" rel="noopener noreferrer" className={cn('font-medium text-foreground', LINK_STYLE)}>{label}</a>
      : <span className="font-medium text-foreground">{label}</span>
  }
  return (
    <>
      <span className="font-medium text-foreground">{label}</span>{' '}
      {isHttpUrl(link.url)
        ? <a href={link.url} target="_blank" rel="noopener noreferrer" className={LINK_STYLE}>{link.label}</a>
        : <span>{link.label}</span>}
    </>
  )
}

/** When an open wait ends, or when a settled one was observed. An owed result has no time: its
 *  label says what holds it. */
function WaitTime({ row, settled }: { row: WaitDisplayRow; settled: boolean }) {
  if (row.owed) return null
  if (!row.at) return settled ? null : <span data-slot="activity-wait-time" className="shrink-0 text-xs text-soft-foreground">no deadline</span>
  return (
    <span data-slot="activity-wait-time" className="shrink-0 text-xs text-soft-foreground tabular-nums">
      {settled ? <time dateTime={row.at} title={fullTimeOf(row.at)}>{clockOf(row.at)}</time> : <WaitDeadline deadline={row.at} />}
    </span>
  )
}
