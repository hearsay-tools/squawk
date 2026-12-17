import type { HTMLAttributes } from 'react'
import { Link as RouterLink } from 'react-router'
import type { ActivityRequest, ActivityRun, ActivityWorker } from '@open-mercato/cezar-api-client/contract/activity'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'

import { CodedTitle } from '@/components/squawk-code'
import type { StatusDotTone } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { runnerDisplayName, useRunners } from '@/api/runners'
import { cn } from '@/lib/utils'

import { since, span } from './activity-format'
import { askOf, finishedText, foldedWorkers, lineTexts, type PeerWait, type RunEntry } from './activity-model'
import { EMPTY_MOTION, passedChecks, type MotionState } from './activity-motion'
import { RunShape, TONE_BORDER, TONE_FILL, TONE_INK, shapeOf } from './activity-tone'
import { isLiveStatus, rootNow, workerLine, type NowContext } from './now-box'
import { PeerLinks } from './peer-links'
import type { OnHover } from './use-wait-highlight'
import { Heartbeat, NowBoxView } from './now-box-view'

/**
 * One task card of the activity graph (spec 2026-11-05-live-activity-view, "Task cards"): the
 * status shape, the title and meta, the heartbeat, the now box, the workers and the text form of
 * the card's lines. The title link covers the whole card, so the card is a link to its task; the
 * buttons and worker links sit above it.
 */

