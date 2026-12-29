import { ChevronLeftIcon } from 'lucide-react'
import * as React from 'react'
import { useLocation } from 'react-router'

import { resyncLive } from '@/api/live-coordinator'
import { RefreshCwIcon } from '@/components/design-icons'
import type { NavItem } from '@/components/nav-items'
import { useEdgeSwipe, useHorizontalSwipe, EDGE_PX, COMMIT_PX, type EdgeSwipeState } from '@/components/use-edge-swipe'
import { usePullToRefresh, TRIGGER_PX, type PullState } from '@/components/use-pull-to-refresh'
import { isOverlayOpen } from '@/lib/bare-keys'
import { useNavigate } from '@/lib/project-router'
import { isStation, STATION_NAMES } from '@/lib/station-model'
import { useIsDesktop } from '@/lib/use-desktop'
import { useStandalone } from '@/lib/use-standalone'
import { cn } from '@/lib/utils'

/**
 * The phone shell's gestures (below `md` only):
 *
 *  - On a list screen, pull down at the top of `<main>` to resync live data (not a page reload).
 *  - On a station list, swipe across the page to open the adjacent station tab.
 *  - On a pushed screen (no pull to refresh there; its bar has Refresh), swipe right from the left edge to go back. Only in standalone display
 *    mode: in a browser tab the same swipe is the browser's own back.
 *
 * The indicators sit in `<main>`'s grid row, over it, and take no pointer input. Under
 * `prefers-reduced-motion` they jump instead of easing; every action still works.
 */
export function ShellGestures({ mainRef, shellRef, pushed, onBack, tabs, activeTo }: {
  mainRef: React.RefObject<HTMLElement | null>
  /** The whole shell, safe-area padding included: an edge swipe may start in the inset. */
  shellRef: React.RefObject<HTMLElement | null>
  tabs: readonly NavItem[]
  activeTo: string | null
  pushed: boolean
  onBack: () => void
}) {
  const phone = !useIsDesktop()
  const standalone = useStandalone()
  const pull = usePullToRefresh({ scrollerRef: mainRef, enabled: phone && !pushed, onRefresh: resyncLive })
  const edge = useEdgeSwipe({
    rootRef: shellRef,
    enabled: phone && pushed && standalone,
    onSwipe: onBack,
  })
  if (!phone) return null
  return (
    <>
      <PullIndicator pull={pull} />
      <EdgeIndicator edge={edge} />
      <StationSwipe mainRef={mainRef} tabs={tabs} activeTo={activeTo} />
    </>
  )
}

const EASE = 'motion-safe:transition-[transform,opacity] motion-safe:duration-200 motion-safe:ease-out'
const BUBBLE = 'flex size-9 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm'

function PullIndicator({ pull }: { pull: PullState }) {
  const refreshing = pull.phase === 'refreshing'
  // No live region: it would keep the shell visible to assistive tech behind a modal sheet
  // (Radix's `hideOthers` spares an `aria-live` subtree), and a touch pull has a visible result.
  return (
    <div
      aria-hidden="true"
      data-slot="pull-refresh"
      data-phase={pull.phase}
      data-armed={pull.armed ? '' : undefined}
      className="pointer-events-none z-30 col-start-1 row-start-3 h-[128px] self-start overflow-hidden"
    >
      <div
        className={cn(BUBBLE, 'mx-auto', pull.phase !== 'pulling' && EASE, pull.armed && 'text-foreground')}
        style={{
          transform: `translateY(${pull.distance - 36}px)`,
          opacity: pull.phase === 'idle' ? 0 : Math.min(1, pull.distance / TRIGGER_PX),
        }}
      >
        <RefreshCwIcon
          className={cn('size-4', refreshing && 'motion-safe:animate-spin')}
          style={refreshing ? undefined : { transform: `rotate(${pull.distance * 4}deg)` }}
        />
      </div>
    </div>
  )
}

function EdgeIndicator({ edge }: { edge: EdgeSwipeState }) {
  return (
    <div
      aria-hidden="true"
      data-slot="edge-swipe"
      data-past={edge.past ? '' : undefined}
      className="pointer-events-none z-30 col-start-1 row-start-3 self-center justify-self-start"
    >
      <div
        className={cn(BUBBLE, 'size-10', !edge.dragging && EASE, edge.past && 'text-foreground')}
        style={{
          transform: `translateX(${edge.offset / 2 - 44}px)`,
          opacity: edge.dragging ? Math.min(1, edge.offset / COMMIT_PX) : 0,
        }}
      >
        <ChevronLeftIcon className="size-[18px]" aria-hidden="true" />
      </div>
    </div>
  )
}

const zoomed = () => (window.visualViewport?.scale ?? 1) !== 1
const stationBlocked = () => zoomed() || isOverlayOpen()
const startsInsidePage = (_root: HTMLElement, x: number) => x > EDGE_PX && x < window.innerWidth - EDGE_PX && !stationBlocked()

function StationSwipe({ mainRef, tabs, activeTo }: {
  mainRef: React.RefObject<HTMLElement | null>
  tabs: readonly NavItem[]
  activeTo: string | null
}) {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const stations = tabs.flatMap(item => isStation(item) ? [{ to: item.to, name: STATION_NAMES[item.id].name }] : [])
  const current = stations.findIndex(item => item.to === activeTo)
  const next = stations[current + 1]
  const previous = stations[current - 1]
  const enabled = current >= 0

  // Reserve sideways pans before the first move. Cancelling even a small drift in JS
  // can cost Safari the whole scroll. A zoomed page needs both pan directions back.
  React.useEffect(() => {
    const main = mainRef.current
    if (!enabled || !main) return
    const viewport = window.visualViewport
    const update = () => { main.style.touchAction = zoomed() ? '' : 'pan-y pinch-zoom' }
    update()
    viewport?.addEventListener('resize', update)
    return () => {
      viewport?.removeEventListener('resize', update)
      main.style.touchAction = ''
    }
  }, [enabled, mainRef])

  const { offset, past } = useHorizontalSwipe({
    rootRef: mainRef, enabled, page: pathname, startsAt: startsInsidePage,
    left: Boolean(next), right: Boolean(previous),
    onSwipe: direction => {
      const target = direction < 0 ? next : previous
      if (target && !stationBlocked()) void navigate(target.to)
    },
  })

  // Keep the shell and its routed page out of the drag's render loop. Only the name and this
  // bounded shift change. The scroller's motion-safe style eases back when the hint goes away.
  React.useLayoutEffect(() => {
    const main = mainRef.current
    if (!main || !offset) return
    main.style.setProperty('--station-shift', `${offset / 2}px`)
    return () => { main.style.removeProperty('--station-shift') }
  }, [mainRef, offset])

  if (!offset) return null
  return (
    <div
      aria-hidden="true" data-slot="station-swipe" data-past={past ? '' : undefined}
      className={cn('peer/station pointer-events-none z-30 col-start-1 row-start-3 mx-2 self-center rounded-full border px-3 py-2 text-sm font-semibold shadow-sm',
        offset < 0 ? 'justify-self-end' : 'justify-self-start',
        past ? 'border-foreground bg-foreground text-background' : 'border-border bg-card text-muted-foreground')}
    >
      {offset < 0 ? next?.name : previous?.name}
    </div>
  )
}
