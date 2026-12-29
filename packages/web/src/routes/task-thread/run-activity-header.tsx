import { useContext, useMemo, useState, type ReactNode } from 'react'
import { useServerOffline } from '@/api/server-connection'
import { ChevronDownIcon, GitBranchIcon } from '@/components/design-icons'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useHostOffline } from '@/api/host-connection'
import { useRunRelationships } from '@/api/queries'
import { Pill } from '@/components/pill'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

import { ThreadRightContext, THREAD_FACTS_ID, toggleFacts } from './preview/thread-right'
import { ActivitySummary, type SummaryItem } from './activity-summary'
import { RunActivityDock, useActivityStatusFacts } from './run-activity-dock'
import { listsWorkers } from './run-relationships'
import { SessionHeaderPortal } from './session-header'
import { activeStepIndex, railSteps, stepGlyph } from './step-rail'
import { reduceThreadOnce } from './shared-thread'
import { useTaskHistory } from './task-history'
import type { ThreadState } from './thread-state'

export interface ThreadActivityProps {
  run: ApiRun
  thread: ThreadState
  currentThread: ThreadState
  currentComplete: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  /** False while the Activity view is already open (whole page or side pane): shows the same
   *  status, icon and facts as a non-interactive chip without the chevron or popover. */
  interactive?: boolean
}

/** Close the popover on a task change and whenever the control stops opening a popover. */
export function useActivityPopoverState(runId: string, interactive: boolean) {
  const [open, setOpen] = useState(false)
  const [selectionRunId, setSelectionRunId] = useState(runId)
  if (selectionRunId !== runId) {
    setSelectionRunId(runId)
    setOpen(false)
  }
  if (!interactive && open) {
    setOpen(false)
  }
  return { open: interactive && open, setOpen }
}

function useHeaderActivityFacts(run: ApiRun, thread: ThreadState, currentThread: ThreadState, currentComplete: boolean) {
  const status = useActivityStatusFacts(run, thread, currentThread, currentComplete)
  const delegated = listsWorkers(run)
  const relationships = useRunRelationships(run.id, { enabled: delegated })
  const workerCount = useMemo(() => {
    const receiptIds = run.delegation?.role === 'root' ? run.delegation.receipts.map((r) => r.workerId) : []
    const fetchedIds = relationships.data?.workers.map((w) => w.workerId) ?? []
    return new Set([...receiptIds, ...fetchedIds]).size
  }, [run.delegation, relationships.data?.workers])
  const steps = railSteps(run)
  const activeStep = steps.length > 0 ? steps[activeStepIndex(run.currentStepId, steps)] : undefined

  return {
    stale: useServerOffline(),
    statusText: status.statusText,
    glyph: status.glyph,
    allComplete: status.allComplete,
    failed: status.failed,
    activeStepName: activeStep?.name,
    // A finished step says nothing beside the status. A running, paused or failed step does.
    shownStepName: activeStep && stepGlyph(activeStep.status, run.status) !== 'done' ? activeStep.name : undefined,
    workerCount,
    agentCounts: status.agentCounts,
    cost: status.cost,
    nextCheckText: status.line.nextCheck?.text,
    line: status.line,
  }
}

function triggerAriaLabel(facts: ReturnType<typeof useHeaderActivityFacts>): string {
  const parts = [`Session activity: ${facts.stale ? 'Last known: ' : ''}${facts.statusText}`]
  if (facts.line.reason) parts.push(facts.line.reason)
  if (facts.nextCheckText) parts.push(`Next check ${facts.nextCheckText}`)
  if (facts.activeStepName) parts.push(`step ${facts.activeStepName}`)
  if (facts.workerCount > 0) parts.push(`${facts.workerCount} ${facts.workerCount === 1 ? 'worker' : 'workers'}`)
  if (facts.agentCounts.total > 0) parts.push(`${facts.agentCounts.done}/${facts.agentCounts.total} subagents`)
  if (facts.cost) parts.push(`cost ${facts.cost}`)
  return parts.join('; ')
}

