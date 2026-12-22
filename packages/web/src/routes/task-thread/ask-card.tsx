import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'

import type { ApiRun, AttachmentInput, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import {
  MAX_ATTACHMENTS,
  fileToPendingAttachment,
  screenFiles,
} from '@/components/composer/composer-attachments'
import { useOnHostRecover } from '@/api/host-connection'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

import { useAskAnswer, type AskAnswerDelivery } from './ask-answer'
import { AskAnswers } from './ask-answers'
import { draftForQuestions, useAnswerDraft, useDropAnswerDraft, type AnswerDraft, type AskMode } from './answer-draft'
import {
  AskCommentStep,
  AskDeliveryNotices,
  AskFreeTextBody,
  DesktopStepPills,
  FoldedAskRow,
  PendingAskHeader,
  PendingAskSecondaryActions,
  SingleAskFooterControls,
  SteppedFooterControls,
  SupervisorNotifiedPill,
  questionAnswered,
  type FreeTextReplyRenderProps,
} from './ask-card-parts'
import { ReadOnlyAsk } from './ask-card-read-only'
import { Markdown } from './markdown'
import { ConversationMessage, useReplyCopy } from './thread-items'
import type { AskClosedReason, ThreadAsk } from './thread-state'

export type { FreeTextReplyRenderProps }

/** Where a card shows: the transcript (context inline), Session's pinned card (`Show context` goes
 *  to the Needs you tab), or a view that draws the context above the card. */
export type AskCardSurface = 'transcript' | 'decision-zone' | 'question'

/** Structured answers submitted from `AskCard` in Options mode (including one-tap selections). */
export interface AskOptionsAnswers {
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  additionalComment: string
}

export type AskOptionsDelivery = (answers: AskOptionsAnswers) => Promise<string | undefined> | void

/** The host owns the fold state of a pinned card. */
export interface AskCardFold {
  folded: boolean
  onFoldChange: (folded: boolean) => void
}

/** What a closed question's card says (hearsay-tools/cezarion#1260, hearsay-tools/cezarion#1301, hearsay-tools/cezarion#2410). */
const ASK_CLOSED_LABEL: Record<AskClosedReason, string> = {
  finish: 'Closed when the task finished',
  superseded: 'Closed when the worker went on',
  'parent-stopped': 'Closed when the parent stopped',
  'worker-stopped': 'Closed when the worker stopped',
  undeliverable: 'Closed: not delivered',
}

/** Format one answered question the way the agent reads it back. */
function formatAnswer(question: UiAskQuestion, labels: string[], otherAnswer?: string): string {
  const custom = otherAnswer?.trim()
  if (question.multiSelect && labels.length > 0 && custom) {
    return `${question.header}: ${[...labels, custom].join(', ')}`
  }
  return `${question.header}: ${custom || labels.join(', ')}`
}

/** Format all structured answers plus an optional trailing comment block. */
export function formatAskPayload(
  questions: readonly UiAskQuestion[],
  selections: Readonly<Record<number, string[]>>,
  otherAnswers: Readonly<Record<number, string>>,
  additionalComment = '',
): string {
  const answers = questions
    .map((q, index) => formatAnswer(q, selections[index] ?? [], otherAnswers[index]))
    .join('\n')
  const note = additionalComment.trim()
  return note ? `${answers}\n\nAdditional comments:\n${note}` : answers
}

function isSupervisorNotified(ask: ThreadAsk, run: ApiRun): boolean {
  if (ask.routedToParent === true) return true
  if (ask.routedToParent === false) return false
  return Boolean(run.supervisorRunId) || run.delegation?.role === 'worker'
}

/**
 * The AskUser card (#473, unified decision surface in hearsay-tools/squawk#4374):
 * renders structured options (stepped `1 of N` for multi-question asks with an optional
 * trailing comment step), embeds free-text reply as a mode inside the same surface with one
 * send path, and sends long context to the Needs you tab, where the draft follows. The
 * answer draft belongs to the question id (`useAnswerDraft`), so every card of one question
 * shows the same draft (hearsay-tools/squawk#4730).
 */
export function AskCard({
  ask,
  draftKey,
  run,
  projectId,
  onShowOrigin,
  onAnswered,
  renderFreeTextReply,
  onStop,
  stopping = false,
  onFinish,
  finishing = false,
  replyMode,
  delivery,
  optionsDelivery,
  sendLabel,
  surface = 'transcript',
  fold,
  compact,
  readOnly = false,
}: {
  ask: ThreadAsk
  /** Draft storage key for this question card (defaults to `ask.id`; card views pass `card.id`). */
  draftKey?: string | undefined
  run: ApiRun
  /** Target project id when triaging from outside `/p/:projectId` (e.g. Global Activity). */
  projectId?: string | undefined
  /** Jump to the question's original place in the transcript (hearsay-tools/cezarion#1495). */
  onShowOrigin?: (() => void) | undefined
  /** Called after an answer is delivered cleanly (used by Activity's inline triage drawer). */
  onAnswered?: (() => void) | undefined
  /** Shared composer rendered inside the embedded free-text reply mode. */
  renderFreeTextReply?: ((props: FreeTextReplyRenderProps) => ReactNode) | undefined
  /** Optional Stop action kept reachable while a pending ask waits for a reply. */
  onStop?: (() => void | Promise<unknown>) | undefined
  stopping?: boolean | undefined
  /** Optional Finish action kept reachable in Options mode when the waiting run can close cleanly. */
  onFinish?: (() => void | Promise<unknown>) | undefined
  finishing?: boolean | undefined
  /** Offer `Write a reply` beside the options. Default: on the pinned card, or with `renderFreeTextReply`. */
  replyMode?: boolean | undefined
  /** Optional shared delivery hook so option clicks and the reply composer share one in-flight guard. */
  delivery?: AskAnswerDelivery | undefined
  /** Optional structured delivery for Options mode (replaces `delivery.send` for option answers and one-tap clicks). */
  optionsDelivery?: AskOptionsDelivery | undefined
  /** Optional submit button label replacing `Send answer` / `Send answer & reopen`. */
  sendLabel?: string | undefined
  /** `decision-zone` pins the card at the viewport bottom and links its context to the Needs you
   *  tab; `question` leaves the context to the Question view and always offers `Show where it was
   *  asked`. */
  surface?: AskCardSurface | undefined
  /** Given when the host lets the card fold to one row. */
  fold?: AskCardFold | undefined
  /** The phone's one-row header and footer. Defaults to true when `fold` is given and `compact`
   *  is omitted. */
  compact?: boolean | undefined
  /** No answer controls: a supervised task's transcript inside its supervisor's Activity tab
   *  (hearsay-tools/squawk#4713). Any pending ask shows read only with a link to the task's own page,
   *  where the operator can answer it (hearsay-tools/squawk#4779). */
  readOnly?: boolean | undefined
}) {
  const resolvedDraftKey = draftKey ?? ask.id
  useDropAnswerDraft(run.id, resolvedDraftKey, ask.resolved && !readOnly)
  const inlineContext = surface === 'transcript' && ask.context ? <AskContext text={ask.context} ts={ask.ts} /> : null
  if (ask.resolved) {
    return (
      <div className="flex flex-col gap-3">
        {ask.context ? <AskContext text={ask.context} ts={ask.ts} /> : null}
        <ConversationMessage role="user" data-slot="ask-card" data-resolved="true">
          <span className="text-soft-foreground">
            {ask.closed ? ASK_CLOSED_LABEL[ask.closed] : ask.answeredBy === 'parent' ? 'Answered by parent' : 'Answered'}
          </span>
          <AskAnswers ask={ask} />
        </ConversationMessage>
      </div>
    )
  }
  const supervisorNotified = isSupervisorNotified(ask, run)
  const showOrigin = (ask.placement === 'pinned' || surface === 'question') && onShowOrigin ? onShowOrigin : undefined
  if (readOnly) {
    return (
      <div className="flex flex-col gap-3">
        {inlineContext}
        <ReadOnlyAsk ask={ask} runId={run.id} attachmentCount={askAttachmentCount(run, ask)} supervisorNotified={supervisorNotified} />
      </div>
    )
  }
  const pendingAsk = (
    <PendingAsk
      ask={ask}
      draftKey={resolvedDraftKey}
      run={run}
      projectId={projectId}
      surface={surface}
      onShowOrigin={showOrigin}
      onAnswered={onAnswered}
      renderFreeTextReply={renderFreeTextReply}
      onStop={onStop}
      stopping={stopping}
      onFinish={onFinish}
      finishing={finishing}
      replyMode={replyMode}
      delivery={delivery}
      optionsDelivery={optionsDelivery}
      sendLabel={sendLabel}
      fold={fold}
      compact={compact ?? fold !== undefined}
      supervisorNotified={supervisorNotified}
    />
  )
  if (!inlineContext) return pendingAsk
  return (
    <div className="flex min-h-0 flex-col gap-3">
      {inlineContext}
      {pendingAsk}
    </div>
  )
}

/**
 * The draft, findings or evidence the agent sent with a decision (hearsay-tools/cezarion#1458),
 * as an ordinary agent response, with its time and the same copy actions. It is the one way to
 * draw a decision's context on the Needs you action view, for a question and for every other card
 * kind. The thread owns scrolling, even for long context. It takes the agent response body size
 * (hearsay-tools/squawk#5142), except in the phone Question view, where it stands alone above the
 * card and stays compact, so context, options and footer fit one 390 × 844 screen.
 */
export function AskContext({ text, ts }: { text: string; ts?: string | undefined }) {
  const { markdownRef, actions, error } = useReplyCopy(text)
  return (
    <ConversationMessage role="agent" ts={ts} headerActions={actions}>
      {error}
      <div
        ref={markdownRef}
        data-slot="ask-context"
        role="region"
        aria-label="Context"
        className="break-words text-foreground max-md:in-data-[slot=question-view-context]:text-sm"
      >
        <Markdown breaks sentAt={ts}>{text}</Markdown>
      </div>
    </ConversationMessage>
  )
}

type StepUpdate = number | ((previous: number) => number)

/** The card's answer state: the question's shared draft, plus what only this card holds. */
function usePendingAskState(
  ask: ThreadAsk,
  draftKey: string,
  runId: string,
  delivery: AskAnswerDelivery,
  optionsDelivery: AskOptionsDelivery | undefined,
  showModeSwitch: boolean,
  onAnswered?: () => void,
) {
  const questions = ask.questions
  const stepped = questions.length > 1
  const commentStepIndex = questions.length
  const { draft: saved, update: write, clear } = useAnswerDraft(runId, draftKey)
  const draft = draftForQuestions(saved, questions)
  // A paste writes after its files are read; the agent can have replaced the questions by then.
  const drawn = useRef(questions)
  drawn.current = questions
  const update = (next: (previous: AnswerDraft) => AnswerDraft) =>
    write((previous) => ({ ...next(draftForQuestions(previous, drawn.current)), questions: drawn.current }))
  // Invalidate in-flight paste encodings whenever the draft is cleared, the card target changes, or the card unmounts.
  const pasteEpochRef = useRef(0)
  useEffect(() => {
    pasteEpochRef.current += 1
    return () => {
      pasteEpochRef.current += 1
    }
  }, [runId, draftKey])
  const clearDraft = () => {
    pasteEpochRef.current += 1
    clear()
  }
  const patch = (next: Partial<AnswerDraft>) => update((previous) => ({ ...previous, ...next }))
  // A card that offers no `Write a reply` shows the options, whatever mode another card chose.
  const mode: AskMode = showModeSwitch ? draft.mode : 'options'
  const blocked = mode === 'options' && optionsDelivery !== undefined ? false : delivery.blockedBy !== undefined
  const setMode = (next: AskMode) => patch({ mode: next })
  const stepIndex = draft.stepIndex
  const setStepIndex = (next: StepUpdate) =>
    update((previous) => ({ ...previous, stepIndex: typeof next === 'function' ? next(previous.stepIndex) : next }))
  const { selections, otherAnswers, additionalComment } = draft
  const setOtherAnswers = (next: (previous: AnswerDraft['otherAnswers']) => AnswerDraft['otherAnswers']) =>
    update((previous) => ({ ...previous, otherAnswers: next(previous.otherAnswers) }))
  const setAdditionalComment = (text: string) => patch({ additionalComment: text })
  const singleCommentOpen = draft.commentOpen
  const setSingleCommentOpen = (next: (open: boolean) => boolean) =>
    update((previous) => ({ ...previous, commentOpen: next(previous.commentOpen) }))
  const freeTextDraft = draft.replyText
  const setFreeTextDraft = (text: string) => patch({ replyText: text })
  const replyAttachments = draft.replyAttachments
  const removeReplyAttachment = (index: number) =>
    update((previous) => ({ ...previous, replyAttachments: previous.replyAttachments.filter((_, item) => item !== index) }))
  const pasteReplyFiles = (files: readonly File[]) => {
    const { accepted, rejected } = screenFiles(files, replyAttachments.length)
    for (const message of rejected) toast(message, { tone: 'danger' })
    if (accepted.length === 0) return
    const epoch = pasteEpochRef.current
    void Promise.allSettled(accepted.map(fileToPendingAttachment)).then((results) => {
      if (pasteEpochRef.current !== epoch) return
      const encoded: AnswerDraft['replyAttachments'][number][] = []
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index]!
        if (result.status === 'fulfilled') {
          encoded.push(result.value)
        } else {
          const label = accepted[index]?.name || 'Attachment'
          toast(`${label} could not be read`, { tone: 'danger' })
        }
      }
      if (encoded.length === 0) return
      let dropped = 0
      update((previous) => {
        const room = Math.max(0, MAX_ATTACHMENTS - previous.replyAttachments.length)
        if (room === 0) {
          dropped = encoded.length
          return previous
        }
        const kept = encoded.slice(0, room)
        dropped = encoded.length - kept.length
        return { ...previous, replyAttachments: [...previous.replyAttachments, ...kept] }
      })
      if (dropped > 0) {
        toast(`Skipped ${dropped} attachment${dropped === 1 ? '' : 's'} — max ${MAX_ATTACHMENTS} attachments per message`, { tone: 'danger' })
      }
    })
  }

  const onCommentStep = stepped && stepIndex === commentStepIndex
  const oneTap =
    questions.length === 1 &&
    questions[0]?.options !== undefined &&
    questions[0]?.multiSelect !== true &&
    !singleCommentOpen &&
    additionalComment.trim() === ''

  const setQuestion = (index: number, labels: string[]) =>
    update((previous) => ({ ...previous, selections: { ...previous.selections, [index]: labels } }))

  const clearOtherAnswer = (index: number) =>
    setOtherAnswers((prev) => {
      if (prev[index] === undefined) return prev
      const next = { ...prev }
      delete next[index]
      return next
    })

  const selectOther = (index: number) => {
    setQuestion(index, [])
    setOtherAnswers((prev) => ({ ...prev, [index]: prev[index] ?? '' }))
  }

  const hasOtherAnswer = questions.some((question, index) => !question.options || otherAnswers[index] !== undefined)
  const answeredCount = questions.filter((_, index) => questionAnswered(index, selections, otherAnswers)).length
  const allAnswered = answeredCount === questions.length
  const deliver = async (text: string, images?: AttachmentInput[]) => {
    const error = await delivery.send(text, images, ask.askSeq)
    if (error === undefined) {
      clearDraft()
      onAnswered?.()
    }
    return error
  }
  const sendOptions = async (answers: AskOptionsAnswers) => {
    if (optionsDelivery !== undefined) {
      const error = await optionsDelivery(answers)
      if (error === undefined) {
        clearDraft()
        onAnswered?.()
      }
      return error
    }
    return deliver(formatAskPayload(questions, answers.selections, answers.otherAnswers, answers.additionalComment))
  }
  const sendAll = () =>
    void sendOptions({ selections, otherAnswers, additionalComment })
  const sendFreeText = () => {
    const trimmed = freeTextDraft.trim()
    if (!trimmed) return
    const images = replyAttachments.map(({ mediaType, data }) => ({ mediaType, data }))
    void deliver(trimmed, images.length > 0 ? images : undefined)
  }

  return {
    delivery, blocked, questions, stepped, commentStepIndex,
    mode, setMode, stepIndex, setStepIndex, selections, otherAnswers, setOtherAnswers,
    additionalComment, setAdditionalComment, singleCommentOpen, setSingleCommentOpen,
    freeTextDraft, setFreeTextDraft, replyAttachments, pasteReplyFiles, removeReplyAttachment,
    onCommentStep, oneTap, setQuestion, clearOtherAnswer, selectOther,
    hasOtherAnswer, answeredCount, allAnswered, deliver, sendOptions, sendAll, sendFreeText,
  }
}

