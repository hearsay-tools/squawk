import { useCallback, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { hasOpenCard, isOpenCardPhase, openCardCountOf } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { hasCardCoveringHostAsk, type CardViewHost } from '@/components/card-views'
import { Composer } from '@/components/composer/composer'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { ReferenceChip } from '@/components/reference-chip'
import { ReferenceList } from '@/components/reference-overflow'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { StatusDot } from '@/components/status-dot'
import type { deriveAttention } from '@/lib/attention'
import { useIsDesktop } from '@/lib/use-desktop'
import { runStatusPresentation } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { taskPrUrl } from '@/lib/tasks-table'
import { Link } from '@/lib/project-router'
import { cn, isHttpUrl } from '@/lib/utils'

import type { AskCardFold } from './ask-card'
import type { useAskAnswer } from './ask-answer'
import { useAnswerDraft, useDropAnsweredDraft, type AskMode } from './answer-draft'
import { AutoResumeHint } from './auto-resume-hint'
import { useComposerDraft } from './composer-draft'
import type { useContinueAction } from './follow-up-engine'
import { showsReviewGate } from './review-gate'
import { offersComposerFinish, runActionFlags } from './run-actions'
import { useWorkersLive } from './run-relationships'
import { runStatusLine } from './run-status'
import { useRunReferenceRequests } from './run-workspace'
import { activeStepIndex, railSteps } from './step-rail'
import type { useStopAction } from './stop-action'
import { JumpToLatestPill, type ThreadScrollControls } from './thread-scroller'
import { threadFilePaths, type ThreadAsk, type ThreadState } from './thread-state'
import type { useFinishRun } from './use-finish-run'
import { firstAnswerControl } from './pending-ask-navigation'
import { QuestionPanePortal, useLeaveQuestionTab } from './question-pane'
import { QuestionView } from './question-view'
import type { useSendMessage } from '@/api/queries'

export interface ThreadDecisionZoneProps {
  run: ApiRun
  thread: ThreadState
  pinnedAsk: ThreadAsk | undefined
  /** The side pane shows the Question view beside Session (hearsay-tools/squawk#4711). */
  besideQuestion: boolean
  pendingQuestions: number
  scroll: ThreadScrollControls
  onJump: () => void
  onShowOrigin: () => void
  sessionOpen: boolean
  attention: ReturnType<typeof deriveAttention>
  queued: boolean
  continuable: boolean
  continueAction: ReturnType<typeof useContinueAction>
  stopAction: ReturnType<typeof useStopAction>
  finishAction: ReturnType<typeof useFinishRun>
  needsAnswer: boolean
  sendMessage: ReturnType<typeof useSendMessage>
  reply: ReturnType<typeof useAskAnswer>
  providerBlocked: boolean
  providerReason: string | undefined
  removedRunnerNotice: string | undefined
  fold: PendingAskFold
}

export type PendingAskFold = ReturnType<typeof usePendingAskFold>

/** Each question's fold for the page's life, by run and question id, newest last: a runner's
 *  question ids are session-local (`codex-1`), so two tasks can share one. Session remounts while
 *  its history reloads (Jump to latest), and the question must come back as the user left it. */
const askFolds = new Map<string, boolean>()
const MAX_ASK_FOLDS = 64

function rememberAskFold(key: string, folded: boolean) {
  askFolds.delete(key)
  askFolds.set(key, folded)
  const oldest = askFolds.keys().next().value
  if (askFolds.size > MAX_ASK_FOLDS && oldest !== undefined) askFolds.delete(oldest)
}

/** The fold of `key`: the one recorded for it, else folded on a phone and open on desktop. */
function arrivalAskFold(key: string | undefined, phone: boolean): boolean {
  if (key === undefined) return false
  const known = askFolds.get(key)
  if (known !== undefined) return known
  rememberAskFold(key, phone)
  return phone
}

/**
 * Fold state for the pinned question in Session (hearsay-tools/squawk#4584): works on phone and
 * desktop. A question starts folded when it arrives on a phone, so the transcript keeps the screen,
 * and open on desktop. The fold belongs to that question id: a resize, a history reload or a
 * remount never changes it, so a card the user reads or answers does not close under them. Beside
 * the side pane's Question view, `askCardFold` overrides it with `BESIDE_QUESTION_FOLD`. `open`
 * opens the card at once, so a focus that follows finds its answer controls: every path that moves
 * to the pending question ("Go to the question", Jump to latest) calls it first.
 */
export function usePendingAskFold(runId: string, ask: Pick<ThreadAsk, 'id'> | undefined) {
  const key = ask === undefined ? undefined : `${runId}:${ask.id}`
  const phone = !useIsDesktop()
  const [state, setState] = useState(() => ({ key, folded: arrivalAskFold(key, phone) }))
  let current = state
  // A history reload leaves no question for a moment: the same id coming back keeps its fold.
  if (key !== undefined && state.key !== key) {
    current = { key, folded: arrivalAskFold(key, phone) }
    setState(current)
  }
  const setFolded = useCallback((next: boolean) => {
    if (key === undefined) return
    rememberAskFold(key, next)
    flushSync(() => setState({ key, folded: next }))
  }, [key])
  const open = useCallback(() => setFolded(false), [setFolded])
  return { phone, folded: key !== undefined && current.folded, open, setFolded }
}

/** The side pane's Question view: its card's first answer control, in the mode it shows. If the
 *  view's card is folded to read context, open it synchronously first so focus lands on the form. */
function questionViewControl(): HTMLElement | null {
  const card = document.querySelector<HTMLElement>('[data-slot="side-pane"][data-tab="question"] [data-slot="ask-card"]')
  if (!card) return null
  if (card.dataset.folded === 'true') {
    card.querySelector<HTMLElement>('[data-slot="ask-folded-row"]')?.click()
  }
  const reply = card.dataset.askMode === 'reply' ? card.querySelector<HTMLElement>('textarea:not(:disabled)') : null
  return reply ?? firstAnswerControl(card)
}

/** While the side pane shows the Question view, its card is the one answer form: Session's card
 *  is the folded row, and the row moves focus to the view (hearsay-tools/squawk#4711). */
const BESIDE_QUESTION_FOLD: AskCardFold = {
  folded: true,
  onFoldChange: () => questionViewControl()?.focus(),
}

/** The card's fold props, with focus moved to the control that took the tapped one's place. */
function askCardFold(fold: PendingAskFold, dockRef: RefObject<HTMLElement | null>, besideQuestion: boolean): AskCardFold {
  if (besideQuestion) return BESIDE_QUESTION_FOLD
  return {
    folded: fold.folded,
    onFoldChange: (next) => {
      fold.setFolded(next)
      dockRef.current?.querySelector<HTMLElement>(next ? '[data-slot="ask-folded-row"]' : '[data-slot="ask-fold"]')
        ?.focus({ preventScroll: true })
    },
  }
}

function buildThreadCardHost(
  pinnedAsk: ThreadAsk | undefined,
  reply: ReturnType<typeof useAskAnswer>,
  onShowOrigin: () => void,
  cardActions: ReturnType<typeof askCardActions>,
  cardFold: AskCardFold,
): CardViewHost {
  return {
    ask: pinnedAsk,
    replyDelivery: reply,
    onShowOrigin,
    stop: cardActions.onStop ? { onStop: cardActions.onStop, stopping: cardActions.stopping } : undefined,
    finish: cardActions.onFinish ? { onFinish: cardActions.onFinish, finishing: cardActions.finishing } : undefined,
    fold: cardFold,
  }
}

function shouldJoinReplyToCard(
  unifiedReplyActive: boolean,
  run: Pick<ApiRun, 'cards'>,
  pinnedAsk: ThreadAsk | undefined,
): boolean {
  if (!unifiedReplyActive) return false
  const openCount = openCardCountOf(run)
  if (openCount === 0) return true
  if (openCount !== 1 || !pinnedAsk) return false
  const soleCard = (run.cards ?? []).find((card) => isOpenCardPhase(card.phase))
  return soleCard !== undefined && soleCard.blocking && hasCardCoveringHostAsk([soleCard], pinnedAsk)
}

function resolveDecisionZoneView({
  pinnedAskId,
  run,
  askMode,
  replyPending,
  composerPending,
  folded,
}: {
  pinnedAskId: string | undefined
  run: Pick<ApiRun, 'status' | 'waits'>
  askMode: AskMode
  replyPending: boolean
  composerPending: boolean
  folded: boolean
}) {
  const hasPendingAsk = pinnedAskId !== undefined
  const isReviewGate = showsReviewGate(run, hasPendingAsk)
  const unifiedReplyActive = hasPendingAsk && askMode === 'reply' && !folded
  // A folded card hides the reply field too; it stays mounted, so its draft is kept.
  const composerHidden = isReviewGate || (hasPendingAsk && (askMode === 'options' || folded))
  const optionDeliveryPending = hasPendingAsk && replyPending && !composerPending
  const decisionMode = hasPendingAsk ? 'ask' : isReviewGate ? 'review' : 'composer'
  return {
    hasPendingAsk,
    isReviewGate,
    decisionMode,
    unifiedReplyActive,
    composerHidden,
    optionDeliveryPending,
  }
}

/**
 * Region 2 of the task thread (hearsay-tools/squawk#4374): fixed bottom decision zone
 * rendering the single active human action for the current task state — pending ask (with
 * unified free-text mode), running composer with one-line status, or terminal follow-up. At the
 * review gate it hides the composer and shows nothing more: the task layout's review strip
 * (review-strip.tsx) holds the gate's actions on every tab (hearsay-tools/squawk#4375). Keeps one persistent `ThreadComposer` mounted across decision-mode
 * transitions so drafts and pasted attachments survive arriving asks, reply-mode toggles,
 * and review gates, while keeping the composer's Send/Stop toolbar pinned at the bottom.
 */
export function ThreadDecisionZone(props: ThreadDecisionZoneProps) {
  const {
    run, thread, pinnedAsk, besideQuestion, pendingQuestions, scroll, onJump, onShowOrigin,
    sessionOpen, attention, queued, continuable, continueAction,
    stopAction, finishAction, needsAnswer, sendMessage, reply,
    providerBlocked, providerReason, removedRunnerNotice, fold,
  } = props
  const dockRef = useRef<HTMLDivElement>(null)

  const workersLive = useWorkersLive(run)
  const canStop = runActionFlags(run, workersLive).cancel

  // The pinned question's answer draft holds its mode, so the composer below follows the card.
  const askMode = useAnswerDraft(run.id, pinnedAsk?.id).draft.mode
  // The draft stays while its card is pinned, or while the record's wait carries the card: the
  // Question tab's rule, so a draft outlives a return from that tab.
  useDropAnsweredDraft(run.id, pinnedAsk !== undefined || questionWaits(run))
  const [composerPending, setComposerPending] = useState(false)
  const cardFold = askCardFold(fold, dockRef, besideQuestion)
  const cardActions = askCardActions(run, canStop, stopAction, finishAction)
  const leaveQuestion = useLeaveQuestionTab(run.id)
  const cardHost = buildThreadCardHost(pinnedAsk, reply, onShowOrigin, cardActions, cardFold)

  const {
    hasPendingAsk,
    isReviewGate,
    decisionMode,
    unifiedReplyActive,
    composerHidden,
    optionDeliveryPending,
  } = resolveDecisionZoneView({
    pinnedAskId: pinnedAsk?.id,
    run,
    askMode,
    replyPending: reply.isPending,
    composerPending,
    folded: cardFold?.folded === true,
  })

  const hasOpenCards = hasOpenCard(run)
  const joinReplyToCard = shouldJoinReplyToCard(unifiedReplyActive, run, pinnedAsk)

  return (
    <div
      ref={dockRef}
      data-slot="thread-dock"
      data-pending-ask={needsAnswer || undefined}
      data-decision-mode={decisionMode}
      data-review-gate={isReviewGate || undefined}
      className={cn(
        'relative z-10 shrink-0 bg-background py-1.5 md:pt-2.5 md:pb-4',
        // The review strip below the tab holds the gate: the empty zone takes no room unless cards show.
        isReviewGate && !hasOpenCards && 'py-0 md:pt-0 md:pb-0',
      )}
    >
      {scroll.pillVisible ? (
        <div data-slot="thread-jump" className="pointer-events-none z-30 flex justify-center max-md:justify-end">
          <JumpToLatestPill
            pendingQuestions={pendingQuestions}
            onJump={() => {
              if (pendingQuestions > 0) fold.open()
              onJump()
            }}
          />
        </div>
      ) : null}

      <div
        data-slot="thread-footer-content"
        className={cn(
          'mx-auto flex w-full min-w-0 max-w-[var(--measure)] flex-col px-[14px] md:px-16',
          joinReplyToCard ? 'gap-0' : 'gap-1.5 md:gap-2',
        )}
      >
        {!isReviewGate ? (
          <>
            <AutoResumeHint run={run} />
            <div data-slot="dock-status" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
              <DecisionStatusLine
                run={run}
                sessionOpen={sessionOpen}
                attention={attention}
                queued={queued}
                continuable={continuable}
                startsNewConversation={continueAction.startsNewConversation}
                removedRunnerNotice={removedRunnerNotice}
              />
              {SETTLED.includes(run.status) ? <DockReferences run={run} /> : null}
            </div>
          </>
        ) : null}

        <SupervisorCardStack run={run} surface="thread" host={cardHost} />

        {besideQuestion && pinnedAsk !== undefined ? (
          // The side pane's Question view shares Session's reply delivery: one in-flight guard.
          <QuestionPanePortal>
            <QuestionView key={pinnedAsk.id} run={run} ask={pinnedAsk} delivery={reply} onShowOrigin={onShowOrigin} onAnswered={leaveQuestion} {...cardActions} />
          </QuestionPanePortal>
        ) : null}

        <div
          data-slot="thread-composer-slot"
          hidden={composerHidden}
          className={cn(
            'min-w-0 w-full',
            composerHidden && 'hidden',
            unifiedReplyActive && (
              joinReplyToCard
                ? 'rounded-b-xl border border-t-0 border-accent-strong/30 bg-accent-strong/[0.04] p-2.5 [html:not(.light)_&]:bg-card'
                : 'rounded-xl border border-accent-strong/30 bg-accent-strong/[0.04] p-2.5 [html:not(.light)_&]:bg-card'
            ),
          )}
        >
          <ThreadComposer
            run={run}
            thread={thread}
            canStop={canStop}
            hasPendingAsk={hasPendingAsk}
            composerHidden={composerHidden}
            optionDeliveryPending={optionDeliveryPending}
            onComposerPendingChange={setComposerPending}
            stopAction={stopAction}
            finishAction={finishAction}
            attention={attention}
            needsAnswer={needsAnswer}
            continuable={continuable}
            continueAction={continueAction}
            queued={queued}
            sendMessage={sendMessage}
            reply={reply}
            providerBlocked={providerBlocked}
            providerReason={providerReason}
            sessionOpen={sessionOpen}
          />
        </div>
      </div>
    </div>
  )
}

/** The pinned card's Stop and Finish, the same wherever the question's card shows. */
export function askCardActions(
  run: ApiRun,
  canStop: boolean,
  stopAction: ReturnType<typeof useStopAction>,
  finishAction: ReturnType<typeof useFinishRun>,
) {
  return {
    onStop: canStop ? stopAction.stop : undefined,
    stopping: stopAction.stopping,
    onFinish: offersComposerFinish(run) ? () => finishAction.mutateAsync() : undefined,
    finishing: finishAction.isPending,
  }
}

/** A settled run has no live status to show beside its references. */
const SETTLED: readonly ApiRun['status'][] = ['done', 'cancelled', 'failed']

/** The issues and pull requests of a settled task, above the composer, on phone and desktop:
 *  the same chips, order and statuses the task lists show. */
function DockReferences({ run }: { run: ApiRun }) {
  const { referenceProjectId, repoBase, references, requests } = useRunReferenceRequests(run)
  // A forge whose PR URL ends in no number has no numbered reference; it keeps a plain PR chip.
  const prUrl = taskPrUrl(run)
  const urlOnlyPr = prUrl !== undefined && isHttpUrl(prUrl) && !references.some((reference) => reference.url === prUrl) ? prUrl : undefined
  if (references.length === 0 && urlOnlyPr === undefined) return null
  return (
    <ReferenceStatusProvider projectId={referenceProjectId} repoBase={repoBase} requests={requests}>
      {/* Touch: each chip keeps its 22px look and gets a 44px tall tap area. */}
      <div
        data-slot="dock-references"
        className="ms-auto flex min-w-0 flex-1 items-center justify-end gap-1 px-1 no-hover:[&_a]:relative no-hover:[&_a]:after:absolute no-hover:[&_a]:after:inset-x-0 no-hover:[&_a]:after:-inset-y-[11px] no-hover:[&_a]:after:content-['']"
      >
        {urlOnlyPr !== undefined ? <ReferenceChip reference={{ kind: 'PR', url: urlOnlyPr }} taskTitle={runTitle(run)} /> : null}
        <ReferenceList
          references={references}
          maxVisible={3}
          taskTitle={runTitle(run)}
          projectId={referenceProjectId}
          runId={run.id}
          repoBase={repoBase}
        />
      </div>
    </ReferenceStatusProvider>
  )
}

function DecisionStatusLine({
  run,
  sessionOpen,
  attention,
  queued,
  continuable,
  startsNewConversation,
  removedRunnerNotice,
}: {
  run: ApiRun
  sessionOpen: boolean
  attention: ReturnType<typeof deriveAttention>
  queued: boolean
  continuable: boolean
  startsNewConversation: boolean
  removedRunnerNotice: string | undefined
}) {
  if (run.status === 'waiting' && sessionOpen) {
    return (
      <div
        data-slot="paused-hint"
        className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
      >
        <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} />
        {
          // oxlint-disable-next-line cez/attention-bucket-compare-outside-owner -- the composer explains permission approval separately
          attention.bucket === 'permission' ? 'Choose an approval option above to continue'
          // oxlint-disable-next-line cez/attention-bucket-compare-outside-owner -- the composer distinguishes a waiting reply
          : attention.bucket === 'waiting' ? 'The agent is paused, waiting for your reply'
            : `${runStatusPresentation(run, attention).label} — you can send a message to resume`}
      </div>
    )
  }

  if (run.status === 'running') {
    const line = runStatusLine(run, {})
    const steps = railSteps(run)
    const activeStep = steps.length > 0 ? steps[activeStepIndex(run.currentStepId, steps)] : undefined
    return (
      <div
        data-slot="running-hint"
        className="flex min-w-0 items-center gap-2 px-1 text-xs text-muted-foreground"
      >
        <StatusDot tone={line.attention.tone} shape={line.attention.shape} pulse={line.attention.pulse} />
        <span className="truncate">
          {line.label}
          {activeStep ? ` · ${activeStep.name}` : ''}
        </span>
      </div>
    )
  }

  if (queued) {
    return (
      <div
        data-slot="queued-hint"
        className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
      >
        <StatusDot tone="neutral" shape="ring" />
        Messages you add now are folded into the prompt before the run starts.
      </div>
    )
  }

  if (removedRunnerNotice !== undefined) {
    return <p className="px-1 text-xs text-muted-foreground" role="status">{removedRunnerNotice}</p>
  }

  if (continuable && startsNewConversation) {
    return <p className="px-1 text-xs text-muted-foreground" role="status">Starts a new agent conversation.</p>
  }

  return null
}