function ActivityPopover({
  props,
  align,
  sideOffset,
  collisionPadding = 0,
  contentClassName,
  children,
}: {
  props: ThreadActivityProps
  align: 'start' | 'end'
  sideOffset: number
  collisionPadding?: number
  contentClassName: string
  children: ReactNode
}) {
  const { run, thread, currentThread, currentComplete, open, onOpenChange } = props
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        data-slot="run-activity-popover"
        className={contentClassName}
      >
        {/* A subagent row goes to the agent's view inside the Activity tab, and the popover closes
            (hearsay-tools/squawk#4712). */}
        <RunActivityDock
          presentation="panel"
          run={run}
          thread={thread}
          currentThread={currentThread}
          currentComplete={currentComplete}
          onOpenAgent={() => onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  )
}

/** A status that already counts the workers ("Waiting for 1 worker") leaves the workers fact out:
 *  the same count twice reads as two facts (hearsay-tools/squawk#5107). */
export function statusCountsWorkers(status: string): boolean {
  return /\b\d+ workers?\b/i.test(status)
}

/** The workers fact. The phone line writes it as the Workers section's branch glyph and the
 *  count: a bare `1w` beside a duration reads as "1 week" (hearsay-tools/squawk#5107). */
function workersFact(count: number, short: boolean): ReactNode {
  const words = `${count} ${count === 1 ? 'worker' : 'workers'}`
  if (!short) return <span data-slot="activity-workers-badge">{words}</span>
  return (
    <span data-slot="activity-workers-badge" className="inline-flex items-center gap-0.5 tabular-nums">
      <GitBranchIcon aria-hidden="true" className="size-3 shrink-0" />
      {count}
      <span className="sr-only"> {count === 1 ? 'worker' : 'workers'}</span>
    </span>
  )
}

/** The trigger's facts after the status. The summary drops whole facts when the title needs the
 *  width: the step first, then the cost, the subagents and the workers. The phone status line
 *  writes the counts short (a branch glyph and the worker count, `1/2`), as its row did before
 *  (hearsay-tools/squawk#4581); the trigger's name spells them out. */
function triggerFacts(facts: ReturnType<typeof useHeaderActivityFacts>, status: string, short = false): SummaryItem[] {
  const agents = `${facts.agentCounts.done}/${facts.agentCounts.total}${short ? '' : ' agents'}`
  const showWorkers = facts.workerCount > 0 && !statusCountsWorkers(status)
  return [
    ...(facts.line.reason ? [{ id: 'reason', priority: 4, content: <span data-slot="run-activity-queue-reason">{short ? facts.line.shortReason : facts.line.reason}</span> }] : []),
    ...(facts.shownStepName ? [{ id: 'step', priority: 0, content: <span data-slot="run-activity-step" className={cn('truncate', short ? 'max-w-[96px]' : 'max-w-[140px]')}>{facts.shownStepName}</span> }] : []),
    ...(showWorkers ? [{ id: 'workers', priority: 3, content: workersFact(facts.workerCount, short) }] : []),
    ...(facts.agentCounts.total > 0 ? [{ id: 'subagents', priority: 2, content: <span data-slot="activity-subagents-badge">{agents}</span> }] : []),
    ...(facts.cost ? [{ id: 'cost', priority: 1, content: <span data-slot="run-activity-cost" className="font-mono text-xs">{facts.cost}</span> }] : []),
  ]
}

/**
 * Desktop header Activity control (hearsay-tools/squawk#4374): portaled into `RunHeader`'s
 * status slot on every task tab (from Session while mounted, or `TaskHeaderActivity` on other
 * tabs). Toggles task facts where they fit on Session; otherwise opens the popover. With Overview on
 * the whole page or in the side pane (`interactive={false}`), renders the same status, icon and
 * facts as an inert chip without the chevron or hover chrome.
 *
 * The slot takes the width the title leaves (`run-header.css`), and the control takes the width
 * of what it shows. The status (and chevron when interactive) always show; the summary shows the
 * facts that fit in the slot.
 */
