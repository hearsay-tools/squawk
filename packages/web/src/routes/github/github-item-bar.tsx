import type { ReactNode } from 'react'

import type { GithubItem } from '@open-mercato/cezar-api-client'
import { MobileRunBarPortal, useIsDesktopViewport, useMobileRunBarSlot } from '@/components/mobile-run-bar'

/** The shell's top-bar slot on a phone, where the bar carries Back for the item page; null on a
 *  desktop and outside the shell, where the page draws its own Back line. */
export function useGithubItemBarSlot(): HTMLElement | null {
  const slot = useMobileRunBarSlot()
  const isDesktop = useIsDesktopViewport()
  return slot !== null && !isDesktop ? slot : null
}

/**
 * A GitHub item's phone top bar, drawn into the shell's pushed-screen slot after its Back button:
 * the title block (`#<number>` in the quiet colour, then the title, two lines at most, as a
 * task's bar title), then Start task or the item's task, then the page's Refresh. Back, that
 * action and Refresh are always in reach; the page below keeps the heading and the full facts line.
 */
export function GithubItemBar({ slot, item, action, pageActions }: {
  slot: HTMLElement
  item: Pick<GithubItem, 'number' | 'title'>
  action: ReactNode
  pageActions: ReactNode
}) {
  return (
    <MobileRunBarPortal slot={slot}>
      <div data-slot="mobile-item-title" className="flex min-w-0 flex-1 flex-col">
        <p className="line-clamp-2 break-words text-[15px] leading-[18px] font-semibold text-foreground" title={item.title}>
          <span className="font-medium text-muted-foreground tabular-nums">#{item.number}</span> {item.title}
        </p>
      </div>
      {action}
      {pageActions}
    </MobileRunBarPortal>
  )
}