export interface CardProps {
  task: ActivityRun
  requests: readonly ActivityRequest[]
  /** The open peer waits of the view: the card's text form and its narrow-layout links. */
  waits?: readonly PeerWait[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  /** More than 12 cards: no detail line, workers folded into dots. */
  dense: boolean
  /** One column: peer lines become "→ <task>" links on the sender card, and wait lines "⋯ waits
   *  on <task>" links on the waiter card. */
  narrow: boolean
  /** A peer wait links this card to the card under the pointer or holding the focus. */
  linked?: boolean
  /** The pointer or the focus entered this card or left it. */
  onHover?: OnHover
  motion?: MotionState
  /** A card that left the view, drawn while it collapses: no line ends at it, and it is hidden
   *  from assistive technology and from the keyboard. */
  ghost?: boolean
}

const taskPath = (runId: string) => `/tasks/${encodeURIComponent(runId)}`

function metaLine(run: ActivityRun | ActivityWorker, now: number, runners: RunnersResponse | undefined): string {
  const parts = [run.runner ? runnerDisplayName(runners, run.runner) : undefined, run.model, run.currentStepId ? `step ${run.currentStepId}` : undefined, run.startedAt ? span(since(run.startedAt, now)) : undefined]
  return parts.filter((part): part is string => Boolean(part)).join(' · ')
}

/** Screen-reader text for the lines that touch a row; the SVG lines themselves are hidden. */
export function LineText({ texts }: { texts: string[] }) {
  if (texts.length === 0) return null
  return (
    <ul data-slot="activity-line-text" className="sr-only">
      {texts.map((text, i) => <li key={i}>{text}</li>)}
    </ul>
  )
}

interface WorkerRowProps {
  worker: ActivityWorker
  parentId: string
  requests: readonly ActivityRequest[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  motion: MotionState
  href?: string | undefined
  global?: boolean | undefined
  compact?: boolean | undefined
}

const WORKER_ROW_CLASS = {
  compact: {
    base: 'relative flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-1 text-[12px] text-muted-foreground',
    asks: 'border-l-2 border-dashed border-message-inbound-accent bg-message-inbound-bg',
    shape: undefined,
    title: 'min-w-0 truncate text-[12px] font-medium text-foreground',
    line: 'truncate text-xs text-muted-foreground tabular-nums',
    main: 'text-foreground',
  },
  card: {
    base: 'relative grid grid-cols-[14px_minmax(0,1fr)] items-start gap-x-2 rounded-lg py-[5px] before:absolute before:top-[13px] before:-left-3.5 before:w-2.5 before:border-t before:border-border',
    asks: '-mx-1.5 bg-message-inbound-bg px-1.5',
    shape: 'mt-[3px]',
    title: 'min-w-0 truncate text-[12.5px] font-medium text-foreground',
    line: 'col-start-2 truncate text-xs text-muted-foreground tabular-nums',
    main: undefined,
  },
} as const

function WorkerTitleLink({ to, title, code, tone, global }: { to: string; title: string; code?: string | undefined; tone: StatusDotTone; global: boolean }) {
  const cls = 'relative z-[1] hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-tap max-md:items-center'
  const content = <span><CodedTitle code={code} title={title} tone={tone} /></span>
  return global ? <RouterLink to={to} className={cls}>{content}</RouterLink> : <Link to={to} className={cls}>{content}</Link>
}

function WorkerRow({ worker, parentId, requests, index, ctx, motion, href, global = false, compact = false }: WorkerRowProps) {
  const ask = askOf(worker.runId, parentId, requests)
  const line = workerLine(worker, ctx, ask?.text)
  const hold = motion.workerHold[worker.runId]
  const runners = useRunners().data
  const style = compact ? WORKER_ROW_CLASS.compact : WORKER_ROW_CLASS.card
  const meta = [worker.runner ? runnerDisplayName(runners, worker.runner) : undefined, worker.model].filter(Boolean).join(' · ')
  return (
    <li
      data-slot="activity-worker"
      data-run={worker.runId}
      data-asks={line.asks ? 'true' : undefined}
      data-hold={hold?.phase}
      className={cn(
        style.base,
        line.asks && style.asks,
        worker.runId in motion.workerEnter && 'activity-row-enter',
        hold?.phase === 'fold' && 'activity-row-fold',
      )}
    >
      {hold ? <span key={hold.key} aria-hidden="true" className={cn('activity-row-flash', TONE_FILL[hold.tone])} /> : null}
      <span className={style.shape}><RunShape run={worker} role="worker" /></span>
      <span className={style.title}>
        <WorkerTitleLink to={href ?? taskPath(worker.runId)} title={worker.title} code={worker.squawkCode} tone={shapeOf(worker, 'worker').tone} global={global} />
        {meta ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">{meta}</span> : null}
      </span>
      <span data-slot="activity-worker-line" className={style.line}>
        <b className={cn('font-semibold', TONE_INK[line.tone])}>{line.verb}</b> · <span className={cn(style.main, line.mono && 'font-mono')}>{line.main}</span>
      </span>
      <LineText texts={lineTexts(worker.runId, requests, index)} />
    </li>
  )
}

function WorkerDots({ workers }: { workers: readonly ActivityWorker[] }) {
  return (
    <div data-slot="activity-worker-dots" className="mt-2 ml-[18px] flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {workers.map((worker) => <RunShape key={worker.runId} run={worker} role="worker" />)}
      <span className="ml-1">{workers.length} worker{workers.length === 1 ? '' : 's'}</span>
    </div>
  )
}

export function ActivityWorkers({
  task,
  requests,
  index,
  ctx,
  dense = false,
  motion,
  projectId,
  global = false,
  compact = false,
}: {
  task: ActivityRun
  requests: readonly ActivityRequest[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  dense?: boolean
  motion: MotionState
  projectId?: string | undefined
  global?: boolean | undefined
  compact?: boolean | undefined
}) {
  // Settled done, failed and cancelled workers fold into the count; review workers stay a row. A
  // worker that just settled stays a row while it flashes, then folds.
  const held = (runId: string) => runId in motion.workerHold
  const rows = task.workers.filter((worker) => isLiveStatus(worker.status) || worker.status === 'review' || held(worker.runId))
  const finished = finishedText(foldedWorkers(task, held))
  if (rows.length === 0 && !finished) return null
  const hrefOf = (runId: string) => (global && projectId ? `/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}` : taskPath(runId))
  if (compact) {
    return (
      <div className="ml-4 border-l border-border pl-3">
        {rows.length > 0 ? (
          <ul data-slot="activity-workers" className="flex flex-col gap-0.5">
            {rows.map((worker) => (
              <WorkerRow key={worker.runId} worker={worker} parentId={task.runId} requests={requests} index={index} ctx={ctx} motion={motion} href={hrefOf(worker.runId)} global={global} compact />
            ))}
          </ul>
        ) : null}
        {finished ? <p data-slot="activity-finished" className="mt-1 px-2 text-xs text-muted-foreground">{finished}</p> : null}
      </div>
    )
  }
  return (
    <>
      {rows.length > 0 && dense ? <WorkerDots workers={rows} /> : null}
      {rows.length > 0 && !dense ? (
        <ul data-slot="activity-workers" className="mt-2 ml-1 border-l border-border pl-3.5">
          {rows.map((worker) => <WorkerRow key={worker.runId} worker={worker} parentId={task.runId} requests={requests} index={index} ctx={ctx} motion={motion} />)}
        </ul>
      ) : null}
      {finished ? <p data-slot="activity-finished" className="mt-1.5 ml-[18px] text-xs text-muted-foreground">{finished}</p> : null}
    </>
  )
}

function Workers(props: Omit<CardProps, 'narrow' | 'motion'> & { motion: MotionState }) {
  return <ActivityWorkers {...props} />
}

const PEER_LINK = 'relative z-[1] text-[12px] text-message-peer-accent hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-tap max-md:items-center'

/** Pointer and focus handlers that report the card to the board's wait highlight. Focus moving
 *  between two elements of one card keeps the card. */
export function hoverHandlers(runId: string, onHover: CardProps['onHover']): HTMLAttributes<HTMLElement> {
  if (!onHover) return {}
  return {
    onPointerEnter: () => onHover('pointer', runId),
    onPointerLeave: () => onHover('pointer', undefined),
    onFocus: () => onHover('focus', runId),
    onBlur: (event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onHover('focus', undefined)
    },
  }
}

/** The card's entry and its collapse. */
function cardMotion(task: ActivityRun, motion: MotionState, ghost: boolean): string | undefined {
  if (ghost) return 'activity-card-leave'
  return task.runId in motion.entering ? 'activity-card-enter' : undefined
}

/** The glow and the flash of a card or a pill: layers over its border. */
export function CardEffects({ task, motion, glow }: { task: ActivityRun; motion: MotionState; glow: boolean }) {
  const flash = motion.flash[task.runId]
  return (
    <>
      {glow ? <span aria-hidden="true" className="activity-glow" /> : null}
      {flash ? <span key={flash.key} data-slot="activity-flash" data-tone={flash.tone} aria-hidden="true" className={cn('activity-flash', TONE_BORDER[flash.tone])} /> : null}
    </>
  )
}

const NO_WAITS: readonly PeerWait[] = []

function cardBorderClass(box: ReturnType<typeof rootNow>, sweep: boolean): string {
  if (box.action) return box.tone === 'info' ? 'border-info/70' : 'border-pending/70'
  return sweep ? 'border-status-running/60' : 'border-card-edge'
}

export function ActivityCard({ task, requests, waits = NO_WAITS, index, ctx, dense, narrow, motion = EMPTY_MOTION, ghost = false, linked = false, onHover }: CardProps) {
  const box = rootNow(task, ctx)
  const runners = useRunners().data
  // A ghost is not a line end: the lines measure only `data-activity-card`.
  const identity = ghost ? { 'data-activity-ghost': task.runId, inert: true, 'aria-hidden': true } : { 'data-activity-card': task.runId }
  const now = { sweep: task.rung === 'running' && isLiveStatus(task.status), slideKey: motion.slides[task.runId]?.key, passed: passedChecks(motion, task.runId) }
  return (
    <article
      {...identity}
      data-flip={task.runId}
      data-rung={task.rung}
      data-action={box.action}
      data-linked={linked && !ghost ? 'true' : undefined}
      {...(ghost ? {} : hoverHandlers(task.runId, onHover))}
      className={cn(
        'relative min-w-0 rounded-xl border bg-card px-3.5 py-3 shadow-card',
        // One 1px border on every card; only its tone changes, at a matched strength, so waiting
        // and running neighbours share their top and bottom edges to the pixel.
        cardBorderClass(box, now.sweep),
        linked && !ghost && 'outline-2 outline-offset-2 outline-message-peer-accent',
        cardMotion(task, motion, ghost),
      )}
    >
      <CardEffects task={task} motion={motion} glow={box.action !== undefined && !ghost} />
      <header className="flex items-center gap-2">
        <RunShape run={task} role="root" />
        <h3 className="min-w-0 flex-1 text-[13.5px] font-semibold max-md:line-clamp-2 max-md:break-words md:truncate">
          <Link to={taskPath(task.runId)} className="after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:outline-2 focus-visible:outline-ring">
            <CodedTitle code={task.squawkCode} title={task.title} tone={shapeOf(task, 'root').tone} />
          </Link>
        </h3>
      </header>
      {/* The heartbeat shares the meta row, so the title keeps the header's full width. */}
      <div className="mt-0.5 mb-2 ml-5 flex items-center gap-2">
        <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{metaLine(task, ctx.now, runners)}</p>
        <Heartbeat rate={task.rate} />
      </div>
      <LineText texts={lineTexts(task.runId, requests, index, waits)} />
      <NowBoxView box={box} now={ctx.now} dense={dense} motion={now} />
      {box.action ? (
        <div className="mt-2 flex gap-1.5">
          <Button asChild size="sm" variant={box.action === 'answer' ? 'primary' : 'outline'} className="relative z-[1]">
            <Link to={taskPath(task.runId)}>{box.action === 'answer' ? 'Answer' : 'Open task'}</Link>
          </Button>
        </div>
      ) : null}
      {narrow ? <PeerLinks runId={task.runId} requests={requests} waits={waits} index={index} link={Link} pathOf={taskPath} className="mt-2 flex flex-col gap-1" linkClassName={PEER_LINK} /> : null}
      <Workers task={task} requests={requests} index={index} ctx={ctx} dense={dense} motion={motion} />
    </article>
  )
}
