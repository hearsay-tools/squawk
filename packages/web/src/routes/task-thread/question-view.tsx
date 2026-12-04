import type { ComponentProps, ReactNode } from 'react'

import { useIsDesktop } from '@/lib/use-desktop'
import { cn } from '@/lib/utils'

import { AskCard, AskContext } from './ask-card'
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
 * no scroll root of its host: it fills the height it is given.
 */
export function QuestionViewLayout({
  runId,
  context,
  card,
}: {
  runId: string
  context: string | undefined
  card: ReactNode
}) {
  return (
    <div data-slot="question-view" className="flex h-full min-h-0 flex-col">
      {context ? (
        <div
          data-slot="question-view-context"
          className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain pt-3 md:pt-4', CONTEXT_EDGE)}
        >
          <div className={MEASURE}>
            <TaskFileScope runId={runId}>
              <AskContext text={context} />
            </TaskFileScope>
          </div>
        </div>
      ) : null}
      <div data-slot="question-view-card" className="max-h-full shrink-0 overflow-y-auto py-2.5 md:pb-4">
        <div className={MEASURE}>{card}</div>
      </div>
    </div>
  )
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
  return (
    <QuestionViewLayout
      runId={run.id}
      context={ask.context}
      card={card ?? <QuestionViewCard run={run} ask={ask} {...cardProps} />}
    />
  )
}

function QuestionViewCard({
  run,
  ask,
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
}: Omit<QuestionViewProps, 'card'>) {
  const composerDraft = useComposerDraft(run.id)
  // A phone gets the pinned card's one-row header and footer (spec frame P7); the view never folds.
  const phone = !useIsDesktop()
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
      compact={phone}
    />
  )
}
