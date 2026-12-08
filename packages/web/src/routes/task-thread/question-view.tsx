import './question-view.css'
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'

import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'

import { AskCard, AskContext, type AskCardFold } from './ask-card'
import { useComposerDraft } from './composer-draft'
import { TaskFileScope } from './task-file-scope'
import type { ThreadAsk } from './thread-state'

const MEASURE = 'mx-auto w-full max-w-[var(--measure)] px-[14px] md:px-6'

/** The context's bottom edge (hearsay-tools/squawk#4886): the line at the scroll edge fades out
 *  over about one line and is fully transparent before the edge, so no line shows sliced through
 *  its glyphs. The bottom padding is as tall as the fade, so at the end of the scroll the last line
 *  sits fully above it. */
export const CONTEXT_EDGE = 'pb-7 [mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent_calc(100%-0.5rem))]'

/**
 * The Question view's two parts (spec 2026-12-02 "Question"): the context scrolls, and the card
 * slot stays pinned under it. With no context the card shows alone, at the top. The view owns
 * no scroll root of its host: it fills the height it is given. Below 768 px `question-view.css`
 * makes the view one scroller instead, card included (hearsay-tools/squawk#4933).
 */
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
  card,
  cardRef,
}: {
  runId: string
  context: string | undefined
  /** When the question, and so its context, was sent. */
  contextTs?: string | undefined
  card: ReactNode
  cardRef?: RefObject<HTMLDivElement | null> | undefined
}) {
  const viewRef = useRef<HTMLDivElement>(null)
  useFooterBlockSize(viewRef)
  return (
    <div ref={viewRef} data-slot="question-view" className="flex h-full min-h-0 flex-col">
      {context ? (
        <div
          data-slot="question-view-context"
          className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 md:pt-4', CONTEXT_EDGE)}
        >
          <div className={MEASURE}>
            <TaskFileScope runId={runId}>
              <AskContext text={context} ts={contextTs} />
            </TaskFileScope>
          </div>
        </div>
      ) : null}
      <div
        ref={cardRef}
        data-slot="question-view-card"
        data-has-context={context ? 'true' : undefined}
        className={cn(
          'max-h-full shrink-0 overflow-y-auto',
          context ? 'border-t border-border bg-background py-1.5 md:pt-2.5 md:pb-4' : 'py-2.5 md:pb-4',
        )}
      >
        <div className={MEASURE}>{card}</div>
      </div>
    </div>
  )
}

/**
 * Fold state for the Question view's card when context is shown above it: folds the card to one
 * row so the reader gets the whole view for long context, on both phone and desktop. Keyed by
 * question id so a new question always arrives open.
 */
function useQuestionFold(
  askId: string,
  canFold: boolean,
  cardRef: RefObject<HTMLDivElement | null>,
): AskCardFold | undefined {
  const [foldedAskId, setFoldedAskId] = useState<string | undefined>(undefined)
  const folded = canFold && foldedAskId === askId
  return useMemo<AskCardFold | undefined>(() => {
    if (!canFold) return undefined
    return {
      folded,
      onFoldChange: (next) => {
        flushSync(() => setFoldedAskId(next ? askId : undefined))
        cardRef.current?.querySelector<HTMLElement>(next ? '[data-slot="ask-folded-row"]' : '[data-slot="ask-fold"]')
          ?.focus({ preventScroll: true })
      },
    }
  }, [askId, canFold, cardRef, folded])
}

type AskCardProps = ComponentProps<typeof AskCard>

export type QuestionViewProps = Pick<
  AskCardProps,
  'run' | 'projectId' | 'onShowOrigin' | 'renderFreeTextReply' | 'onStop' | 'stopping' | 'onFinish' | 'finishing' | 'delivery' | 'onAnswered'
> & {
  /** The pending question the view answers. */
  ask: ThreadAsk
  /**
   * Offer `Write a reply`. Its field is the task's composer draft (`useComposerDraft`). Turn it
   * off where the page holds no composer for the task (the Activity pages' triage drawer).
   */
  allowReply?: boolean | undefined
  /** Replace the default card in the pinned slot. */
  card?: ReactNode
}

/**
 * What the Question tab and the triage drawer show for one pending question: its context, and
 * the same answer controls as Session's pinned card. The answer draft belongs to the question id,
 * so this card and Session's show one draft.
 */
export function QuestionView({ run, ask, card, ...cardProps }: QuestionViewProps) {
  const cardRef = useRef<HTMLDivElement>(null)
  return (
    <QuestionViewLayout
      runId={run.id}
      context={ask.context}
      contextTs={ask.ts}
      cardRef={cardRef}
      card={card ?? <QuestionViewCard run={run} ask={ask} cardRef={cardRef} {...cardProps} />}
    />
  )
}

function QuestionViewCard({
  run,
  ask,
  cardRef,
  projectId,
  onShowOrigin,
  allowReply = true,
  renderFreeTextReply,
  onStop,
  stopping,
  onFinish,
  finishing,
  delivery,
  onAnswered,
}: Omit<QuestionViewProps, 'card'> & { cardRef: RefObject<HTMLDivElement | null> }) {
  const composerDraft = useComposerDraft(run.id)
  const phone = !useIsDesktop()
  const fold = useQuestionFold(ask.id, Boolean(ask.context), cardRef)
  return (
    <AskCard
      ask={ask}
      run={run}
      projectId={projectId}
      surface="question"
      replyMode={allowReply}
      replyDraft={allowReply ? {
        value: composerDraft.text,
        onValueChange: composerDraft.setText,
        clearSent: composerDraft.clearSent,
        attachments: composerDraft.attachments,
        onAttachmentsChange: composerDraft.setAttachments,
        clearSentAttachments: composerDraft.clearSentAttachments,
      } : undefined}
      renderFreeTextReply={allowReply ? renderFreeTextReply : undefined}
      onShowOrigin={onShowOrigin}
      onStop={onStop}
      stopping={stopping}
      onFinish={onFinish}
      finishing={finishing}
      delivery={delivery}
      onAnswered={onAnswered}
      fold={fold}
      compact={phone}
    />
  )
}
