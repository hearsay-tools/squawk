import './session-layout.css'
import { deriveAttention } from '@/lib/attention'
import { MessageSquareTextIcon, SearchXIcon } from 'lucide-react'
import { useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useLocation, useParams } from 'react-router'

import { Link } from '@/lib/project-router'

import { useQueueReason } from '@/api/live-resources'
import { QUEUE_REASON_LABELS } from './run-status'
import { ApiError } from '@/api/client'
import {
  runResultVersion,
  useEditQueuedMessage,
  useMarkRunSeen,
  usePatchRun,
  useRemoveQueuedMessage,
  useRuns,
  useSendMessage,
} from '@/api/queries'
import type { RunHistoryState } from '@/api/run-history'
import { removedRunnerMessage } from '@open-mercato/cezar-api-client/contract/runner'
import { asksQuestion } from '@open-mercato/cezar-api-client/contract/waits'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { ReadingPage } from '@/components/page-shell'
import { RunDiff } from '@/components/run-diff'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { useKeyboardInsetVar } from '@/lib/keyboard-inset'
import { useBareKeys } from '@/lib/bare-keys'
import { isUnread } from '@/lib/read-state'

import { WorkingIndicator } from './thread-items'
import { useContinueAction } from './follow-up-engine'
import { hasLiveSession, queuePosition } from './run-actions'
import { useFinishRun } from './use-finish-run'
import { useStopAction } from './stop-action'
import { SessionHeaderPortal, useSessionMarkedUnread, useSessionRevealRequests } from './session-header'
import { DesktopActivityHeaderControl, MobileActivityHeaderControl, useActivityPopoverState } from './run-activity-header'
import { AskCard, AskContext } from './ask-card'
import { PermissionCard } from './permission-card'
import { useAskAnswer } from './ask-answer'
import { useRunRecordReconcile } from './run-reconcile'
import { useActiveProviderAvailability } from './active-provider'
import { ThreadLoading, ThreadLoadingState } from './thread-loading'
import { ThreadStageScope } from './thread-stage'
import { ThreadFactsColumn } from './thread-facts-column'
import { ThreadRightContext, toggleFacts } from './preview/thread-right'
import { threadRenderMode } from './thread-scroll'
import { useThreadScroll, type ThreadScrollControls } from './thread-scroller'
import { AskOriginMarker, pinnedAnswerControl, pinnedAskFocus } from './pending-ask-navigation'
import { useRevealAskOrigin } from './use-reveal-ask-origin'
import { useSessionViewport } from './session-viewport'
import { openDockQuestion } from '@/lib/card-dock-state'
import { useIsDesktop } from '@/lib/use-desktop'
import { ThreadDecisionZone, actionViewControl, useSessionCards } from './decision-zone'
import { useSplitPaneKind } from './preview/preview-split'
import { useTaskThreads } from './activity-tab'
import {
  SessionTranscript,
  buildTranscriptRows,
  findPendingThreadAsk,
  mainTranscriptSections,
  openQuestionCountOf,
  pendingThreadAsk,
  type TranscriptMessageActions,
} from './session-transcript'
import { viewerParentRunId, type RecipientBackendMap, type TaskTitleMap } from './conversation-presentation'
import { useThreadTaskMetadata } from './thread-task-metadata'
import {
  threadFooter,
  type ThreadAsk,
  type ThreadPermission,
  type ThreadState,
} from './thread-state'

/**
 * Session (spec, "Task thread", viewport-locked in hearsay-tools/squawk#4374): an independently
 * scrollable transcript region and a fixed bottom decision zone rendering the single active human action for the current task state. The task
 * layout renders it at `/tasks/:id`, and beside the side tab while the side pane shows
 * (hearsay-tools/squawk#4695). The run header above it is the layout's; Session portals its
 * Activity trigger into the header (`session-header.tsx`).
 */
