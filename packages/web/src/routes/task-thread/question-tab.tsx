import { useCallback } from 'react'
import { useParams } from 'react-router'

import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import {
  matchesQuestionCardAsk,
  threadAskFromQuestionCard,
  useQuestionCardOptionsDelivery,
} from '@/components/card-views'
import { ReadingPage } from '@/components/page-shell'
import { activeDockTabId } from '@/lib/card-dock-state'
import { useKeyboardInsetVar } from '@/lib/keyboard-inset'
import { useNavigate } from '@/lib/project-router'

import { useTaskThreads } from './activity-tab'
import { useAskAnswer } from './ask-answer'
import { useDropAnsweredDraft } from './answer-draft'
import { askCardActions } from './decision-zone'
import { useLeaveQuestionTab } from './question-pane'
import { QuestionView } from './question-view'
import { useWorkersLive } from './run-relationships'
import { runActionFlags } from './run-actions'
import { pinnedThreadAsk } from './session-transcript'
import type { RevealAskTarget } from './use-reveal-ask-origin'
import { useRequestSessionReveal } from './session-header'
import { useStopAction } from './stop-action'
import type { ThreadAsk, ThreadState } from './thread-state'
import { useFinishRun } from './use-finish-run'

function resolveQuestionPageTarget(
  run: ApiRun,
  currentThread: ThreadState,
  fallbackAsk: ThreadAsk | undefined,
): { ask: ThreadAsk; draftKey: string; card?: SupervisorCard | undefined; remainingCount: number; openDraftKeys: ReadonlySet<string> } | undefined {
  const openCards = (run.cards ?? [])
    .filter((card) => isOpenCardPhase(card.phase))
    .flatMap((card) => {
      const fromCard = threadAskFromQuestionCard(card, run)
      return fromCard ? [{ card, fromCard }] : []
    })
  const openDraftKeys = new Set<string>()
  for (const entry of openCards) {
    openDraftKeys.add(entry.card.id)
    if (typeof entry.card.payload.askRequestId === 'string') openDraftKeys.add(entry.card.payload.askRequestId)
  }
  if (fallbackAsk) openDraftKeys.add(fallbackAsk.id)
  if (openCards.length > 0) {
    const rememberedId = activeDockTabId(run.id, 'thread')
    const selected = (rememberedId ? openCards.find((entry) => entry.card.id === rememberedId) : undefined) ?? openCards[0]!
    const live = currentThread.turns
      .flatMap((turn) => turn.items)
      .find((entry): entry is ThreadAsk => entry.kind === 'ask' && !entry.resolved && matchesQuestionCardAsk(selected.card, entry))
    return { ask: live ?? selected.fromCard, draftKey: selected.card.id, card: selected.card, remainingCount: openCards.length, openDraftKeys }
  }
  return fallbackAsk ? { ask: fallbackAsk, draftKey: fallbackAsk.id, remainingCount: 1, openDraftKeys } : undefined
}

/**
 * The Question tab on the whole page (hearsay-tools/squawk#4711): the side pane is off, the
 * viewport is below 1280 px, or a phone. Session is not mounted, so the view reads the task's
 * open question cards (preferring the active dock tab) and answers through its own delivery.
 * Beside Session, Session renders the same view into the side pane (`QuestionPanePortal`).
 * The layout sends a route with no pending question to `/tasks/:id`.
 */
export function TaskQuestionRoute() {
  useKeyboardInsetVar()
  const { id } = useParams<{ id: string }>()
  const { run, history, currentThread } = useTaskThreads(id)
  const fallbackAsk = history.isPending ? undefined : pinnedThreadAsk(history, currentThread, run.data)
  const target = run.data ? resolveQuestionPageTarget(run.data, currentThread, fallbackAsk) : undefined
  const openOrPending = target ? target.openDraftKeys : (run.data ? questionWaits(run.data) : true)
  useDropAnsweredDraft(run.data?.id ?? id ?? '', openOrPending)
  return (
    <ReadingPage route="task-question" density="full" fillHeight flushPadding className="overflow-clip">
      {run.data && target ? (
        <QuestionPage
          key={target.draftKey}
          run={run.data}
          ask={target.ask}
          draftKey={target.draftKey}
          card={target.card}
          leaveOnAnswer={target.remainingCount <= 1}
        />
      ) : (
        <p role="status" className="p-6 text-sm text-muted-foreground">{run.isError ? 'Could not load this task.' : 'Loading the question…'}</p>
      )}
    </ReadingPage>
  )
}

function QuestionPage({
  run,
  ask,
  draftKey,
  card,
  leaveOnAnswer,
}: {
  run: ApiRun
  ask: ThreadAsk
  draftKey: string
  card?: SupervisorCard | undefined
  leaveOnAnswer: boolean
}) {
  const stopAction = useStopAction(run)
  const finishAction = useFinishRun(run.id)
  const canStop = runActionFlags(run, useWorkersLive(run)).cancel
  const showOrigin = useShowOriginInSession(run.id, { id: ask.id, askSeq: ask.askSeq })
  const leave = useLeaveQuestionTab(run.id)
  const askDelivery = useAskAnswer(run)
  const cardOptions = useQuestionCardOptionsDelivery(run, card, ask)
  const delivery = card
    ? {
        ...askDelivery,
        isPending: askDelivery.isPending || cardOptions.isPending,
        error: cardOptions.error ?? askDelivery.error,
      }
    : askDelivery
  return (
    <QuestionView
      run={run}
      ask={ask}
      draftKey={draftKey}
      delivery={delivery}
      optionsDelivery={cardOptions.optionsDelivery}
      allowReply={card === undefined || ask.askSeq !== undefined}
      onShowOrigin={showOrigin}
      onAnswered={leaveOnAnswer ? leave : undefined}
      {...askCardActions(run, canStop, stopAction, finishAction)}
    />
  )
}

/** `Show where it was asked`: go to Session at `/tasks/:id`, which reveals this question's place
 *  once it mounts. */
function useShowOriginInSession(runId: string, target: RevealAskTarget): () => void {
  const requestReveal = useRequestSessionReveal(runId)
  const navigate = useNavigate()
  return useCallback(() => {
    requestReveal(target)
    void navigate(`/tasks/${runId}`)
  }, [requestReveal, navigate, runId, target.id, target.askSeq])
}
