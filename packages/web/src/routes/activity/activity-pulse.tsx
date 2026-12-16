import { ArrowUpRightIcon, EyeOffIcon, MessageSquareIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { StatusDot } from '@/components/status-dot'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import type { ActivityFlow } from './activity-flow-model'
import type { Readability } from './activity-model'
import type { MotionState } from './activity-motion'

/**
 * The summary band of the Activity page (Activity view rules, `activity-flow-model.ts`): one count for
 * each section, in the page's order, and one bar chart of the tool calls of every agent in the
 * last 30 seconds. The counts are a polite live region; the sections are not.
 */

const IDLE_TEXT: Record<Readability, string> = {
  all: 'Nothing active',
  some: 'Nothing active in the projects that could be read',
  none: 'No activity could be read',
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** A count. A new `bump` key replays the bump. */
function Count({ value, bump, className }: { value: number; bump: number | undefined; className?: string }) {
  return (
    <strong key={bump ?? 'still'} data-bump={bump === undefined ? undefined : 'true'} className={cn('font-semibold text-foreground tabular-nums', bump !== undefined && 'activity-bump', className)}>
      {value}
    </strong>
  )
}

function Cell({ to, chip, icon, count, label, sub, bump, quiet, className }: { to?: string; chip: string; icon: ReactNode; count: number; label: string; sub: string | undefined; bump: number | undefined; quiet: boolean; className?: string }) {
  const contents = (
    <>
      <span className="flex items-center gap-2 text-[20px] leading-tight md:text-[26px]">
        <span className="inline-flex size-[12px] items-center justify-center">{icon}</span>
        <Count value={count} bump={bump} className={cn(quiet && 'text-muted-foreground')} />
      </span>
      <span className="text-xs font-medium text-foreground md:text-[12.5px]">{label}</span>
      {sub ? <span className="text-xs text-muted-foreground">{sub}</span> : null}
    </>
  )
  const layout = cn('flex min-w-0 flex-col justify-start px-3 py-1 md:min-w-[9.5rem] md:px-5 md:py-3', className)
  return (
    <li data-slot="activity-chip" data-chip={chip} className={to ? 'flex min-w-0' : layout}>
      {to ? (
        <Link to={to} className={cn(layout, 'flex-1 hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring')}>
          {contents}
        </Link>
      ) : contents}
    </li>
  )
}

const EMPTY_RATE: readonly number[] = Array.from({ length: 30 }, () => 0)

/**
 * One bar for each of the last 30 seconds, as high as the tool calls every agent started in it.
 * Below `md` the bars take a row of their own under the counts; with no call the row is hidden
 * there, so an empty chart spends no height on a phone.
 */
function PulseBars({ rate: counted }: { rate: readonly number[] }) {
  // A view with no task has no buckets: the window is still 30 seconds, all empty.
  const rate = counted.length > 0 ? counted : EMPTY_RATE
  const calls = rate.reduce((sum, n) => sum + n, 0)
  const peak = Math.max(4, ...rate)
  return (
    <li data-slot="activity-pulse-bars" aria-live="off" className={cn('col-span-full flex min-w-0 flex-col justify-center gap-1 border-t border-border px-3 py-2 md:col-span-1 md:border-t-0 md:px-5 md:py-3', calls === 0 && 'max-md:hidden')}>
      <span role="img" aria-label={`${calls} tool ${plural(calls, 'call', 'calls')} by all agents in the last ${rate.length} s`} className="flex h-9 items-end gap-[3px]">
        {rate.map((n, second) => (
          <i
            key={second}
            className="h-full min-w-[2px] flex-1 origin-bottom rounded-t-[2px] bg-status-running transition-transform duration-700 ease-linear motion-reduce:transition-none"
            style={{ transform: `scaleY(${Math.max(0.04, n / peak)})` }}
          />
        ))}
      </span>
      <span aria-hidden="true" className="flex justify-between gap-2 text-xs text-muted-foreground">
        <span>Tool calls · last {rate.length} s</span>
        <b className="font-semibold text-foreground tabular-nums">{calls}</b>
      </span>
    </li>
  )
}

export interface ActivityPulseProps {
  flow: ActivityFlow
  openRequests: number
  inReview: number
  tasksTo: string
  bumps?: MotionState['bumps']
  readable?: Readability
  /** The projects the counts leave out: not loaded in this cockpit, or their store cannot open. */
  unread?: { notLoaded: number; unavailable: number }
}

const NO_UNREAD = { notLoaded: 0, unavailable: 0 }

/** The scope caveat: which projects the counts leave out, so a count never contradicts the
 *  workspace badge without a reason on screen. */
function unreadText({ notLoaded, unavailable }: { notLoaded: number; unavailable: number }): string | undefined {
  const parts = [
    notLoaded > 0 ? `${notLoaded} ${plural(notLoaded, 'project', 'projects')} not loaded` : undefined,
    unavailable > 0 ? `${unavailable} ${plural(unavailable, 'project', 'projects')} could not be read` : undefined,
  ].filter((part) => part !== undefined)
  return parts.length > 0 ? `${parts.join(' · ')} — not counted` : undefined
}

/** The counts that have no section of their own: the open requests and the tasks in review. */
function PulseFacts({ openRequests, inReview, tasksTo, bumps, caveat }: Required<Pick<ActivityPulseProps, 'openRequests' | 'inReview' | 'tasksTo' | 'bumps'>> & { caveat: string | undefined }) {
  if (openRequests === 0 && inReview === 0 && caveat === undefined) return null
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-0 border-t border-border px-3 py-1 text-xs text-muted-foreground md:gap-y-1 md:px-5 md:py-1.5">
      {openRequests > 0 ? (
        <li data-slot="activity-chip" data-chip="Open requests" className="inline-flex items-center gap-[7px]">
          <MessageSquareIcon aria-hidden="true" className="size-3.5 text-message-peer-accent" />
          <Count value={openRequests} bump={bumps.openRequests?.key} /> {plural(openRequests, 'open request', 'open requests')}
        </li>
      ) : null}
      {inReview > 0 ? (
        <li data-slot="activity-chip" data-chip="Needs review">
          <Link to={tasksTo} className="inline-flex items-center gap-[7px] rounded-md hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap">
            <StatusDot tone="info" aria-hidden="true" />
            <Count value={inReview} bump={bumps.inReview?.key} /> {plural(inReview, 'needs review', 'need review')}
            <ArrowUpRightIcon aria-hidden="true" className="size-3 text-soft-foreground" />
          </Link>
        </li>
      ) : null}
      {caveat ? (
        <li data-slot="activity-summary-scope" className="inline-flex items-center gap-[7px]">
          <EyeOffIcon aria-hidden="true" className="size-3.5 text-soft-foreground" />
          {caveat}
        </li>
      ) : null}
    </ul>
  )
}

/** What the first cell says under its count. */
function needsSub(needs: number, behind: number): string | undefined {
  if (needs === 0) return 'Nothing waits for you'
  return behind > 0 ? `${behind} ${plural(behind, 'task waits', 'tasks wait')} behind` : undefined
}

/**
 * What the working cell counts. With an agent running a turn it counts the agents, on how many
 * lines of work. With none, a drawn line of work below (its tasks parked on workers, timers or
 * reviews) makes it count the lines, so a large 0 never sits above a drawn card. With neither it
 * reads 0 and says nothing runs.
 */
function workingCell(agents: number, lines: number): { count: number; label: string; sub: string | undefined } {
  if (agents > 0) return { count: agents, label: plural(agents, 'Agent working', 'Agents working'), sub: lines > 0 ? `on ${lines} ${plural(lines, 'line', 'lines')} of work` : undefined }
  if (lines > 0) return { count: lines, label: plural(lines, 'Active line', 'Active lines'), sub: '0 running turns' }
  return { count: 0, label: 'Agents working', sub: 'Nothing running' }
}

export function ActivityPulse({ flow, openRequests, inReview, tasksTo, bumps = {}, readable = 'all', unread = NO_UNREAD }: ActivityPulseProps) {
  const { needsYou: needs, waitingBehind: behind } = flow
  const idle = needs + flow.outside.length + flow.cards.length + openRequests + inReview === 0
  if (idle) {
    return (
      <div data-slot="activity-summary" role="group" aria-live="polite" aria-label="Summary">
        <p data-slot="activity-summary-idle" className="px-2 py-1 text-xs text-muted-foreground">{IDLE_TEXT[readable]}</p>
      </div>
    )
  }
  const working = workingCell(flow.agents, flow.cards.length)
  return (
    <div data-slot="activity-summary" role="group" aria-live="polite" aria-label="Summary" className="overflow-hidden rounded-xl border border-card-edge bg-card shadow-card">
      <ul className="grid grid-cols-3 divide-x divide-border md:grid-cols-[auto_auto_auto_minmax(12rem,1fr)]">
        <Cell
          chip="Needs you"
          to="/needs-you"
          icon={<StatusDot tone={needs > 0 ? 'pending' : 'neutral'} shape={needs > 0 ? 'filled' : 'ring'} aria-hidden="true" />}
          count={needs}
          label={plural(needs, 'Needs you', 'Need you')}
          sub={needsSub(needs, behind)}
          bump={bumps.needsYou?.key}
          quiet={needs === 0}
        />
        <Cell
          chip="Waiting outside"
          icon={<StatusDot tone="neutral" shape="ring" aria-hidden="true" />}
          count={flow.outside.length}
          label="Waiting outside"
          sub={undefined}
          bump={bumps.waiting?.key}
          quiet={flow.outside.length === 0}
        />
        <Cell
          chip="Agents working"
          icon={<span className={cn('inline-flex size-[12px] items-center justify-center', flow.agents > 0 && 'activity-pulse')} data-tone="running"><StatusDot tone={flow.agents > 0 ? 'running' : 'neutral'} shape={flow.agents > 0 ? 'filled' : 'ring'} aria-hidden="true" /></span>}
          count={working.count}
          label={working.label}
          sub={working.sub}
          bump={bumps.activeWorkers?.key ?? bumps.working?.key}
          quiet={working.count === 0}
          className="max-md:border-e-0"
        />
        <PulseBars rate={flow.rate} />
      </ul>
      <PulseFacts openRequests={openRequests} inReview={inReview} tasksTo={tasksTo} bumps={bumps} caveat={unreadText(unread)} />
    </div>
  )
}