/** The list follows the live step, or the effective continuation identity. */
function threadSkillContext(run: ApiRun, continuable: boolean, action: ReturnType<typeof useContinueAction>) {
  if (continuable) return { skillRunner: action.skillRunner, skillAccount: action.skillAccount }
  const step = run.steps.find((entry) => entry.id === run.currentStepId)
  const definition = run.workflowDef?.steps.find((entry) => entry.id === run.currentStepId)
  return {
    skillRunner: step?.backend ?? definition?.runner ?? run.runner,
    skillAccount: step?.profileId ?? definition?.agentProfile ?? run.agentProfile,
  }
}

type ThreadComposerProps = Pick<
  ThreadDecisionZoneProps,
  | 'run'
  | 'thread'
  | 'stopAction'
  | 'finishAction'
  | 'attention'
  | 'needsAnswer'
  | 'continuable'
  | 'continueAction'
  | 'queued'
  | 'sendMessage'
  | 'reply'
  | 'providerBlocked'
  | 'providerReason'
  | 'sessionOpen'
> & {
  canStop: boolean
  hasPendingAsk: boolean
  composerHidden: boolean
  optionDeliveryPending: boolean
  onComposerPendingChange: (pending: boolean) => void
}

function resolveComposerDelivery(props: ThreadComposerProps, phone: boolean) {
  const { run, hasPendingAsk, optionDeliveryPending, continuable, continueAction, queued, sendMessage, reply, providerBlocked, providerReason, sessionOpen } = props
  const sendViaAskReply = async (text: string, images: Parameters<typeof reply.send>[1]) => {
    // Share the ask card's idle-close recovery. The composer clears its draft
    // only on success, so convert the hook's returned failure to a rejection.
    const error = await reply.send(text, images)
    if (error !== undefined) throw new Error(error)
  }
  if (hasPendingAsk) {
    return {
      onSubmit: sendViaAskReply,
      pendingLabel: reply.mode === 'resume' ? 'Continuing…' : 'Sending…',
      disabled: providerBlocked || reply.blockedBy !== undefined || optionDeliveryPending,
      disabledReason: providerBlocked
        ? providerReason
        : optionDeliveryPending
          ? 'Sending your answer…'
          : reply.reason,
      placeholder: phone ? 'Reply' : 'Reply — / for skills, @ for files…',
    }
  }
  return {
    onSubmit: continuable
      ? (text: string, images: Parameters<typeof reply.send>[1]) => continueAction.continueWith(text, images ?? [])
      : queued
        ? (text: string, images: Parameters<typeof reply.send>[1]) => sendMessage.mutateAsync({ text, images })
        : sendViaAskReply,
    pendingLabel: continuable ? 'Continuing…' : 'Sending…',
    disabled: providerBlocked || (!sessionOpen && !queued && !continuable),
    disabledReason: providerBlocked ? providerReason : 'Session closed — no session to resume.',
    placeholder: (phone ? phoneComposerPlaceholder : threadComposerPlaceholder)(run, queued, continuable),
  }
}

