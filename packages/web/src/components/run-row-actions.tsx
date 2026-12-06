import type { RunSummary } from '@open-mercato/cezar-api-client'
import { isSweepable } from '@open-mercato/cezar-api-client/contract/run-predicates'
import type * as React from 'react'
import { ArchiveIcon } from '@/components/design-icons'
import { PinToggle } from '@/components/pin-toggle'
import type { useSwipeToArchive } from '@/components/use-swipe-to-archive'
import { cn } from '@/lib/utils'

/**
 * The unread mark: a small neutral dot. It is not the outcome colour, so a finished row does not
 * show two identical dots beside its status dot, which already says done or failed.
 */
export function UnreadMark({ className }: { className?: string | undefined }) {
  return (
    <span
      role="img"
      aria-label="unread"
      title="Unread — not opened since it finished"
      data-slot="unread-marker"
      className={cn('size-1.5 shrink-0 rounded-full bg-foreground', className)}
    />
  )
}

/** One button of the action group: an 18px by 20px target that takes its own fill under the
 *  pointer. Narrow on purpose: every pixel here comes out of the meta line's references. */
const ROW_ACTION_CLASS = 'h-5 w-[18px] rounded-[5px] hover:bg-muted'

/** An action the row does not carry yet (pin an unpinned task, archive) is quiet until the
 *  pointer or keyboard focus is in the row. It is never hidden: the control can be found
 *  without a pointer over the row. A pinned pin is a state, so it stays at full strength. */
const ROW_ACTION_QUIET_CLASS =
  'opacity-70 group-hover/task-row:opacity-100 group-has-[:focus-visible]/task-row:opacity-100'

/**
 * The action group of a sidebar task row where a pointer can hover: the pin, then the archive
 * button, side by side at the end of the meta line. That line has room to spare on almost every
 * row, so the title keeps the whole row width (the width-priority rule in `task-quick-list.tsx`).
 *
 * The group is 20px tall on a 16px line and takes the difference from negative margins, so it
 * never sets the row's height. Under the pointer it gains a surface, which is paint only: no
 * geometry changes on hover (#617).
 */
export function RunRowActions({
  run,
  title,
  onTogglePin,
  onArchiveRun,
}: {
  run: RunSummary
  /** The row's full stored title: the archive button's accessible name. */
  title: string
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  onArchiveRun?: ((run: RunSummary) => void | Promise<unknown>) | undefined
}) {
  const archivable = Boolean(onArchiveRun) && isSweepable(run)
  if (!onTogglePin && !archivable) return null
  return (
    <span
      data-slot="task-row-actions"
      className="-my-[2px] -mr-1 flex shrink-0 items-center rounded-[6px] group-hover/task-row:bg-card group-hover/task-row:shadow-xs group-hover/task-row:ring-1 group-hover/task-row:ring-border group-has-[:focus-visible]/task-row:bg-card group-has-[:focus-visible]/task-row:ring-1 group-has-[:focus-visible]/task-row:ring-border"
    >
      {onTogglePin ? (
        <PinToggle
          pinned={Boolean(run.pinned)}
          onToggle={(pinned) => onTogglePin(run, pinned)}
          className={cn(ROW_ACTION_CLASS, !run.pinned && ROW_ACTION_QUIET_CLASS)}
        />
      ) : null}
      {archivable ? (
        <button
          type="button"
          data-action="archive-run"
          aria-label={`Archive ${title}`}
          title="Archive task"
          onClick={(event) => {
            event.stopPropagation()
            onArchiveRun?.(run)
          }}
          className={cn(
            'inline-flex shrink-0 items-center justify-center text-soft-foreground transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
            ROW_ACTION_CLASS,
            ROW_ACTION_QUIET_CLASS,
          )}
        >
          <ArchiveIcon className="size-[12px]" aria-hidden="true" />
        </button>
      ) : null}
    </span>
  )
}

/**
 * The trailing slot of a sidebar task row on a device that cannot hover, and in the mobile
 * shell: the unread marker and the pin as a 44px target. The slot is 44px wide and stretches to
 * the row's height, so the target stays inside its own row. There is no archive button: these
 * rows swipe (#780 §7).
 */
export function RunRowTouchSlot({
  run,
  unread,
  onTogglePin,
}: {
  run: RunSummary
  unread: boolean
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
}) {
  return (
    <span data-slot="task-row-trailing" className="relative flex w-tap shrink-0 items-center justify-center self-stretch">
      {unread ? <UnreadMark className={onTogglePin ? 'absolute top-1/2 left-0 -translate-y-1/2' : undefined} /> : null}
      {onTogglePin ? (
        <PinToggle
          pinned={Boolean(run.pinned)}
          onToggle={(pinned) => onTogglePin(run, pinned)}
          className="absolute top-1/2 left-1/2 min-h-tap min-w-tap -translate-x-1/2 -translate-y-1/2"
        />
      ) : null}
    </span>
  )
}

/**
 * The swipe surface around a row where references are inert (touch, the mobile shell): a pointer
 * that can hover gets the row and no wrapper. Where references are inert the wrapper is ALWAYS
 * there, swipeable or not: a row that starts swiping (its run just finished) must keep its
 * element tree, or React remounts it and the focused link goes with it.
 *
 * The swipe state stays with the row (it paints `swipe.bind` and `swipe.offset` on its own
 * element), so this only wraps what the row hands it.
 */