function PendingAskBody({
  state,
  renderFreeTextReply,
}: {
  state: ReturnType<typeof usePendingAskState>
  renderFreeTextReply: ((props: FreeTextReplyRenderProps) => ReactNode) | undefined
}) {
  const singleCommentId = useId()
  const disabled = state.delivery.isPending || state.blocked
  if (state.mode === 'reply') {
    return (
      <AskFreeTextBody
        value={state.freeTextDraft}
        onValueChange={state.setFreeTextDraft}
        attachments={state.replyAttachments}
        onPasteFiles={state.pasteReplyFiles}
        onRemoveAttachment={state.removeReplyAttachment}
        onSubmit={state.sendFreeText}
        disabled={disabled}
        renderFreeTextReply={renderFreeTextReply}
      />
    )
  }
  if (state.onCommentStep) {
    return (
      <AskCommentStep
        questions={state.questions}
        selections={state.selections}
        otherAnswers={state.otherAnswers}
        comment={state.additionalComment}
        disabled={disabled}
        onCommentChange={state.setAdditionalComment}
        onJumpToQuestion={state.setStepIndex}
      />
    )
  }
  const activeIndex = state.stepped ? Math.min(state.stepIndex, state.questions.length - 1) : 0
  const activeQuestion = state.questions[activeIndex]
  if (!activeQuestion) return null
  return (
    <>
      <AskQuestionBlock
        key={activeQuestion.id ?? activeIndex}
        question={activeQuestion}
        disabled={disabled}
        selected={state.selections[activeIndex] ?? []}
        isOther={state.otherAnswers[activeIndex] !== undefined}
        otherAnswer={state.otherAnswers[activeIndex] ?? ''}
        onSelect={(labels) => {
          if (state.blocked) return
          state.clearOtherAnswer(activeIndex)
          if (state.oneTap) {
            const otherAnswers = { ...state.otherAnswers }
            delete otherAnswers[activeIndex]
            void state.sendOptions({
              selections: { ...state.selections, [activeIndex]: labels },
              otherAnswers,
              additionalComment: state.additionalComment,
            })
          } else {
            state.setQuestion(activeIndex, labels)
          }
        }}
        onOtherToggle={() => {
          if (state.blocked) return
          if (state.otherAnswers[activeIndex] === undefined) state.selectOther(activeIndex)
          else state.clearOtherAnswer(activeIndex)
        }}
        onOtherChange={(answer) =>
          state.setOtherAnswers((prev) => ({ ...prev, [activeIndex]: answer }))
        }
      />
      {!state.stepped && state.singleCommentOpen ? (
        <div className="pt-1">
          <label htmlFor={singleCommentId} className="mb-1 block text-xs font-medium text-foreground">
            Additional comments (optional)
          </label>
          <Textarea
            id={singleCommentId}
            data-slot="ask-additional-comment"
            rows={2}
            value={state.additionalComment}
            disabled={disabled}
            placeholder="Optional extra notes for the agent…"
            onChange={(event) => state.setAdditionalComment(event.target.value)}
            className="bg-card text-base md:text-[13px]"
          />
        </div>
      ) : null}
    </>
  )
}

