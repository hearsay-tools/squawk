import { runAddress } from '@/api/run-address'
import { useParams } from 'react-router'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { ReadingPage } from '@/components/page-shell'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { buildDockModel } from '@/lib/card-dock-state'
import { useKeyboardInsetVar } from '@/lib/keyboard-inset'
import { useNavigate } from '@/lib/project-router'

import { useTaskThreads } from './activity-tab'
import { useAskAnswer } from './ask-answer'
import { useDropAnsweredDraft } from './answer-draft'
import { askCardActions, openQuestionDraftKeys } from './decision-zone'
import { useLeaveNeedsYouTab, useNeedsYouLink } from './needs-you-pane'
import { useWorkersLive } from './run-relationships'
import { runActionFlags } from './run-actions'
import { pinnedThreadAsk } from './session-transcript'
import { useRequestSessionReveal } from './session-header'
import { useStopAction } from './stop-action'
import type { ThreadAsk } from './thread-state'
import { useFinishRun } from './use-finish-run'

/** On a narrow screen or without a side pane, Session is not mounted. */
export function TaskNeedsYouRoute() {
  useKeyboardInsetVar()
  const { id } = useParams<{ id: string }>()
  const { run, history, currentThread } = useTaskThreads(id)
  const ask = history.isPending ? undefined : pinnedThreadAsk(history, currentThread, run.data)
  return (
    <ReadingPage route="task-needs-you" density="full" fillHeight flushPadding className="overflow-clip">
      {run.data ? (
        <NeedsYouPage key={run.data.id} run={run.data} ask={ask} />
      ) : (
        <p role="status" className="p-6 text-sm text-muted-foreground">{run.isError ? 'Could not load this task.' : 'Loading…'}</p>
      )}
    </ReadingPage>
  )
}

function NeedsYouPage({ run, ask }: { run: ApiRun; ask: ThreadAsk | undefined }) {
  const canStop = runActionFlags(run, useWorkersLive(run)).cancel
  const actions = askCardActions(run, canStop, useStopAction(run, runAddress(run.id)), useFinishRun(run.id))
  const requestReveal = useRequestSessionReveal(run.id)
  const navigate = useNavigate()
  const host = {
    ask,
    needsYou: useNeedsYouLink(true),
    replyDelivery: useAskAnswer(run),
    onAnswered: useLeaveNeedsYouTab(run.id),
    onShowOrigin(target?: ThreadAsk) {
      if (target) requestReveal({ id: target.id, askSeq: target.askSeq })
      void navigate(`/tasks/${run.id}`)
    },
    stop: actions.onStop ? { onStop: actions.onStop, stopping: actions.stopping } : undefined,
    finish: actions.onFinish ? { onFinish: actions.onFinish, finishing: actions.finishing } : undefined,
  }
  const { tabs } = buildDockModel(run, host)
  useDropAnsweredDraft(run.id, openQuestionDraftKeys(tabs, ask, questionWaits(run)))
  if (!tabs.length) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading…</p>
  return <SupervisorCardStack run={run} host={host} />
}
