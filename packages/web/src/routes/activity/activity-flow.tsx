import * as React from 'react'
import { Link2Icon } from 'lucide-react'
import type { ActivityRequest, ActivityRun, ActivityWorker } from '@open-mercato/cezar-api-client/contract/activity'

import { TaskReportHeadline } from '@/components/task-report-headline'
import { CodedTitle } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { watchingPrLabel } from '@/lib/pr-watch-display'
import { cn } from '@/lib/utils'

import { LineText } from './activity-card'
import { agentsOf, workerRows, type FlowBranch, type FlowCard, type FlowWaiter } from './activity-flow-model'
import { ActionBadge, FinishedCount, OpenPeerLinks, ProjectBadge, SectionHeading, StateAge, TaskTitleLink } from './activity-flow-parts'
import { askOf, lineTexts, type PeerWait, type RunEntry } from './activity-model'
import { EMPTY_MOTION, type MotionState } from './activity-motion'
import { ActivityProjectGroups, EMPTY_INDEX, EMPTY_REQUESTS, EMPTY_WAITS, type ActivityListSharedProps } from './activity-project-groups'
import { RunShape, TONE_FILL, TONE_INK, ToneWord, shapeOf } from './activity-tone'
import { rootNow, workerLine, type NowContext } from './now-box'
import { Heartbeat } from './now-box-view'

/**
 * "Agents at work" (Activity view rules, `activity-flow-model.ts`): every agent that works is one tile.
 * A task that waits for a task or for its workers is a stop on a line; the line runs down to
 * what it waits for. A task drawn in another card shows here as a link row.
 */

const TILE_FOLD = 6
/** Where a connector meets its child: the middle of a tile's first line, or of a stop row. */
const TILE_Y = 19
const STOP_Y = 15

