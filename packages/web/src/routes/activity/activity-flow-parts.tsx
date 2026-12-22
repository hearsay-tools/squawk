import * as React from 'react'
import { Link as RouterLink } from 'react-router'
import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'

import { TaskReportHeadline } from '@/components/task-report-headline'
import { CodedTitle } from '@/components/squawk-code'
import type { StatusDotTone } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { LineText } from './activity-card'
import type { BehindRecord } from './activity-flow-model'
import { fullTimeOf, since, span } from './activity-format'
import { foldedWorkers, lineTexts, type PeerWait, type RunEntry } from './activity-model'
import type { ActivityRequest } from '@open-mercato/cezar-api-client/contract/activity'
import { RunShape, TONE_INK, shapeOf } from './activity-tone'
import { rootNow, type NowContext } from './now-box'
import { PeerLinks } from './peer-links'

/**
 * The parts the three Activity sections share (Activity view rules, `activity-flow-model.ts`): the task
 * link, the section heading, the time in the current state, the settled-worker count and the
 * rows of the tasks that wait behind a held row.
 */

export function activityTaskHref(projectId: string, runId: string, global: boolean): string {
  return global
    ? `/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}`
    : `/tasks/${encodeURIComponent(runId)}`
}

const TITLE_LINK = 'hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-tap max-md:min-w-tap max-md:items-center pointer-coarse:inline-flex pointer-coarse:min-h-tap pointer-coarse:min-w-tap pointer-coarse:items-center'

/** A task's title as the link to its page. The global view is outside every project, so it uses
 *  the plain router. */
export function TaskTitleLink({ projectId, runId, title, code, tone, global, className }: { projectId: string; runId: string; title: string; code?: string | undefined; tone?: StatusDotTone | undefined; global: boolean; className?: string }) {
  const href = activityTaskHref(projectId, runId, global)
  const text = <span className="max-md:line-clamp-2 max-md:break-words"><CodedTitle code={code} title={title} tone={tone} /></span>
  const cls = cn(TITLE_LINK, className)
  return global ? <RouterLink to={href} className={cls}>{text}</RouterLink> : <Link to={href} className={cls}>{text}</Link>
}

export function ActionBadge({ task }: { task: ActivityRun }) {
  const count = task.openCards?.length ?? 0
  if (!count) return null
  return (
    <Link data-slot="activity-actions" to="/needs-you" className="inline-flex shrink-0 items-center rounded-full bg-accent-strong/10 px-2 py-0.5 text-xs font-medium text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap">
      {count} {count === 1 ? 'action' : 'actions'}
    </Link>
  )
}

export function ProjectBadge({ name }: { name: string }) {
  return (
    <span data-slot="activity-project-badge" className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
      {name}
    </span>
  )
}

export function SectionHeading({ title, count, countSlot, help }: { title: string; count: number; countSlot: string; help: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-[12px] font-semibold tracking-[0.06em] text-muted-foreground uppercase">{title}</h2>
      <span data-slot={countSlot} className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums">
        {count}
      </span>
      <span className="ml-auto text-[12px] text-muted-foreground max-md:hidden">{help}</span>
    </div>
  )
}

/** How long the run has been in its current state: "26m". The full start time is the tooltip. */
export function StateAge({ at, now, className }: { at: string | undefined; now: number; className?: string }) {
  if (!at) return null
  return (
    <span data-slot="activity-age" title={fullTimeOf(at)} className={cn('shrink-0 text-xs text-muted-foreground tabular-nums', className)}>
      {span(since(at, now))}
    </span>
  )
}

/** The workers of a task that settled, by outcome: "128 done · 3 failed · 1 cancelled". */
export function FinishedCount({ task, held }: { task: ActivityRun; held?: (runId: string) => boolean }) {
  const { finished, failed, cancelled } = foldedWorkers(task, held)
  if (finished === 0) return null
  const done = finished - failed - cancelled
  const parts = [
    done > 0 ? <span key="done" className="text-semantic-green">{done} done</span> : null,
    failed > 0 ? <span key="failed" className="text-semantic-red">{failed} failed</span> : null,
    cancelled > 0 ? <span key="cancelled">{cancelled} cancelled</span> : null,
  ].filter((part) => part !== null)
  return (
    <span data-slot="activity-finished" className="shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums">
      {parts.map((part, at) => <React.Fragment key={part.key}>{at > 0 ? ' · ' : null}{part}</React.Fragment>)}
    </span>
  )
}

