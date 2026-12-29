import * as React from 'react'

import { projectAddress } from '@/api/run-address'
import { usePinRun, useProjectRuns } from '@/api/queries'
import { cockpitIcon } from '@/components/nav-items'
import { RunRowActions, RunRowSwipeFrame, RunRowTouchSlot } from '@/components/run-row-actions'
import { useSidebarArchive } from '@/components/sidebar-archive'
import { SidebarOriginFilter, useSidebarOrigin } from '@/components/sidebar-origin-filter'
import { CheckGlyph, CrossGlyph, DiamondGlyph } from '@/components/station-bar/station-glyph'
import { StatusDot } from '@/components/status-dot'
import { TaskSectionHeading } from '@/components/task-section-card'
import { UNREAD_ROW_CLASS, UnreadMark } from '@/components/unread-mark'
import { useSwipeToArchive } from '@/components/use-swipe-to-archive'
import { deriveAttention, type Attention, type AttentionRung } from '@/lib/attention'
import { useBareKeys } from '@/lib/bare-keys'
import { Link, useNavigate, useProjectMatch } from '@/lib/project-router'
import { isUnread } from '@/lib/read-state'
import { runRowFact } from '@/lib/run-row-meta'
import { sidebarBuckets, sidebarHidesRun } from '@/lib/sidebar-origin'
import { runStatusPresentation } from '@/lib/status-semantics'
import { runTitle, sidebarActiveRunId, type BucketLabel, type QuickListBucket, type QuickListRow } from '@/lib/task-groups'
import { groupTone, originCounts, originEmptyText, type TaskOrigin } from '@/lib/task-origin'
import { useIsDesktop } from '@/lib/use-desktop'
import { useNoHover } from '@/lib/use-no-hover'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import type { CockpitTaskFilterItem, CockpitTaskRowLabel, RunSummary } from '@open-mercato/cezar-api-client'
import { isSweepable } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/**
 * The task list beside a thread (`.ai/specs/2026-12-18-four-stations-shell.md` §6): every Needs you
 * task (uncapped, any origin), all Working tasks and every Finished task until it is archived. The
 * filter at its top narrows only Working and Finished.
 *
 * Presentational: `lib/task-groups.ts`, `lib/sidebar-origin.ts` and `lib/attention.ts` decide which
 * group, order and state a row has. Here are the markup, the router and the keyboard focus.
 */
export function TaskQuickList({
  runs,
  origin,
  taskFilters,
  onOriginChange,
  currentRunId = null,
  now = Date.now(),
  onTogglePin,
  onArchiveRun,
}: {
  runs: RunSummary[]
  /** The origin filter (`useSidebarOrigin`): All while no task filter is active. */
  origin: TaskOrigin
  /** Active plugin task-list filters published by the host (`health.cockpitTaskFilters`). */
  taskFilters: readonly CockpitTaskFilterItem[]
  onOriginChange: (origin: TaskOrigin) => void
  /** The run open at `/tasks/:id`, so its row can show as active. */
  currentRunId?: string | null
  /** Injected so the ages are not racing the clock in tests. */
  now?: number
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  onArchiveRun?: ((run: RunSummary) => void | Promise<unknown>) | undefined
}) {
  const counts = originCounts(runs, 'active', taskFilters)
  const buckets = sidebarBuckets(runs, origin)
  // The filter has a use only when at least one unarchived task matches a registered plugin filter.
  // A filter that is on keeps its control, so the user can always read it and clear it.
  const hasFilteredTask = taskFilters.some((filter) => (counts[filter.id] ?? 0) > 0)
  const showFilter = taskFilters.length > 0 && (hasFilteredTask || origin !== 'all')
  const focusRecovery = useQuickListFocusRecovery(runs, buckets, origin)
  const activeRunId = sidebarActiveRunId(currentRunId, runs)
  useTaskKeys(buckets, activeRunId)

  return (
    <div data-slot="quick-list" {...focusRecovery}>
      {/* Sticky: the control names a filter that is on, and a long list must not hide that Working
          and Finished are filtered. */}
      {showFilter ? (
        <div data-slot="quick-list-header" className="sticky top-0 z-10 flex min-h-[34px] items-center justify-between bg-sidebar px-2 text-xs text-soft-foreground">
          <span data-slot="quick-list-count">{counts.all ?? 0} {counts.all === 1 ? 'task' : 'tasks'}</span>
          <SidebarOriginFilter origin={origin} counts={counts} taskFilters={taskFilters} onChange={onOriginChange} />
        </div>
      ) : null}

      {buckets.length === 0 ? (
        <p className="px-2 py-3.5 text-xs text-soft-foreground">
          {origin === 'all'
            ? 'No tasks yet — describe one.'
            : origin === 'direct'
              ? 'No direct tasks.'
              : originEmptyText(origin, taskFilters)}
        </p>
      ) : (
        <QuickListBuckets buckets={buckets} currentRunId={activeRunId} now={now} onTogglePin={onTogglePin} onArchiveRun={onArchiveRun} />
      )}
    </div>
  )
}