interface PendingAskProps {
  ask: ThreadAsk
  draftKey: string
  run: ApiRun
  projectId: string | undefined
  surface: AskCardSurface
  onShowOrigin: (() => void) | undefined
  onAnswered: (() => void) | undefined
  renderFreeTextReply: ((props: FreeTextReplyRenderProps) => ReactNode) | undefined
  onStop: (() => void | Promise<unknown>) | undefined
  stopping: boolean
  onFinish: (() => void | Promise<unknown>) | undefined
  finishing: boolean
  replyMode: boolean | undefined
  delivery: AskAnswerDelivery | undefined
  optionsDelivery: AskOptionsDelivery | undefined
  sendLabel: string | undefined
  fold: AskCardFold | undefined
  compact: boolean
  supervisorNotified: boolean
}

/**
 * Bring a new step into view (hearsay-tools/squawk#4973). Every scroller keeps its offset when the
 * step's height changes, so a taller step can leave its footer below the screen, and a pinned
 * card's body can open its question scrolled out of view. Show the footer, then the step's first
 * line: a step taller than its scroller starts at its first line, and its footer waits below.
 */
function revealStep(card: HTMLElement | null) {
  card?.querySelector('[data-slot="ask-footer"]')?.scrollIntoView({ block: 'nearest' })
  card?.querySelector('[data-slot="ask-step-start"]')?.scrollIntoView({ block: 'nearest' })
}