export function TaskThreadRoute() {
  const { id } = useParams<{ id: string }>()
  const { run, history, thread, currentThread } = useTaskThreads(id)
  const suppressAutoRead = useRef<string | undefined>(undefined)
  // Registered before the loading returns below: the header above the split offers Mark unread
  // as soon as the run loads, and its click must stop this route's auto-read from then on.
  useSessionMarkedUnread(() => {
    suppressAutoRead.current = id
  })
  const { mutate: markRunSeen } = useMarkRunSeen()
  useEffect(() => {
    if (!run.data) return
    if (suppressAutoRead.current === run.data.id) return
    if (isUnread(run.data)) markRunSeen(run.data.id)
  }, [
    markRunSeen,
    run.data?.id,
    run.data?.status,
    run.data?.finishedAt,
    run.data?.seenAt,
    run.data?.archived,
  ])
  useRunRecordReconcile(run.data, history.visibleEvents)

  if (run.isError) {
    const notFound = run.error instanceof ApiError && run.error.status === 404
    return (
      <ReadingPage route="task-thread" density="empty" flushPadding>
        <CenteredState
          icon={notFound ? <SearchXIcon /> : <MessageSquareTextIcon />}
          tone={notFound ? 'neutral' : 'danger'}
          title={notFound ? 'Task not found' : 'Could not load this task'}
          subtitle={
            notFound
              ? 'No run has this id. It may have been deleted, or the link is from another machine.'
              : run.error.message
          }
          actions={
            <Button asChild variant="outline">
              <Link to="/">Back to tasks</Link>
            </Button>
          }
        />
      </ReadingPage>
    )
  }

  return (
    <ThreadStageScope run={run.data}>
      {run.isPending ? <ThreadLoading /> : <ThreadView run={run.data} thread={thread} currentThread={currentThread} history={history} />}
    </ThreadStageScope>
  )
}

interface ThreadViewProps {
  run: ApiRun
  thread: ThreadState
  currentThread?: ThreadState
  history?: RunHistoryState | undefined
}

/** Only the conversation waits for history. Its sibling and the header portal keep their mounts,
 *  including the reader's open rows and an open popover, when that history arrives. */
export function ThreadView({ run, thread, currentThread = thread, history }: ThreadViewProps) {
  const pending = history?.isPending ?? false
  const viewportRef = useSessionViewport(pending)
  const { facts, control: mode } = useContext(ThreadRightContext)
  const asks = pendingThreadAsk(history, currentThread, run)
  const sectionsAskId = asks.historyLoading ? undefined : (asks.pendingAskId ?? null)
  const pinnedAsk = useMemo(() => findPendingThreadAsk(currentThread, sectionsAskId), [currentThread, sectionsAskId])
  const navigationRef = useRef<ReturnType<typeof useRevealAskOrigin>['reveal']>(() => {})
  const cards = useSessionCards(run, pinnedAsk, target => navigationRef.current(target))
  const interactive = mode !== 'inert'
  const { open, setOpen } = useActivityPopoverState(run.id, mode === 'popover')
  useBareKeys({ 'toggle-task-facts': mode === 'toggle' ? () => toggleFacts(facts) : undefined })
  const content = { run, thread, currentThread }
  const activity = { ...content, currentComplete: !pending && (history?.currentComplete ?? true) }
  const control = { ...activity, interactive, open, onOpenChange: setOpen }
  return (
    <ReadingPage
      route="task-thread"
      density={pending ? 'sparse' : thread.turns.length === 0 ? 'empty' : 'full'}
      fillHeight
      flushPadding
      rootRef={viewportRef}
      rootProps={{ 'data-run-id': run.id }}
      className="overflow-clip"
    >
      <SessionHeaderPortal
        desktop={<DesktopActivityHeaderControl {...control} />}
        mobile={<MobileActivityHeaderControl {...control} />}
      />
      <div data-slot="thread-workspace" data-decision={cards.column.panel ? 'open' : undefined}>
        <div data-slot="thread-main">
          {pending ? <><ThreadLoadingState />{cards.dock}</> : (
            <Conversation {...content} {...{ asks, sectionsAskId, history, viewportRef, navigationRef, cards }} />
          )}
        </div>
        {facts ? <ThreadFactsColumn key={run.id} {...activity} decision={cards.column} /> : null}
        {cards.form}
      </div>
    </ReadingPage>
  )
}

