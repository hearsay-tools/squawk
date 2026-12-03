import { useCallback, useMemo } from 'react'
import { useLocation, useParams } from 'react-router'

import { useRun } from '@/api/queries'
import { useRunHistory, type RunHistoryState } from '@/api/run-history'
import { ReadingPage } from '@/components/page-shell'
import { useNavigate } from '@/lib/project-router'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { taskRouteTab } from './preview/task-page'
import { RunActivityDock } from './run-activity-dock'
import { useRequestSessionAgent } from './session-header'
import { reduceThread, type ThreadState } from './thread-state'

/** The task's transcript, reduced: what Session and the Activity tab read. Each caller reduces it
 *  for itself, because the Activity tab also shows where Session is not mounted. */
export function useTaskThreads(id: string | undefined): {
  run: ReturnType<typeof useRun>
  history: RunHistoryState
  thread: ThreadState
  currentThread: ThreadState
} {
  const run = useRun(id)
  const history = useRunHistory(id)
  const activeTurn = run.data?.status === 'running'
  const thread = useMemo(() => reduceThread(history.visibleEvents, { activeTurn }), [history.visibleEvents, activeTurn])
  const currentThread = useMemo(() => reduceThread(history.currentEvents, { activeTurn }), [history.currentEvents, activeTurn])
  return { run, history, thread, currentThread }
}

/**
 * The Activity tab (hearsay-tools/squawk#4726): `RunActivityDock` in its `panel` presentation, the
 * content the status pill's popover shows. `page` is the whole page under the task header (switch
 * off, below 1280 px and on a phone); `side` is the side pane's content beside Session. The route
 * is `/tasks/:id/activity/*`: slices 8 and 9 read the sub-path here for an agent's view, so the
 * routes and the layout need no edit then.
 */
export function TaskActivityView({ placement }: { placement: 'page' | 'side' }) {
  const { id } = useParams<{ id: string }>()
  const { run, history, thread, currentThread } = useTaskThreads(id)
  const openAgent = useOpenAgentInSession(id)
  const content = run.data && !history.isPending
    ? <ActivityContent run={run.data} thread={thread} currentThread={currentThread} currentComplete={history.currentComplete} onOpenWorker={openAgent} />
    : <p role="status" className="p-6 text-sm text-muted-foreground">{run.isError ? 'Could not load this task.' : 'Loading activity…'}</p>
  if (placement === 'side') {
    // The side pane scrolls on its own and marks itself the scroll root (ADR 0034).
    return <div data-slot="side-pane" data-tab="activity" data-scroll-root className="h-full overflow-y-auto overscroll-contain">{content}</div>
  }
  return (
    <ReadingPage route="task-activity" density="full" flushPadding>
      <div data-slot="activity-page" className="mx-auto w-full max-w-[760px] px-4 py-4 md:px-9 md:py-6">
        <div className="overflow-clip rounded-xl border border-border">{content}</div>
      </div>
    </ReadingPage>
  )
}

function ActivityContent({ run, thread, currentThread, currentComplete, onOpenWorker }: {
  run: ApiRun
  thread: ThreadState
  currentThread: ThreadState
  currentComplete: boolean
  onOpenWorker: (agentId: string) => void
}) {
  return <RunActivityDock presentation="panel" run={run} thread={thread} currentThread={currentThread} currentComplete={currentComplete} onOpenWorker={onOpenWorker} />
}

/** A subagent row: go to Session at `/tasks/:id` and open the subagent's sheet there, as a row in
 *  the Activity popover does. Slice 8 (hearsay-tools/squawk#4712) opens it inside this tab. */
function useOpenAgentInSession(id: string | undefined): (agentId: string) => void {
  const requestAgent = useRequestSessionAgent(id)
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const onSession = taskRouteTab(pathname) === 'session'
  return useCallback((agentId: string) => {
    requestAgent(agentId)
    if (!onSession && id !== undefined) void navigate(`/tasks/${id}`)
  }, [requestAgent, onSession, id, navigate])
}