/** The number of attachments on the question card that records this ask. */
function askAttachmentCount(run: ApiRun, ask: ThreadAsk): number {
  const card = run.cards?.find(({ id, payload }) =>
    id === ask.id || payload.askRequestId === ask.id || (ask.askSeq !== undefined && payload.askSeq === ask.askSeq))
  return card?.attachments?.length ?? 0
}

/** A card-backed draft uses the card id, even when the question does not block the task.
 *  Standalone asks have no card to select; link only if the wait shows a question. */
function askContextHref(run: ApiRun, draftKey: string): string | undefined {
  const path = `/tasks/${run.id}/needs-you`
  const card = run.cards?.find(item => item.id === draftKey && isOpenCardPhase(item.phase))
  if (card) return `${path}?card=${encodeURIComponent(card.id)}`
  return questionWaits({ waits: run.waits ?? [] }) ? path : undefined
}

/** The unanswered card: stepped multi-question options, optional comment step, and unified free-text mode. */
function PendingAsk(props: PendingAskProps) {
  if (props.delivery !== undefined) {
    return <PendingAskContent {...props} delivery={props.delivery} />
  }
  return <PendingAskOwnDelivery {...props} />
}

function PendingAskOwnDelivery(props: Omit<PendingAskProps, 'delivery'>) {
  const delivery = useAskAnswer(props.run, props.projectId)
  return <PendingAskContent {...props} delivery={delivery} />
}

