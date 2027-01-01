import { useCallback, useMemo } from 'react'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useHostScope } from '@/api/project-scope-context'
import type { RunHistoryState } from '@/api/run-history'

import { AskCard, AskContext } from './ask-card'
import { viewerParentRunId } from './conversation-presentation'
import { PermissionCard } from './permission-card'
import { PreviewPaneContext } from './preview/preview-state'
import { SessionTranscript, mainTranscriptSections, pendingThreadAsk } from './session-transcript'
import type { ThreadAsk, ThreadPermission, ThreadState } from './thread-state'
import { useThreadScroll } from './thread-scroller'
import { useThreadTaskMetadata } from './thread-task-metadata'

/** The task's transcript as Session reduces it, with each card read only. The pending question
 *  pins at the live edge, as on the task's own page; its place in the transcript keeps the context.
 *  A peek sheet never hosts the task's preview pane, so preview cards offer no action here. */
export function TaskTranscript({ run, history, thread, currentThread, projectId }: {
  projectId?: string | undefined
  run: ApiRun
  history: RunHistoryState
  thread: ThreadState
  currentThread: ThreadState
}) {
  const { pendingAskId, historyLoading } = pendingThreadAsk(history, currentThread, run)
  const askId = historyLoading ? undefined : (pendingAskId ?? null)
  const sections = useMemo(() => mainTranscriptSections(run, thread, currentThread, askId), [run, thread, currentThread, askId])
  const { taskTitles, recipientBackends } = useThreadTaskMetadata(run, projectId)
  const hostId = useHostScope()
  const viewId = projectId ? `peek:${hostId === undefined ? '' : `${hostId}:`}${projectId}` : 'supervised'
  const scroll = useThreadScroll(`${run.id}:${viewId}`, {
    startAtEnd: true,
    surface: 'panel',
    onLoadOlder: history.hasOlder ? history.loadOlder : undefined,
    onPrefetchOlder: history.hasOlder ? history.prefetchOlder : undefined,
    onJumpToLatest: history.jumpToLatest,
  })
  const renderAsk = useCallback((ask: ThreadAsk) => {
    if (ask.placement === 'origin' && !ask.resolved) return ask.context ? <AskContext text={ask.context} ts={ask.ts} /> : null
    return <AskCard ask={ask} run={run} surface={ask.placement === 'pinned' ? 'question' : 'transcript'} readOnly />
  }, [run])
  const renderPermission = useCallback(
    (permission: ThreadPermission) => <PermissionCard permission={permission} runId={run.id} readOnly />,
    [run.id],
  )
  return (
    <PreviewPaneContext.Provider value={null}>
      <SessionTranscript
        runId={run.id}
        parentRunId={viewerParentRunId(run)}
        viewId={viewId}
        projectId={projectId}
        sections={sections}
        mode="panel"
        scrollControls={scroll}
        renderAsk={renderAsk}
        renderPermission={renderPermission}
        taskTitles={taskTitles}
        recipientBackends={recipientBackends}
        empty={<p data-slot="activity-task-empty" className="py-2 text-[13px] text-muted-foreground">No output yet.</p>}
      />
    </PreviewPaneContext.Provider>
  )
}