function Conversation({ run, thread, currentThread, history, viewportRef, asks, sectionsAskId, cards, navigationRef }: ThreadViewProps & {
  currentThread: ThreadState
  viewportRef: ReturnType<typeof useSessionViewport>
  asks: ReturnType<typeof pendingThreadAsk>
  sectionsAskId: string | null | undefined
  cards: ReturnType<typeof useSessionCards>
  navigationRef: React.RefObject<ReturnType<typeof useRevealAskOrigin>['reveal']>
}) {
  const { pendingAsk, transcriptAsk, pendingAskId, historyLoading } = asks
  const { pinnedAsk } = cards
  const attention = deriveAttention(run)
  const footer = threadFooter(run.status, run.error, thread)
  const sessionOpen = hasLiveSession(run)
  const queued = run.status === 'queued'
  const continueAction = useContinueAction(run)
  const stopAction = useStopAction(run)
  const finishAction = useFinishRun(run.id)
  const needsAnswer = transcriptAsk || asksQuestion(run)
  const { hasContinuation, continuable } = threadContinuation(sessionOpen, queued, continueAction)

  const paneKind = useSplitPaneKind()
  const sendMessage = useSendMessage(run.id)
  const reply = useAskAnswer(run)
  const activeProvider = useActiveProviderAvailability(run)
  const { providerBlocked, providerReason } = threadProviderState(sessionOpen, activeProvider, hasContinuation, continueAction)
  const messageActions = useQueuedMessageActions(run, queued)

  const pendingQuestions = openQuestionCountOf(run, pinnedAsk, currentThread)
  const phone = !useIsDesktop()
  const includeTask = !history?.hasOlder
  const sections = useMemo(
    () => mainTranscriptSections(run, thread, currentThread, sectionsAskId, { pinPendingAskInTranscript: false, includeTask }),
    [run, thread, currentThread, sectionsAskId, includeTask],
  )
  const rows = useMemo(() => buildTranscriptRows(sections, run.id), [sections, run.id])

  const { taskTitles, recipientBackends } = useThreadTaskMetadata(run)
  const renderPermission = useCallback((permission: ThreadPermission) => <PermissionCard permission={permission} runId={run.id} sessionOpen={sessionOpen} />, [run.id, sessionOpen])
  const removedRunnerNotice = continuable && run.removedRunner !== undefined ? removedRunnerMessage(run.removedRunner) : undefined

  const { search } = useLocation()
  const mode = threadRenderMode(search, rows.length)
  const scroll = useThreadScroll(`${run.id}:main`, {
    onLoadOlder: history?.hasOlder ? history.loadOlder : undefined,
    onPrefetchOlder: history?.prefetchOlder,
    onJumpToLatest: history?.jumpToLatest,
    rowKeys: rows.map(({ key }) => key),
    rowIdentities: rows.map(({ identity }) => identity),
  })
  const revealOrigin = useRevealAskOrigin({
    pendingAskId,
    askSeq: history ? pendingAsk?.seq : undefined,
    rows,
    history,
    jumpToRow: scroll.jumpToRow,
  })
  const settledAskIdRef = useRef(pendingAskId)
  if (!historyLoading) settledAskIdRef.current = pendingAskId
  navigationRef.current = revealOrigin.reveal
  // Needs you on the whole page asked for the question's place before Session mounted.
  useSessionRevealRequests(run.id, (target) => navigationRef.current(target))

  const focusPinnedQuestion = useCallback((targetAsk?: ThreadAsk) => {
    openDockQuestion(run.id, run, pinnedAsk ? { ask: pinnedAsk } : undefined, targetAsk)
    if (paneKind === 'needs-you') {
      actionViewControl()?.focus({ preventScroll: true })
      return
    }
    const root = viewportRef.current ?? document.body
    const target = pinnedAnswerControl(root)
    target?.focus({ preventScroll: true })
  }, [run, pinnedAsk, paneKind, viewportRef])

  const renderAsk = useCallback((ask: ThreadAsk) => {
    if (ask.placement === 'origin') {
      return (
        <div className="flex flex-col gap-3">
          {ask.context ? <AskContext text={ask.context} ts={ask.ts} /> : null}
          {!ask.resolved ? <AskOriginMarker onGoToQuestion={() => focusPinnedQuestion(ask)} /> : null}
        </div>
      )
    }
    return <AskCard ask={ask} run={run} compact={phone} onShowOrigin={() => navigationRef.current({ id: ask.id, askSeq: ask.askSeq })} />
  }, [run, focusPinnedQuestion, phone])

  useKeyboardInsetVar(scroll.restickIfStuck)
  return (
    <>
      <div
        data-slot="thread-transcript"
        role="region"
        aria-label="Session transcript"
        tabIndex={0}
      >
        <ThreadTranscript
          run={run}
          thread={thread}
          history={history}
          footer={footer}
          sections={sections}
          renderAsk={renderAsk}
          renderPermission={renderPermission}
          messageActions={messageActions}
          scroll={scroll}
          mode={mode}
          taskTitles={taskTitles}
          recipientBackends={recipientBackends}
        />
      </div>

      <ThreadDecisionZone
        run={run}
        thread={thread}
        cards={cards}
        pendingQuestions={pendingQuestions}
        scroll={scroll}
        onJump={() => {
          const askId = pendingQuestions > 0 ? pinnedAsk?.id : undefined
          scroll.jumpToLatest(askId === undefined ? undefined : pinnedAskFocus(askId, () => settledAskIdRef.current === askId))
        }}
        sessionOpen={sessionOpen}
        attention={attention}
        queued={queued}
        continuable={continuable}
        continueAction={continueAction}
        stopAction={stopAction}
        finishAction={finishAction}
        needsAnswer={needsAnswer}
        sendMessage={sendMessage}
        reply={reply}
        providerBlocked={providerBlocked}
        providerReason={providerReason}
        removedRunnerNotice={removedRunnerNotice}
      />
    </>
  )
}