const PEER_LINK = 'relative z-[1] text-[12px] text-message-peer-accent hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-tap max-md:min-w-tap max-md:items-center pointer-coarse:inline-flex pointer-coarse:min-h-tap pointer-coarse:min-w-tap pointer-coarse:items-center'

/** The open peer requests a task sent and the peers it waits for, as text links to those tasks. */
export function OpenPeerLinks({ runId, projectId, requests, waits, index, global, className }: { runId: string; projectId: string; requests: readonly ActivityRequest[]; waits: readonly PeerWait[]; index: ReadonlyMap<string, RunEntry>; global: boolean; className?: string }) {
  return (
    <PeerLinks
      runId={runId}
      requests={requests}
      waits={waits}
      index={index}
      link={global ? RouterLink : Link}
      pathOf={(target) => activityTaskHref(projectId, target, global)}
      className={cn('flex flex-col gap-0.5', className)}
      linkClassName={PEER_LINK}
    />
  )
}

const BEHIND_FOLD = 3

export interface BehindRowsProps {
  holderId: string
  projectId: string
  behind: readonly BehindRecord[] | undefined
  requests: readonly ActivityRequest[]
  waits: readonly PeerWait[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  global: boolean
}

/**
 * The tasks that wait behind a held row, each as one line: its status shape, its title, what it
 * waits for and for how long. A task whose full row is somewhere else says where.
 */
export function BehindRows({ holderId, projectId, behind, requests, waits, index, ctx, global }: BehindRowsProps) {
  const [open, setOpen] = React.useState(false)
  if (!behind || behind.length === 0) return null
  const shown = open ? behind : behind.slice(0, BEHIND_FOLD)
  return (
    <div data-slot="activity-behind" data-behind={holderId} className="ml-[6px] flex min-w-0 flex-col gap-0.5 border-l border-border pl-3.5">
      <p className="text-xs text-muted-foreground">
        <b data-slot="activity-behind-count" className="font-semibold text-foreground">{behind.length} {behind.length === 1 ? 'task waits' : 'tasks wait'}</b> behind this
      </p>
      <ul className="flex min-w-0 flex-col">
        {shown.map(({ task, placed }) => {
          const box = rootNow(task, ctx)
          return (
            <li
              key={task.runId}
              {...(placed ? { 'data-behind-placed': task.runId } : { 'data-activity-card': task.runId, 'data-activity-row': task.runId })}
              data-rung={task.rung}
              className="min-w-0 text-[12px] text-muted-foreground"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 md:flex-nowrap">
                <RunShape run={task} role="root" />
                <TaskTitleLink projectId={projectId} runId={task.runId} title={task.title} code={task.squawkCode} tone={shapeOf(task, 'root').tone} global={global} className="min-w-0 font-medium text-foreground md:truncate" />
                {!placed ? <ActionBadge task={task} /> : null}
                {placed ? (
                  <span className="shrink-0">· {placed === 'work' ? 'shown under Agents at work' : 'shown elsewhere on this page'}</span>
                ) : (
                  <>
                    <span className="min-w-0 md:truncate">
                      <b data-slot="activity-verb" className={cn('font-semibold', TONE_INK[box.tone])}>{box.verb}</b> · {box.main}
                    </span>
                    <StateAge at={box.since} now={ctx.now} className="md:ml-auto" />
                    <LineText texts={lineTexts(task.runId, requests, index, waits)} />
                  </>
                )}
              </div>
              {placed ? null : <TaskReportHeadline headline={task.reportHeadline} className="ms-[22px]" />}
            </li>
          )
        })}
      </ul>
      {behind.length > BEHIND_FOLD ? (
        <Button type="button" variant="ghost" size="sm" className="self-start" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? 'Show fewer' : `Show all ${behind.length}`}
        </Button>
      ) : null}
    </div>
  )
}