/** `J` and `K` open the next and the previous task of the list. With the open task not in the list
 *  (archived, or filtered out), `J` opens the first one. */
function useTaskKeys(buckets: readonly QuickListBucket[], currentRunId: string | null): void {
  const navigate = useNavigate()
  const ids = buckets.flatMap((bucket) => bucket.rows.map((row) => row.run.id))
  // Navigation starts before React commits the new active row. Keep the destination
  // across intervening renders, and follow the active row again when it changes.
  const cursor = React.useRef(currentRunId)
  React.useLayoutEffect(() => {
    cursor.current = currentRunId
  }, [currentRunId])

  const move = (step: 1 | -1) => {
    const from = cursor.current
    const id = ids[(from === null ? -1 : ids.indexOf(from)) + step]
    if (id === undefined) return undefined
    return () => {
      cursor.current = id
      void navigate(`/tasks/${id}`)
    }
  }
  // Resolve on keydown so a key past either end still has no handler.
  useBareKeys({
    get 'next-item'() { return move(1) },
    get 'previous-item'() { return move(-1) },
  })
}

/** Which task row holds keyboard focus inside the element that takes `handlers`. */
function useFocusedRow() {
  const focusedRow = React.useRef<{ id: string; element: HTMLElement } | null>(null)
  const handlers = React.useMemo(() => ({
    onFocusCapture(event: React.FocusEvent<HTMLDivElement, HTMLElement>) {
      const row = event.target.closest<HTMLElement>('[data-slot="task-row"]')
      focusedRow.current = row?.dataset.runId ? { id: row.dataset.runId, element: event.target } : null
    },
    onBlurCapture(event: React.FocusEvent<HTMLDivElement>) {
      // An intentional exit (including blur to body) must not be restored by a later update.
      // Removing a focused row does not emit blur; that is the move/unpin path.
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) focusedRow.current = null
    },
  }), [])
  return [focusedRow, handlers] as const
}

function findBucketElement(root: HTMLElement, label: BucketLabel): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-slot="quick-list-bucket"]'))
    .find((el) => el.dataset.bucket === label) ?? null
}

function findRowLink(container: ParentNode | null | undefined, runId: string): HTMLElement | null {
  const row = Array.from(container?.querySelectorAll<HTMLElement>('[data-slot="task-row"]') ?? [])
    .find((el) => el.dataset.runId === runId)
  return row?.querySelector<HTMLElement>('a') ?? null
}

/**
 * Keeps keyboard focus inside the task list when a focused row moves or leaves without being
 * archived/removed:
 *  1. Status move within the list -> the moved row's link.
 *  2. Run hidden by the active origin filter -> the origin filter control.
 *  3. Archived or deleted runs -> left to `useSidebarArchive` or the caller.
 */
function useQuickListFocusRecovery(
  runs: readonly RunSummary[],
  buckets: readonly QuickListBucket[],
  origin: TaskOrigin,
) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [focusedRow, handlers] = useFocusedRow()

  React.useLayoutEffect(() => {
    const previous = focusedRow.current
    if (!previous || previous.element.isConnected) return
    // A disconnected control gets one recovery attempt, never a claim on future focus after
    // removal or navigation. A successful focus below captures the newly mounted control.
    focusedRow.current = null
    if (document.activeElement !== document.body) return
    const root = ref.current
    if (!root) return

    const destination = buckets.find((bucket) => bucket.rows.some((row) => row.run.id === previous.id))
    if (destination) {
      findRowLink(findBucketElement(root, destination.label), previous.id)?.focus({ preventScroll: true })
      return
    }

    if (sidebarHidesRun(runs, origin, previous.id)) {
      root.querySelector<HTMLElement>('[data-slot="sidebar-origin-filter"]')?.focus({ preventScroll: true })
    }
  })

  return { ref, ...handlers }
}

