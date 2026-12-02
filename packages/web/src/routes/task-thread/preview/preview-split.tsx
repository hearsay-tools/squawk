import './preview.css'
import { createContext, lazy, Suspense, useContext, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

import type { ApiRun } from '@open-mercato/cezar-api-client'

import { PreviewErrorBoundary } from './preview-error-boundary'
import { clampPanePercent as clamp, MAX_PANE_PERCENT as MAX_PERCENT, MIN_PANE_PERCENT as MIN_PERCENT } from './preview-memory'
import { splitPaneKind, type PreviewPaneState, type SplitPaneKind } from './preview-state'
import { PREVIEW_DOCK_QUERY, PREVIEW_PHONE_QUERY, useMediaQuery } from './use-media-query'

/**
 * The task view's split layout (#781): the transcript on the left, the pane on the right, a
 * draggable divider between them. Below 1180 px the pane takes the main area and a `Session`
 * control steps back to the transcript; on a phone the pane is full screen.
 *
 * The transcript is never unmounted, only hidden, so its scroll position, composer draft and
 * live stream survive opening and closing the pane.
 */

/** Lazy ON PURPOSE: live preview is experimental and off by default, so the pane (toolbar, states,
 *  menus) is a chunk only an owner who opens it pays for. */
const PreviewPane = lazy(() => import('./preview-pane-connected').then(module => ({ default: module.ConnectedPreviewPane })))

const KEY_STEP = 2

const SplitPaneKindContext = createContext<SplitPaneKind | null>(null)

/** True whenever the right-hand split pane is open (live preview, report reader or Changes). */
export function useSplitPaneOpen(): boolean {
  return useContext(SplitPaneKindContext) !== null
}

/** What the right-hand split pane shows, or `null` when it is closed. */
export function useSplitPaneKind(): SplitPaneKind | null {
  return useContext(SplitPaneKindContext)
}

/** The height of the shell's scrolling main: the pane sticks to it while the transcript scrolls. */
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

/** `changes` is the split workbench's Changes pane, given only while the workbench may show it. */
export function PreviewSplit({ run, state, children, report, changes, sessionLayout }: {
  run: ApiRun | undefined
  state: PreviewPaneState
  children: ReactNode
  report?: ReactNode
  changes?: ReactNode
  sessionLayout?: boolean | undefined
}) {
  const docked = useMediaQuery(PREVIEW_DOCK_QUERY, true)
  const phone = useMediaQuery(PREVIEW_PHONE_QUERY, false)
  const wrapper = useRef<HTMLDivElement>(null)
  const scrollerHeight = useScrollerHeight(wrapper)
  // Each task keeps its own width (hearsay-tools/cezarion#2077); the state saves every change.
  const { percent, setPercent } = state

  const kind = splitPaneKind({ report: Boolean(report), preview: state.open && run !== undefined, changes: Boolean(changes) })
  const showPane = kind !== null
  const takeover = showPane && !docked
  // Pane in front: below 1180 px it takes the main area, under the task header (design 02); on a
  // phone it is the whole screen and the task view steps aside entirely.
  const session = report ? false : state.session
  const paneInFront = takeover && !session
  const paneHidden = takeover && session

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
      data-takeover={dataFlag(paneInFront)}
      className="preview-split flex min-h-full w-full min-w-0"
      style={style}
    >
      <div
        data-slot="task-main"
        hidden={paneInFront && phone}
        data-collapsed={dataFlag(paneInFront && !phone)}
        className="min-w-0 flex-1"
      >
        <SplitPaneKindContext.Provider value={kind}>
          {children}
        </SplitPaneKindContext.Provider>
      </div>
      {showPane ? (
        <>
          {docked ? <PaneDivider wrapper={wrapper} percent={percent} setPercent={setPercent} label={kind === 'changes' ? 'Resize changes' : 'Resize preview'} /> : null}
          <aside data-slot="preview-pane" data-kind={kind} data-phone={dataFlag(phone)} hidden={paneHidden} className="preview-pane">
            {report}
            {kind === 'changes' ? changes : null}
            <div hidden={kind !== 'preview'} className="h-full">
              {state.open && run ? <LivePreview run={run} state={state} inFront={paneInFront} /> : null}
            </div>
          </aside>
        </>
      ) : null}
    </div>
  )
}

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

/** The live preview pane, kept mounted under a report so its stream survives the report. */
function LivePreview({ run, state, inFront }: { run: ApiRun; state: PreviewPaneState; inFront: boolean }) {
  return (
    <PreviewErrorBoundary onClose={state.closePane}>
      <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Opening the preview…</p>}>
        {/* One mount per task: a pane carried over from another task would reopen its target here. */}
        <PreviewPane
          key={run.id}
          run={run}
          servers={run.previewServers ?? []}
          request={state.request}
          onSession={inFront ? state.showSession : undefined}
          onTarget={state.setTarget}
          onLive={state.setLive}
          onClose={state.closePane}
        />
      </Suspense>
    </PreviewErrorBoundary>
  )
}

