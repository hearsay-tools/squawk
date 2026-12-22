import { useId, type ReactNode } from 'react'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FileTextIcon, LocateFixedIcon, MessageSquareTextIcon } from 'lucide-react'

import type { UiAskQuestion } from '@open-mercato/cezar-api-client'
import { isHostConnectionError } from '@/api/host-connection'
import type { PendingAttachment } from '@/components/composer/composer-attachments'
import { ComposerThumbs } from '@/components/composer/composer-parts'
import { Pill } from '@/components/pill'
import { PillTab } from '@/components/pill-tab'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { Textarea } from '@/components/ui/textarea'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'


export interface FreeTextReplyRenderProps {
  value: string
  onValueChange: (next: string) => void
  disabled: boolean
}

export function questionAnswered(
  index: number,
  selections: Readonly<Record<number, string[]>>,
  otherAnswers: Readonly<Record<number, string>>,
): boolean {
  const other = otherAnswers[index]
  if (other !== undefined) return other.trim().length > 0
  return (selections[index]?.length ?? 0) > 0
}

function questionSummaryText(
  index: number,
  selections: Readonly<Record<number, string[]>>,
  otherAnswers: Readonly<Record<number, string>>,
): string {
  const other = otherAnswers[index]?.trim()
  if (other) return other
  const labels = selections[index] ?? []
  return labels.length > 0 ? labels.join(', ') : 'Not answered yet'
}

/** Neutral shared Pill marking a supervised task's pending ask whose supervisor was notified
 *  (hearsay-tools/squawk#4779). One treatment across desktop, phone and read-only Activity cards. */
export function SupervisorNotifiedPill({ className }: { className?: string | undefined }) {
  return (
    <Pill data-slot="ask-supervisor-notified" className={cn('border border-border/70 px-2 py-0.5', className)}>
      Supervisor notified
    </Pill>
  )
}

export function PendingAskSecondaryActions({
  onFinish,
  finishing,
  onStop,
  stopping,
  onActionError,
}: {
  onFinish: (() => void | Promise<unknown>) | undefined
  finishing: boolean
  onStop: (() => void | Promise<unknown>) | undefined
  stopping: boolean
  onActionError: (message: string | undefined, clearOnHostRecovery?: boolean) => void
}) {
  if (!onFinish && !onStop) return null
  const runAction = (action: () => void | Promise<unknown>) => {
    onActionError(undefined)
    void Promise.resolve(action()).catch((err: unknown) => {
      onActionError(err instanceof Error ? err.message : String(err), isHostConnectionError(err))
    })
  }
  return (
    <>
      {onFinish ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="ask-finish"
          disabled={finishing || stopping}
          title="Close the session and mark this task done"
          className="px-3"
          onClick={() => runAction(onFinish)}
        >
          {finishing ? 'Finishing…' : 'Finish'}
        </Button>
      ) : null}
      {onStop ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={stopping || finishing}
          className="px-3"
          onClick={() => runAction(onStop)}
        >
          {stopping ? 'Stopping…' : 'Stop'}
        </Button>
      ) : null}
    </>
  )
}

