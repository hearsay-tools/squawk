import { ChevronLeftIcon } from 'lucide-react'
import * as React from 'react'

import { resyncLive } from '@/api/live-coordinator'
import { MenuIcon, RefreshCwIcon } from '@/components/design-icons'
import { useEdgeSwipe, COMMIT_PX, type EdgeSwipeState } from '@/components/use-edge-swipe'
import { usePullToRefresh, TRIGGER_PX, type PullState } from '@/components/use-pull-to-refresh'
import { useIsDesktop } from '@/lib/use-desktop'
import { useStandalone } from '@/lib/use-standalone'
import { cn } from '@/lib/utils'

/**
 * The phone shell's gestures (below `md` only):
 *
 *  - On a list screen, pull down at the top of `<main>` to resync live data (not a page reload).
 *  - On a list screen, swipe right from the left edge to open the nav drawer.
 *  - On a pushed screen (no pull to refresh there; its bar has Refresh), swipe right from the left edge to go back. Only in standalone display
 *    mode: in a browser tab the same swipe is the browser's own back.
 *
 * The indicators sit in `<main>`'s grid row, over it, and take no pointer input. Under
 * `prefers-reduced-motion` they jump instead of easing; every action still works.
 */
export function ShellGestures({ mainRef, shellRef, pushed, menuOpen, onOpenMenu, onBack }: {
  mainRef: React.RefObject<HTMLElement | null>
  /** The whole shell, safe-area padding included: an edge swipe may start in the inset. */
  shellRef: React.RefObject<HTMLElement | null>
  pushed: boolean
  menuOpen: boolean
  onOpenMenu: () => void
  onBack: () => void
}) {
  const phone = !useIsDesktop()
  const standalone = useStandalone()
  const pull = usePullToRefresh({ scrollerRef: mainRef, enabled: phone && !pushed, onRefresh: resyncLive })
  const edge = useEdgeSwipe({
    rootRef: shellRef,
    enabled: phone && !menuOpen && (!pushed || standalone),
    onSwipe: pushed ? onBack : onOpenMenu,
  })
  if (!phone) return null
  return (
    <>
      <PullIndicator pull={pull} />
      <EdgeIndicator edge={edge} kind={pushed ? 'back' : 'menu'} />
    </>
  )
}

const EASE = 'motion-safe:transition-[transform,opacity] motion-safe:duration-200 motion-safe:ease-out'
const BUBBLE = 'flex size-9 items-center justify-center rounded-full border border-border bg-card text-muted-foreground shadow-sm'

function PullIndicator({ pull }: { pull: PullState }) {
  const refreshing = pull.phase === 'refreshing'
  // No live region: it would keep the shell visible to assistive tech behind the modal drawer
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

function EdgeIndicator({ edge, kind }: { edge: EdgeSwipeState; kind: 'back' | 'menu' }) {
  const Icon = kind === 'back' ? ChevronLeftIcon : MenuIcon
  return (
    <div
      aria-hidden="true"
      data-slot="edge-swipe"
      data-kind={kind}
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
        <Icon className="size-[18px]" aria-hidden="true" />
      </div>
    </div>
  )
}
