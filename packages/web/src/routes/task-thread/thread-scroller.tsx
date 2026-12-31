import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { VirtualizerHandle } from 'virtua'
import { flushSync } from 'react-dom'

import { isCockpitE2e } from '@/lib/e2e-mode'
import { SessionHeaderContext } from './session-header'
import { dockedHeaderHeight } from './session-viewport'
import {
  NEAR_BOTTOM_SLACK_PX,
  isNearHistoryPrefetch,
  isNearHistoryStart,
  isNearBottom,
  firstVisibleThreadAnchor,
  readThreadMeasurementCandidate,
  readThreadScroll,
  saveThreadScroll,
  threadAnchorScrollTop,
  historyAnchorIndex,
  historyRowsPrepended,
  type ThreadRowAnchor,
  type ThreadRowPosition,
} from './thread-scroll'
import { holdScrollTarget, writeVirtualOffset } from './virtual-scroll-target'
import type {
  ReaderScrollEvent,
  ReaderScrollListener,
  ThreadScrollControls,
} from './thread-rows'

export {
  JumpToLatestPill,
  ThreadRows,
  type ReaderScrollEvent,
  type ReaderScrollListener,
  type ThreadRow,
  type ThreadScrollControls,
} from './thread-rows'

/**
 * The thread's scroll machinery: one hook that owns the shell scroller's behavior for the
 * route's lifetime, plus the threshold-switched rows renderer (flat + `content-visibility`
 * vs virtua — the rule and its measurements live in thread-scroll.ts) and the jump pill.
 *
 * ONE SCROLL OWNER (research §6 gotcha): the app shell's `[data-slot="main"]` region is the
 * only scroller — flat rows scroll it natively, virtua receives it via `scrollRef`, and this
 * hook is the only code steering it. Nothing here owns a nested scroll container.
 */

/**
 * Who owns a late jump focus in the main transcript (#1495). It outlives the hook instance on
 * purpose: "Jump to latest" resets paged history, which unmounts the thread until the newest
 * page is back, and the remounted thread must still take the focus. Mounting another task, a
 * later jump or a reader gesture bumps the generation, which cancels it.
 */
const documentFocus = { viewKey: undefined as string | undefined, generation: 0 }

/** A scroll counts as the reader's within this window after a wheel, touch, key or scrollbar
 *  gesture: smooth scrolling keeps moving after the last wheel event. */
const READER_GESTURE_MS = 600
/** Movement one way before it counts as a direction, so a small reversal inside one gesture
 *  cannot fold and unfold the card again and again. */
const READER_DIRECTION_SLOP_PX = 24

/**
 * Stick-to-bottom, the jump pill, and the per-view scroll cache (spec §"Task thread").
 *
 *  - While content grows, stay pinned to the bottom ONLY while the reader is within
 *    {@link NEAR_BOTTOM_SLACK_PX} of it; the moment they scroll up, growth stops moving them
 *    and the pill appears.
 *  - First visit lands at the tail (chat convention); a revisit restores the cached position —
 *    including through the SSE replay, which re-grows the content after mount: the desired
 *    offset is re-applied on every growth until it is reachable or the user scrolls.
 */