export function PendingAskHeader({
  stepped,
  mode,
  onModeChange,
  showModeSwitch,
  stepLabel,
  contextHref,
  attachmentCount = 0,
  onShowOrigin,
  compact,
  onFold,
  supervisorNotified = false,
}: {
  stepped: boolean
  mode: 'options' | 'reply'
  onModeChange: (next: 'options' | 'reply') => void
  showModeSwitch: boolean
  stepLabel: string
  /** Offer `Show context`, a link to this task's Needs you tab. */
  contextHref: string | undefined
  /** The card's attachments, which the same tab shows: the link names their number. */
  attachmentCount?: number | undefined
  onShowOrigin: (() => void) | undefined
  /** A phone (hearsay-tools/squawk#4584): one row of mode switch, Context or the origin icon, and
   *  the fold control when the card folds. */
  compact: boolean
  /** Fold the card to one row so the transcript or context above it gets the room. */
  onFold?: (() => void) | undefined
  /** Show the neutral "Supervisor notified" badge when this task's supervisor received a notice. */
  supervisorNotified?: boolean | undefined
}) {
  const contextControl = contextHref !== undefined ? (
    <ShowContextLink href={contextHref} attachmentCount={attachmentCount} compact={compact} className={compact ? 'ms-auto' : undefined} />
  ) : onShowOrigin && compact ? (
    // The long label does not fit the one-row phone header at 320 px: a short visible label
    // names it, since a phone has no hover tooltip (hearsay-tools/squawk#4912).
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-slot="ask-show-origin"
      title="Show where it was asked"
      className="ms-auto shrink-0 px-2 text-xs font-medium text-link-foreground underline underline-offset-4"
      onClick={onShowOrigin}
    >
      <LocateFixedIcon aria-hidden="true" className="size-3.5" />
      Where asked
    </Button>
  ) : onShowOrigin ? (
    <ShowOriginLink onShowOrigin={onShowOrigin} />
  ) : null
  const modeSwitch = showModeSwitch ? <AskModeSwitch mode={mode} onModeChange={onModeChange} /> : null
  if (compact) {
    return (
      <div
        data-slot="ask-header"
        data-compact="true"
        className="flex shrink-0 items-center gap-1.5 border-b border-border/70 py-1 ps-1.5 pe-1"
      >
        {/* Visually hidden when modeSwitch shares the row: the top bar says "Needs you", and the
            card keeps its spoken name. Without modeSwitch (e.g. Activity triage drawer), keep the
            heading visible so the header is never an empty bar. */}
        <AskHeaderLead onFold={onFold} className="min-h-tap ps-1 md:min-h-7">
          <span className={showModeSwitch ? 'sr-only' : 'text-xs font-semibold text-link-foreground'}>
            Needs your answer
          </span>
          {/* With the heading hidden, a bare chevron would not say what it does
              (hearsay-tools/squawk#5130). The label is in the spoken name too, for voice control. */}
          {onFold && showModeSwitch ? <span data-slot="ask-fold-label" className="text-xs text-muted-foreground">Fold</span> : null}
          {stepped && mode === 'options' ? (
            <span
              data-slot="ask-step-indicator"
              className={showModeSwitch
                ? 'sr-only'
                : 'rounded-full bg-accent-strong/15 px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums'}
            >
              {stepLabel}
            </span>
          ) : null}
        </AskHeaderLead>
        {modeSwitch}
        {contextControl}
      </div>
    )
  }

  return (
    <div
      data-slot="ask-header"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/70 px-2.5 py-1.5 md:px-3 md:py-2"
    >
      <AskHeaderLead onFold={onFold} className="min-h-7">
        <span className="text-xs font-semibold text-link-foreground">Needs your answer</span>
        {supervisorNotified ? <SupervisorNotifiedPill /> : null}
        {stepped && mode === 'options' ? (
          <span
            data-slot="ask-step-indicator"
            className="rounded-full bg-accent-strong/15 px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums"
          >
            {stepLabel}
          </span>
        ) : null}
      </AskHeaderLead>

      <div className="ms-auto flex flex-wrap items-center gap-1.5">
        {contextControl}
        {modeSwitch}
      </div>
    </div>
  )
}

/**
 * The header's leading group. When the card folds it is the fold trigger: the chevron, then the
 * heading, stretched over the row's free width; the mode switch and context links stay outside it.
 * The folded card's row (`FoldedAskRow`) is the same trigger, closed.
 */
function AskHeaderLead({
  onFold,
  className,
  children,
}: {
  onFold: (() => void) | undefined
  className: string
  children: ReactNode
}) {
  if (!onFold) return <div className={cn('flex min-w-0 items-center gap-2', className)}>{children}</div>
  return (
    <DisclosureButton
      data-slot="ask-fold"
      open
      title="Fold the question"
      onClick={onFold}
      className={cn('min-w-0 flex-1 rounded-md focus-visible:outline-2 focus-visible:outline-ring', className)}
    >
      {children}
    </DisclosureButton>
  )
}

