import './question-view.css'
import { useEffect, useRef, type ReactNode, type RefObject } from 'react'

import { cn } from '@/lib/utils'

import { AskContext } from './ask-card'
import { TaskFileScope } from './task-file-scope'

const MEASURE = 'mx-auto w-full max-w-[var(--measure)] px-[14px] md:px-6'

/** The context's bottom edge (hearsay-tools/squawk#4886): the line at the scroll edge fades out
 *  over about one line and is fully transparent before the edge, so no line shows sliced through
 *  its glyphs. The bottom padding is as tall as the fade, so at the end of the scroll the last line
 *  sits fully above it. */
export const CONTEXT_EDGE = 'pb-7 [mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent_calc(100%-0.5rem))]'

/**
 * Publish the card footer's height as `--ask-footer-block-size` on the view. On a phone the reply
 * mode pins the footer and pads the view's scroll by this height, so the typed line stays above
 * the footer even when a delivery notice makes it taller (hearsay-tools/squawk#5053). The footer
 * mounts and unmounts with the fold and the mode, so the view re-finds it on each DOM change.
 */
function useFooterBlockSize(viewRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const view = viewRef.current
    if (!view || typeof ResizeObserver === 'undefined') return
    let footer: Element | null = null
    const publish = () => {
      if (footer) view.style.setProperty('--ask-footer-block-size', `${Math.ceil(footer.getBoundingClientRect().height)}px`)
      else view.style.removeProperty('--ask-footer-block-size')
    }
    const sizes = new ResizeObserver(publish)
    const track = () => {
      const next = view.querySelector('[data-slot="ask-footer"]')
      if (next === footer) return
      if (footer) sizes.unobserve(footer)
      footer = next
      if (footer) sizes.observe(footer)
      publish()
    }
    track()
    const changes = new MutationObserver(track)
    changes.observe(view, { childList: true, subtree: true })
    return () => {
      changes.disconnect()
      sizes.disconnect()
    }
  }, [viewRef])
}

export function QuestionViewLayout({
  runId,
  context,
  contextTs,
  attachments = null,
  card,
}: {
  runId: string
  context: string | undefined
  /** When the question, and so its context, was sent. */
  contextTs?: string | undefined
  /** Drawn under the context, in the same scroll region. */
  attachments?: ReactNode
  card: ReactNode
}) {
  const viewRef = useRef<HTMLDivElement>(null)
  useFooterBlockSize(viewRef)
  const above = Boolean(context) || attachments !== null
  return (
    <div ref={viewRef} data-slot="question-view" className="flex h-full min-h-0 flex-col">
      {above ? (
        <div
          data-slot="question-view-context"
          className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 md:pt-4', CONTEXT_EDGE)}
        >
          <div className={MEASURE}>
            <TaskFileScope runId={runId}>
              {context ? <AskContext text={context} ts={contextTs} /> : null}
            </TaskFileScope>
            {attachments ? <div className="mt-4 first:mt-0">{attachments}</div> : null}
          </div>
        </div>
      ) : null}
      <div
        data-slot="question-view-card"
        data-has-context={above ? 'true' : undefined}
        className={cn(
          'max-h-full shrink-0 overflow-y-auto',
          above ? 'border-t border-border bg-background py-1.5 md:pt-2.5 md:pb-4' : 'py-2.5 md:pb-4',
        )}
      >
        <div className={MEASURE}>{card}</div>
      </div>
    </div>
  )
}
