import { useMemo, useRef } from 'react'

import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { hasOpenCard } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import {
  matchesQuestionCardAsk,
  threadAskFromQuestionCard,
  useQuestionCardOptionsDelivery,
  type CardViewHost,
} from '@/components/card-views'
import { Composer } from '@/components/composer/composer'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { ReferenceChip } from '@/components/reference-chip'
import { ReferenceList } from '@/components/reference-overflow'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { StatusDot } from '@/components/status-dot'
import type { deriveAttention } from '@/lib/attention'
import { openDockQuestion, useCardDockState, type DockTab } from '@/lib/card-dock-state'
import { useIsDesktop } from '@/lib/use-desktop'
import { runStatusPresentation } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { taskPrUrl } from '@/lib/tasks-table'
import { Link } from '@/lib/project-router'
import { cn, isHttpUrl } from '@/lib/utils'

import { useAskAnswer } from './ask-answer'
import { useDropAnsweredDraft } from './answer-draft'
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
  onShowOrigin: (ask?: ThreadAsk) => void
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
}

/** The side pane's Question view: its card's first answer control, in the mode it shows. If the
 *  view's card is folded to read context, open it synchronously first so focus lands on the form. */
export function questionViewControl(): HTMLElement | null {
  const card = document.querySelector<HTMLElement>('[data-slot="side-pane"][data-tab="question"] [data-slot="ask-card"]')
  if (!card) return null
  if (card.dataset.folded === 'true') {
    card.querySelector<HTMLElement>('[data-slot="ask-folded-row"]')?.click()
  }
  const reply = card.dataset.askMode === 'reply' ? card.querySelector<HTMLElement>('textarea:not(:disabled)') : null
  return reply ?? firstAnswerControl(card)
}

function buildThreadCardHost(
  pinnedAsk: ThreadAsk | undefined,
  cardReply: ReturnType<typeof useAskAnswer>,
  onShowOrigin: (ask?: ThreadAsk) => void,
  besideQuestion: boolean,
): CardViewHost {
  return {
    ask: pinnedAsk,
    replyDelivery: cardReply,
    onShowOrigin,
    besideQuestion,
    onFocusQuestionView: () => questionViewControl()?.focus(),
  }
}

/** Resolve the question shown in the side pane's Question view: follows the active question dock tab. */
function sidePaneQuestionOf(
  tabs: readonly DockTab[],
  activeTab: DockTab | undefined,
  run: ApiRun,
  pinnedAsk: ThreadAsk | undefined,
): { ask: ThreadAsk; draftKey: string; card?: SupervisorCard | undefined } | undefined {
  const chosen = activeTab?.isQuestion ? activeTab : tabs.find((tab) => tab.isQuestion)
  if (chosen?.kind === 'standalone-ask') return { ask: chosen.ask, draftKey: chosen.ask.id }
  if (chosen?.kind === 'card') {
    const ask = (pinnedAsk && matchesQuestionCardAsk(chosen.card, pinnedAsk))
      ? pinnedAsk
      : threadAskFromQuestionCard(chosen.card, run)
    if (ask) return { ask, draftKey: chosen.card.id, card: chosen.card }
  }
  return pinnedAsk ? { ask: pinnedAsk, draftKey: pinnedAsk.id } : undefined
}

function openQuestionDraftKeys(
  tabs: readonly DockTab[],
  pinnedAsk: ThreadAsk | undefined,
  waiting: boolean,
): ReadonlySet<string> | boolean {
  const keys = new Set<string>()
  for (const tab of tabs) {
    if (!tab.isQuestion) continue
    if (tab.kind === 'card') {
      keys.add(tab.card.id)
      if (typeof tab.card.payload.askRequestId === 'string') keys.add(tab.card.payload.askRequestId)
    } else if (tab.kind === 'standalone-ask') {
      keys.add(tab.ask.id)
    }
  }
  if (pinnedAsk) keys.add(pinnedAsk.id)
  if (keys.size > 0) return keys
  return waiting
}

function SidePaneQuestionPortal({
  run,
  question,
  cardReply,
  onShowOrigin,
  onAnswered,
}: {
  run: ApiRun
  question: { ask: ThreadAsk; draftKey: string; card?: SupervisorCard | undefined }
  cardReply: ReturnType<typeof useAskAnswer>
  onShowOrigin: (ask?: ThreadAsk) => void
  onAnswered: (() => void) | undefined
}) {
  const cardOptions = useQuestionCardOptionsDelivery(run, question.card, question.ask)
  const delivery = question.card
    ? {
        ...cardReply,
        isPending: cardReply.isPending || cardOptions.isPending,
        error: cardOptions.error ?? cardReply.error,
      }
    : cardReply
  return (
    <QuestionPanePortal>
      <QuestionView
        key={question.draftKey}
        run={run}
        ask={question.ask}
        draftKey={question.draftKey}
        delivery={delivery}
        optionsDelivery={cardOptions.optionsDelivery}
        allowReply={question.card === undefined || question.ask.askSeq !== undefined}
        onShowOrigin={() => onShowOrigin(question.ask)}
        onAnswered={onAnswered}
      />
    </QuestionPanePortal>
  )
}

/**
 * Region 2 of the task thread (hearsay-tools/squawk#4374, unified with Supervisor Cards in
 * hearsay-tools/squawk#5232): fixed bottom decision zone rendering the card dock and the
 * persistent plain `ThreadComposer` below it. Every card kind (including `question`) owns its
 * own form and drafts inside the dock; the composer below is hidden only at the review gate
 * and sends plain messages with no `askSeq` (spec R4).
 */