function AskModeSwitch({
  mode,
  onModeChange,
}: {
  mode: 'options' | 'reply'
  onModeChange: (next: 'options' | 'reply') => void
}) {
  return (
    <div
      data-slot="ask-mode-switch"
      role="group"
      aria-label="Reply mode"
      className="inline-flex shrink-0 items-center rounded-lg border border-border bg-card p-0.5"
    >
      <button
        type="button"
        data-slot="ask-mode-options"
        aria-pressed={mode === 'options'}
        onClick={() => onModeChange('options')}
        className={cn(
          'min-h-tap rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-7',
          mode === 'options'
            ? 'bg-accent-strong text-accent-strong-foreground'
            : 'text-foreground hover:bg-muted/60',
        )}
      >
        Options
      </button>
      <button
        type="button"
        data-slot="ask-mode-reply"
        aria-pressed={mode === 'reply'}
        onClick={() => onModeChange('reply')}
        className={cn(
          'min-h-tap rounded-md px-2.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring md:min-h-7',
          mode === 'reply'
            ? 'bg-accent-strong text-accent-strong-foreground'
            : 'text-foreground hover:bg-muted/60',
        )}
      >
        Write a reply
      </button>
    </div>
  )
}

/**
 * The folded pinned question on a phone (hearsay-tools/squawk#4584): one fold trigger row with the
 * question's tag, its text on one line and, for a stepped question, its position. A tap opens
 * the card again; the card's state lives above this row, so answers and drafts stay.
 */
export function FoldedAskRow({
  tag,
  text,
  position,
  compact,
  onOpen,
}: {
  tag: string
  text: string
  position: string | undefined
  /** The open card's header is compact: keep the chevron where that header draws it. */
  compact: boolean
  onOpen: () => void
}) {
  return (
    <DisclosureButton
      data-slot="ask-folded-row"
      open={false}
      onClick={onOpen}
      className={cn(
        'min-h-tap w-full min-w-0 rounded-xl px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-ring',
        !compact && 'md:px-3',
      )}
    >
      <span className="shrink-0 rounded-md bg-accent-strong px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-accent-strong-foreground">
        {tag}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{text}</span>
      {position !== undefined ? (
        <span data-slot="ask-folded-position" className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {position}
        </span>
      ) : null}
      <span className="sr-only">Open the question</span>
    </DisclosureButton>
  )
}

export function DesktopStepPills({
  questions,
  stepIndex,
  selections,
  otherAnswers,
  hasComment,
  onSelectStep,
}: {
  questions: readonly UiAskQuestion[]
  stepIndex: number
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  hasComment: boolean
  onSelectStep: (index: number) => void
}) {
  const commentStepIndex = questions.length
  return (
    <div
      data-slot="ask-step-pills"
      role="group"
      aria-label="Question steps"
      className="hidden shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-1.5 md:flex"
    >
      {questions.map((question, index) => {
        const active = stepIndex === index
        const answered = questionAnswered(index, selections, otherAnswers)
        return (
          <PillTab
            key={question.id ?? index}
            active={active}
            surface={answered ? 'filled' : 'default'}
            aria-current={active ? 'step' : undefined}
            onClick={() => onSelectStep(index)}
          >
            <span className="tabular-nums text-xs font-semibold">
              {answered ? <CheckIcon aria-hidden="true" className="size-3 text-semantic-green" /> : `${index + 1}.`}
            </span>
            <span className="max-w-[140px] truncate">{question.header}</span>
          </PillTab>
        )
      })}
      <PillTab
        active={stepIndex === commentStepIndex}
        surface={hasComment ? 'filled' : 'dashed'}
        aria-current={stepIndex === commentStepIndex ? 'step' : undefined}
        onClick={() => onSelectStep(commentStepIndex)}
      >
        <MessageSquareTextIcon aria-hidden="true" className="size-3" />
        <span>Comment</span>
      </PillTab>
    </div>
  )
}