export function DesktopActivityHeaderControl(props: ThreadActivityProps) {
  const { run, thread, currentThread, currentComplete, open, interactive = true } = props
  // The popover wraps the button; the column does not. Remember focus before React
  // detaches the old trigger and restore it only to its interactive replacement.
  const triggerRef = useMemo(() => {
    if (!interactive) return undefined
    let focused = false
    return (button: HTMLButtonElement | null) => {
      if (!button) return
      if (focused && document.activeElement === document.body) button.focus({ preventScroll: true })
      return () => { focused = document.activeElement === button }
    }
  }, [interactive])
  const right = useContext(ThreadRightContext)
  const full = useHeaderActivityFacts(run, thread, currentThread, currentComplete)
  const facts = right.facts ? { ...full, activeStepName: undefined, shownStepName: undefined, workerCount: 0, cost: undefined } : full
  const label = triggerAriaLabel(facts)
  const toggle = right.control === 'toggle'
  const expanded = toggle ? right.facts : open
  const statusColor = facts.allComplete ? 'text-semantic-green' : facts.failed ? 'text-semantic-red' : 'text-foreground'

  const content = (
    <>
      <span data-slot="pill" className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        {facts.glyph}
        <span data-slot="run-activity-status" className={statusColor}>
          <span data-slot="run-activity-status-label">{facts.stale && <span data-slot="last-known">Last known: </span>}{facts.statusText}</span>
        </span>
      </span>
      {/* The one grid track has a zero minimum: the facts add nothing to the smallest width of
          the control, so the slot can shrink until only the status (and chevron when interactive)
          show. The negative margin returns the gap; the summary puts it back before its first
          shown fact (`lead`). */}
      <span className="-ms-2 grid min-w-0 grid-cols-[minmax(0,max-content)]">
        <ActivitySummary items={triggerFacts(facts, facts.statusText)} lead={8} room="[data-slot='run-status-slot']" />
      </span>
    </>
  )

  if (!interactive) {
    return (
      <span
        data-slot="run-activity-chip"
        className="inline-flex min-h-9 max-w-full items-center gap-2 rounded-full border border-border/60 bg-card px-3 py-1 text-[12px] font-medium text-foreground"
      >
        {content}
      </span>
    )
  }

  const button = (
    <button
      ref={triggerRef}
      type="button"
      data-slot="run-activity-trigger"
      aria-label={label}
      {...(toggle && {
        'aria-expanded': expanded,
        'aria-controls': expanded ? THREAD_FACTS_ID : undefined,
        'aria-keyshortcuts': ']',
        title: `${expanded ? 'Hide' : 'Show'} task facts (])`,
        onClick: () => toggleFacts(expanded),
      })}
      className={cn(
        'inline-flex min-h-9 max-w-full items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-[12px] font-medium text-foreground shadow-xs transition-colors',
        'pointer-hover:bg-muted/60 active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        expanded && 'border-accent-strong/60',
      )}
    >
      {content}
      <ChevronDownIcon
        aria-hidden="true"
        className={cn(
          'size-3.5 shrink-0 text-soft-foreground motion-safe:transition-transform motion-reduce:transition-none',
          expanded && 'rotate-180',
        )}
      />
    </button>
  )

  if (toggle) return button
  // The header's `run-status-slot` holds it (`session-header.tsx`).
  return (
    <ActivityPopover
      props={props}
      align="end"
      sideOffset={6}
      contentClassName="w-[380px] max-w-[calc(100vw-2rem)] max-h-[min(70dvh,540px)] overflow-y-auto overscroll-contain p-0"
    >
      {button}
    </ActivityPopover>
  )
}

/** The room the phone status line's facts measure against: `RunHeader` wraps the status line
 *  (trigger, Archived pill, notifying mark) in it. */
export const MOBILE_STATUS_ROOM = "[data-slot='mobile-status-room']"