type RowActions = {
  onTogglePin: ((run: RunSummary, pinned: boolean) => void) | undefined
  /** Archive a finished row (#780). A promise that resolves `false` says the archive failed, and a
   *  swiped row snaps back. */
  onArchiveRun: ((run: RunSummary) => void | Promise<unknown>) | undefined
}

function QuickListBuckets({ buckets, currentRunId, now, ...actions }: RowActions & {
  buckets: readonly QuickListBucket[]
  currentRunId: string | null
  now: number
}) {
  const headingId = React.useId()
  return (
    <div className="flex flex-col gap-3">
      {buckets.map((bucket) => {
        const id = `${headingId}-${bucket.label.replaceAll(' ', '-')}`
        return (
          <section key={bucket.label} aria-labelledby={id} data-slot="quick-list-bucket" data-bucket={bucket.label}>
            <TaskSectionHeading id={id} label={bucket.label} count={bucket.rows.length} tone={groupTone(bucket.label, bucket.rows.map((row) => row.run))} className="min-h-[28px] px-2" />
            {bucket.rows.map((row) => (
              <RunRow key={row.run.id} row={row} isActive={row.run.id === currentRunId} now={now} {...actions} />
            ))}
          </section>
        )
      })}
    </div>
  )
}

const ACTIVE_ROW_CLASS = 'bg-sidebar-row-selected inset-ring inset-ring-border hover:bg-sidebar-row-selected'

/** Plugin-contributed task-row mark rendered at the lead of the sidebar meta line. */
function RowLabelMark({ label }: { label: CockpitTaskRowLabel }) {
  const Icon = cockpitIcon(label.icon)
  const title = label.title ?? label.text
  return (
    <span
      data-slot={`task-row-${label.id}`}
      role="img"
      aria-label={title}
      title={title}
      className={cn('mr-[4px] inline-block shrink-0 align-[-1px]', !label.sidebarOnly && 'text-semantic-info')}
    >
      <Icon aria-hidden="true" className="size-[10px]" />
    </span>
  )
}

/** What each state draws before the title: the glyph its station has in the bar, in the colour of
 *  that station's count. A task that works or waits has its status dot. */
const STATE_GLYPH: Partial<Record<AttentionRung, { Glyph: typeof DiamondGlyph; ink: string }>> = {
  'needs-permission': { Glyph: DiamondGlyph, ink: 'text-semantic-amber' },
  'needs-you': { Glyph: DiamondGlyph, ink: 'text-semantic-amber' },
  'needs-review': { Glyph: DiamondGlyph, ink: 'text-semantic-amber' },
  failed: { Glyph: CrossGlyph, ink: 'text-semantic-red' },
  done: { Glyph: CheckGlyph, ink: 'text-semantic-green' },
}

function RowGlyph({ run, attention }: { run: RunSummary; attention: Attention }) {
  const { label } = runStatusPresentation(run, attention)
  const state = STATE_GLYPH[attention.rung]
  return (
    <span data-slot="task-row-dot" data-rung={attention.rung} role="img" aria-label={label} title={label} className={cn('flex h-[19px] w-3.5 shrink-0 items-center justify-center', state?.ink)}>
      {state ? <state.Glyph /> : <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} aria-hidden="true" />}
    </span>
  )
}

function RowTitleLink({ to, title, unread, isActive, draggable }: { to: string; title: string; unread: boolean; isActive: boolean; draggable: boolean | undefined }) {
  return (
    <Link
      to={to}
      title={title}
      aria-current={isActive ? 'page' : undefined}
      draggable={draggable}
      className="flex h-[19px] min-w-0 flex-1 items-center gap-2 rounded-[2px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground"
    >
      <span data-slot="task-row-title" className={cn('min-w-0 truncate text-[13px] leading-[19px] font-medium text-muted-foreground', unread && 'font-semibold text-foreground', isActive && 'text-foreground')}>{title}</span>
      {unread ? <UnreadMark /> : null}
    </Link>
  )
}

/**
 * One task, in two lines:
 *
 *   [glyph] [title ..............] [unread] [pin][archive]
 *           [marks] [one fact ............] [code]
 *
 * The title leads, on one line; its tooltip has all of it. The fact is the wait word, else the time
 * since the task started or finished. The code is the secondary text at the end.
 *
 * The whole row opens `/tasks/:id`, but a click on a nested control (the title's real `<Link>`, the
 * pin, archive) belongs to that control. The pin and archive are siblings of the link, never its
 * children. On a device that cannot hover they give way to a 44px slot at the row's end that holds
 * the pin; archive is a swipe there.
 */
