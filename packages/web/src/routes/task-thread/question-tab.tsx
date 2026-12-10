import { useCallback } from 'react'
import { useParams } from 'react-router'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { ReadingPage } from '@/components/page-shell'
import { useKeyboardInsetVar } from '@/lib/keyboard-inset'
import { useNavigate } from '@/lib/project-router'

import { useTaskThreads } from './activity-tab'
import { askCardActions } from './decision-zone'
import { useLeaveQuestionTab } from './question-pane'
import { QuestionView } from './question-view'
import { useWorkersLive } from './run-relationships'
import { runActionFlags } from './run-actions'
import { pinnedThreadAsk } from './session-transcript'
import { useRequestSessionReveal } from './session-header'
import { useStopAction } from './stop-action'
import type { ThreadAsk } from './thread-state'
import { useFinishRun } from './use-finish-run'

/**
 * The Question tab on the whole page (hearsay-tools/squawk#4711): the side pane is off, the
 * viewport is below 1280 px, or a phone. Session is not mounted, so the view reads the task's
 * history itself and answers through its own delivery. Beside Session, Session renders the same
 * view into the side pane (`QuestionPanePortal`). The layout sends a route with no pending question
 * to `/tasks/:id`.
 */
export function TaskQuestionRoute() {
  useKeyboardInsetVar()
  const { id } = useParams<{ id: string }>()
  const { run, history, currentThread } = useTaskThreads(id)
  const ask = history.isPending ? undefined : pinnedThreadAsk(history, currentThread, run.data)
  return (
    <ReadingPage route="task-question" density="full" fillHeight flushPadding className="overflow-clip">
      {run.data && ask ? (
        <QuestionPage key={ask.id} run={run.data} ask={ask} />
      ) : (
        <p role="status" className="p-6 text-sm text-muted-foreground">{run.isError ? 'Could not load this task.' : 'Loading the question…'}</p>
      )}
    </ReadingPage>
  )
}

function QuestionPage({ run, ask }: { run: ApiRun; ask: ThreadAsk }) {
  const stopAction = useStopAction(run)
  const finishAction = useFinishRun(run.id)
  const canStop = runActionFlags(run, useWorkersLive(run)).cancel
  const showOrigin = useShowOriginInSession(run.id)
  const leave = useLeaveQuestionTab(run.id)
  return (
    <QuestionView
      run={run}
      ask={ask}
      onShowOrigin={showOrigin}
      onAnswered={leave}
      {...askCardActions(run, canStop, stopAction, finishAction)}
    />
  )
}

/** `Show where it was asked`: go to Session at `/tasks/:id`, which reveals the question's place
 *  once it mounts. */
function useShowOriginInSession(runId: string): () => void {
  const requestReveal = useRequestSessionReveal(runId)
  const navigate = useNavigate()
  return useCallback(() => {
    requestReveal()
    void navigate(`/tasks/${runId}`)
  }, [requestReveal, navigate, runId])
}