function useQueuedMessageActions(
  run: ApiRun,
  queued: boolean,
): Readonly<Record<string, TranscriptMessageActions>> | undefined {
  const { mutateAsync: patchRunAsync } = usePatchRun(run.id)
  const { mutateAsync: editQueuedAsync } = useEditQueuedMessage(run.id)
  const { mutateAsync: removeQueuedAsync } = useRemoveQueuedMessage(run.id)
  return useMemo(() => {
    if (!queued) return undefined
    const actions: Record<string, TranscriptMessageActions> = {
      task: {
        onEdit: async (text: string) => { await patchRunAsync({ task: text }) },
        editLabel: 'Edit the prompt',
      },
    }
    for (const message of run.queuedMessages ?? []) {
      actions[`queued:${message.id}`] = {
        onEdit: (text) => editQueuedAsync({ msgId: message.id, message: { text } }).then(() => undefined),
        onRemove: () => removeQueuedAsync(message.id).then(() => undefined),
      }
    }
    return actions
  }, [queued, run.queuedMessages, patchRunAsync, editQueuedAsync, removeQueuedAsync])
}

/** Compact current-state context is authoritative while history pages may contain old asks. */
function threadContinuation(
  sessionOpen: boolean,
  queued: boolean,
  continueAction: ReturnType<typeof useContinueAction>,
) {
  const hasContinuation = !sessionOpen && !queued && continueAction.available
  const continuable = hasContinuation && continueAction.canContinue
  return { hasContinuation, continuable }
}

function threadProviderState(
  sessionOpen: boolean,
  activeProvider: ReturnType<typeof useActiveProviderAvailability>,
  hasContinuation: boolean,
  continueAction: ReturnType<typeof useContinueAction>,
) {
  const activeProviderBlocked = sessionOpen && !activeProvider.usable
  const continuationProviderBlocked = hasContinuation && !continueAction.canContinue
  const providerBlocked = activeProviderBlocked || continuationProviderBlocked
  const providerReason = activeProviderBlocked ? activeProvider.reason : continueAction.reason
  return { providerBlocked, providerReason }
}

type ThreadTranscriptProps = {
  sections: ReturnType<typeof mainTranscriptSections>
  renderAsk: (ask: ThreadAsk) => ReactNode
  renderPermission: (permission: ThreadPermission) => ReactNode
  messageActions: Readonly<Record<string, TranscriptMessageActions>> | undefined
  taskTitles: TaskTitleMap
  recipientBackends: RecipientBackendMap
  run: ApiRun
  thread: ThreadState
  history?: RunHistoryState | undefined
  footer: ReturnType<typeof threadFooter>
  scroll: ThreadScrollControls
  mode: ReturnType<typeof threadRenderMode>
}

