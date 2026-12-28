import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

import { ArrowLeftIcon } from '@/components/design-icons'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

/** The sticky Back line's height: a heading is out of view once it is under the line. */
const BACK_ROW_HEIGHT = 56

/**
 * The detail page's way back to its list; `null` renders nothing. The page's own actions (Start
 * task or the item's task, Refresh) share its line at the right end, so the page has no empty band
 * above the pane (hearsay-tools/squawk#4915).
 *
 * With `sticky`, from `md` up the line stays at the top of the pane while the page scrolls, so
 * Back and the actions are always in reach; `title` then names the item whose heading has
 * scrolled out of view. A phone inside the shell has no line: its top bar carries the same
 * controls (`GithubItemBar`).
 */
export function GithubItemBackLink({ backLink, actions, sticky = false, title }: {
  backLink: { to: string } | null
  actions?: ReactNode
  sticky?: boolean
  /** The item behind a heading that left the view; absent while the heading shows. */
  title?: { number: number; text: string } | undefined
}) {
  if (!backLink) return null
  const link = (
    <Link
      to={backLink.to}
      data-slot="gh-back"
      className={cn('inline-flex min-h-tap shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground', !actions && 'mb-3')}
    >
      <ArrowLeftIcon size={16} aria-hidden="true" className="size-3.5" />
      Back to the list
    </Link>
  )
  if (!actions) return link
  return (
    <div
      data-slot="gh-back-row"
      data-stuck={title ? '' : undefined}
      className={cn(
        'mb-3 flex flex-wrap items-center justify-between gap-2',
        // The line spans the pane, over its 24px inset, so nothing shows beside or above it.
        sticky && 'md:sticky md:top-0 md:z-10 md:-mx-[24px] md:-mt-[24px] md:flex-nowrap md:rounded-t-lg md:border-b md:border-transparent md:bg-card md:px-[24px] md:py-2 md:data-[stuck]:border-border',
      )}
    >
      {link}
      {title ? (
        <span data-slot="gh-back-title" className="hidden min-w-0 flex-1 items-center gap-2.5 text-[13px] md:flex">
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
          <span className="shrink-0 font-medium text-muted-foreground tabular-nums">#{title.number}</span>
          <span className="truncate font-semibold text-foreground">{title.text}</span>
        </span>
      ) : null}
      {actions}
    </div>
  )
}

/** True once the element has scrolled out under the top of the shell's scroller. */
function useScrolledAbove(ref: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [above, setAbove] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!enabled || !element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setAbove(!entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0))
      },
      { root: element.closest('main'), rootMargin: `-${BACK_ROW_HEIGHT}px 0px 0px 0px` },
    )
    observer.observe(element)
    return () => {
      observer.disconnect()
      setAbove(false)
    }
  }, [ref, enabled])
  return above
}

/**
 * The Back line's parts for one item: the actions it carries (Start task or the item's task, Refresh),
 * the sticky title once the heading `headingRef` marks has left the view, and the primary action
 * that stays in the header when there is no Back line to hold it.
 */
export function useBackRow({ backLink, headerAction, pageActions, item }: {
  backLink: { to: string } | null
  headerAction: ReactNode
  pageActions: ReactNode
  item: { number: number; title: string }
}) {
  const headingRef = useRef<HTMLHeadingElement>(null)
  const actions = backLink && (headerAction || pageActions) ? (
    <div data-slot="gh-back-actions" className="flex shrink-0 items-center gap-2">{headerAction}{pageActions}</div>
  ) : undefined
  const headingGone = useScrolledAbove(headingRef, actions !== undefined)
  return {
    headingRef,
    actions,
    title: headingGone ? { number: item.number, text: item.title } : undefined,
    inHeader: backLink ? undefined : headerAction,
  }
}