function PendingAskContent({
  ask,
  draftKey,
  run,
  surface,
  onShowOrigin,
  onAnswered,
  renderFreeTextReply,
  onStop,
  stopping,
  onFinish,
  finishing,
  replyMode,
  delivery,
  optionsDelivery,
  sendLabel,
  fold,
  compact,
  supervisorNotified,
}: Omit<PendingAskProps, 'delivery'> & { delivery: AskAnswerDelivery }) {
  const showModeSwitch = replyMode ?? (surface === 'decision-zone' || renderFreeTextReply !== undefined)
  const cardRef = useRef<HTMLDivElement>(null)
  const draftState = usePendingAskState(ask, draftKey, run.id, delivery, optionsDelivery, showModeSwitch, onAnswered)
  // Every step change is a tap on Next, Back, a step pill or a summary row: show the new step.
  const state = {
    ...draftState,
    setStepIndex: (next: StepUpdate) => {
      flushSync(() => draftState.setStepIndex(next))
      revealStep(cardRef.current)
    },
  }
  const [actionErrorState, setActionErrorState] = useState<{ message: string; clearOnHostRecovery: boolean } | undefined>(undefined)
  const actionError = actionErrorState?.message
  useOnHostRecover(() => {
    setActionErrorState((current) => (current?.clearOnHostRecovery ? undefined : current))
  })
  const attachmentCount = askAttachmentCount(run, ask)
  const contextHref = surface === 'decision-zone' && (ask.context || attachmentCount > 0) ? askContextHref(run, draftKey) : undefined
  const stepLabel = state.onCommentStep ? 'Comment (optional)' : `${state.stepIndex + 1} of ${state.questions.length}`
  const folded = fold?.folded === true
  const stopControl = (
    <PendingAskSecondaryActions
      onFinish={onFinish}
      finishing={finishing}
      onStop={onStop}
      stopping={stopping}
      onActionError={(message, clearOnHostRecovery = false) => {
        setActionErrorState(message === undefined ? undefined : { message, clearOnHostRecovery })
      }}
    />
  )

  return (
    <div
      ref={cardRef}
      data-slot="ask-card"
      data-resolved="false"
      data-ask-id={ask.id}
      data-ask-mode={state.mode}
      data-pinned={ask.placement === 'pinned' ? 'true' : undefined}
      data-delivery={state.delivery.mode}
      data-folded={fold ? String(folded) : undefined}
      className="rounded-xl border border-accent-strong/30 bg-accent-strong/[0.04] [html:not(.light)_&]:bg-card"
    >
      {folded ? (
        <FoldedPendingAskRow state={state} stepLabel={stepLabel} compact={compact} onOpen={() => fold.onFoldChange(false)} />
      ) : (
        <OpenPendingAsk
          state={state}
          stepLabel={stepLabel}
          showModeSwitch={showModeSwitch}
          contextHref={contextHref}
          attachmentCount={attachmentCount}
          onShowOrigin={onShowOrigin}
          compact={compact}
          supervisorNotified={supervisorNotified}
          onFold={fold ? () => fold.onFoldChange(true) : undefined}
          renderFreeTextReply={renderFreeTextReply}
          stopControl={stopControl}
          actionError={actionError}
          hasOptionsDelivery={optionsDelivery !== undefined}
          sendLabel={sendLabel}
        />
      )}
    </div>
  )
}

