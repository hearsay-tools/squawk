import './preview.css'
import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

import { clampPanePercent as clamp, MAX_PANE_PERCENT as MAX_PERCENT, MIN_PANE_PERCENT as MIN_PERCENT } from './preview-memory'
import type { PaneTab } from './task-page'
import { PREVIEW_DOCK_QUERY, PREVIEW_PHONE_QUERY, useMediaQuery } from './use-media-query'

/**
 * The task view's split layout (#781): the main view on the left, the right-hand pane on the
 * right, a draggable divider between them. The pane holds the side tab beside Session
 * (hearsay-tools/squawk#4695), or the report that covers it until it closes. Below 1180 px the
 * report takes the split's area under the task header; on a phone it is full screen.
 *
 * The main view is never unmounted, only hidden, so Session's scroll position, composer draft and
 * live stream survive a report and every change of the side tab.
 */

/** What the right-hand pane shows: a side tab, the Question view, a linked PR or issue, or the
 *  report over it. */
export type SplitPaneKind = 'report' | PaneTab

const KEY_STEP = 2

const SplitPaneKindContext = createContext<SplitPaneKind | null>(null)

/** What the right-hand pane shows, or `null` when it is closed. */
export function useSplitPaneKind(): SplitPaneKind | null {
  return useContext(SplitPaneKindContext)
}

/** The height of the shell's scrolling main: the pane sticks to it while the main view scrolls. */
function useScrollerHeight(element: { current: HTMLElement | null }): number | undefined {
  const [height, setHeight] = useState<number | undefined>(undefined)
  useEffect(() => {
    const scroller = element.current?.closest<HTMLElement>('[data-slot="main"]')
    if (!scroller) return
    const measure = () => setHeight(scroller.clientHeight || undefined)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => observer.disconnect()
  }, [element])
  return height
}

const dataFlag = (on: boolean | undefined): '' | undefined => (on ? '' : undefined)

/** `pane` is the right-hand pane's content, given while `kind` names it. `sessionLayout` marks a
 *  split the task layout bounds to the main's height (Session, or a whole-page Preview). */
export function PreviewSplit({ kind, pane, percent, setPercent, children, sessionLayout }: {
  kind: SplitPaneKind | null
  pane?: ReactNode
  /** The pane's share of the split, in percent; each task keeps its own (hearsay-tools/cezarion#2077). */
  percent: number
  setPercent: (percent: number) => void
  children: ReactNode
  sessionLayout?: boolean | undefined
}) {
  const docked = useMediaQuery(PREVIEW_DOCK_QUERY, true)
  const phone = useMediaQuery(PREVIEW_PHONE_QUERY, false)
  const wrapper = useRef<HTMLDivElement>(null)
  const scrollerHeight = useScrollerHeight(wrapper)

  const showPane = kind !== null
  // Below 1180 px only the report shows here (the side pane needs 1280 px): it takes the split's
  // area under the task header, and on a phone the whole screen.
  const takeover = kind === 'report' && !docked

  const style = {
    '--preview-pane': `${percent}%`,
    ...(scrollerHeight === undefined ? {} : { '--preview-h': `${scrollerHeight}px` }),
  } as CSSProperties

  return (
    <div
      ref={wrapper}
      data-slot="task-split"
      data-pane={showPane ? 'open' : 'closed'}
      data-session-layout={dataFlag(sessionLayout)}
      data-takeover={dataFlag(takeover)}
      className="preview-split flex min-h-full w-full min-w-0"
      style={style}
    >
      <div data-slot="task-main" hidden={takeover} className="min-w-0 flex-1">
        <SplitPaneKindContext.Provider value={kind}>
          {children}
        </SplitPaneKindContext.Provider>
      </div>
      {showPane ? (
        <>
          {docked ? <PaneDivider wrapper={wrapper} percent={percent} setPercent={setPercent} label={dividerLabel(kind)} /> : null}
          <aside data-slot="preview-pane" data-kind={kind} data-phone={dataFlag(phone)} className="preview-pane">
            {pane}
          </aside>
        </>
      ) : null}
    </div>
  )
}

/** The divider's name comes from what the pane shows, so a new side tab needs no edit here. The
 *  report keeps the name it had beside Session before it became a side tab's cover; a linked PR
 *  takes its tab's word. */
const PANE_NAMES: Partial<Record<SplitPaneKind, string>> = { report: 'preview', pr: 'pull request' }
const dividerLabel = (kind: SplitPaneKind): string => `Resize ${PANE_NAMES[kind] ?? kind}`

/** The draggable divider between the task view and the pane; ←/→ move it by `KEY_STEP` percent. */
function PaneDivider({ wrapper, percent, setPercent, label }: {
  wrapper: { current: HTMLDivElement | null }
  percent: number
  setPercent: (percent: number) => void
  label: string
}) {
  const dragTo = (clientX: number) => {
    const box = wrapper.current?.getBoundingClientRect()
    if (!box || box.width === 0) return
    setPercent(clamp(((box.right - clientX) / box.width) * 100))
  }
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) dragTo(event.clientX)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') setPercent(clamp(percent + KEY_STEP))
    else if (event.key === 'ArrowRight') setPercent(clamp(percent - KEY_STEP))
    else return
    event.preventDefault()
  }
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={MIN_PERCENT}
      aria-valuemax={MAX_PERCENT}
      aria-valuenow={percent}
      tabIndex={0}
      data-slot="preview-divider"
      className="preview-divider"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onKeyDown={onKeyDown}
    />
  )
}