function ThreadComposer(props: ThreadComposerProps) {
  const {
    run, thread, canStop, hasPendingAsk, composerHidden, onComposerPendingChange, stopAction, finishAction, attention,
    needsAnswer, continuable, continueAction, providerBlocked,
  } = props
  const phone = !useIsDesktop()
  const delivery = resolveComposerDelivery(props, phone)
  const allowEmpty = !hasPendingAsk && continuable && !needsAnswer
  // The task's composer text and attachments outlive Session, so the Question view's reply field
  // shows the text, and Session shows both again when it mounts.
  const draft = useComposerDraft(run.id)

  return (
    <Composer
      {...threadSkillContext(run, continuable, continueAction)}
      value={draft.text}
      onValueChange={draft.setText}
      attachments={draft.attachments}
      onAttachmentsValueChange={draft.setAttachments}
      draftPersisted
      onPendingChange={onComposerPendingChange}
      onStop={canStop ? stopAction.stop : undefined}
      onFinish={
        offersComposerFinish(run)
          ? () => finishAction.mutateAsync().catch(() => undefined)
          : undefined
      }
      finishing={finishAction.isPending}
      stopOnEmpty={!hasPendingAsk && composerStopsOnEmpty(run, attention, needsAnswer)}
      stopping={stopAction.stopping}
      retainDraftUntilSuccess
      compactFeedback
      pendingLabel={delivery.pendingLabel}
      failureHint="Your draft is kept. Check the task status and connection, then retry."
      sessionControls={!hasPendingAsk && continuable ? continueAction.pills : undefined}
      onSubmit={async (text, images) => {
        await delivery.onSubmit(text, images)
        draft.clearSent(text)
        draft.clearSentAttachments(images)
      }}
      disabled={delivery.disabled}
      disabledReason={delivery.disabledReason}
      footerEnd={
        providerBlocked && !continueAction.providerPending ? (
          <Link
            to="/settings/agent-defaults#providers"
            className="text-xs font-medium text-foreground underline underline-offset-4"
          >
            Configure providers
          </Link>
        ) : undefined
      }
      allowEmptySubmit={allowEmpty}
      emptySubmitVariant={run.status === 'review' ? 'outline' : 'primary'}
      emptySubmitLabel={allowEmpty ? 'Continue' : undefined}
      placeholder={delivery.placeholder}
      autocompleteSkills
      phoneRest={phone}
      quickReplies={!composerHidden}
      getMentionCandidates={() => threadFilePaths(thread)}
    />
  )
}

function composerStopsOnEmpty(run: ApiRun, attention: ReturnType<typeof deriveAttention>, needsAnswer: boolean) {
  // oxlint-disable-next-line cez/attention-bucket-compare-outside-owner -- empty submit stops a wait that asks no person
  return run.status === 'queued' || run.status === 'running' || (run.status === 'waiting' && attention.bucket === 'none' && !needsAnswer)
}

/** Phone placeholders fit one line at 320 px (hearsay-tools/squawk#4583); `/` and `@` still work. */
function phoneComposerPlaceholder(run: ApiRun, queued: boolean, continuable: boolean) {
  return queued ? 'Add to the prompt'
    : continuable ? 'Add a prompt…'
    : run.status === 'waiting' ? 'Reply'
    : 'Message the agent'
}

function threadComposerPlaceholder(run: ApiRun, queued: boolean, continuable: boolean) {
  return queued ? 'Add to the prompt — sent when the run starts…'
    : continuable ? 'Continue — add a prompt, or send to just reopen the session…'
    : run.status === 'waiting' ? 'Reply — / for skills, @ for files…'
    : 'Message the agent — / for skills, @ for files…'
}