function RunRow({ row: { run, queuePosition }, isActive, now, onTogglePin, onArchiveRun }: RowActions & {
  row: QuickListRow
  isActive: boolean
  now: number
}) {
  const navigate = useNavigate()
  const noHover = useNoHover()
  const touchRow = !useIsDesktop() || noHover
  const swipeable = Boolean(onArchiveRun) && touchRow && isSweepable(run)
  const swipe = useSwipeToArchive({ id: run.id, enabled: swipeable, onArchive: () => onArchiveRun?.(run) })
  const to = `/tasks/${run.id}`
  const attention = deriveAttention(run)
  const title = runTitle(run)
  const unread = isUnread(run)
  return (
    <RunRowSwipeFrame inertReferences={touchRow} swipeable={swipeable} swipe={swipe} title={title} onArchive={() => onArchiveRun?.(run)}>
      <div
        data-slot="task-row"
        data-run-id={run.id}
        data-active={isActive ? 'true' : undefined}
        onClick={(event) => {
          // React bubbles a click in a portal (a menu, a tooltip) through this row.
          if (!event.currentTarget.contains(event.target as Node)) return
          if ((event.target as Element).closest('a, button, input')) return
          void navigate(to)
        }}
        {...(swipeable ? swipe.bind : {})}
        style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
        className={cn(
          'group/task-row flex cursor-pointer scroll-my-9 items-start gap-2 rounded-md px-2 py-1.5 hover:bg-sidebar-row-hover',
          // No native text selection mid-swipe (a mouse in the narrow shell would select instead).
          swipeable && 'select-none',
          // The finger moves the row 1:1; only the snap back or out animates.
          swipeable && swipe.phase !== 'dragging' && 'motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out',
          isActive && ACTIVE_ROW_CLASS,
          unread && UNREAD_ROW_CLASS,
        )}
      >
        <RowGlyph run={run} attention={attention} />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1">
            {/* A mouse drag on a swipeable row is the swipe, not a native link drag. */}
            <RowTitleLink to={to} title={title} unread={unread} isActive={isActive} draggable={swipeable ? false : undefined} />
            {touchRow ? null : <RunRowActions run={run} title={title} onTogglePin={onTogglePin} onArchiveRun={onArchiveRun} />}
          </div>
          {/* On the selected fill `--soft-foreground` is under 4.5:1; the line steps up one ink. */}
          <div data-slot="task-row-meta" className={cn('flex h-[16px] min-w-0 items-center gap-2 text-xs leading-[16px] text-soft-foreground', isActive && 'text-muted-foreground')}>
            <span className="min-w-0 flex-1 truncate">
              {run.cockpitRowLabels?.filter((label) => label.sidebarMark === true).map((label) => <RowLabelMark key={label.id} label={label} />)}
              <span data-slot="task-row-fact" className="tabular-nums">{runRowFact({ run, attention, queuePosition, now })}</span>
            </span>
            {run.squawkCode ? <span data-slot="task-row-code" className="shrink-0 font-mono">@{run.squawkCode}</span> : null}
          </div>
        </div>
        {touchRow ? <RunRowTouchSlot run={run} onTogglePin={onTogglePin} /> : null}
      </div>
    </RunRowSwipeFrame>
  )
}

/** The task list of one project, wired to live data, the router and the stored filter. */
export function TaskQuickListContainer({ projectId, enabled = true }: { projectId?: string | undefined; enabled?: boolean }) {
  const scope = projectId ?? queryScope()
  const runs = useProjectRuns(scope, enabled)
  const pin = usePinRun(projectAddress({ projectId: scope }))
  const archive = useSidebarArchive(projectAddress({ projectId: scope }))
  const [origin, setOrigin, taskFilters] = useSidebarOrigin()
  // Project-prefix-agnostic matches (step 3.2): `/p/<id>/tasks/:id` must light its row too.
  const match = useProjectMatch('/tasks/:id/*')
  const exact = useProjectMatch('/tasks/:id')
  const now = useNow(30_000)

  // Nothing at all until the list has answered: a skeleton here would be inventing rows, and an
  // empty state would claim "No tasks yet" before we know whether there are any.
  if (!runs.data) return null

  return (
    <TaskQuickList
      runs={runs.data}
      origin={origin}
      taskFilters={taskFilters}
      onOriginChange={setOrigin}
      currentRunId={match?.params.id ?? exact?.params.id ?? null}
      now={now}
      onTogglePin={(run, pinned) => pin.mutate({ id: run.id, pinned })}
      onArchiveRun={archive.archiveOne}
    />
  )
}