export function AskCommentStep({
  questions,
  selections,
  otherAnswers,
  comment,
  disabled,
  onCommentChange,
  onJumpToQuestion,
}: {
  questions: readonly UiAskQuestion[]
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  comment: string
  disabled: boolean
  onCommentChange: (value: string) => void
  onJumpToQuestion: (index: number) => void
}) {
  const commentId = useId()
  return (
    <div data-slot="ask-comment-step" className="flex flex-col gap-2.5">
      <div className="rounded-lg border border-border bg-card p-2.5">
        <p data-slot="ask-step-start" className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          Selected answers
        </p>
        <ul className="flex flex-col gap-1">
          {questions.map((question, index) => {
            const answered = questionAnswered(index, selections, otherAnswers)
            return (
              <li key={question.id ?? index} className="flex items-baseline justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => onJumpToQuestion(index)}
                  className="min-h-tap text-start font-medium text-link-foreground underline-offset-4 hover:underline md:min-h-6"
                >
                  {question.header}
                </button>
                <span className={cn('min-w-0 truncate text-end', answered ? 'text-foreground' : 'text-semantic-red')}>
                  {questionSummaryText(index, selections, otherAnswers)}
                </span>
              </li>
            )
          })}
        </ul>
      </div>
      <div>
        <label htmlFor={commentId} className="mb-1 block text-xs font-medium text-foreground">
          Additional comments (optional)
        </label>
        <Textarea
          id={commentId}
          data-slot="ask-additional-comment"
          rows={2}
          value={comment}
          disabled={disabled}
          placeholder="Optional extra notes to send with your selections…"
          onChange={(event) => onCommentChange(event.target.value)}
          className="bg-card text-base md:text-[13px]"
        />
      </div>
    </div>
  )
}

export function AskFreeTextBody({
  value,
  onValueChange,
  attachments = [],
  onPasteFiles,
  onRemoveAttachment,
  onSubmit,
  disabled,
  renderFreeTextReply,
}: {
  value: string
  onValueChange: (next: string) => void
  /** Staged attachments for this question card's reply. */
  attachments?: readonly PendingAttachment[] | undefined
  onPasteFiles?: ((files: readonly File[]) => void) | undefined
  onRemoveAttachment?: ((index: number) => void) | undefined
  onSubmit?: (() => void) | undefined
  disabled: boolean
  renderFreeTextReply: ((props: FreeTextReplyRenderProps) => ReactNode) | undefined
}) {
  const inputId = useId()
  if (renderFreeTextReply) {
    return (
      <div data-slot="ask-free-text">
        {renderFreeTextReply({ value, onValueChange, disabled })}
      </div>
    )
  }
  return (
    <div data-slot="ask-free-text" className="flex flex-col gap-2">
      <label htmlFor={inputId} className="text-xs font-medium text-foreground">
        Reply to this question
      </label>
      <Textarea
        id={inputId}
        rows={2}
        value={value}
        disabled={disabled}
        placeholder="Write a reply to this question…"
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (onSubmit && (event.metaKey || event.ctrlKey) && event.key === 'Enter' && !disabled) {
            event.preventDefault()
            onSubmit()
          }
        }}
        onPaste={(event) => {
          if (!onPasteFiles || disabled) return
          const files: File[] = []
          for (const item of event.clipboardData?.items ?? []) {
            if (item.kind !== 'file') continue
            const file = item.getAsFile()
            if (file) files.push(file)
          }
          if (files.length === 0) return
          event.preventDefault()
          onPasteFiles(files)
        }}
        className="bg-card text-base md:text-[13px]"
      />
      {attachments.length > 0 ? (
        <ComposerThumbs images={attachments} readOnly={disabled} onRemove={(index) => onRemoveAttachment?.(index)} className="px-0 pbs-0" />
      ) : null}
    </div>
  )
}

function AskFooterHint({
  resuming,
  oneTap,
  compact,
  className,
}: {
  resuming: boolean
  oneTap: boolean
  compact: boolean
  className?: string | undefined
}) {
  return (
    <span
      data-slot={resuming ? 'ask-resume-hint' : 'ask-hint'}
      className={cn('text-xs text-soft-foreground', compact && 'leading-4', className)}
    >
      {resuming
        ? 'Reopens the closed session.'
        : oneTap
          ? 'Choose an option to send.'
          : 'Choose an answer, then send.'}
    </span>
  )
}

function StepProgress({
  stepIndex,
  answeredCount,
  hasComment,
  questions,
  selections,
  otherAnswers,
}: {
  stepIndex: number
  answeredCount: number
  hasComment: boolean
  questions: readonly UiAskQuestion[]
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
}) {
  const onCommentStep = stepIndex === questions.length
  return (
    <>
      {/* Decorative progress dots (non-button spans so mobile touch-target sweeps never flag them). */}
      <span
        data-slot="ask-progress-dots"
        aria-hidden="true"
        className="flex items-center gap-1.5 px-1 md:hidden"
      >
        {questions.map((question, index) => {
          const active = index === stepIndex
          const answered = questionAnswered(index, selections, otherAnswers)
          return (
            <span
              key={question.id ?? index}
              className={cn(
                'size-2 rounded-full motion-safe:transition-colors',
                active
                  ? 'bg-accent-strong'
                  : answered
                    ? 'bg-success'
                    : 'bg-border',
              )}
            />
          )
        })}
        <span
          className={cn(
            'size-2 rounded-full motion-safe:transition-colors',
            onCommentStep ? 'bg-accent-strong' : hasComment ? 'bg-success' : 'bg-border/60',
          )}
        />
      </span>

      <span data-slot="ask-progress-summary" className="hidden text-xs text-soft-foreground tabular-nums sm:inline">
        {answeredCount} of {questions.length} answered
      </span>
    </>
  )
}

