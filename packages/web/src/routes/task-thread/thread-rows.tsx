import { ArrowDownIcon } from '@/components/design-icons'
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import { flushSync } from 'react-dom'
import { Virtualizer, type VirtualizerHandle } from 'virtua'

import { jumpLabel } from './pending-ask-navigation'
import {
  readThreadMeasurements,
  readThreadMeasurementCandidate,
  saveThreadMeasurements,
} from './thread-scroll'

/**
 * The reader's own scroll direction, for chrome that yields to reading (hearsay-tools/cezarion#1601).
 * `tail` means the transcript pinned to the live tail again, which ends a reading session.
 */
export type ReaderScrollEvent =
  | { direction: 'up' | 'down'; distanceFromBottom: number }
  | { direction: 'tail' }
export type ReaderScrollListener = (event: ReaderScrollEvent) => void

/** One renderable thread row — a user bubble, a grouped block, whatever the view flattened. */
export interface ThreadRow {
  key: string
  /** Stable entry identity when the row key can change as adjacent history is grouped. */
  identity?: string | undefined
  node: ReactNode
  /** The row sits close to the next one: two agent messages in a row read as one exchange. */
  tight?: boolean | undefined
}

export interface ThreadScrollControls {
  /** Callback ref for the rows container; finds the shell scroller from it. */
  attachContent: (el: HTMLElement | null) => void
  /** The shell scroller, for virtua's `scrollRef`. Filled by `attachContent`. */
  scrollElRef: RefObject<HTMLElement | null>
  /** virtua's imperative handle while the thread is virtualized (VirtualRows fills it) —
   *  programmatic scrolls must go through it, or they race virtua's own offset writes. */
  virtualizerRef: RefObject<VirtualizerHandle | null>
  /** Consume the original arrival once, unless reader/history intent has cancelled it. */
  restoreMeasurements: (viewKey: string) => boolean
  ownsMeasurementRestore: (viewKey: string) => boolean
  /** True while the reader is away from the live tail — the pill's visibility. */
  pillVisible: boolean
  /** The pill's action: pin to the live tail and stick again. A focus target, when given,
   *  receives focus once it exists under the scroller (the pending question, #1495). */
  /** `focusTarget` returns the element to focus, null while it is not mounted yet, or false to
   *  give the late focus up (its question was answered). */
  jumpToLatest: (focusTarget?: (root: HTMLElement) => HTMLElement | null | false) => void
  /** Navigate within loaded history, through virtua when the target is unmounted. Focus goes to
   *  `focusTarget(row)` when it returns an element, otherwise to the row itself. A saved top restores the prior viewport through virtua. */
  jumpToRow: (key: string, index: number, focusTarget?: (row: HTMLElement) => HTMLElement | null, savedTop?: number) => void
  /** Load one older page while preserving the current pixel anchor. */
  loadOlder: () => void
  /** Subscribe to the reader's scroll direction; returns the unsubscribe. */
  subscribeReaderScroll: (listener: ReaderScrollListener) => () => void
  /** Re-pin if stuck — the keyboard-settled hook (content height didn't change, but the
   *  visual viewport did, so the RO won't fire). */
  restickIfStuck: () => void
}

/**
 * The flattened rows, rendered by the mode thread-scroll.ts picked. Both modes produce the
 * same `[data-slot="thread-row"]` wrappers (each a flex column, so bubbles keep `self-end`);
 * the spacing that used to be the column's `gap` is each row's bottom padding, so the two
 * modes measure identically.
 */
export function ThreadRows({
  runId,
  rows,
  mode,
  controls,
}: {
  runId: string
  rows: ThreadRow[]
  mode: 'flat' | 'virtual'
  controls: ThreadScrollControls
}) {
  if (mode === 'virtual') return <VirtualRows runId={runId} rows={rows} controls={controls} />
  return (
    <div ref={controls.attachContent} data-slot="thread-rows" data-virtualized="false" className="[overflow-anchor:none]">
      {rows.map((row) => (
        // content-visibility skips render work for off-screen rows; the intrinsic-size hint
        // keeps the scrollbar stable before a skipped row is first measured.
        <div
          key={row.key}
          data-slot="thread-row"
          data-row-key={row.key}
          data-row-identity={row.identity}
          data-tight={row.tight ? '' : undefined}
          className="flex w-full flex-col pb-2.5 data-tight:pb-2 [contain-intrinsic-block-size:auto_3rem] [content-visibility:auto]"
        >
          {row.node}
        </div>
      ))}
    </div>
  )
}

function VirtualRows({
  runId,
  rows,
  controls,
}: {
  runId: string
  rows: ThreadRow[]
  controls: ThreadScrollControls
}) {
  // Route params reuse the task-thread component. Give virtua a run-owned lifetime so the
  // destination commit cannot inherit the departing thread's offset and measurement state.
  // The keyed mount also makes attachContent claim the destination before that transcript
  // paints, while the per-run cache below supplies its already measured geometry.
  return <VirtualRowsSession key={runId} runId={runId} rows={rows} controls={controls} />
}