export function ThreadDecisionZone(props: ThreadDecisionZoneProps) {
  const {
    run, thread, pinnedAsk, besideQuestion, pendingQuestions, scroll, onJump, onShowOrigin,
    sessionOpen, attention, queued, continuable, continueAction,
    stopAction, finishAction, needsAnswer, sendMessage, reply,
    providerBlocked, providerReason, removedRunnerNotice,
  } = props
  const dockRef = useRef<HTMLDivElement>(null)
  const compact = !useIsDesktop()

  const workersLive = useWorkersLive(run)
  const canStop = runActionFlags(run, workersLive).cancel
  const leaveQuestion = useLeaveQuestionTab(run.id)
  // Card replies (`Write a reply` on a question card) own their own delivery state so errors and
  // in-flight locks never cross-talk with plain messages sent from the thread composer below.
  const cardReply = useAskAnswer(run)
  const cardHost = buildThreadCardHost(pinnedAsk, cardReply, onShowOrigin, besideQuestion)
  const dock = useCardDockState(run, 'thread', compact, cardHost)

  const questionTabs = dock.model.tabs.filter((tab) => tab.isQuestion)
  const hasOpenQuestion = questionTabs.length > 0 || pinnedAsk !== undefined
  const isReviewGate = showsReviewGate(run, hasOpenQuestion)
  const composerHidden = isReviewGate
  const decisionMode = isReviewGate ? 'review' : hasOpenQuestion ? 'ask' : 'composer'

  const draftKeySignature = questionTabs.map((tab) => tab.id).join(',') + `|${pinnedAsk?.id ?? ''}|${questionWaits(run)}`
  const openDraftKeys = useMemo(
    () => openQuestionDraftKeys(questionTabs, pinnedAsk, questionWaits(run)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by stable open tab/ask ids
    [draftKeySignature],
  )
  useDropAnsweredDraft(run.id, openDraftKeys)

  const sidePaneQuestion = besideQuestion ? sidePaneQuestionOf(dock.model.tabs, dock.activeTab, run, pinnedAsk) : undefined
  const hasOpenCards = hasOpenCard(run)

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
              if (pendingQuestions > 0) openDockQuestion(run.id, run, cardHost)
              onJump()
            }}
          />
        </div>
      ) : null}

      <div
        data-slot="thread-footer-content"
        className="mx-auto flex w-full min-w-0 max-w-[var(--measure)] flex-col gap-1.5 px-[14px] md:gap-2 md:px-16"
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

        {sidePaneQuestion !== undefined ? (
          <SidePaneQuestionPortal
            run={run}
            question={sidePaneQuestion}
            cardReply={cardReply}
            onShowOrigin={onShowOrigin}
            onAnswered={questionTabs.length <= 1 ? leaveQuestion : undefined}
          />
        ) : null}

        <div
          data-slot="thread-composer-slot"
          hidden={composerHidden}
          className={cn(
            'min-w-0 w-full shrink-0',
            composerHidden && 'hidden',
          )}
        >
          <ThreadComposer
            run={run}
            thread={thread}
            canStop={canStop}
            hasOpenQuestion={hasOpenQuestion}
            composerHidden={composerHidden}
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
  hasOpenQuestion: boolean
  composerHidden: boolean
}

function resolveComposerDelivery(props: ThreadComposerProps, phone: boolean) {
  const { run, continuable, continueAction, queued, sendMessage, reply, providerBlocked, providerReason, sessionOpen } = props
  const sendPlainMessage = async (text: string, images: Parameters<typeof reply.send>[1]) => {
    // Plain composer message (spec R4): never carries an `askSeq`. The server submits a sole open
    // blocking question card or delivers it as a plain message without closing any card when
    // several cards are open.
    const error = await reply.send(text, images)
    if (error !== undefined) throw new Error(error)
  }
  return {
    onSubmit: continuable
      ? (text: string, images: Parameters<typeof reply.send>[1]) => continueAction.continueWith(text, images ?? [])
      : queued
        ? (text: string, images: Parameters<typeof reply.send>[1]) => sendMessage.mutateAsync({ text, images })
        : sendPlainMessage,
    pendingLabel: continuable ? 'Continuing…' : 'Sending…',
    disabled: providerBlocked || (!sessionOpen && !queued && !continuable),
    disabledReason: providerBlocked ? providerReason : 'Session closed — no session to resume.',
    placeholder: (phone ? phoneComposerPlaceholder : threadComposerPlaceholder)(run, queued, continuable),
  }
}

function ThreadComposer(props: ThreadComposerProps) {
  const {
    run, thread, canStop, hasOpenQuestion, composerHidden, stopAction, finishAction, attention,
    needsAnswer, continuable, continueAction, providerBlocked,
  } = props
  const phone = !useIsDesktop()
  const delivery = resolveComposerDelivery(props, phone)
  const allowEmpty = !hasOpenQuestion && continuable && !needsAnswer
  const draft = useComposerDraft(run.id)

  return (
    <Composer
      {...threadSkillContext(run, continuable, continueAction)}
      value={draft.text}
      onValueChange={draft.setText}
      attachments={draft.attachments}
      onAttachmentsValueChange={draft.setAttachments}
      draftPersisted
      onStop={canStop ? stopAction.stop : undefined}
      onFinish={
        offersComposerFinish(run)
          ? () => finishAction.mutateAsync().catch(() => undefined)
          : undefined
      }
      finishing={finishAction.isPending}
      stopOnEmpty={!hasOpenQuestion && composerStopsOnEmpty(run, attention, needsAnswer)}
      stopping={stopAction.stopping}
      retainDraftUntilSuccess
      compactFeedback
      pendingLabel={delivery.pendingLabel}
      failureHint="Your draft is kept. Check the task status and connection, then retry."
      sessionControls={!hasOpenQuestion && continuable ? continueAction.pills : undefined}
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
