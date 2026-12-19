import { useContext, useState, type ReactNode } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import { BotIcon, CircleCheckIcon, CircleXIcon, EllipsisIcon, GitBranchIcon, GitPullRequestIcon, MessagesSquareIcon, TerminalIcon } from '@/components/design-icons'
import { PlugIcon, TimerIcon } from 'lucide-react'

import type { ApiRun, WaitDisplayIcon, WaitDisplayLink, WaitDisplayRow } from '@open-mercato/cezar-api-client'
import { formatApiError } from '@/api/client'
import { useWaitRowAction } from '@/api/queries'
import { Count } from '@/components/data-primitives'
import { SquawkCode } from '@/components/squawk-code'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { toast } from '@/components/ui/toaster'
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
 * so this file does no wait-kind branching and never substitutes "Deadline" for a label.
 * More than `WAIT_FOLD` open rows fold behind one button. The list is one polite live region.
 *
 * The Overview card and the Session activity card both draw this one list. A row's actions are the
 * ones its wait kind declared on the server; they are drawn here, in the row's `⋯` menu, and
 * nowhere else. Choosing one sends the row id and the action id back and the server performs it.
 */
export function hasWaitRows(run: ApiRun): boolean {
  const display = run.waitDisplay
  return Boolean(display && (display.open.length > 0 || display.settled.length > 0 || display.error))
}

/** The Overview card: the wait list inside its box, with the card's own lead and footer. */
export function ActivityWaits({ run, lead, children }: { run: ApiRun; lead?: ReactNode; children?: ReactNode }) {
  if (!lead && !children && !hasWaitRows(run)) return null
  return (
    <div data-slot="activity-hero-note" className="flex min-w-0 flex-col gap-2 rounded-lg bg-muted/60 px-3 py-2.5 text-[13px] text-muted-foreground">
      {lead}
      <WaitList run={run} />
      {children}
    </div>
  )
}

/** The open waits ("Waiting on") and the last settled result ("Last result") of one run. The list
 *  sets its own text size and ink, so it reads the same in every card that draws it. */
export function WaitList({ run }: { run: ApiRun }) {
  const display = run.waitDisplay
  if (!display || !hasWaitRows(run)) return null
  const settled = display.settled
  return (
    <div data-slot="open-waits" role="status" aria-live="polite" className="flex min-w-0 flex-col gap-2 text-[13px] text-muted-foreground">
      {display.open.length > 0 ? <OpenWaitList runId={run.id} open={display.open} openTruncated={display.openTruncated ?? 0} /> : null}
      {settled.length > 0 || display.error ? (
        <WaitGroup label="Last result">
          {display.error ? <li data-slot="ci-wait-status" className="col-span-full min-w-0 [overflow-wrap:anywhere]">{display.error}</li> : null}
          {settled.map(row => <WaitLine key={row.id} runId={run.id} row={row} settled />)}
        </WaitGroup>
      ) : null}
    </div>
  )
}

function OpenWaitList({ runId, open, openTruncated }: { runId: string; open: readonly WaitDisplayRow[]; openTruncated: number }) {
  const [all, setAll] = useState(false)
  const openTotal = open.length + openTruncated
  const shown = all ? open : open.slice(0, WAIT_FOLD)
  return (
    <WaitGroup label={openTruncated === 0 && open.every(row => row.owed) ? 'Ready' : 'Waiting on'} count={openTotal}>
      {shown.map(row => <WaitLine key={row.id} runId={runId} row={row} />)}
      {all && openTruncated > 0 ? (
        <li data-slot="activity-waits-truncated" className="col-span-full text-xs text-soft-foreground">
          +{openTruncated} more not shown
        </li>
      ) : null}
      {open.length > WAIT_FOLD ? (
        <li className="col-span-full">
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
      <ul className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 gap-y-1">{children}</ul>
    </div>
  )
}

function WaitLine({ runId, row, settled = false }: { runId: string; row: WaitDisplayRow; settled?: boolean }) {
  const Icon = !settled || !row.tone ? ICON_BY_NAME[row.icon] : row.tone === 'success' ? CircleCheckIcon : CircleXIcon
  const ink = !settled || !row.tone ? 'text-soft-foreground' : row.tone === 'success' ? 'text-success' : 'text-danger'
  return (
    <li data-slot={row.slot} data-wait-kind={row.kind} data-owed={row.owed ? 'true' : undefined} className="col-span-full grid min-w-0 grid-cols-subgrid items-baseline">
      <Icon aria-hidden className={cn('size-3.5 shrink-0 translate-y-0.5', ink)} />
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <span className={cn('min-w-0 [overflow-wrap:anywhere]', !row.detail && 'flex-[1_1_16rem]')}>
          <WaitLabel runId={runId} label={row.label} link={row.link} />
        </span>
        {row.detail ? <span data-slot="activity-wait-detail" className="min-w-0 flex-[1_1_auto] [overflow-wrap:anywhere]">{row.detail}</span> : null}
        <WaitTime row={row} settled={settled} />
      </span>
      <WaitRowActions runId={runId} row={row} />
    </li>
  )
}

function WaitLabel({ runId, label, link }: { runId: string; label: string; link?: WaitDisplayLink | undefined }) {
  if (!link) return <span className="font-medium text-foreground">{label}</span>
  if (link.kind === 'run') {
    const to = link.inActivity ? activityTaskPath(runId, link.runId) : `/tasks/${link.runId}`
    return (
      <>
        {link.squawkCode ? <><SquawkCode code={link.squawkCode} />{' '}</> : null}
        <Link to={to} className={cn('font-medium text-foreground', LINK_STYLE)}>{label}</Link>
      </>
    )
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

/** What names a row to a reader and a screen reader: its target link when it has one, else its label. */
function rowName(row: WaitDisplayRow): string {
  return row.link?.kind === 'external' && row.link.label ? row.link.label : row.label
}

/** The actions a wait kind declared for this row, in one `⋯` menu at the row end. */
function WaitRowActions({ runId, row }: { runId: string; row: WaitDisplayRow }) {
  const client = useContext(QueryClientContext)
  return client && row.actions ? <WaitRowMenu runId={runId} row={row} actions={row.actions} /> : null
}

function WaitRowMenu({ runId, row, actions }: { runId: string; row: WaitDisplayRow; actions: NonNullable<WaitDisplayRow['actions']> }) {
  const perform = useWaitRowAction(runId)
  const name = rowName(row)
  const failed = perform.error ? actions.find(action => action.id === perform.variables?.actionId) : undefined
  const message = perform.error
    ? `Could not ${(failed?.label ?? 'do this').replace(/^./, first => first.toLowerCase())} for ${name}: ${formatApiError(perform.error)} Try again from the menu.`
    : undefined
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger data-action="wait-actions" aria-label={`Actions for ${name}`} disabled={perform.isPending}
          className="-my-1 inline-flex size-7 shrink-0 items-center justify-center self-start rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 touch:my-0 touch:size-tap touch:self-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
          <EllipsisIcon aria-hidden className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {actions.map(action => (
            <DropdownMenuItem key={action.id} className="min-h-tap" data-action="wait-row-action" data-action-id={action.id} data-row-id={row.id}
              onSelect={() => perform.mutate({ waitId: row.waitId, rowId: row.id, actionId: action.id }, { onError: error => toast(formatApiError(error), { tone: 'danger' }) })}>
              {action.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {message ? <p role="alert" className="col-[2/-1] text-xs text-danger [overflow-wrap:anywhere]">{message}</p> : null}
    </>
  )
}