/** The open card: header, step pills, the question body and its footer. */
function OpenPendingAsk({
  state,
  stepLabel,
  showModeSwitch,
  contextHref,
  attachmentCount,
  onShowOrigin,
  compact,
  supervisorNotified,
  onFold,
  renderFreeTextReply,
  stopControl,
  actionError,
  hasOptionsDelivery,
  sendLabel,
}: {
  state: ReturnType<typeof usePendingAskState>
  stepLabel: string
  showModeSwitch: boolean
  contextHref: string | undefined
  attachmentCount: number
  onShowOrigin: (() => void) | undefined
  compact: boolean
  supervisorNotified: boolean
  onFold: (() => void) | undefined
  renderFreeTextReply: ((props: FreeTextReplyRenderProps) => ReactNode) | undefined
  stopControl: ReactNode
  actionError: string | undefined
  hasOptionsDelivery: boolean
  sendLabel: string | undefined
}) {
  const hasComment = state.additionalComment.trim() !== ''
  return (
    <>
      <PendingAskHeader
        stepped={state.stepped}
        mode={state.mode}
        onModeChange={state.setMode}
        showModeSwitch={showModeSwitch}
        stepLabel={stepLabel}
        contextHref={contextHref}
        attachmentCount={attachmentCount}
        onShowOrigin={contextHref === undefined ? onShowOrigin : undefined}
        compact={compact}
        onFold={onFold}
        supervisorNotified={supervisorNotified}
      />

      {state.stepped && state.mode === 'options' ? (
        <DesktopStepPills
          questions={state.questions}
          stepIndex={state.stepIndex}
          selections={state.selections}
          otherAnswers={state.otherAnswers}
          hasComment={hasComment}
          onSelectStep={state.setStepIndex}
        />
      ) : null}

      <div data-slot="ask-body" className="flex flex-col gap-2.5 px-3 py-2.5">
        {compact && supervisorNotified ? (
          <div className="flex items-center">
            <SupervisorNotifiedPill />
          </div>
        ) : null}
        <PendingAskBody state={state} renderFreeTextReply={renderFreeTextReply} />
      </div>

      <div
        data-slot="ask-footer"
        className="flex shrink-0 flex-col gap-2 border-t border-border/70 px-3 py-2"
      >
        <PendingAskFooter
          state={state}
          hasComment={hasComment}
          resuming={state.delivery.mode === 'resume'}
          sendLabel={sendLabel}
          hasCustomReply={renderFreeTextReply !== undefined}
          stopControl={stopControl}
          compact={compact}
        />
        <AskDeliveryNotices
          blockedBy={state.mode === 'options' && hasOptionsDelivery ? undefined : state.delivery.blockedBy}
          reason={state.mode === 'options' && hasOptionsDelivery ? undefined : state.delivery.reason}
          error={state.delivery.error ?? actionError}
        />
      </div>
    </>
  )
}