/** Scroll runs before ResizeObserver. Pin just the focused row and mounted rows
 * that have outgrown virtua's last measurement before it windows the old sizes.
 * Keep keys, not indexes: loading older history can move the same row. */
function useRetainedRows(
  container: RefObject<HTMLElement | null>,
  { scrollElRef, virtualizerRef }: ThreadScrollControls,
  rows: ThreadRow[],
) {
  const [focused, setFocused] = useState<string | null>(null)
  const [growing, setGrowing] = useState<string[]>([])
  useLayoutEffect(() => {
    const root = container.current
    if (!root) return
    const readFocus = () => {
      const active = document.activeElement
      return active && root.contains(active) ? active.closest<HTMLElement>('[data-row-key]')?.dataset.rowKey ?? null : null
    }
    const onFocus = () => setFocused(readFocus())
    const onBlur = () => setFocused(null)
    const beforeScroll = (event: Event) => {
      const handle = virtualizerRef.current
      if (!handle || event.target !== scrollElRef.current) return
      // Like the task list, check activeElement even if Chrome skipped focusin
      // while the window was inactive. Capture runs before virtua's listener.
      const active = readFocus()
      const expanded = [...root.querySelectorAll<HTMLElement>('[data-row-index]')].filter(row =>
        row.offsetHeight > Math.round(handle.getItemSize(Number(row.dataset.rowIndex))))
      if (!expanded.length && active === focused) return
      flushSync(() => {
        setFocused(active)
        if (expanded.length) setGrowing(expanded.map(row => row.dataset.rowKey!))
      })
    }
    root.addEventListener('focusin', onFocus)
    root.addEventListener('focusout', onBlur)
    document.addEventListener('scroll', beforeScroll, { capture: true, passive: true })
    return () => {
      root.removeEventListener('focusin', onFocus)
      root.removeEventListener('focusout', onBlur)
      document.removeEventListener('scroll', beforeScroll, true)
    }
  }, [container, focused, scrollElRef, virtualizerRef])
  useLayoutEffect(() => {
    if (!growing.length || !container.current) return
    // Virtua already observes the item wrappers. Release the temporary pins
    // after its observer has applied the new sizes in this resize delivery.
    const measurement = new ResizeObserver(() => setGrowing([]))
    for (const row of container.current.querySelectorAll<HTMLElement>('[data-row-index]')) {
      if (growing.includes(row.dataset.rowKey!)) measurement.observe(row)
    }
    return () => measurement.disconnect()
  }, [container, growing])
  if (!focused && !growing.length) return []
  const keys = new Set(growing)
  if (focused) keys.add(focused)
  return rows.flatMap(({ key }, index) => keys.has(key) ? [index] : [])
}

