import { useId, useRef, type ReactNode, type RefObject } from 'react'
import { CheckIcon, ChevronLeftIcon, ChevronRightIcon, FileTextIcon, LocateFixedIcon, MessageSquareTextIcon } from 'lucide-react'
import { ChevronDownIcon, ChevronUpIcon, XIcon } from '@/components/design-icons'

import type { UiAskQuestion } from '@open-mercato/cezar-api-client'
import { Button } from '@/components/ui/button'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { Markdown } from './markdown'
import { TaskFileScope } from './task-file-scope'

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

export function PendingAskHeader({
  stepped,
  mode,
  onModeChange,
  showModeSwitch,
  stepLabel,
  hasSheetContext,
  showContextButtonRef,
  onOpenContext,
  onShowOrigin,
  onFold,
}: {
  stepped: boolean
  mode: 'options' | 'reply'
  onModeChange: (next: 'options' | 'reply') => void
  showModeSwitch: boolean
  stepLabel: string
  hasSheetContext: boolean
  showContextButtonRef?: RefObject<HTMLButtonElement | null> | undefined
  onOpenContext: () => void
  onShowOrigin: (() => void) | undefined
  /** The phone's pinned card (hearsay-tools/squawk#4584): one row of mode switch, Context and fold. */
  onFold?: (() => void) | undefined
}) {
  const compact = onFold !== undefined
  const contextControl = hasSheetContext ? (
    <Button
      ref={showContextButtonRef}
      type="button"
      variant="ghost"
      size="sm"
      data-slot="ask-show-context"
      aria-label={compact ? 'Show context' : undefined}
      className={cn(
        'px-2 text-xs font-medium text-link-foreground underline underline-offset-4',
        compact && 'ms-auto',
      )}
      onClick={onOpenContext}
    >
      <FileTextIcon aria-hidden="true" className="size-3.5" />
      {compact ? 'Context' : 'Show context'}
    </Button>
  ) : onShowOrigin && compact ? (
    // The long label does not fit the one-row phone header at 320 px: an icon keeps its name.
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-slot="ask-show-origin"
      aria-label="Show where it was asked"
      title="Show where it was asked"
      className="ms-auto shrink-0 text-link-foreground"
      onClick={onShowOrigin}
    >
      <LocateFixedIcon aria-hidden="true" className="size-4" />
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
        {/* Visually hidden: the top bar says "Needs you"; the card keeps its spoken name. */}
        <span className="sr-only">Needs your answer</span>
        {stepped && mode === 'options' ? (
          <span data-slot="ask-step-indicator" className="sr-only">{stepLabel}</span>
        ) : null}
        {modeSwitch}
        {contextControl}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-slot="ask-fold"
          aria-label="Fold the question"
          aria-expanded="true"
          className={cn('shrink-0 text-muted-foreground', !contextControl && 'ms-auto')}
          onClick={onFold}
        >
          <ChevronDownIcon aria-hidden="true" className="size-4" />
        </Button>
      </div>
    )
  }

  return (
    <div
      data-slot="ask-header"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border/70 px-2.5 py-1.5 md:px-3 md:py-2"
    >
      <span className="text-xs font-semibold text-link-foreground">Needs your answer</span>
      {stepped && mode === 'options' ? (
        <span
          data-slot="ask-step-indicator"
          className="rounded-full bg-accent-strong/15 px-2 py-0.5 text-xs font-semibold text-foreground tabular-nums"
        >
          {stepLabel}
        </span>
      ) : null}

      <div className="ms-auto flex flex-wrap items-center gap-1.5">
        {contextControl}
        {modeSwitch}
      </div>
    </div>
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
 * The folded pinned question on a phone (hearsay-tools/squawk#4584): one button row with the
 * question's tag, its text on one line and, for a stepped question, its position. A tap opens
 * the card again; the card's state lives above this row, so answers and drafts stay.
 */
export function FoldedAskRow({
  tag,
  text,
  position,
  onOpen,
}: {
  tag: string
  text: string
  position: string | undefined
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      data-slot="ask-folded-row"
      aria-expanded="false"
      onClick={onOpen}
      className="flex min-h-tap w-full min-w-0 items-center gap-2 rounded-xl px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-ring"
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
      <ChevronUpIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    </button>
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
          <button
            key={question.id ?? index}
            type="button"
            aria-current={active ? 'step' : undefined}
            onClick={() => onSelectStep(index)}
            className={cn(
              'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring',
              active
                ? 'border-accent-strong bg-accent-strong/15 text-foreground'
                : answered
                  ? 'border-border bg-card text-foreground hover:border-accent-strong/50'
                  : 'border-border bg-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <span className="tabular-nums text-xs font-semibold">
              {answered ? <CheckIcon aria-hidden="true" className="size-3 text-semantic-green" /> : `${index + 1}.`}
            </span>
            <span className="max-w-[140px] truncate">{question.header}</span>
          </button>
        )
      })}
      <button
        type="button"
        aria-current={stepIndex === commentStepIndex ? 'step' : undefined}
        onClick={() => onSelectStep(commentStepIndex)}
        className={cn(
          'inline-flex min-h-8 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring',
          stepIndex === commentStepIndex
            ? 'border-accent-strong bg-accent-strong/15 text-foreground'
            : hasComment
              ? 'border-border bg-card text-foreground hover:border-accent-strong/50'
              : 'border-dashed border-border bg-transparent text-muted-foreground hover:text-foreground',
        )}
      >
        <MessageSquareTextIcon aria-hidden="true" className="size-3" />
        <span>Comment</span>
      </button>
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
        <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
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
  disabled,
  renderFreeTextReply,
}: {
  value: string
  onValueChange: (next: string) => void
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
        Reply to the agent
      </label>
      <Textarea
        id={inputId}
        rows={2}
        value={value}
        disabled={disabled}
        placeholder="Write a free-text reply…"
        onChange={(event) => onValueChange(event.target.value)}
        className="bg-card text-base md:text-[13px]"
      />
    </div>
  )
}

