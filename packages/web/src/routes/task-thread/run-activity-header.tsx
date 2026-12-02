import { useMemo, type ReactNode } from 'react'
import { ChevronDownIcon } from '@/components/design-icons'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useHostOffline } from '@/api/host-connection'
import { useRunRelationships } from '@/api/queries'
import { Pill } from '@/components/pill'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

import { ActivitySummary, type SummaryItem } from './activity-summary'
import { RunActivityDock, useActivityStatusFacts } from './run-activity-dock'
import { listsWorkers } from './run-relationships'
import { activeStepIndex, railSteps, stepGlyph } from './step-rail'
import type { ThreadState } from './thread-state'

export const ULTRAWIDE_ACTIVITY_QUERY = '(min-width: 1600px)'

export interface ThreadActivityProps {
  run: ApiRun
  thread: ThreadState
  currentThread: ThreadState
  currentComplete: boolean
  onOpenWorker: (id: string) => void
  /** Popover on mobile/standard desktop (or while Live Preview is open); sidebar on ultra-wide. */
  mode: 'popover' | 'sidebar'
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Keep the popover open while a child sheet (SubagentSheet) owns focus above it. */
  keepOpen?: boolean | undefined
  /** Optional custom auto-focus handler when the popover opens (e.g., restoring focus to a subagent row). */
  onOpenAutoFocus?: ((event: Event) => void) | undefined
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

function triggerAriaLabel(facts: ReturnType<typeof useHeaderActivityFacts>, mode: 'popover' | 'sidebar'): string {
  const parts = [`Session activity: ${facts.statusText}`]
  if (facts.nextCheckText) parts.push(`Next check ${facts.nextCheckText}`)
  if (facts.activeStepName) parts.push(`step ${facts.activeStepName}`)
  if (facts.workerCount > 0) parts.push(`${facts.workerCount} ${facts.workerCount === 1 ? 'worker' : 'workers'}`)
  if (facts.agentCounts.total > 0) parts.push(`${facts.agentCounts.done}/${facts.agentCounts.total} subagents`)
  if (facts.cost) parts.push(`cost ${facts.cost}`)
  if (mode === 'sidebar') parts.push('toggle activity sidebar')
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
  const { run, thread, currentThread, currentComplete, onOpenWorker, open, onOpenChange, keepOpen = false, onOpenAutoFocus } = props
  const suppressWhileChildOpen = (event: Event) => {
    if (keepOpen) event.preventDefault()
  }
  return (
    <Popover open={open} onOpenChange={(next) => { if (!next && keepOpen) return; onOpenChange(next) }}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        data-slot="run-activity-popover"
        className={contentClassName}
        onOpenAutoFocus={onOpenAutoFocus}
        onInteractOutside={suppressWhileChildOpen}
        onPointerDownOutside={suppressWhileChildOpen}
        onFocusOutside={suppressWhileChildOpen}
        onEscapeKeyDown={suppressWhileChildOpen}
      >
        <RunActivityDock
          presentation="panel"
          run={run}
          thread={thread}
          currentThread={currentThread}
          currentComplete={currentComplete}
          onOpenWorker={onOpenWorker}
        />
      </PopoverContent>
    </Popover>
  )
}

/** The trigger's facts after the status. The summary drops whole facts when the title needs the
 *  width: the step first, then the cost, the subagents and the workers. The phone status line
 *  writes the counts short (`5w`, `1/2`), as its row did before (hearsay-tools/squawk#4581); the
 *  trigger's name spells them out. */
function triggerFacts(facts: ReturnType<typeof useHeaderActivityFacts>, short = false): SummaryItem[] {
  const workers = short ? `${facts.workerCount}w` : `${facts.workerCount} ${facts.workerCount === 1 ? 'worker' : 'workers'}`
  const agents = `${facts.agentCounts.done}/${facts.agentCounts.total}${short ? '' : ' agents'}`
  return [
    ...(facts.shownStepName ? [{ id: 'step', priority: 0, content: <span data-slot="run-activity-step" className={cn('truncate', short ? 'max-w-[96px]' : 'max-w-[140px]')}>{facts.shownStepName}</span> }] : []),
    ...(facts.workerCount > 0 ? [{ id: 'workers', priority: 3, content: <span data-slot="activity-workers-badge">{workers}</span> }] : []),
    ...(facts.agentCounts.total > 0 ? [{ id: 'subagents', priority: 2, content: <span data-slot="activity-subagents-badge">{agents}</span> }] : []),
    ...(facts.cost ? [{ id: 'cost', priority: 1, content: <span data-slot="run-activity-cost" className="font-mono text-xs">{facts.cost}</span> }] : []),
  ]
}

/**
 * Desktop header Activity trigger (hearsay-tools/squawk#4374): sits in `RunHeader`'s status slot,
 * opening the Activity popover on standard desktop (`< 1600px` or when Live Preview is open) or
 * toggling the ultra-wide right-hand Activity sidebar (`>= 1600px`).
 *
 * The slot takes the width the title leaves (`run-header.css`), and the button takes the width of
 * what it shows. The status and the chevron always show; the summary shows the facts that fit in
 * the slot.
 */
export function DesktopActivityHeaderControl(props: ThreadActivityProps) {
  const { run, thread, currentThread, currentComplete, mode, open, onOpenChange } = props
  const facts = useHeaderActivityFacts(run, thread, currentThread, currentComplete)
  const label = triggerAriaLabel(facts, mode)
  const statusColor = facts.allComplete ? 'text-semantic-green' : facts.failed ? 'text-semantic-red' : 'text-foreground'

  const button = (
    <button
      type="button"
      data-slot="run-activity-trigger"
      data-activity-mode={mode}
      aria-expanded={open}
      aria-label={label}
      onClick={mode === 'sidebar' ? () => onOpenChange(!open) : undefined}
      className={cn(
        'inline-flex min-h-9 max-w-full items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-[12px] font-medium text-foreground shadow-xs transition-colors',
        'pointer-hover:bg-muted/60 active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        open && 'border-accent-strong/60',
      )}
    >
      <span data-slot="pill" className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        {facts.glyph}
        <span data-slot="run-activity-status" className={statusColor}>
          <span data-slot="run-activity-status-label">{facts.statusText}</span>
        </span>
      </span>
      {/* The one grid track has a zero minimum: the facts add nothing to the smallest width of
          the button, so the slot can shrink until only the status and the chevron show. The
          negative margin returns the button's gap; the summary puts it back before its first
          shown fact (`lead`). */}
      <span className="-ms-2 grid min-w-0 grid-cols-[minmax(0,max-content)]">
        <ActivitySummary items={triggerFacts(facts)} lead={8} room="[data-slot='run-status-slot']" />
      </span>
      <ChevronDownIcon
        aria-hidden="true"
        className={cn(
          'size-3.5 shrink-0 text-soft-foreground motion-safe:transition-transform motion-reduce:transition-none',
          open && 'rotate-180',
        )}
      />
    </button>
  )

  return (
    <span data-slot="run-status-slot" className="hidden">
      {mode === 'sidebar' ? button : (
        <ActivityPopover
          props={props}
          align="end"
          sideOffset={6}
          contentClassName="w-[380px] max-w-[calc(100vw-2rem)] max-h-[min(70dvh,540px)] overflow-y-auto overscroll-contain p-0"
        >
          {button}
        </ActivityPopover>
      )}
    </span>
  )
}

/** The room the phone status line's facts measure against: `RunHeader` wraps the status line
 *  (trigger, Archived pill, notifying mark) in it. */
export const MOBILE_STATUS_ROOM = "[data-slot='mobile-status-room']"

/**
 * Phone Activity trigger (hearsay-tools/squawk#4581): the status line under the title in the
 * shell's top bar, on the Session tab. The status pill, then the facts, then a chevron; the facts
 * are the desktop trigger's `ActivitySummary`, so whole facts leave in the same order when the line
 * is full. The line keeps the 18px height of the static pill it replaces. The button's own box is
 * the 44px hit area: negative margins let it reach 18px up over the title (not a control) and 8px
 * down into the bar's padding, and its padding puts the line back where the pill was.
 */
export function MobileActivityHeaderControl(props: ThreadActivityProps) {
  const { run, thread, currentThread, currentComplete, open } = props
  const facts = useHeaderActivityFacts(run, thread, currentThread, currentComplete)
  const hostOffline = useHostOffline()
  const label = triggerAriaLabel(facts, 'popover')
  const { attention } = facts.line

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
        aria-expanded={open}
        aria-label={label}
        className={cn(
          '-mt-[18px] -mb-2 inline-flex h-tap max-w-full min-w-0 items-center gap-1.5 rounded-md pt-[18px] pb-2 text-start md:hidden',
          'focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-ring',
        )}
      >
        {/* A long status ("Waiting for worker replies") truncates rather than push the chevron
            out of the column, but only once every fact has left: the facts' track shrinks first. */}
        <Pill data-slot="mobile-run-status" dot={attention.tone} shape={attention.shape} pulse={attention.pulse && !hostOffline} className="min-w-0 px-2 py-px text-xs leading-4">
          <span data-slot="run-activity-status-label" className="truncate">{facts.line.label}</span>
        </Pill>
        {/* As on desktop: the one grid track has a zero minimum, so the facts never widen the
            line; the summary puts the gap back before its first shown fact (`lead`). */}
        <span className="-ms-1.5 grid min-w-0 shrink-[1000] grid-cols-[minmax(0,max-content)]">
          <ActivitySummary items={triggerFacts(facts, true)} lead={6} room={MOBILE_STATUS_ROOM} className="h-[18px] gap-1.5 text-xs" />
        </span>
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