export function useThreadScroll(
  viewKey: string,
  options: {
    startAtEnd?: boolean | undefined
    surface?: 'document' | 'panel'
    onLoadOlder?: (() => Promise<void>) | undefined
    onPrefetchOlder?: (() => void) | undefined
    onJumpToLatest?: (() => Promise<void>) | undefined
    rowKeys?: readonly string[]
    rowIdentities?: readonly (string | undefined)[]
  } = {},
): ThreadScrollControls {
  const { surface = 'document', onLoadOlder, onPrefetchOlder, onJumpToLatest, rowKeys = [], rowIdentities = [] } = options
  const rowKeysRef = useRef(rowKeys)
  rowKeysRef.current = rowKeys
  const rowIdentitiesRef = useRef(rowIdentities)
  rowIdentitiesRef.current = rowIdentities
  const onLoadOlderRef = useRef(onLoadOlder)
  onLoadOlderRef.current = onLoadOlder
  const onPrefetchOlderRef = useRef(onPrefetchOlder)
  onPrefetchOlderRef.current = onPrefetchOlder
  const viewKeyRef = useRef(viewKey)
  viewKeyRef.current = viewKey
  const scrollElRef = useRef<HTMLElement | null>(null)
  // State, not a ref: crossing the virtualization threshold mid-replay REPLACES the rows
  // container, and the observers below must re-subscribe to the new element.
  const [contentEl, setContentEl] = useState<HTMLElement | null>(null)
  const [pillVisible, setPillVisible] = useState(false)

  const stuckRef = useRef(true)
  /** Arrival and the pill land on an answerable ask's heading. A reader gesture ends that:
   *  a reader who then scrolls to the tail follows the real bottom, so a later resize (the
   *  Activity card opening, the pill leaving) never scrolls them back up to the question. */
  const askTargetRef = useRef(true)
  const downIntentAtRef = useRef(0)
  /** Last reader gesture (wheel, touch, nav key); scroll movement after it is the reader's. */
  const readerGestureAtRef = useRef(0)
  const readerListenersRef = useRef(new Set<ReaderScrollListener>())
  const emitReaderScroll = useCallback((event: ReaderScrollEvent) => {
    for (const listener of [...readerListenersRef.current]) listener(event)
  }, [])
  const subscribeReaderScroll = useCallback((listener: ReaderScrollListener) => {
    readerListenersRef.current.add(listener)
    return () => { readerListenersRef.current.delete(listener) }
  }, [])
  /** A cached offset not yet reachable (content still replaying). Cleared by user intent. */
  const pendingRestoreRef = useRef<number | null>(null)
  // #795: reaching a pixel through fresh estimates is not reader intent. Keep the
  // original arrival owner until compatible measurements arrive or intent cancels it.
  const measurementRestoreRef = useRef<{ viewKey: string; top: number } | null>(null)
  /** Arrival (cache restore / land at tail) happens once per view, not once per container. */
  const arrivedForRef = useRef<string | null>(null)
  /** virtua's handle while virtualized (VirtualRows fills it), null in flat mode. */
  const virtualizerRef = useRef<VirtualizerHandle | null>(null)

  const contentElRef = useRef<HTMLElement | null>(null)
  /** Cancels the row target held in a virtualized thread. */
  const cancelHeldTargetRef = useRef<(() => void) | undefined>(undefined)
  const cancelHeldTarget = useCallback(() => {
    cancelHeldTargetRef.current?.()
    cancelHeldTargetRef.current = undefined
  }, [])
  useEffect(() => cancelHeldTarget, [cancelHeldTarget])

  const writeOffset = useCallback((top: number) => {
    const scroller = scrollElRef.current
    if (!scroller) return
    if (virtualizerRef.current) writeVirtualOffset(scroller, () => virtualizerRef.current, top)
    else scroller.scrollTop = top
  }, [])

  const setOffset = useCallback((top: number) => {
    cancelHeldTarget()
    writeOffset(top)
  }, [cancelHeldTarget, writeOffset])

  /** Puts a virtual row `offset` px below the scroller's top edge and follows it while rows
   *  around it are measured. A panel passes no `rowKeys`; its rows keep the index they had. */
  const holdRow = useCallback((row: { key: string; index: number }, offset: number) => {
    cancelHeldTarget()
    const content = contentElRef.current
    if (!content) return
    cancelHeldTargetRef.current = holdScrollTarget(content, () => {
      const scroller = scrollElRef.current
      const handle = virtualizerRef.current
      const index = rowKeysRef.current.length > 0 ? rowKeysRef.current.indexOf(row.key) : row.index
      if (!scroller || !handle || index < 0) return null
      const start = content.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
      return Math.max(0, Math.min(start + handle.getItemOffset(index) - offset, scroller.scrollHeight - scroller.clientHeight))
    }, writeOffset)
  }, [cancelHeldTarget, writeOffset])

  const toBottom = useCallback(() => {
    const scroller = scrollElRef.current
    if (!scroller) return
    // An answerable ask owns the arrival target, including replay and later layout growth,
    // until the reader's own gesture. Keep its heading below the sticky header instead of
    // aligning the card's bottom.
    const askIndex = askTargetRef.current ? rowKeysRef.current.findIndex(key => key.startsWith('pending-ask:')) : -1
    const ask = askTargetRef.current
      ? scroller.querySelector<HTMLElement>('[data-slot="ask-card"][data-pinned="true"][data-resolved="false"]')
      : null
    const header = scroller.querySelector<HTMLElement>('[data-slot="run-header"]')
    const inset = header && getComputedStyle(header).position === 'sticky' ? dockedHeaderHeight(header) : 0
    if (ask) {
      setOffset(scroller.scrollTop + ask.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset - 12)
    } else if (askIndex >= 0 && virtualizerRef.current) {
      holdRow({ key: rowKeysRef.current[askIndex]!, index: askIndex }, inset + 12)
    } else {
      setOffset(scroller.scrollHeight - scroller.clientHeight)
    }
    setPillVisible(!isNearBottom(scroller, NEAR_BOTTOM_SLACK_PX))
  }, [setOffset, holdRow])

  const applyArrival = useCallback(() => {
    const scroller = scrollElRef.current
    if (!scroller) return
    if (arrivedForRef.current !== viewKey) {
      arrivedForRef.current = viewKey
      askTargetRef.current = true
      const memory = options.startAtEnd ? undefined : readThreadScroll(viewKey)
      if (memory && !memory.atBottom) {
        stuckRef.current = false
        pendingRestoreRef.current = memory.top
        measurementRestoreRef.current = readThreadMeasurementCandidate(viewKey)?.rowKeys
          ? { viewKey, top: memory.top } : null
      } else {
        stuckRef.current = true
        pendingRestoreRef.current = null
        measurementRestoreRef.current = null
      }
    }
    if (pendingRestoreRef.current !== null) setOffset(pendingRestoreRef.current)
    else if (stuckRef.current) toBottom()
  }, [viewKey, setOffset, toBottom, options.startAtEnd])

  const ownsMeasurementRestore = useCallback((key: string): boolean => {
    // A destination render updates viewKeyRef before the old native ref detaches.
    // That departing committed owner may still retain its candidate (#795 review proof).
    return measurementRestoreRef.current?.viewKey === key
  }, [])
  const restoreMeasurements = useCallback((key: string): boolean => {
    const owner = measurementRestoreRef.current
    // Adoption additionally requires the active destination; departure ownership alone
    // must never let an old run/view consume the new view’s scroll restoration.
    if (!owner || !ownsMeasurementRestore(key) || key !== viewKeyRef.current) return false
    pendingRestoreRef.current = owner.top
    stuckRef.current = false
    measurementRestoreRef.current = null
    return true
  }, [ownsMeasurementRestore])

  // The callback ref runs in the destination commit itself. Applying arrival here closes the
  // gap between the route render and the follow-up state update that installs subscriptions;
  // the layout effect below re-applies once virtua's handle/content state are fully attached.
  const attachContent = useCallback((el: HTMLElement | null) => {
    setContentEl(el)
    if (el) {
      contentElRef.current = el
      scrollElRef.current = el.closest<HTMLElement>(
        surface === 'panel'
          ? '[data-slot="transcript-viewport"]'
          : '[data-slot="thread-transcript"], [data-slot="main"]',
      )
      applyArrival()
    }
  }, [surface, applyArrival])

  const restickIfStuck = useCallback(() => {
    if (stuckRef.current) toBottom()
  }, [toBottom])

  const loadingOlderRef = useRef(false)
  const loadingOlderOwnerRef = useRef(0)
  const jumpingToLatestRef = useRef(false)
  const wheelHistoryConsumedRef = useRef(false)
  const wheelGestureTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const touchHistoryConsumedRef = useRef(false)
  const pointerHistoryConsumedRef = useRef(false)

  const measuredRows = useCallback((scroller: HTMLElement): ThreadRowPosition[] =>
    [...scroller.querySelectorAll<HTMLElement>('[data-slot="thread-row"][data-row-key]')].map((row) => {
      const rect = row.getBoundingClientRect()
      return { key: row.dataset.rowKey!, top: rect.top, bottom: rect.bottom }
    }), [])

  type HistorySnapshot = {
    beforeHeight: number
    beforeTop: number
    anchor: ThreadRowAnchor | undefined
    anchorIndex: number
    beforeKeys: readonly string[]
  }
  const pendingHistoryRestoreRef = useRef<HistorySnapshot | null>(null)
  const inFlightHistoryAnchorRef = useRef<{ requestId: number; snapshot: HistorySnapshot } | null>(null)
  const flatAnchorSettleRef = useRef<{
    anchor: ThreadRowAnchor
    generation: number
    viewKey: string
  } | null>(null)
  const flatAnchorSettleTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearAnchorSettle = useCallback(() => {
    cancelHeldTarget()
    flatAnchorSettleRef.current = null
    clearTimeout(flatAnchorSettleTimerRef.current)
  }, [cancelHeldTarget])
  const previousScrollTopRef = useRef(0)
  const historyRestoreGenerationRef = useRef(0)

  const captureHistorySnapshot = useCallback((scroller: HTMLElement) => {
    const beforeKeys = rowKeysRef.current
    const identities = rowIdentitiesRef.current
    const anchor = firstVisibleThreadAnchor(scroller.getBoundingClientRect().top, measuredRows(scroller))
    const anchorIndex = anchor ? beforeKeys.indexOf(anchor.key) : -1
    const identity = identities[anchorIndex]
    if (anchor && identity && identities.indexOf(identity) === identities.lastIndexOf(identity)) {
      anchor.identity = identity
    }
    return {
      beforeHeight: scroller.scrollHeight,
      beforeTop: scroller.scrollTop,
      anchor,
      anchorIndex,
      beforeKeys,
    }
  }, [measuredRows])

  const refreshInFlightHistoryAnchor = useCallback((scroller: HTMLElement) => {
    const inFlight = inFlightHistoryAnchorRef.current
    if (!inFlight) return
    const snapshot = captureHistorySnapshot(scroller)
    if (snapshot.anchor !== undefined) inFlight.snapshot = snapshot
  }, [captureHistorySnapshot])

  useEffect(() => {
    if (!isCockpitE2e()) return
    const scrollTo = (top: number) => {
      pendingRestoreRef.current = null
      measurementRestoreRef.current = null
      historyRestoreGenerationRef.current += 1
      pendingHistoryRestoreRef.current = null
      inFlightHistoryAnchorRef.current = null
      clearAnchorSettle()
      jumpingToLatestRef.current = false
      stuckRef.current = false
      askTargetRef.current = false
      setOffset(top)
    }
    window.__cezThreadScrollTo = scrollTo
    return () => {
      if (window.__cezThreadScrollTo === scrollTo) delete window.__cezThreadScrollTo
    }
  }, [clearAnchorSettle, setOffset])

  const alignFlatHistoryAnchor = useCallback((scroller: HTMLElement) => {
    const settle = flatAnchorSettleRef.current
    if (!settle || virtualizerRef.current) return
    if (settle.viewKey !== viewKeyRef.current || settle.generation !== historyRestoreGenerationRef.current) {
      clearAnchorSettle()
      return
    }
    const nextTop = threadAnchorScrollTop(
      scroller.scrollTop,
      scroller.getBoundingClientRect().top,
      settle.anchor,
      measuredRows(scroller),
      scroller.scrollTop,
    )
    if (Math.abs(nextTop - scroller.scrollTop) > 0.5) {
      setOffset(nextTop)
      previousScrollTopRef.current = scroller.scrollTop
    }
  }, [clearAnchorSettle, measuredRows, setOffset])

  const restoreHistoryAnchor = useCallback((anchorIndex: number) => {
    const pending = pendingHistoryRestoreRef.current
    const current = scrollElRef.current
    if (!pending || !current) return
    pendingHistoryRestoreRef.current = null
    const fallbackTop = pending.beforeTop + Math.max(0, current.scrollHeight - pending.beforeHeight)
    const viewportTop = current.getBoundingClientRect().top
    const key = rowKeysRef.current[anchorIndex]
    const anchor = key !== undefined && pending.anchor ? { key, offset: pending.anchor.offset } : undefined
    if (virtualizerRef.current && anchor) {
      clearAnchorSettle()
      holdRow({ key: anchor.key, index: anchorIndex }, anchor.offset)
    } else {
      setOffset(threadAnchorScrollTop(
        current.scrollTop,
        viewportTop,
        anchor,
        measuredRows(current),
        fallbackTop,
      ))
      if (anchor !== undefined) {
        // Flat rows use `content-visibility: auto`: prepended rows that enter the viewport after
        // the initial jump switch from their 3rem intrinsic size to real layout height on the next
        // rendering updates. Keep re-aligning via rAF + ResizeObserver briefly unless reader intent cancels it.
        const settle = {
          anchor,
          generation: historyRestoreGenerationRef.current,
          viewKey: viewKeyRef.current,
        }
        clearAnchorSettle()
        flatAnchorSettleRef.current = settle
        flatAnchorSettleTimerRef.current = setTimeout(() => {
          if (flatAnchorSettleRef.current === settle) flatAnchorSettleRef.current = null
        }, 250)
        requestAnimationFrame(() => {
          if (flatAnchorSettleRef.current !== settle) return
          const scroller = scrollElRef.current
          if (scroller) alignFlatHistoryAnchor(scroller)
          requestAnimationFrame(() => {
            if (flatAnchorSettleRef.current !== settle) return
            const nextScroller = scrollElRef.current
            if (nextScroller) alignFlatHistoryAnchor(nextScroller)
          })
        })
      }
    }
  }, [alignFlatHistoryAnchor, clearAnchorSettle, holdRow, measuredRows, setOffset])

  const loadOlder = useCallback(() => {
    const scroller = scrollElRef.current
    const loadOlderHandler = onLoadOlderRef.current
    if (!scroller || !loadOlderHandler || loadingOlderRef.current) return
    // The explicit history button reaches this path without a gesture handler. Mark the reader
    // as browsing history before the page grows, so ResizeObserver cannot re-pin it to the tail.
    pendingRestoreRef.current = null
    measurementRestoreRef.current = null
    clearAnchorSettle()
    jumpingToLatestRef.current = false
    stuckRef.current = false
    loadingOlderRef.current = true
    const requestId = loadingOlderOwnerRef.current + 1
    loadingOlderOwnerRef.current = requestId
    previousScrollTopRef.current = scroller.scrollTop
    const inFlight = { requestId, snapshot: captureHistorySnapshot(scroller) }
    inFlightHistoryAnchorRef.current = inFlight
    const requestViewKey = viewKeyRef.current
    const requestGeneration = historyRestoreGenerationRef.current
    void loadOlderHandler().then(
      () => {
        if (viewKeyRef.current !== requestViewKey) return
        if (historyRestoreGenerationRef.current !== requestGeneration) return
        pendingHistoryRestoreRef.current = inFlight.snapshot
      },
      () => {},
    ).finally(() => {
      if (loadingOlderOwnerRef.current === requestId) {
        loadingOlderRef.current = false
        if (inFlightHistoryAnchorRef.current === inFlight) inFlightHistoryAnchorRef.current = null
      }
    })
  }, [captureHistorySnapshot, clearAnchorSettle])

  useEffect(() => () => {
    clearTimeout(wheelGestureTimerRef.current)
    clearTimeout(flatAnchorSettleTimerRef.current)
  }, [])

  const pendingFocusRef = useRef<MutationObserver | null>(null)
  /** Each jump owns its late focus: a later jump, reader intent or a view change bumps it (#1495).
   *  The main transcript keeps it in `documentFocus`, so it survives a remount of the same task. */
  const focusGenerationRef = useRef(0)
  const bumpFocus = useCallback((): number => {
    if (surface !== 'document') return ++focusGenerationRef.current
    return ++documentFocus.generation
  }, [surface])
  const ownsFocus = useCallback((viewKey: string, generation: number): boolean => surface === 'document'
    ? documentFocus.viewKey === viewKey && documentFocus.generation === generation
    : viewKeyRef.current === viewKey && focusGenerationRef.current === generation, [surface])
  useEffect(() => () => pendingFocusRef.current?.disconnect(), [viewKey, contentEl])

  const jumpToRow = useCallback((key: string, index: number, focusTarget?: (row: HTMLElement) => HTMLElement | null, savedTop?: number) => {
    const scroller = scrollElRef.current
    if (!scroller || !contentEl) return
    pendingRestoreRef.current = null
    measurementRestoreRef.current = null
    historyRestoreGenerationRef.current += 1
    pendingHistoryRestoreRef.current = null
    inFlightHistoryAnchorRef.current = null
    clearAnchorSettle()
    jumpingToLatestRef.current = false
    stuckRef.current = false
    downIntentAtRef.current = 0
    setPillVisible(true)
    bumpFocus()
    pendingFocusRef.current?.disconnect()
    const findRow = () => [...contentEl.querySelectorAll<HTMLElement>('[data-row-key]')]
      .find(row => row.dataset.rowKey === key)
    const header = scroller.querySelector<HTMLElement>('[data-slot="run-header"]')
    const inset = header && getComputedStyle(header).position === 'sticky' ? dockedHeaderHeight(header) : 0
    const revealTarget = (row: HTMLElement, target: HTMLElement) => {
      const scrollerRect = scroller.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      if (virtualizerRef.current && savedTop === undefined) {
        // The held row start is applied again while item sizes settle, after this
        // measurement. Hold the target's place inside the row instead, so it stays
        // in view. A target that fits below the row start keeps the row alignment.
        const withinRow = targetRect.top - row.getBoundingClientRect().top
        if (inset + withinRow + targetRect.height > scrollerRect.height) {
          holdRow({ key, index }, inset + 12 - withinRow)
        }
      } else if (targetRect.top < scrollerRect.top + inset || targetRect.bottom > scrollerRect.bottom) {
        setOffset(scroller.scrollTop + targetRect.top - scrollerRect.top - inset - 12)
      }
    }
    const focusRow = () => {
      const row = findRow()
      if (!row || getComputedStyle(row).visibility === 'hidden') return false
      const target = focusTarget?.(row) ?? row
      if (target === row) row.tabIndex = -1
      else revealTarget(row, target)
      target.focus({ preventScroll: true })
      if (document.activeElement !== target) return false
      pendingFocusRef.current?.disconnect()
      return true
    }
    if (savedTop !== undefined) setOffset(savedTop)
    else if (virtualizerRef.current) holdRow({ key, index }, inset)
    else {
      const row = findRow()
      if (row) setOffset(scroller.scrollTop + row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - inset)
    }
    // An off-screen virtual row mounts after the scroll. Focus when it exists,
    // not after an assumed number of animation frames.
    if (!focusRow()) {
      pendingFocusRef.current = new MutationObserver(() => { focusRow() })
      pendingFocusRef.current.observe(contentEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] })
    }
    saveThreadScroll(viewKey, { top: savedTop ?? scroller.scrollTop, atBottom: false })
  }, [clearAnchorSettle, contentEl, setOffset, holdRow, viewKey, bumpFocus])

  const jumpToLatest = useCallback((focusTarget?: (root: HTMLElement) => HTMLElement | null | false) => {
    const generation = bumpFocus()
    const owner = viewKeyRef.current
    pendingFocusRef.current?.disconnect()
    const scroller = scrollElRef.current
    if (!scroller) return
    pendingRestoreRef.current = null
    measurementRestoreRef.current = null
    historyRestoreGenerationRef.current += 1
    pendingHistoryRestoreRef.current = null
    inFlightHistoryAnchorRef.current = null
    clearAnchorSettle()
    jumpingToLatestRef.current = true
    stuckRef.current = true
    askTargetRef.current = true
    // The pin that follows is this hook's movement, not the reader's.
    readerGestureAtRef.current = 0
    emitReaderScroll({ direction: 'tail' })
    // Refreshing paged history can remount the transcript before this promise settles.
    // Let its replacement restore the user's new tail intent, not the old reading offset.
    saveThreadScroll(viewKey, { top: scroller.scrollHeight - scroller.clientHeight, atBottom: true })
    const pin = () => {
      if (stuckRef.current) toBottom()
    }
    // The refreshed tail can remount the entire task-thread route through ThreadLoading, so
    // anchor late focus observation on AppShell's persistent `[data-slot="main"]` container.
    const focusRoot =
      scroller.closest<HTMLElement>('[data-slot="main"]') ??
      scroller.closest<HTMLElement>('[data-route="task-thread"]') ??
      scroller
    const owns = () => ownsFocus(owner, generation)
    // True when the wait is over: the target took focus, or the caller gave it up.
    const focus = () => {
      const target = focusTarget?.(focusRoot)
      if (target === false) return true
      if (!target) return false
      target.focus({ preventScroll: true })
      return document.activeElement === target
    }
    void (onJumpToLatest?.() ?? Promise.resolve()).finally(() => {
      // Two frames: the history reset often paints the tail after the first rAF, so a single
      // native smooth scrollTo landed on the newest page's start instead of the live end.
      requestAnimationFrame(() => {
        pin()
        requestAnimationFrame(() => {
          pin()
          requestAnimationFrame(() => {
            if (owns()) jumpingToLatestRef.current = false
          })
          // A later jump, a reader gesture or another task since the click: no late focus.
          if (!focusTarget || !owns() || focus()) return
          pendingFocusRef.current?.disconnect()
          const observer = new MutationObserver(() => {
            if (!owns()) observer.disconnect()
            else if (focus()) observer.disconnect()
          })
          pendingFocusRef.current = observer
          observer.observe(focusRoot, { childList: true, subtree: true })
        })
      })
    })
  }, [clearAnchorSettle, onJumpToLatest, viewKey, toBottom, bumpFocus, ownsFocus, emitReaderScroll])

  const lastRowKey = rowKeys.at(-1)
  const rowCount = rowKeys.length
  useLayoutEffect(() => {
    historyRestoreGenerationRef.current += 1
    pendingHistoryRestoreRef.current = null
    inFlightHistoryAnchorRef.current = null
    clearAnchorSettle()
    jumpingToLatestRef.current = false
    loadingOlderRef.current = false
    if (surface !== 'document') focusGenerationRef.current += 1
    // Another task in the main transcript cancels a late focus; a remount of the same one keeps it.
    else if (documentFocus.viewKey !== viewKey) {
      documentFocus.viewKey = viewKey
      documentFocus.generation += 1
    }
  }, [clearAnchorSettle, viewKey, surface])
  useLayoutEffect(() => {
    const pending = pendingHistoryRestoreRef.current
    if (pending) {
      const keys = rowKeysRef.current
      const index = pending.anchor ? historyAnchorIndex(keys, rowIdentitiesRef.current, pending.anchor) : -1
      const prepended = index < 0 ? historyRowsPrepended(pending.beforeKeys, keys, true) : index > pending.anchorIndex
      if (prepended) restoreHistoryAnchor(index)
      else pendingHistoryRestoreRef.current = null
    } else if (stuckRef.current) toBottom()
  }, [lastRowKey, rowCount, restoreHistoryAnchor, toBottom])

  // Arrival is the route-owned pre-paint write. AppShell deliberately does not reset task
  // routes, so a destination thread never exposes an intermediate top-of-transcript frame.
  // Keep this separate from the long-lived event/observer effect below: route arrival has a
  // stricter timing contract, while subscriptions only need to exist after paint.
  useLayoutEffect(() => {
    const scroller = scrollElRef.current
    const content = contentEl
    if (!scroller || !content) return
    applyArrival()
  }, [contentEl, applyArrival])

  /** Content, header or footer changed size: re-apply the pending restore or the stick. */
  const onLayoutResize = useCallback(() => {
    const scroller = scrollElRef.current
    if (!scroller) return
    const pending = pendingRestoreRef.current
    if (pending !== null) {
      const maxTop = scroller.scrollHeight - scroller.clientHeight
      setOffset(Math.min(pending, maxTop))
      if (maxTop >= pending) pendingRestoreRef.current = null // reached — restore done
    } else if (flatAnchorSettleRef.current) {
      alignFlatHistoryAnchor(scroller)
    } else if (stuckRef.current) {
      toBottom()
    }
    setPillVisible(!isNearBottom(scroller, NEAR_BOTTOM_SLACK_PX))
  }, [alignFlatHistoryAnchor, setOffset, toBottom])

  useEffect(() => {
    const scroller = scrollElRef.current
    const content = contentEl
    if (!scroller || !content) return

    // PINNING FOLLOWS INTENT, NOT POSITION. During replay/streaming the scroller's position
    // moves without the user's hand: this hook pins it, virtua re-measures rows and writes
    // its own offset corrections, and the browser's native scroll anchoring nudges scrollTop
    // when content above the viewport resizes. Position-derived rules mis-read all of that
    // (observed on the 1,000-row fixture: restores landing at the tail, unpins at random):
    //  - UNPIN on an explicit gesture away from the tail: wheel up, an upward touch drag, an
    //    up nav key, or grabbing the scrollbar away from the tail (pointerdown).
    //  - RE-PIN when the scroller is near the tail AND the reader recently gestured toward
    //    it (wheel down, downward drag, down nav key) — or via the pill. Without the intent
    //    window, virtua's at-rest sub-pixel corrections near the tail would re-pin a reader
    //    who just wheeled up. A slow scrollbar drag to the tail (>2s) misses the window,
    //    accepted — wheel and touch cover real readers.
    const RESTICK_INTENT_MS = 2000
    downIntentAtRef.current = 0
    let lastTouchY: number | null = null
    let pointerScrolling = false
    previousScrollTopRef.current = scroller.scrollTop
    let travelDirection: 'up' | 'down' | undefined
    let travel = 0
    let gestureDirection: 'up' | 'down' | undefined
    /** A reader gesture ends the ask's ownership of the arrival target. The ask pin was the
     *  only reason to stay stuck above the physical tail, so release it there too: a later
     *  resize must not jump past the unread question. onScroll re-pins at the real tail. */
    const releaseAskPin = () => {
      if (askTargetRef.current && !isNearBottom(scroller, NEAR_BOTTOM_SLACK_PX)) stuckRef.current = false
      askTargetRef.current = false
    }
    const markGesture = (direction: 'up' | 'down') => {
      readerGestureAtRef.current = Date.now()
      releaseAskPin()
      gestureDirection = direction
    }
    const unstick = () => {
      bumpFocus()
      pendingFocusRef.current?.disconnect()
      pendingRestoreRef.current = null
      measurementRestoreRef.current = null
      clearAnchorSettle()
      jumpingToLatestRef.current = false
      stuckRef.current = false
      downIntentAtRef.current = 0 // the LATEST intent wins — an up gesture voids a recent down one
    }
    const markDown = () => {
      pendingRestoreRef.current = null
      measurementRestoreRef.current = null
      historyRestoreGenerationRef.current += 1
      pendingHistoryRestoreRef.current = null
      inFlightHistoryAnchorRef.current = null
      clearAnchorSettle()
      jumpingToLatestRef.current = false
      downIntentAtRef.current = Date.now()
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return
      markGesture(event.deltaY < 0 ? 'up' : 'down')
      if (event.deltaY < 0) {
        unstick()
        if (wheelHistoryConsumedRef.current) {
          clearTimeout(wheelGestureTimerRef.current)
          wheelGestureTimerRef.current = setTimeout(() => {
            wheelHistoryConsumedRef.current = false
          }, 180)
        }
        if (isNearHistoryStart(scroller)) {
          if (!wheelHistoryConsumedRef.current) {
            wheelHistoryConsumedRef.current = true
            clearTimeout(wheelGestureTimerRef.current)
            wheelGestureTimerRef.current = setTimeout(() => {
              wheelHistoryConsumedRef.current = false
            }, 180)
            loadOlder()
          }
        } else if (isNearHistoryPrefetch(scroller)) {
          onPrefetchOlderRef.current?.()
        }
      }
      else markDown()
    }
    const onKey = (event: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) {
        markGesture('up')
        unstick()
        if (!event.repeat && isNearHistoryStart(scroller)) loadOlder()
        else if (isNearHistoryPrefetch(scroller)) onPrefetchOlderRef.current?.()
      }
      else if (['ArrowDown', 'PageDown', 'End'].includes(event.key)) {
        markGesture('down')
        markDown()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      // Transcript clicks/selection (including blank viewport space) are not scrolling
      // intent. A primary mouse press in the native gutter cancels arrival immediately;
      // overlay scrollbar presses wait for a held scroll to move. Touch pans use touchmove.
      if (event.target !== scroller || event.button !== 0 || event.pointerType === 'touch' || event.pointerType === 'pen') return
      if (scroller.scrollHeight <= scroller.clientHeight) return
      pointerScrolling = true
      pointerHistoryConsumedRef.current = false
      previousScrollTopRef.current = scroller.scrollTop
      const rect = scroller.getBoundingClientRect()
      const style = getComputedStyle(scroller)
      const borderLeft = parseFloat(style.borderLeftWidth) || 0
      const borderRight = parseFloat(style.borderRightWidth) || 0
      const clientLeft = rect.left + scroller.clientLeft
      const clientRight = clientLeft + scroller.clientWidth
      const inScrollbar =
        (event.clientX >= rect.left + borderLeft && event.clientX < clientLeft) ||
        (event.clientX >= clientRight && event.clientX < rect.right - borderRight)
      if (!inScrollbar || event.clientY < rect.top + scroller.clientTop || event.clientY >= rect.top + scroller.clientTop + scroller.clientHeight) return
      askTargetRef.current = false
      pendingRestoreRef.current = null
      measurementRestoreRef.current = null
      if (!isNearBottom(scroller, NEAR_BOTTOM_SLACK_PX)) {
        unstick()
        markDown() // a scrollbar grab can go either way — let a drag to the tail re-pin
      }
    }
    const onPointerUp = () => {
      pointerScrolling = false
    }
    const onTouchStart = (event: TouchEvent) => {
      touchHistoryConsumedRef.current = false
      lastTouchY = event.touches[0]?.clientY ?? null
    }
    const onTouchEnd = () => {
      lastTouchY = null
    }
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY
      if (y === undefined) return
      if (lastTouchY === null) {
        lastTouchY = y
        return
      }
      // Finger moving down pans the content up (away from the tail), and vice versa.
      if (y > lastTouchY + 1) {
        lastTouchY = y
        markGesture('up')
        unstick()
        if (isNearHistoryStart(scroller)) {
          if (!touchHistoryConsumedRef.current) {
            touchHistoryConsumedRef.current = true
            loadOlder()
          }
        } else if (isNearHistoryPrefetch(scroller)) {
          onPrefetchOlderRef.current?.()
        }
      }
      else if (y < lastTouchY - 1) {
        lastTouchY = y
        markGesture('down')
        markDown()
      }
    }
    const readerMoved = (delta: number) => {
      if (delta === 0 || (!pointerScrolling && Date.now() - readerGestureAtRef.current >= READER_GESTURE_MS)) return
      const direction = delta < 0 ? 'up' : 'down'
      // Virtualizer compensation can move against the gesture while rows measure.
      if (!pointerScrolling && direction !== gestureDirection) return
      if (direction !== travelDirection) {
        travelDirection = direction
        travel = 0
      }
      travel += Math.abs(delta)
      if (travel >= READER_DIRECTION_SLOP_PX) {
        // Reader chrome can restore Activity. Commit that layout before onScroll tests
        // the tail, or its resize re-pins against the folded footer and moves the question.
        // Only reader signals need this flush; replay and layout scrolls stay batched.
        flushSync(() => emitReaderScroll({ direction, distanceFromBottom: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop }))
      }
    }
    const clearHistoryBoundaryLocks = () => {
      wheelHistoryConsumedRef.current = false
      touchHistoryConsumedRef.current = false
      pointerHistoryConsumedRef.current = false
    }
    const maybePrefetchOlder = (scrolledUp: boolean) => {
      if (!scrolledUp || !isNearHistoryPrefetch(scroller)) return
      const readerDriven = pointerScrolling || Date.now() - readerGestureAtRef.current < READER_GESTURE_MS
      if (readerDriven) onPrefetchOlderRef.current?.()
    }
    const handleHistoryScroll = (scrolledUp: boolean) => {
      if (!isNearHistoryStart(scroller)) {
        clearHistoryBoundaryLocks()
        maybePrefetchOlder(scrolledUp)
        return
      }
      if (pointerScrolling && !pointerHistoryConsumedRef.current && scrolledUp) {
        pointerHistoryConsumedRef.current = true
        loadOlder()
      }
    }
    const virtualRowAt = (top: number) => {
      const handle = virtualizerRef.current
      return handle ? rowKeysRef.current[handle.findItemIndex(top)] : undefined
    }
    let topRow: string | undefined
    const onScroll = () => {
      const wasStuck = stuckRef.current
      const previousScrollTop = previousScrollTopRef.current
      const scrolledUp = scroller.scrollTop < previousScrollTop
      readerMoved(scroller.scrollTop - previousScrollTop)
      if (loadingOlderRef.current && scrolledUp) refreshInFlightHistoryAnchor(scroller)
      // Overlay scrollbars occupy the client box, so a gutter hit cannot identify
      // their grab. Actual movement during a primary scroller press is reader intent.
      if (pointerScrolling && scroller.scrollTop !== previousScrollTop) {
        releaseAskPin()
        if (scrolledUp) unstick()
        else markDown()
      }
      handleHistoryScroll(scrolledUp)
      previousScrollTopRef.current = scroller.scrollTop
      topRow = virtualRowAt(scroller.scrollTop)
      const near = isNearBottom(scroller, NEAR_BOTTOM_SLACK_PX)
      // No re-pinning while a restore is in flight: the clamped position rides the (still
      // growing) bottom on its way to the cached offset, and near-bottom moments there are
      // the replay's, not the reader's.
      if (near && pendingRestoreRef.current === null) {
        if (stuckRef.current || Date.now() - downIntentAtRef.current < RESTICK_INTENT_MS) stuckRef.current = true
      }
      if (!wasStuck && stuckRef.current) emitReaderScroll({ direction: 'tail' })
      setPillVisible(!near)
      // …and no overwriting the memory being restored, either — leaving again mid-restore
      // must find the parked position, not a replay artifact.
      // A fresh estimate reaching the pixel still belongs to the original arrival,
      // until compatible measurements arrive or reader intent cancels it (#795).
      if (pendingRestoreRef.current === null && !ownsMeasurementRestore(viewKey) && !jumpingToLatestRef.current) {
        saveThreadScroll(viewKey, { top: scroller.scrollTop, atBottom: near })
      }
    }
    scroller.addEventListener('scroll', onScroll, { passive: true })
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('touchstart', onTouchStart, { passive: true })
    scroller.addEventListener('touchmove', onTouchMove, { passive: true })
    scroller.addEventListener('touchend', onTouchEnd, { passive: true })
    scroller.addEventListener('touchcancel', onTouchEnd, { passive: true })
    scroller.addEventListener('pointerdown', onPointerDown, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
    scroller.addEventListener('keydown', onKey)

    // Content growth (streamed items, replay, virtua's total-size updates) re-applies the
    // stick or the pending restore. jsdom has no ResizeObserver; the hook degrades to
    // arrival-only behavior there, which is exactly what component tests exercise.
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (!stuckRef.current && pendingRestoreRef.current === null && topRow !== undefined) {
          // Keep the reader's row across a rounded virtualizer jump of less than one device pixel.
          const top = scroller.scrollTop
          const next = top + 1 / window.devicePixelRatio
          if (virtualRowAt(top) !== topRow && virtualRowAt(next) === topRow) writeOffset(next)
        }
        onLayoutResize()
      })
      observer.observe(content)
      const route = content.closest<HTMLElement>('[data-route="task-thread"]')
      // The jump row changes dock height when a programmatic scroll reveals it.
      // Observing that row would re-pin Ctrl+F, focus, and scrollIntoView to the tail.
      const footer = route?.querySelector<HTMLElement>('[data-slot="thread-footer-content"]')
        ?? route?.querySelector<HTMLElement>('[data-slot="thread-dock"]')
      if (footer) observer.observe(footer)
    }

    return () => {
      scroller.removeEventListener('scroll', onScroll)
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('touchstart', onTouchStart)
      scroller.removeEventListener('touchmove', onTouchMove)
      scroller.removeEventListener('touchend', onTouchEnd)
      scroller.removeEventListener('touchcancel', onTouchEnd)
      scroller.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
      scroller.removeEventListener('keydown', onKey)
      observer?.disconnect()
    }
  }, [viewKey, contentEl, loadOlder, refreshInFlightHistoryAnchor, clearAnchorSettle, ownsMeasurementRestore, bumpFocus, emitReaderScroll, onLayoutResize, writeOffset])

  // The task layout renders the run header above this route, and it can mount after the rows.
  // Its height takes room from the transcript, so a late header row must keep the tail in view.
  const headerSlots = useContext(SessionHeaderContext)
  const headerShown = headerSlots.desktop ?? headerSlots.mobile
  useEffect(() => {
    if (surface !== 'document' || !contentEl || typeof ResizeObserver === 'undefined') return
    const header = contentEl.closest('[data-slot="main"]')?.querySelector('[data-slot="run-header"]')
    if (!header) return
    const observer = new ResizeObserver(onLayoutResize)
    observer.observe(header)
    return () => observer.disconnect()
  }, [surface, contentEl, headerShown, onLayoutResize])

  return { attachContent, scrollElRef, virtualizerRef, restoreMeasurements, ownsMeasurementRestore, pillVisible, jumpToLatest, jumpToRow, loadOlder, restickIfStuck, subscribeReaderScroll }
}