/** The folded card's row: the current step's question, and its position when there are several. */
function FoldedPendingAskRow({
  state,
  stepLabel,
  compact,
  onOpen,
}: {
  state: ReturnType<typeof usePendingAskState>
  stepLabel: string
  compact: boolean
  onOpen: () => void
}) {
  const question = state.questions[Math.min(state.stepIndex, state.questions.length - 1)]
  if (state.onCommentStep) {
    return <FoldedAskRow tag="Comment" text="Add a comment, then send." position={undefined} compact={compact} onOpen={onOpen} />
  }
  return (
    <FoldedAskRow
      tag={question?.header ?? ''}
      text={question?.question ?? ''}
      position={state.stepped ? stepLabel : undefined}
      compact={compact}
      onOpen={onOpen}
    />
  )
}

function PendingAskFooter({
  state,
  hasComment,
  resuming,
  sendLabel,
  hasCustomReply,
  stopControl,
  compact,
}: {
  state: ReturnType<typeof usePendingAskState>
  hasComment: boolean
  resuming: boolean
  sendLabel: string | undefined
  hasCustomReply: boolean
  stopControl: ReactNode
  compact: boolean
}) {
  if (state.mode === 'reply') {
    if (hasCustomReply) return null
    const replyLabel = sendLabel?.includes('& continue')
      ? 'Send reply & continue'
      : resuming
        ? 'Send reply & reopen'
        : 'Send reply'
    return (
      <div className="flex items-center justify-end gap-2">
        {stopControl}
        <Button
          type="button"
          size="sm"
          className="px-3.5"
          disabled={state.delivery.isPending || state.blocked || state.freeTextDraft.trim() === ''}
          onClick={state.sendFreeText}
        >
          {replyLabel}
        </Button>
      </div>
    )
  }
  if (state.stepped) {
    return (
      <SteppedFooterControls
        stepIndex={state.stepIndex}
        questionCount={state.questions.length}
        answeredCount={state.answeredCount}
        allAnswered={state.allAnswered}
        hasComment={hasComment}
        resuming={resuming}
        sendLabel={sendLabel}
        disabled={state.delivery.isPending || state.blocked}
        onBack={() => state.setStepIndex((prev) => Math.max(0, prev - 1))}
        onNext={() => state.setStepIndex((prev) => Math.min(state.commentStepIndex, prev + 1))}
        onOpenComment={() => state.setStepIndex(state.commentStepIndex)}
        onSend={state.sendAll}
        questions={state.questions}
        selections={state.selections}
        otherAnswers={state.otherAnswers}
        stopControl={stopControl}
        compact={compact}
      />
    )
  }
  return (
    <SingleAskFooterControls
      oneTap={state.oneTap}
      hasOtherAnswer={state.hasOtherAnswer}
      allowComment={state.questions[0]?.allowFreeText !== false}
      commentOpen={state.singleCommentOpen}
      hasComment={hasComment}
      resuming={resuming}
      sendLabel={sendLabel}
      disabled={state.delivery.isPending || state.blocked || !state.allAnswered}
      onToggleComment={() => state.setSingleCommentOpen((open) => !open)}
      onSend={state.sendAll}
      stopControl={stopControl}
      compact={compact}
    />
  )
}