export function SteppedFooterControls({
  stepIndex,
  questionCount,
  answeredCount,
  allAnswered,
  hasComment,
  resuming,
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
  disabled: boolean
  onBack: () => void
  onNext: () => void
  onOpenComment: () => void
  onSend: () => void
  questions: readonly UiAskQuestion[]
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  stopControl?: ReactNode | undefined
  /** Phone pinned card: the step controls keep the first row; Finish and Stop wrap first. */
  compact?: boolean | undefined
}) {
  const onLastQuestion = stepIndex === questionCount - 1
  const onCommentStep = stepIndex === questionCount
  const sendLabel = resuming ? 'Send answer & reopen' : 'Send answer'
  const resumeHint = resuming ? (
    <span data-slot="ask-resume-hint" className="text-xs text-soft-foreground">
      Reopens the closed session.
    </span>
  ) : null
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
      {sendLabel}
    </Button>
  ) : null

  return (
    <div className="flex flex-wrap items-center gap-2">
      {stepIndex > 0 ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="px-3"
          onClick={onBack}
        >
          <ChevronLeftIcon aria-hidden="true" className="size-4" />
          Back
        </Button>
      ) : null}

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
        {answeredCount} of {questionCount} answered
      </span>

      {compact ? (
        // A phone keeps the step controls on the first row; the comment, Finish and Stop wrap first.
        <>
          <div data-slot="ask-step-actions" className="ms-auto flex items-center gap-2">
            {nextButton}
            {sendButton}
          </div>
          {commentButton || stopControl ? (
            <div data-slot="ask-secondary-actions" className="ms-auto flex items-center gap-2">
              {commentButton}
              {stopControl}
            </div>
          ) : null}
          {resumeHint}
        </>
      ) : (
        <>
          {resumeHint}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {stopControl}
            {nextButton}
            {commentButton}
            {sendButton}
          </div>
        </>
      )}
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
  disabled: boolean
  onToggleComment: () => void
  onSend: () => void
  stopControl?: ReactNode | undefined
  /** Phone pinned card (hearsay-tools/squawk#4584): one row without the "Tap an option" hint. */
  compact?: boolean | undefined
}) {
  const sendLabel = resuming ? 'Send answer & reopen' : 'Send answer'
  const showSend = !oneTap || hasOtherAnswer || commentOpen || hasComment

  return (
    <div className="flex flex-wrap items-center gap-2">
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

      {compact && !resuming ? null : (
        <span
          data-slot={resuming ? 'ask-resume-hint' : 'ask-hint'}
          className="text-xs text-soft-foreground"
        >
          {resuming
            ? 'Reopens the closed session.'
            : oneTap
              ? 'Tap an option to send.'
              : 'Choose an answer, then send.'}
        </span>
      )}

      <div className="ms-auto flex items-center gap-2">
        {stopControl}
        {showSend ? (
          <Button
            type="button"
            size="sm"
            className="px-3.5"
            disabled={disabled}
            onClick={onSend}
          >
            {sendLabel}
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

/**
 * Non-destructive context sheet (hearsay-tools/squawk#4374): opens directly from `ask.context`
 * on the pending ask payload so selections and drafts stay intact even when the thread has
 * moved hundreds of messages past the origin turn.
 */
export function AskContextSheet({
  open,
  onOpenChange,
  runId,
  context,
  onShowOrigin,
  returnFocusRef,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  runId: string
  context: string
  onShowOrigin: (() => void) | undefined
  returnFocusRef?: RefObject<HTMLButtonElement | null> | undefined
}) {
  const closingToOriginRef = useRef(false)
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        data-slot="ask-context-sheet"
        className="flex w-full max-w-[540px] flex-col gap-0 p-0 sm:max-w-[540px]"
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (closingToOriginRef.current) {
            closingToOriginRef.current = false
            onShowOrigin?.()
            return
          }
          returnFocusRef?.current?.focus()
        }}
      >
        <SheetHeader className="relative shrink-0 border-b border-border px-5 py-4 pr-14">
          <SheetTitle>Question context</SheetTitle>
          <SheetDescription>
            Your selections and drafts stay intact while you read.
          </SheetDescription>
          <SheetClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close"
              className="absolute inset-bs-2 end-2"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </Button>
          </SheetClose>
        </SheetHeader>
        <div
          data-slot="ask-context"
          role="region"
          aria-label="Context"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain break-words px-5 py-4 text-sm text-foreground"
        >
          <TaskFileScope runId={runId}>
            <Markdown breaks>{context}</Markdown>
          </TaskFileScope>
        </div>
        {onShowOrigin ? (
          <div className="flex shrink-0 items-center justify-end border-t border-border px-5 py-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-slot="ask-show-origin"
              onClick={() => {
                closingToOriginRef.current = true
                onOpenChange(false)
                onShowOrigin()
              }}
            >
              Show where it was asked
            </Button>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