function ThreadTranscript({
  run, thread, history, footer, sections, renderAsk, renderPermission,
  messageActions, scroll, mode, taskTitles, recipientBackends,
}: ThreadTranscriptProps) {
  // The side pane's Changes view already shows the diff beside the transcript.
  const changesBeside = useSplitPaneKind() === 'changes'
  return (
    <div data-slot="session-conversation" className="mx-auto flex w-full max-w-[var(--measure)] flex-1 flex-col gap-2.5 px-[18px] py-3 [padding-block-end:12px] md:gap-3.5 md:px-16 md:py-5 md:[padding-block-end:24px]">
      {history ? (
        <HistoryBoundary
          hasOlder={history.hasOlder}
          loading={history.isFetchingOlder}
          error={history.olderError}
          fallback={history.fallback}
          retainedPages={history.retainedPages}
          onLoad={scroll.loadOlder}
        />
      ) : null}
      <SessionTranscript
        runId={run.id}
        parentRunId={viewerParentRunId(run)}
        viewId="main"
        sections={sections}
        mode="document"
        renderAsk={renderAsk}
        renderPermission={renderPermission}
        messageActions={messageActions}
        scrollControls={scroll}
        renderMode={mode}
        taskTitles={taskTitles}
        recipientBackends={recipientBackends}
      />

      {thread.turns.length === 0 ? (
        run.status === 'queued' ? (
          <QueuedPlaceholder run={run} />
        ) : (
          <p data-slot="thread-empty" className="py-6 text-center text-xs text-soft-foreground">
            No session events yet.
          </p>
        )
      ) : null}

      {run.status === 'running' ? <WorkingIndicator /> : null}

      {footer ? (
        <div data-slot="thread-footer" className="mt-auto text-xs text-semantic-red">
          {footer.label}
        </div>
      ) : null}

      {/* Review gate diff stays inside the scrollable transcript, unless the side pane shows
          Changes beside it; the review strip the task layout pins below every tab holds the
          gate's actions (hearsay-tools/squawk#4375). */}
      {run.status === 'review' && !changesBeside ? (
        <RunDiff runId={run.id} resultVersion={runResultVersion(run)} />
      ) : null}
    </div>
  )
}

function HistoryBoundary({
  hasOlder,
  loading,
  error,
  fallback,
  retainedPages,
  onLoad,
}: {
  hasOlder: boolean
  loading: boolean
  error?: string | undefined
  fallback: boolean
  retainedPages: number
  onLoad: () => void
}) {
  if (fallback) {
    return (
      <p data-slot="history-fallback" className="text-center text-xs text-soft-foreground" role="status">
        Progressive history is unavailable; showing the complete session.
      </p>
    )
  }
  if (!hasOlder && !error) {
    return (
      <div data-slot="history-start" className="flex items-center gap-3 text-xs text-soft-foreground">
        <span aria-hidden className="h-px flex-1 bg-border" />
        Start of session
        <span aria-hidden className="h-px flex-1 bg-border" />
      </div>
    )
  }
  return (
    <div
      data-slot="history-boundary"
      data-retained-pages={retainedPages}
      aria-busy={loading}
      className="flex min-h-8 items-center justify-center text-xs text-muted-foreground"
    >
      <button
        type="button"
        onClick={onLoad}
        disabled={loading}
        className="rounded-md px-3 py-1.5 font-medium hover:bg-muted disabled:cursor-wait"
      >
        {loading ?
          'Loading 100 earlier items…'
        : error ?
          'Couldn’t load earlier items · Retry'
        : 'Load 100 earlier items'}
      </button>
      <span className="sr-only" aria-live="polite">
        {loading ? 'Loading earlier session history' : error ? error : ''}
      </span>
    </div>
  )
}

function QueuedPlaceholder({ run }: { run: ApiRun }) {
  const runs = useRuns()
  const reason = useQueueReason(run)
  const position = queuePosition(runs.data ?? [], run.id)
  return (
    <div data-slot="queued-state" className="flex flex-col items-center gap-1.5 py-10 text-center">
      <StatusDot tone="neutral" shape="ring" />
      <p className="text-[13px] font-medium">
        {reason ? QUEUE_REASON_LABELS[reason] : 'Waiting to start'}{position !== undefined ? ` — #${position} in queue` : ''}
      </p>
      <p className="text-xs text-soft-foreground">
        {run.workflow} · starts automatically when ready
      </p>
    </div>
  )
}