function AskQuestionBlock({
  question,
  disabled,
  selected,
  isOther,
  otherAnswer,
  onSelect,
  onOtherToggle,
  onOtherChange,
}: {
  question: UiAskQuestion
  disabled: boolean
  selected: string[]
  isOther: boolean
  otherAnswer: string
  onSelect: (labels: string[]) => void
  onOtherToggle: () => void
  onOtherChange: (answer: string) => void
}) {
  const answerId = useId()
  const otherTextareaRef = useRef<HTMLTextAreaElement>(null)
  const wasOtherRef = useRef(isOther)
  const options = question.options
  const hasOptions = options !== undefined
  const multiSelect = hasOptions && question.multiSelect === true

  useEffect(() => {
    const becameOther = isOther && !wasOtherRef.current
    wasOtherRef.current = isOther
    if (becameOther && hasOptions) {
      otherTextareaRef.current?.focus()
    }
  }, [isOther, hasOptions])

  const pick = (label: string) => {
    if (!multiSelect) {
      onSelect([label])
      return
    }
    onSelect(
      selected.includes(label) ? selected.filter((l) => l !== label) : [...selected, label],
    )
  }

  return (
    <div data-slot="ask-question" role="group" aria-label={question.question}>
      {/* Below 768px the tag sits above the heading, so the heading keeps the full width. */}
      <div data-slot="ask-step-start" className="mb-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 max-md:flex-col max-md:items-start">
        <span className="shrink-0 rounded-md bg-accent-strong px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-accent-strong-foreground">
          {question.header}
        </span>
        <p className="min-w-0 flex-1 break-words text-sm font-semibold text-foreground">{question.question}</p>
        {multiSelect ? (
          <span className="ms-auto text-xs text-soft-foreground max-md:ms-0">select all that apply</span>
        ) : null}
      </div>
      {options ? (
        <>
          <div data-slot="ask-options" className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 sm:gap-2">
            {options.map((option) => {
              const isSelected = selected.includes(option.label)
              return (
                <button
                  key={option.label}
                  type="button"
                  disabled={disabled}
                  aria-pressed={isSelected}
                  onClick={() => pick(option.label)}
                  className={cn(
                    'flex min-h-tap w-full flex-col items-start justify-start content-start gap-0.5 rounded-md border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50',
                    isSelected
                      ? 'border-accent-strong bg-accent-strong/15 ring-1 ring-accent-strong/30 pointer-hover:border-accent-strong pointer-hover:bg-accent-strong/15'
                      : 'border-border bg-card pointer-hover:border-accent-strong/50 pointer-hover:bg-accent-strong/[0.08]',
                  )}
                >
                  <span className="flex min-w-0 items-start gap-2 text-[13px] font-semibold text-foreground">
                    {multiSelect ? (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'flex size-4 shrink-0 items-center justify-center rounded border text-[12px]',
                          isSelected
                            ? 'border-accent-strong bg-accent-strong text-accent-strong-foreground'
                            : 'border-soft-foreground',
                        )}
                      >
                        {isSelected ? '✓' : ''}
                      </span>
                    ) : null}
                    <span className="min-w-0 break-words">{option.label}</span>
                  </span>
                  {option.description ? (
                    <span className="min-w-0 break-words text-xs text-muted-foreground">
                      {option.description}
                    </span>
                  ) : null}
                </button>
              )
            })}
            {question.allowFreeText !== false ? (
              <Button
                type="button"
                variant="outline"
                aria-pressed={isOther}
                aria-expanded={isOther}
                aria-controls={isOther ? answerId : undefined}
                disabled={disabled}
                onClick={onOtherToggle}
                size="block"
                className={cn(
                  'px-2.5',
                  options.length % 2 === 0 && 'sm:col-span-2',
                  isOther && 'border-accent-strong bg-accent-strong/15 ring-1 ring-accent-strong/30 pointer-hover:border-accent-strong pointer-hover:bg-accent-strong/15',
                )}
              >
                Other
              </Button>
            ) : null}
          </div>
          {question.allowFreeText !== false && isOther ? (
            <div className="mt-2">
              <label htmlFor={answerId} className="mb-1.5 block text-xs font-medium text-foreground">
                Your answer
              </label>
              <Textarea
                ref={otherTextareaRef}
                id={answerId}
                rows={2}
                value={otherAnswer}
                disabled={disabled}
                placeholder="Type your custom answer…"
                onChange={(event) => onOtherChange(event.target.value)}
                className="bg-card text-base md:text-[13px]"
              />
            </div>
          ) : null}
        </>
      ) : (
        <div>
          <label htmlFor={answerId} className="mb-1.5 block text-xs font-medium text-foreground">
            Your answer
          </label>
          <Textarea
            id={answerId}
            rows={2}
            value={otherAnswer}
            disabled={disabled}
            placeholder="Type your answer…"
            onChange={(event) => onOtherChange(event.target.value)}
            className="bg-card text-base md:text-[13px]"
          />
        </div>
      )}
    </div>
  )
}