export function SteppedFooterControls({
  stepIndex,
  questionCount,
  answeredCount,
  allAnswered,
  hasComment,
  resuming,
  sendLabel,
  disabled,
  onBack,
  onNext,
  onOpenComment,
  onSend,
  questions,
  selections,
  otherAnswers,
  stopControl,
  compact = false,
}: {
  stepIndex: number
  questionCount: number
  answeredCount: number
  allAnswered: boolean
  hasComment: boolean
  resuming: boolean
  sendLabel?: string | undefined
  disabled: boolean
  onBack: () => void
  onNext: () => void
  onOpenComment: () => void
  onSend: () => void
  questions: readonly UiAskQuestion[]
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  stopControl?: ReactNode | undefined
  /** Phone pinned card: the hint sits on its own caption line above the step controls; Finish and Stop wrap first. */
  compact?: boolean | undefined
}) {
  const onLastQuestion = stepIndex === questionCount - 1
  const onCommentStep = stepIndex === questionCount
  const label = sendLabel ?? (resuming ? 'Send answer & reopen' : 'Send answer')
  const nextButton = !onLastQuestion && !onCommentStep ? (
    <Button type="button" variant="outline" size="sm" className="px-3" onClick={onNext}>
      Next
      <ChevronRightIcon aria-hidden="true" className="size-4" />
    </Button>
  ) : null
  const commentButton = onLastQuestion ? (
    <Button type="button" variant="outline" size="sm" className="px-3" onClick={onOpenComment}>
      {hasComment ? 'Edit comment' : '+ Comment'}
    </Button>
  ) : null
  const sendButton = onLastQuestion || onCommentStep || allAnswered ? (
    <Button type="button" size="sm" className="px-3.5" disabled={disabled || !allAnswered} onClick={onSend}>
      {label}
    </Button>
  ) : null

  const backButton = stepIndex > 0 ? (
    <Button type="button" variant="outline" size="sm" className="px-3" onClick={onBack}>
      <ChevronLeftIcon aria-hidden="true" className="size-4" />
      Back
    </Button>
  ) : null
  const progress = (
    <StepProgress
      stepIndex={stepIndex}
      answeredCount={answeredCount}
      hasComment={hasComment}
      questions={questions}
      selections={selections}
      otherAnswers={otherAnswers}
    />
  )

  if (compact) {
    // A phone keeps Back, the progress and one step action (Next, or Send at the end) on one row
    // of their own at every step, so they hold their place and fit 320 px. The comment, Finish,
    // Stop and the early Send of a fully answered question take the row below.
    const earlySendButton = nextButton ? sendButton : null
    return (
      <div className="flex flex-col gap-y-1.5">
        <AskFooterHint resuming={resuming} oneTap={false} compact />
        <div data-slot="ask-step-nav" className="flex items-center gap-x-2">
          {backButton}
          {progress}
          <div data-slot="ask-step-actions" className="ms-auto flex items-center gap-2">
            {nextButton ?? sendButton}
          </div>
        </div>
        {earlySendButton || commentButton || stopControl ? (
          <div data-slot="ask-secondary-actions" className="flex flex-wrap items-center justify-end gap-2">
            {earlySendButton}
            {commentButton}
            {stopControl}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {backButton}
      {progress}
      {resuming ? <AskFooterHint resuming oneTap={false} compact={false} /> : null}
      <div className="ms-auto flex flex-wrap items-center gap-2">
        {stopControl}
        {nextButton}
        {commentButton}
        {sendButton}
      </div>
    </div>
  )
}

export function SingleAskFooterControls({
  oneTap,
  hasOtherAnswer,
  allowComment,
  commentOpen,
  hasComment,
  resuming,
  sendLabel,
  disabled,
  onToggleComment,
  onSend,
  stopControl,
  compact = false,
}: {
  oneTap: boolean
  hasOtherAnswer: boolean
  allowComment: boolean
  commentOpen: boolean
  hasComment: boolean
  resuming: boolean
  sendLabel?: string | undefined
  disabled: boolean
  onToggleComment: () => void
  onSend: () => void
  stopControl?: ReactNode | undefined
  /** Phone pinned card (hearsay-tools/squawk#4584, hearsay-tools/squawk#4855): full-width hint above one button row. */
  compact?: boolean | undefined
}) {
  const label = sendLabel ?? (resuming ? 'Send answer & reopen' : 'Send answer')
  const showSend = !oneTap || hasOtherAnswer || commentOpen || hasComment

  return (
    <div className={cn('flex flex-wrap items-center gap-x-2', compact ? 'gap-y-1' : 'gap-y-2')}>
      {compact ? (
        <AskFooterHint resuming={resuming} oneTap={oneTap} compact className="basis-full" />
      ) : null}

      {allowComment ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-slot="ask-add-comment"
          className="px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={onToggleComment}
        >
          <MessageSquareTextIcon aria-hidden="true" className="size-3.5" />
          {commentOpen ? 'Hide comment' : hasComment ? 'Edit comment' : '+ Add comment'}
        </Button>
      ) : null}

      {compact ? null : (
        <AskFooterHint resuming={resuming} oneTap={oneTap} compact={false} />
      )}

      <div className="ms-auto flex flex-wrap items-center justify-end gap-2">
        {stopControl}
        {showSend ? (
          <Button
            type="button"
            size="sm"
            className="px-3.5"
            disabled={disabled}
            onClick={onSend}
          >
            {label}
          </Button>
        ) : null}
      </div>
    </div>
  )
}

export function AskDeliveryNotices({
  blockedBy,
  reason,
  error,
}: {
  blockedBy: 'provider' | 'no-session' | undefined
  reason: string | undefined
  error: string | undefined
}) {
  return (
    <>
      {reason ? (
        <p data-slot="ask-blocked-reason" className="text-xs text-muted-foreground">
          {reason}{' '}
          {blockedBy === 'provider' ? (
            <Link
              to="/settings/agent-defaults#providers"
              className="font-medium text-foreground underline underline-offset-4"
            >
              Configure providers
            </Link>
          ) : null}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-semantic-red">
          {error}
        </p>
      ) : null}
    </>
  )
}

export function ShowOriginLink({
  onShowOrigin,
  className,
}: {
  onShowOrigin: () => void
  className?: string | undefined
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-slot="ask-show-origin"
      onClick={onShowOrigin}
      className={cn(
        'px-2 text-xs font-medium text-link-foreground underline underline-offset-4',
        className,
      )}
    >
      Show where it was asked
    </Button>
  )
}

/** `1 attachment`, `5 attachments`. */
export const attachmentsText = (count: number) => `${count} ${count === 1 ? 'attachment' : 'attachments'}`

/**
 * `Show context` on the pinned card (`Context` on a phone): a link to the task's Needs you tab,
 * where the context and the card's attachments scroll above the question and its answer controls
 * (hearsay-tools/squawk#4711). It names the number of attachments.
 * The phone swaps the entry, as its tabs do.
 */
export function ShowContextLink({
  href,
  attachmentCount = 0,
  compact = false,
  className,
}: {
  href: string
  attachmentCount?: number | undefined
  compact?: boolean | undefined
  className?: string | undefined
}) {
  const attached = attachmentCount > 0 ? attachmentsText(attachmentCount) : ''
  return (
    <Button
      asChild
      variant="ghost"
      size="sm"
      data-slot="ask-show-context"
      aria-label={compact ? `Show context${attached && ` and ${attached}`}` : undefined}
      className={cn('px-2 text-xs font-medium text-link-foreground underline underline-offset-4', className)}
    >
      <Link to={href} replace={compact}>
        <FileTextIcon aria-hidden="true" className="size-3.5" />
        {compact ? `Context${attached && ` + ${attachmentCount}`}` : `Show context${attached && ` and ${attached}`}`}
      </Link>
    </Button>
  )
}