/**
 * Phone Activity control (hearsay-tools/squawk#4581): the status line under the title in the
 * shell's top bar, on every task tab. The status pill, then the facts, then a chevron when
 * interactive; the facts are the desktop trigger's `ActivitySummary`, so whole facts leave in
 * the same order when the line is full. The line keeps the 18px height of the static pill it
 * replaces. When interactive, the button's own box is the 44px hit area: negative margins let it
 * reach 18px up over the title (not a control) and 8px down into the bar's padding, and its
 * padding puts the line back where the pill was. On the Activity tab (`interactive={false}`), the
 * same status pill and facts render inert without a button or chevron.
 */
export function MobileActivityHeaderControl(props: ThreadActivityProps) {
  const { run, thread, currentThread, currentComplete, open, interactive = true } = props
  const facts = useHeaderActivityFacts(run, thread, currentThread, currentComplete)
  const hostOffline = useHostOffline()
  const label = triggerAriaLabel(facts)
  const { attention } = facts.line

  const content = (
    <>
      {/* A long status ("Waiting for worker replies") truncates rather than push the chevron
          out of the column, but only once every fact has left: the facts' track shrinks first. */}
      <Pill data-slot="mobile-run-status" dot={attention.tone} shape={attention.shape} pulse={attention.pulse && !hostOffline && !facts.stale} className="min-w-0 px-2 py-px text-xs leading-4">
        <span data-slot="run-activity-status-label" className="truncate">{facts.stale && <span data-slot="last-known">Last known: </span>}{facts.line.label}</span>
      </Pill>
      {/* As on desktop: the one grid track has a zero minimum, so the facts never widen the
          line; the summary puts the gap back before its first shown fact (`lead`). */}
      <span className="-ms-1.5 grid min-w-0 shrink-[1000] grid-cols-[minmax(0,max-content)]">
        <ActivitySummary items={triggerFacts(facts, facts.line.label, true)} lead={6} room={MOBILE_STATUS_ROOM} className="h-[18px] gap-1.5 text-xs" />
      </span>
    </>
  )

  if (!interactive) {
    return (
      <span
        data-slot="run-activity-chip-mobile"
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 md:hidden"
      >
        {content}
      </span>
    )
  }

  return (
    <ActivityPopover
      props={props}
      align="start"
      sideOffset={10}
      collisionPadding={8}
      contentClassName="w-[420px] max-w-[calc(100vw-1rem)] max-h-[min(65dvh,460px)] overflow-y-auto overscroll-contain p-0"
    >
      <button
        type="button"
        data-slot="run-activity-trigger-mobile"
        aria-label={label}
        className={cn(
          '-mt-[18px] -mb-2 inline-flex h-tap max-w-full min-w-0 items-center gap-1.5 rounded-md pt-[18px] pb-2 text-start md:hidden',
          'focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring',
        )}
      >
        {content}
        <ChevronDownIcon
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 text-soft-foreground motion-safe:transition-transform motion-reduce:transition-none',
            open && 'rotate-180',
          )}
        />
      </button>
    </ActivityPopover>
  )
}

/** Portals the Activity header control into `RunHeader`'s status slots on tabs where Session is
 *  not mounted. Those tabs keep the popover unless Overview itself is visible. */
export function TaskHeaderActivity({ run, interactive }: { run: ApiRun; interactive: boolean }) {
  const history = useTaskHistory(run.id)
  const activeTurn = run.status === 'running'
  const thread = useMemo(() => reduceThreadOnce(history.visibleEvents, activeTurn), [history.visibleEvents, activeTurn])
  const currentThread = useMemo(() => reduceThreadOnce(history.currentEvents, activeTurn), [history.currentEvents, activeTurn])
  const { open, setOpen } = useActivityPopoverState(run.id, interactive)
  const props: ThreadActivityProps = {
    run,
    thread,
    currentThread,
    currentComplete: history.currentComplete,
    interactive,
    open,
    onOpenChange: setOpen,
  }
  return (
    <SessionHeaderPortal
      desktop={<DesktopActivityHeaderControl {...props} />}
      mobile={<MobileActivityHeaderControl {...props} />}
    />
  )
}