interface FlowContext {
  projectId: string
  /** The project's name, on the global view: every full task row shows it. */
  badge: string | undefined
  global: boolean
  requests: readonly ActivityRequest[]
  waits: readonly PeerWait[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  motion: MotionState
  /** The card that draws each root in full, and this card's place among them. */
  home: ReadonlyMap<string, number>
  cardIndex: number
  highlighted: string | undefined
  onHighlight: (runId: string | undefined) => void
}

const DASH = 'activity-march stroke-status-running'

/** One dashed segment of a line. It marches toward what the task above waits for. */
function Segment({ className, style, vertical }: { className?: string; style?: React.CSSProperties; vertical: boolean }) {
  return (
    <svg aria-hidden="true" className={cn('pointer-events-none absolute overflow-visible', className)} style={style}>
      <line x1={vertical ? 1 : 0} y1={vertical ? 0 : 1} x2={vertical ? 1 : '100%'} y2={vertical ? '100%' : 1} strokeWidth={1.5} strokeDasharray="4 7" className={DASH} />
    </svg>
  )
}

interface Kid {
  key: string
  /** Where the connector meets this child, from its top. */
  y: number
  node: React.ReactNode
}

/** Stops on top, and under them what they wait for, one level in. The line runs from the first
 *  stop down to the last child. */
function FlowNode({ stops, kids }: { stops: React.ReactNode; kids: readonly Kid[] }) {
  return (
    <div data-slot="activity-flow-node" className="min-w-0">
      <div className="relative flex min-w-0 flex-col">
        {kids.length > 0 ? <Segment vertical className="top-[22px] bottom-0 left-[6px] h-[calc(100%-22px)] w-0.5" /> : null}
        {stops}
      </div>
      {kids.length > 0 ? (
        <div className="ml-6 flex min-w-0 flex-col gap-[6px] pt-[2px]">
          {kids.map((kid, at) => (
            <div key={kid.key} className="relative min-w-0">
              <Segment vertical className="-top-[6px] -left-[18px] w-0.5" style={{ height: at === kids.length - 1 ? kid.y + 6 : 'calc(100% + 6px)' }} />
              <Segment vertical={false} className="-left-[18px] h-0.5 w-[15px]" style={{ top: kid.y - 1 }} />
              {kid.node}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

interface TileLine {
  verb: string
  tone: React.ComponentProps<typeof ToneWord>['tone']
  main: string
  mono?: true | undefined
  asks?: true | undefined
}

interface TileProps {
  run: ActivityRun | ActivityWorker
  role: 'root' | 'worker'
  line: TileLine
  since: string | undefined
  texts: string[]
  flow: FlowContext
  extra?: React.ReactNode
  as: 'li' | 'div'
  attrs: Record<string, string | undefined>
  className?: string | undefined
  flash?: React.ReactNode
  /** A root's report headline, under its title. */
  headline?: string | undefined
  /** A row under the tile's lines: a root's peer request links. */
  footer?: React.ReactNode
}

/** One agent: its status shape, its name, its heartbeat, what it does now and for how long. */
function AgentTile({ run, role, line, since, texts, flow, extra, as: Tag, attrs, className, flash, headline, footer }: TileProps) {
  const slideKey = flow.motion.slides[run.runId]?.key
  // A root's title is a heading, as on its stop row; a worker's is not.
  const Title = role === 'root' ? 'h3' : 'span'
  return (
    <Tag
      {...attrs}
      data-rung={run.rung}
      className={cn(
        'relative grid min-w-0 grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 overflow-hidden rounded-[10px] bg-card-2 px-3 py-2',
        line.asks && 'border-l-2 border-dashed border-message-inbound-accent',
        className,
      )}
    >
      {flash}
      <RunShape run={run} role={role} />
      <Title className="min-w-0 text-[13px] font-semibold text-foreground md:truncate">
        <TaskTitleLink projectId={flow.projectId} runId={run.runId} title={run.title} code={run.squawkCode} tone={shapeOf(run, role).tone} global={flow.global} />
      </Title>
      <span className="flex items-center gap-2.5">
        {extra}
        <Heartbeat rate={run.rate} className="h-3.5 w-[52px] max-md:hidden" />
      </span>
      <TaskReportHeadline headline={headline} className="col-span-2 col-start-2" />
      <span data-slot={role === 'worker' ? 'activity-worker-line' : 'activity-now-line'} className="col-start-2 flex min-w-0 items-baseline gap-1.5 text-[12px]">
        <ToneWord tone={line.tone} data-slot="activity-verb" className="shrink-0 font-semibold">{line.verb}</ToneWord>
        <span
          key={slideKey ?? 'still'}
          data-slot="activity-main"
          className={cn('min-w-0 truncate bg-card-2 text-foreground', line.mono && 'font-mono text-xs', slideKey !== undefined && 'activity-slide')}
        >
          {line.main}
        </span>
      </span>
      <StateAge at={since} now={flow.ctx.now} className="bg-card-2 text-right" />
      {footer}
      <LineText texts={texts} />
    </Tag>
  )
}

function WorkerTile({ worker, parent, flow }: { worker: ActivityWorker; parent: ActivityRun; flow: FlowContext }) {
  const ask = askOf(worker.runId, parent.runId, flow.requests)
  const line = workerLine(worker, flow.ctx, ask?.text)
  const hold = flow.motion.workerHold[worker.runId]
  return (
    <AgentTile
      as="li"
      run={worker}
      role="worker"
      line={line}
      since={line.since}
      texts={lineTexts(worker.runId, flow.requests, flow.index)}
      flow={flow}
      attrs={{ 'data-slot': 'activity-worker', 'data-run': worker.runId, 'data-asks': line.asks ? 'true' : undefined, 'data-hold': hold?.phase }}
      className={cn(worker.runId in flow.motion.workerEnter && 'activity-row-enter', hold?.phase === 'fold' && 'activity-row-fold')}
      flash={hold ? <span key={hold.key} aria-hidden="true" className={cn('activity-row-flash', TONE_FILL[hold.tone])} /> : undefined}
    />
  )
}

/** The worker tiles of one task; past `TILE_FOLD` the rest fold behind one button. */
function WorkerTiles({ task, flow }: { task: ActivityRun; flow: FlowContext }) {
  const [open, setOpen] = React.useState(false)
  const rows = workerRows(task, (runId) => runId in flow.motion.workerHold)
  const shown = open ? rows : rows.slice(0, TILE_FOLD)
  return (
    <ul data-slot="activity-workers" className="grid min-w-0 [grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-2">
      {shown.map((worker) => <WorkerTile key={worker.runId} worker={worker} parent={task} flow={flow} />)}
      {rows.length > TILE_FOLD ? (
        <li className="flex items-center justify-center rounded-[10px] border border-dashed border-border">
          <Button type="button" variant="ghost" size="sm" data-slot="activity-workers-more" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
            {open ? 'Show fewer' : `+${rows.length - TILE_FOLD} more agents`}
          </Button>
        </li>
      ) : null}
    </ul>
  )
}

const linkWords = (flow: FlowContext, runId: string) => {
  const at = flow.home.get(runId)
  if (at === undefined || at === flow.cardIndex) return 'shown in this card'
  return at > flow.cardIndex ? 'shown below' : 'shown above'
}

/** Go to the full row of a task that is drawn in another card, and mark it. */
function goToHome(runId: string) {
  const home = Array.from(document.querySelectorAll<HTMLElement>('[data-flow-home]')).find((el) => el.dataset.flowHome === runId)
  if (!home) return
  const still = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  home.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' })
  home.querySelector<HTMLElement>('a')?.focus({ preventScroll: true })
}

function linkHandlers(flow: FlowContext, runId: string) {
  return {
    onClick: () => goToHome(runId),
    onPointerEnter: () => flow.onHighlight(runId),
    onPointerLeave: () => flow.onHighlight(undefined),
    onFocus: () => flow.onHighlight(runId),
    onBlur: () => flow.onHighlight(undefined),
  }
}

const MARKED = 'outline-2 outline-offset-2 outline-message-peer-accent'
const LINK_BASE = 'flex min-w-0 max-w-full items-center gap-2 rounded-[10px] text-left text-[12.5px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap pointer-coarse:min-h-tap'

/** An awaited task whose full row is in another card. */
function AwaitedLink({ task, flow }: { task: ActivityRun; flow: FlowContext }) {
  const agents = agentsOf(task)
  return (
    <button
      type="button"
      data-slot="activity-flow-link"
      data-flow-link={task.runId}
      {...linkHandlers(flow, task.runId)}
      className={cn(LINK_BASE, 'min-h-[30px] self-start border border-dashed border-control-border px-2.5', flow.highlighted === task.runId && MARKED)}
    >
      <RunShape run={task} role="root" />
      <b className="min-w-0 truncate font-semibold text-foreground"><CodedTitle code={task.squawkCode} title={task.title} tone={shapeOf(task, 'root').tone} /></b>
      <span className="shrink-0 max-md:hidden">· {agents} {agents === 1 ? 'agent' : 'agents'} working</span>
      <Link2Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="shrink-0">{linkWords(flow, task.runId)}</span>
    </button>
  )
}

/** A task that waits for this card's head and has its full row in another card. */
function WaiterLink({ task, flow }: { task: ActivityRun; flow: FlowContext }) {
  return (
    <button
      type="button"
      data-slot="activity-flow-waiter-link"
      data-flow-link={task.runId}
      {...linkHandlers(flow, task.runId)}
      className={cn(LINK_BASE, 'min-h-[30px] gap-2.5', flow.highlighted === task.runId && MARKED)}
    >
      <span className="relative z-[1] inline-flex h-[18px] items-center bg-card"><RunShape run={task} role="root" /></span>
      <span className="min-w-0 truncate font-medium"><CodedTitle code={task.squawkCode} title={task.title} tone={shapeOf(task, 'root').tone} /></span>
      <Link2Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="shrink-0">also waits for this · {linkWords(flow, task.runId)}</span>
    </button>
  )
}

/** Quiet pill on an active (`running`) task that still has a Standing PR Watch armed. */
function runningStandingWatchPr(task: ActivityRun): number | undefined {
  if (task.status !== 'running') return undefined
  if (task.watchingPrNumber !== undefined) return task.watchingPrNumber
  if (task.wait?.kind !== 'pr') return undefined
  const { watchId, wakeOn, number } = task.wait.detail
  return watchId || (wakeOn && wakeOn.length > 0) ? number : undefined
}

function WatchingPrActivityPill({ prNumber }: { prNumber: number }) {
  return (
    <span
      data-slot="watching-pr-pill"
      className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-border bg-muted px-2 text-xs leading-none font-medium text-muted-foreground"
    >
      {watchingPrLabel(prNumber)}
    </span>
  )
}

/** One root task as a stop: its status shape, its title, what it does or waits for, the count of
 *  its settled workers and the time in this state. */
function StopRow({ task, flow }: { task: ActivityRun; flow: FlowContext }) {
  const { badge } = flow
  const box = rootNow(task, flow.ctx)
  const slideKey = flow.motion.slides[task.runId]?.key
  const held = (runId: string) => runId in flow.motion.workerHold
  const watchingPr = runningStandingWatchPr(task)
  return (
    <div
      data-slot="activity-flow-stop"
      data-flow-home={task.runId}
      className={cn(
        'grid min-h-[30px] min-w-0 grid-cols-[14px_minmax(0,1fr)] items-center gap-x-2.5 rounded-md md:grid-cols-[14px_minmax(0,auto)_minmax(0,1fr)_auto]',
        // The first line keeps its height, so the connectors still meet the status shape.
        task.reportHeadline && 'md:grid-rows-[30px_auto]',
        flow.highlighted === task.runId && MARKED,
      )}
    >
      <span className="relative z-[1] inline-flex h-[18px] items-center bg-card"><RunShape run={task} role="root" /></span>
      <span className="flex min-w-0 items-center gap-2">
        <h3 className="flex min-w-0 text-[13px] font-semibold text-foreground">
          <TaskTitleLink projectId={flow.projectId} runId={task.runId} title={task.title} code={task.squawkCode} tone={shapeOf(task, 'root').tone} global={flow.global} className="min-w-0 md:truncate" />
        </h3>
        <ActionBadge task={task} />
        {badge ? <ProjectBadge name={badge} /> : null}
        {watchingPr !== undefined ? <WatchingPrActivityPill prNumber={watchingPr} /> : null}
      </span>
      <TaskReportHeadline headline={task.reportHeadline} className="col-start-2 md:col-span-3 md:col-start-2 md:row-start-2" />
      <span data-slot="activity-now-line" className="col-start-2 flex min-w-0 items-baseline gap-1.5 text-[12.5px] text-muted-foreground md:col-start-3">
        <b data-slot="activity-verb" className={cn('shrink-0 font-semibold', TONE_INK[box.tone])}>{box.verb}</b>
        <span
          key={slideKey ?? 'still'}
          data-slot="activity-main"
          className={cn('min-w-0 truncate', box.mono && 'font-mono text-xs text-foreground', slideKey !== undefined && 'activity-slide')}
        >
          {box.mono ? box.main : `· ${box.main}`}
        </span>
      </span>
      <span className="col-start-2 flex items-center gap-2.5 md:col-start-4">
        {box.mono ? <Heartbeat rate={task.rate} className="h-3.5 w-[52px] max-md:hidden" /> : null}
        <FinishedCount task={task} held={held} />
        <StateAge at={box.since} now={flow.ctx.now} />
      </span>
    </div>
  )
}

/** The text links of a task: each open peer request it sent, and each peer it waits for that no
 *  card draws (a task that needs you, or one that waits outside). */
function SentRequests({ runId, flow }: { runId: string; flow: FlowContext }) {
  const waits = flow.waits.filter((wait) => !flow.home.has(wait.peerRunId))
  return <OpenPeerLinks runId={runId} projectId={flow.projectId} requests={flow.requests} waits={waits} index={flow.index} global={flow.global} />
}

/** A task drawn in full: its stop, then its worker tiles, the tasks it waits for and the links. */
function Branch({ branch, flow }: { branch: FlowBranch; flow: FlowContext }) {
  const { task } = branch
  const { badge } = flow
  const hasTiles = workerRows(task, (runId) => runId in flow.motion.workerHold).length > 0
  const kids: Kid[] = []
  if (hasTiles) kids.push({ key: 'tiles', y: TILE_Y, node: <WorkerTiles task={task} flow={flow} /> })
  for (const child of branch.branches) kids.push({ key: child.task.runId, y: STOP_Y, node: <Branch branch={child} flow={flow} /> })
  for (const link of branch.links) kids.push({ key: `link:${link.runId}`, y: STOP_Y, node: <AwaitedLink task={link} flow={flow} /> })
  const texts = lineTexts(task.runId, flow.requests, flow.index, flow.waits)
  const sent = <SentRequests runId={task.runId} flow={flow} />
  if (kids.length === 0) {
    const box = rootNow(task, flow.ctx)
    const watchingPr = runningStandingWatchPr(task)
    return (
      <AgentTile
        as="div"
        run={task}
        role="root"
        line={{ verb: box.verb, tone: box.tone, main: box.main, mono: box.mono }}
        since={box.since}
        headline={task.reportHeadline}
        texts={texts}
        flow={flow}
        extra={
          <>
            {watchingPr !== undefined ? <WatchingPrActivityPill prNumber={watchingPr} /> : null}
            <ActionBadge task={task} />
            {badge ? <ProjectBadge name={badge} /> : null}
            <FinishedCount task={task} />
          </>
        }
        attrs={{ 'data-activity-card': task.runId, 'data-activity-row': task.runId, 'data-flow-home': task.runId, 'data-slot': 'activity-flow-tile' }}
        className={cn(flow.highlighted === task.runId && MARKED)}
        footer={<div className="col-span-2 col-start-2 empty:hidden">{sent}</div>}
      />
    )
  }
  return (
    <div data-activity-card={task.runId} data-activity-row={task.runId} data-rung={task.rung} className="min-w-0">
      <LineText texts={texts} />
      <FlowNode stops={<><StopRow task={task} flow={flow} /><div className="ml-6 empty:hidden">{sent}</div></>} kids={kids} />
    </div>
  )
}

function WaiterStop({ waiter, flow }: { waiter: FlowWaiter; flow: FlowContext }) {
  if (waiter.link) return <WaiterLink task={waiter.task} flow={flow} />
  return (
    <div data-activity-card={waiter.task.runId} data-activity-row={waiter.task.runId} data-rung={waiter.task.rung} className="min-w-0">
      <LineText texts={lineTexts(waiter.task.runId, flow.requests, flow.index, flow.waits)} />
      <StopRow task={waiter.task} flow={flow} />
      <div className="ml-6 empty:hidden"><SentRequests runId={waiter.task.runId} flow={flow} /></div>
    </div>
  )
}

function Card({ card, flow }: { card: FlowCard; flow: FlowContext }) {
  const solo = card.waiters.length === 0 && card.head.branches.length === 0 && card.head.links.length === 0
    && workerRows(card.head.task, (runId) => runId in flow.motion.workerHold).length === 0
  return (
    <article
      data-slot="activity-flow-card"
      data-flow-card={card.head.task.runId}
      className={cn(
        'min-w-0 rounded-xl border border-card-edge bg-card shadow-card',
        solo ? 'p-1' : 'px-3.5 py-2.5',
        card.head.task.runId in flow.motion.entering && 'activity-card-enter',
      )}
    >
      {card.waiters.length === 0 ? (
        <Branch branch={card.head} flow={flow} />
      ) : (
        <FlowNode
          stops={card.waiters.map((waiter) => <WaiterStop key={waiter.task.runId} waiter={waiter} flow={flow} />)}
          kids={[{ key: card.head.task.runId, y: STOP_Y, node: <Branch branch={card.head} flow={flow} /> }]}
        />
      )}
    </article>
  )
}

export interface ActivityFlowProps extends ActivityListSharedProps {
  /** The lines of work: the section's count, so a drawn card never sits under a 0. */
  cards: readonly FlowCard[]
  home: ReadonlyMap<string, number>
}

export function ActivityFlow({ cards, home, requestsByProject, waitsByProject, indexByProject, now, global, grouped, projectOrder, motion = EMPTY_MOTION }: ActivityFlowProps) {
  const [highlighted, setHighlighted] = React.useState<string | undefined>(undefined)
  const order = React.useMemo(() => new Map(cards.map((card, at) => [card, at] as const)), [cards])
  if (cards.length === 0) return null

  const renderCards = (records: readonly FlowCard[]) => (
    <div className="flex min-w-0 flex-col gap-2.5">
      {records.map((card) => {
        const index = indexByProject.get(card.projectId) ?? EMPTY_INDEX
        const flow: FlowContext = {
          projectId: card.projectId,
          badge: global ? card.projectName : undefined,
          global,
          requests: requestsByProject.get(card.projectId) ?? EMPTY_REQUESTS,
          waits: waitsByProject.get(card.projectId) ?? EMPTY_WAITS,
          index,
          ctx: { now, titleOf: (runId) => index.get(runId)?.title ?? 'Unreadable task' },
          motion,
          home,
          cardIndex: order.get(card) ?? 0,
          highlighted,
          onHighlight: setHighlighted,
        }
        return <Card key={card.head.task.runId} card={card} flow={flow} />
      })}
    </div>
  )

  return (
    <section data-slot="activity-working" aria-label="Agents at work" className="flex min-w-0 flex-col gap-2.5">
      <SectionHeading title="Agents at work" count={cards.length} countSlot="activity-working-count" help="Read down a line: each task waits for what is below it" />
      <ActivityProjectGroups
        items={cards}
        grouped={grouped}
        projectOrder={projectOrder}
        countSuffix={count => count === 1 ? 'line of work' : 'lines of work'}
        renderItems={renderCards}
      />
    </section>
  )
}