export function RunRowSwipeFrame({
  inertReferences,
  swipeable,
  swipe,
  title,
  onArchive,
  shape = 'row',
  children,
}: {
  inertReferences: boolean
  swipeable: boolean
  /** `row`: a rounded sidebar row. `card`: a full-width task list card, square like its list. */
  shape?: 'row' | 'card'
  swipe: Pick<ReturnType<typeof useSwipeToArchive>, 'surfaceRef' | 'offset' | 'phase' | 'past' | 'close'>
  title: string
  /** The same archive the gesture runs: resolving `false` (or rejecting) snaps the row back. */
  onArchive: () => void | Promise<unknown>
  children: React.ReactNode
}) {
  if (!inertReferences) return children
  return (
    <div
      ref={swipe.surfaceRef}
      data-slot="task-row-swipe"
      data-swipe={swipeable ? 'on' : undefined}
      data-phase={swipeable ? swipe.phase : undefined}
      // `pan-y pinch-zoom`: the browser keeps vertical scrolling and pinch zoom; the gesture only
      // ever reads horizontal moves.
      className={cn('relative', shape === 'row' && 'rounded-[6px]', swipeable && 'touch-pan-y touch-pinch-zoom overflow-hidden')}
    >
      {/* Tapping the parked action leaves the row parked until the list drops it, or until the
          archive fails: then it snaps back, as a released swipe does. */}
      {swipe.offset < 0 ? (
        <SwipeArchiveAction width={-swipe.offset} past={swipe.past} title={title} onArchive={() => archiveFromAction(onArchive, swipe.close)} rounded={shape === 'row'} />
      ) : null}
      {children}
    </div>
  )
}

/** Runs the parked action's archive and closes the row when it reports a failure. */
function archiveFromAction(onArchive: () => void | Promise<unknown>, close: () => void): void {
  try {
    const result = onArchive()
    if (result && typeof result.then === 'function') {
      result.then((archived) => {
        if (archived === false) close()
      }, close)
    }
  } catch {
    close()
  }
}

/**
 * What a swipe uncovers behind a finished row (#780 §7): an 88px `Archive` action while short,
 * the whole uncovered width in `--info` with `Release to archive` once past the commit point.
 * Hidden from assistive tech: the row stays ONE link, and the thread's own Archive is the path
 * that does not need a gesture.
 */
function SwipeArchiveAction({ width, past, title, onArchive, rounded }: {
  width: number
  past: boolean
  title: string
  onArchive: () => void
  rounded: boolean
}) {
  return (
    <div
      data-slot="task-row-swipe-action"
      data-past={past ? 'true' : undefined}
      aria-hidden="true"
      style={{ width }}
      className={cn(
        'absolute inset-y-0 right-0 flex items-stretch justify-end overflow-hidden',
        rounded && 'rounded-[6px]',
        // Ink on --info is the violet pill's pair (`--signal-ink`): #121722 dark, #FFFFFF light.
        past ? 'bg-info text-signal-ink' : 'bg-muted text-foreground',
      )}
    >
      {past ? (
        <span className="flex w-full items-center justify-center gap-2 text-[12px] font-semibold whitespace-nowrap">
          <ArchiveIcon className="size-[16px] shrink-0" aria-hidden="true" />
          Release to archive
        </span>
      ) : (
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Archive ${title}`}
          onClick={(event) => {
            event.stopPropagation()
            onArchive()
          }}
          className="flex w-[88px] shrink-0 flex-col items-center justify-center gap-1 text-[12px] font-semibold"
        >
          <ArchiveIcon className="size-[16px]" aria-hidden="true" />
          Archive
        </button>
      )}
    </div>
  )
}

/** Where a swipe must not start: a text field, a contenteditable, or a box that scrolls sideways
 *  (its own horizontal pan wins), or a node outside the row's DOM (a portal such as an open
 *  popover, whose events React still bubbles through the row). */
export function swipeStartIgnored(target: EventTarget | null, surface: Element): boolean {
  if (!(target instanceof Element) || !surface.contains(target)) return true
  if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return true
  for (let el: Element | null = target; el && el !== surface; el = el.parentElement) {
    if (el.scrollWidth <= el.clientWidth) continue
    const overflowX = getComputedStyle(el).overflowX
    if (overflowX === 'auto' || overflowX === 'scroll') return true
  }
  return false
}

/** The swipe handlers, minus the presses `swipeStartIgnored` excludes. Every later handler reads
 *  the gesture the press opened, so a press that opens none is ignored to its end. */
export function guardSwipeStart<B extends {
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void
  onKeyDownCapture: () => void
}>(bind: B): B {
  return {
    ...bind,
    onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
      if (!swipeStartIgnored(event.target, event.currentTarget)) return bind.onPointerDown(event)
      // An ignored press opens no gesture, but it is still a fresh press: it ends the last
      // gesture's click swallow (the hook's own reset), so its own tap is not swallowed.
      bind.onKeyDownCapture()
    },
  }
}
