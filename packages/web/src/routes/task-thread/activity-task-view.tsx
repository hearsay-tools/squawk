import { useCallback, useMemo } from 'react'

import type { ApiRun, RunRelationships, WorkerInspection } from '@open-mercato/cezar-api-client'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { ApiError } from '@/api/client'
import type { RunHistoryState } from '@/api/run-history'
import { useRunRelationships } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

import { useTaskThreads } from './activity-tab'
import { ActivityBackRow } from './activity-back-row'
import { AskCard, AskContext } from './ask-card'
import { viewerParentRunId } from './conversation-presentation'
import { PermissionCard } from './permission-card'
import { PreviewPaneContext } from './preview/preview-state'
import { findSupervisedTask, listsWorkers, shownWorkerStatus, useRelatedRunTitle, WorkerGlyph, workerStatusLabel } from './run-relationships'
import { SessionTranscript, mainTranscriptSections, pendingThreadAsk } from './session-transcript'
import type { ThreadAsk, ThreadPermission, ThreadState } from './thread-state'
import { useThreadScroll } from './thread-scroller'
import { useThreadTaskMetadata } from './thread-task-metadata'

/** One supervised task, as the Activity tab reads it from the relationships answer. */
export type ActivityTask =
  | { state: 'found'; supervisorId: string; task: WorkerInspection; relationships: RunRelationships }
  /** The supervisor or its relationships answer has not loaded. */
  | { state: 'loading' }
  /** The route names no task, or the answer does not list it as supervised by this one: the tab
   *  shows its list. */
  | { state: 'missing' }

/**
 * The supervised task a task route names (hearsay-tools/squawk#4713). The list is the server read
 * model `RunRelationships`, read only when `listsWorkers` shows the section; a sub-worker, which
 * another worker supervises, is not this task's. A failed read names no task: the list shows it.
 */
export function useActivityTask(run: ApiRun | undefined, taskId: string | undefined): ActivityTask {
  const lists = run !== undefined && taskId !== undefined && listsWorkers(run)
  const query = useRunRelationships(run?.id ?? '', { enabled: lists })
  if (taskId === undefined) return { state: 'missing' }
  if (run === undefined) return { state: 'loading' }
  if (!lists || query.isError) return { state: 'missing' }
  if (!query.isSuccess) return { state: 'loading' }
  const task = findSupervisedTask(query.data, run.id, taskId)
  return task ? { state: 'found', supervisorId: run.id, task, relationships: query.data } : { state: 'missing' }
}

/**
 * One supervised task inside its supervisor's Activity tab (hearsay-tools/squawk#4713, frame G3 of
 * the task-page spec): the back row with `Open task`, then a read-only transcript of the task's
 * own history and live tail. It has no composer, no answer controls and no run actions: a pending
 * question or permission request shows read only, and the task's own page acts on it. The
 * transcript owns the view's one vertical scroll (ADR 0034).
 */
export function ActivityTaskView({ supervisorId, task, relationships }: {
  supervisorId: string
  task: WorkerInspection
  relationships: RunRelationships
}) {
  const taskId = task.workerId
  const { run, history, thread, currentThread } = useTaskThreads(taskId)
  const titleOf = useRelatedRunTitle(relationships)
  const deleted = run.error instanceof ApiError && run.error.status === 404
  const status = run.data?.status ?? task.status
  const shown = shownWorkerStatus(status, run.data)
  const name = run.data ? runTitle(run.data) : titleOf(taskId) ?? `Task ${taskId.slice(0, 8)}`
  // `Open task` goes where the task's page shows its question, as the drawer's does (task-page spec, Question).
  const openPath = run.data && questionWaits(run.data) ? `/tasks/${taskId}/question` : `/tasks/${taskId}`
  return (
    <div data-slot="activity-task" data-task-id={taskId} data-supervisor-id={supervisorId} className="flex min-h-0 flex-1 flex-col">
      <ActivityBackRow
        runId={supervisorId}
        icon={<WorkerGlyph status={shown} />}
        name={name}
        state={<span data-status={status}>{`task · ${workerStatusLabel(shown).toLowerCase()}`}</span>}
        action={deleted ? undefined : (
          <Button asChild variant="outline" size="sm" className="shrink-0">
            <Link to={openPath} data-slot="activity-open-task">Open task</Link>
          </Button>
        )}
      />
      {run.data && !history.isPending
        ? <TaskTranscript run={run.data} history={history} thread={thread} currentThread={currentThread} />
        : <p role="status" data-slot="activity-task-state" className="p-6 text-sm text-muted-foreground">
          {deleted ? 'This task\'s history is gone.' : run.isError ? 'Could not load this task.' : 'Loading the task…'}
        </p>}
    </div>
  )
}

/** The task's transcript as Session reduces it, with each card read only. The pending question
 *  pins at the live edge, as on the task's own page; its place in the transcript keeps the context.
 *  The supervisor's page hosts the supervisor's preview pane, never this task's: the transcript
 *  sees no pane, so a preview card offers no action here. */
function TaskTranscript({ run, history, thread, currentThread }: {
  run: ApiRun
  history: RunHistoryState
  thread: ThreadState
  currentThread: ThreadState
}) {
  const { pendingAskId, historyLoading } = pendingThreadAsk(history, currentThread, run)
  const askId = historyLoading ? undefined : (pendingAskId ?? null)
  const includeTask = !history.hasOlder
  const sections = useMemo(
    () => mainTranscriptSections(run, thread, currentThread, askId, { includeTask }),
    [run, thread, currentThread, askId, includeTask],
  )
  const { taskTitles, recipientBackends } = useThreadTaskMetadata(run)
  const scroll = useThreadScroll(`${run.id}:supervised`, {
    surface: 'panel',
    onLoadOlder: history.hasOlder ? history.loadOlder : undefined,
    onJumpToLatest: history.jumpToLatest,
  })
  const renderAsk = useCallback((ask: ThreadAsk) => {
    if (ask.placement === 'origin' && !ask.resolved) return ask.context ? <AskContext text={ask.context} /> : null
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
      viewId="supervised"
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