function VirtualRowsSession({
  runId,
  rows,
  controls,
}: {
  runId: string
  rows: ThreadRow[]
  controls: ThreadScrollControls
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const keepMounted = useRetainedRows(containerRef, controls, rows)
  const previousRows = useRef(rows)
  const firstKey = rows[0]?.key
  const previousFirstKey = previousRows.current[0]?.key
  const sharesLeadingBoundary =
    rows.some((row) => row.key === previousFirstKey) ||
    previousRows.current.some((row) => row.key === firstKey)
  // `shift` moves virtua's SIZE CACHE, not just its scroll anchor. Applying it to a
  // live append assigns existing messages their neighbours' heights; unchanged DOM
  // nodes do not resize, so ResizeObserver cannot repair the resulting overlap (#160).
  // Only shift when an existing edge moves because history was added/removed at start.
  const shift = firstKey !== previousFirstKey && sharesLeadingBoundary
  const disjointReplacement =
    previousRows.current.length > 0 &&
    rows.length > 0 &&
    !sharesLeadingBoundary
  useLayoutEffect(() => {
    previousRows.current = rows
  }, [rows])
  // #795 native proof: a 1253-row saved cache was rejected at a 456-row SSE mount
  // and never retried. Capture it locally; detach during hydration may save prefix
  // estimates into the map, but cannot replace this original arrival candidate.
  const [candidate] = useState(() => readThreadMeasurementCandidate(runId))
  const [hydration, setHydration] = useState(() => ({
    cache: readThreadMeasurements(runId, rows.length, rows.map(row => row.key)), generation: 0,
  }))
  const awaitingCompatibleCache = useRef(hydration.cache === undefined && candidate?.rowKeys?.length === candidate?.rows && candidate !== undefined)
  useLayoutEffect(() => {
    if (!disjointReplacement) return
    awaitingCompatibleCache.current = false
    setHydration((current) => ({ cache: undefined, generation: current.generation + 1 }))
  }, [disjointReplacement, firstKey])
  useLayoutEffect(() => {
    const keys = candidate?.rowKeys
    if (!awaitingCompatibleCache.current) {
      // Immediate/fresh arrivals have no delayed candidate to protect. Their ongoing
      // native scroll corrections continue to update memory as before.
      controls.restoreMeasurements(runId)
      return
    }
    if (!candidate || !keys) return
    // Only a compatible prefix can become the original list. Append beyond it,
    // history prepend/eviction or replacement permanently abandon this candidate.
    if (rows.length > candidate.rows || rows.some((row, index) => row.key !== keys[index])) {
      awaitingCompatibleCache.current = false
      controls.restoreMeasurements(runId)
      return
    }
    if (rows.length !== candidate.rows) return
    awaitingCompatibleCache.current = false
    if (!controls.restoreMeasurements(runId)) return
    // virtua accepts cache on mount only. One child remount leaves route scroll
    // controls/arrival ownership alive; never remount on ordinary append/prepend.
    setHydration({ cache: candidate.cache, generation: 1 })
  }, [candidate, rows, controls.restoreMeasurements, runId])
  const rowCountRef = useRef(rows.length)
  rowCountRef.current = rows.length
  const rowKeysRef = useRef(rows.map(row => row.key))
  rowKeysRef.current = rows.map(row => row.key)
  const lastHandleRef = useRef<VirtualizerHandle | null>(null)
  const attachHandle = useCallback(
    (handle: VirtualizerHandle | null) => {
      controls.virtualizerRef.current = handle
      if (handle) {
        lastHandleRef.current = handle
      } else if (lastHandleRef.current) {
        // Detach = unmount: snapshot in the ref callback, where the handle is still known
        // (effect cleanup order vs ref detach is not a contract worth leaning on).
        // Leaving while replay is partial must retain the complete original candidate
        // as well as its pending scroll memory. Cancelled reader intent saves normally.
        const retainOriginal = awaitingCompatibleCache.current && candidate?.rowKeys &&
          rowCountRef.current < candidate.rows && controls.ownsMeasurementRestore(runId)
        if (!retainOriginal) {
          saveThreadMeasurements(runId, { rows: rowCountRef.current, cache: lastHandleRef.current.cache, rowKeys: rowKeysRef.current })
        }
        lastHandleRef.current = null
      }
    },
    [runId, controls.virtualizerRef, controls.ownsMeasurementRestore, candidate],
  )

  // virtua needs the distance between the scroller's content start and the virtualizer (the
  // run header + column padding above the rows). Measured, not assumed: header height varies
  // by breakpoint and content. A stale value only shifts the overscan window (buffered), so
  // re-measuring on viewport resize is enough.
  const [startMargin, setStartMargin] = useState(0)
  useLayoutEffect(() => {
    const measure = () => {
      const container = containerRef.current
      const scroller = controls.scrollElRef.current
      if (!container || !scroller) return
      setStartMargin(
        Math.max(
          0,
          Math.round(
            container.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
          ),
        ),
      )
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [controls.scrollElRef])

  return (
    <div
      ref={(el) => {
        containerRef.current = el
        controls.attachContent(el)
      }}
      data-slot="thread-rows"
      data-virtualized="true"
      className="[overflow-anchor:none]"
    >
      {/* Older history prepends rows. `shift` keeps the existing viewport anchored while virtua
          measures the new start, and the thread scroll owner applies the stable-row correction. */}
      <Virtualizer
        key={hydration.generation}
        ref={attachHandle}
        scrollRef={controls.scrollElRef}
        startMargin={startMargin}
        shift={shift}
        keepMounted={keepMounted}
        {...(hydration.cache !== undefined ? { cache: hydration.cache } : {})}
      >
        {rows.map((row, index) => (
          <div key={row.key} data-slot="thread-row" data-row-index={index} data-row-key={row.key} data-row-identity={row.identity} data-tight={row.tight ? '' : undefined} className="flex w-full flex-col pb-2.5 data-tight:pb-2">
            {row.node}
          </div>
        ))}
      </Virtualizer>
    </div>
  )
}

/** The floating "Jump to latest" pill, absolutely positioned above the dock by its caller. With a
 *  question pending, it names how many questions wait at the tail (hearsay-tools/cezarion#1495). */
export function JumpToLatestPill({ onJump, pendingQuestions = 0 }: { onJump: () => void; pendingQuestions?: number }) {
  return (
    <button
      type="button"
      data-slot="jump-to-latest"
      data-pending-questions={pendingQuestions > 0 ? pendingQuestions : undefined}
      // Never forward the click event: the jump's optional argument is a focus target.
      onClick={() => onJump()}
      // On a phone it is a round icon button at the end edge (hearsay-tools/squawk#4584); its
      // label stays its accessible name.
      className="pointer-events-auto inline-flex min-h-tap min-w-tap items-center justify-center gap-1.5 rounded-full border border-border bg-background px-3.5 text-xs font-medium text-muted-foreground shadow-sm hover:text-foreground max-md:size-tap max-md:p-0"
    >
      <ArrowDownIcon aria-hidden className="size-3.5 max-md:size-4" />
      <span className="max-md:sr-only">{jumpLabel(pendingQuestions)}</span>
    </button>
  )
}
