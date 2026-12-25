import type { ActivityRequest, ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { isOpenWorkerStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { Link } from 'react-router'

import { CodedTitle } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

import { CardEffects, LineText, hoverHandlers } from './activity-card'
import { fullTimeOf, since, span } from './activity-format'
import { lineTexts, type PeerWait, type RunEntry } from './activity-model'
import { EMPTY_MOTION, type MotionState } from './activity-motion'
import { RunShape, ToneWord, shapeOf } from './activity-tone'
import { isLiveStatus, rootNow, type NowContext } from './now-box'
import { Heartbeat } from './now-box-view'
import { PeerLinks } from './peer-links'
import type { OnHover } from './use-wait-highlight'

/**
 * One compact pill of the global view (spec 2026-11-05-live-activity-view, "Global view"): the
 * status shape, the title, a small heartbeat, one line (the card's verb in the rung tone and its
 * main line) and one dot for each open worker. The title link covers the pill, so the pill is a
 * link to its task; the narrow layout's "→ <task>" links sit above it. Like the project card, a
 * live running pill takes the running border, and a pill that needs the user shows how long it
 * has waited and its Answer or Open task action.
 */

/** A task's page outside every project scope: the global view names the project in the path. */
export const projectTaskPath = (projectId: string, runId: string) => `/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}`

interface PillProps {
  projectId: string
  task: ActivityRun
  requests: readonly ActivityRequest[]
  /** The panel's open peer waits: the pill's text form and its narrow-layout links. */
  waits?: readonly PeerWait[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  motion?: MotionState
  /** A peer wait links this pill to the pill under the pointer or holding the focus. */
  linked?: boolean
  onHover?: OnHover
}

const NO_WAITS: readonly PeerWait[] = []
const PEER_LINK = 'relative z-[1] inline-flex min-h-tap items-center text-[12px] text-message-peer-accent hover:underline focus-visible:outline-2 focus-visible:outline-ring'

function WorkerDots({ task }: { task: ActivityRun }) {
  const open = task.workers.filter((worker) => isOpenWorkerStatus(worker.status))
  if (open.length === 0) return null
  return (
    <div data-slot="activity-pill-workers" className="mt-1.5 ml-[19px] flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {open.map((worker) => <RunShape key={worker.runId} run={worker} role="worker" />)}
      <span className="ml-0.5">{open.length} worker{open.length === 1 ? '' : 's'}</span>
    </div>
  )
}

export function ActivityPill({ projectId, task, requests, waits = NO_WAITS, index, ctx, motion = EMPTY_MOTION, linked = false, onHover }: PillProps) {
  const box = rootNow(task, ctx)
  return (
    <li
      data-activity-pill={task.runId}
      data-rung={task.rung}
      data-action={box.action}
      data-linked={linked ? 'true' : undefined}
      {...hoverHandlers(task.runId, onHover)}
      className={cn(
        'relative min-w-0 rounded-[10px] border bg-card-2 px-2.5 py-2',
        // The project card's border tones, at the same strength.
        box.action ? (box.tone === 'info' ? 'border-info/70' : 'border-pending/70') : task.rung === 'running' && isLiveStatus(task.status) ? 'border-status-running/60' : 'border-border',
        linked && 'outline-2 outline-offset-2 outline-message-peer-accent',
        task.runId in motion.entering && 'activity-card-enter',
      )}
    >
      <CardEffects task={task} motion={motion} glow={box.action !== undefined} />
      <div className="flex items-center gap-[7px]">
        <RunShape run={task} role="root" />
        <h3 className="min-w-0 flex-1 truncate text-[12.5px] font-medium">
          <Link
            to={projectTaskPath(projectId, task.runId)}
            className="after:absolute after:inset-0 after:rounded-[10px] after:content-[''] focus-visible:outline-2 focus-visible:outline-ring"
          >
            <CodedTitle code={task.squawkCode} title={task.title} tone={shapeOf(task, 'root').tone} />
          </Link>
        </h3>
        <Heartbeat rate={task.rate} className="h-3 w-10" />
      </div>
      <div className="mt-[3px] ml-[19px] flex items-center gap-2">
        <p data-slot="activity-pill-line" className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
          <ToneWord data-slot="activity-verb" tone={box.tone} className="font-semibold">{box.verb}</ToneWord>
          {box.action && box.since ? <> · <span data-slot="activity-pill-age" title={fullTimeOf(box.since)}>{span(since(box.since, ctx.now))}</span></> : null}
          {' · '}
          <span data-slot="activity-main" className={cn(box.mono && 'font-mono text-xs')}>{box.main}</span>
        </p>
        {box.action ? (
          <Button asChild size="sm" variant={box.action === 'answer' ? 'primary' : 'outline'} className="relative z-[1] px-2 text-[12px]">
            <Link data-slot="activity-pill-action" to={projectTaskPath(projectId, task.runId)}>{box.action === 'answer' ? 'Answer' : 'Open task'}</Link>
          </Button>
        ) : null}
      </div>
      <LineText texts={lineTexts(task.runId, requests, index, waits)} />
      <WorkerDots task={task} />
      {/* Below `md` the arcs are hidden; the pill names each peer it asked or waits on instead. */}
      <PeerLinks runId={task.runId} requests={requests} waits={waits} index={index} link={Link} pathOf={(runId) => projectTaskPath(projectId, runId)} className="mt-1 ml-[19px] flex flex-col md:hidden" linkClassName={PEER_LINK} />
    </li>
  )
}
