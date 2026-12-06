import { useEffect, useMemo, type ReactNode } from 'react'
import { useLocation, useParams } from 'react-router'

import type { ApiRun } from '@open-mercato/cezar-api-client'

import { useRun } from '@/api/queries'
import { MAX_HISTORY_PAGES, type RunHistoryState } from '@/api/run-history'
import { ReadingPage } from '@/components/page-shell'

import { ActivityAgent, findActivityAgent } from './activity-agent-view'
import { activityView, type ActivityView } from './activity-route'
import { ActivityTaskView, useActivityTask } from './activity-task-view'
import { ActivityBoard } from './activity-board'
import { reduceThreadOnce } from './shared-thread'
import { useTaskHistory } from './task-history'
import type { ThreadState } from './thread-state'

/** The task's transcript, reduced: what Session, the Activity tab and the Question view read. The
 *  task layout holds the task's one history (`TaskHistoryProvider`), and `reduceThreadOnce` reduces
 *  each of its events arrays once, so Session and the Activity side tab share one reduction per
 *  history change (hearsay-tools/squawk#4794). Each view still calls this hook, because Activity
 *  and Question also show on the whole page, where Session is not mounted. */
export function useTaskThreads(id: string | undefined): {
  run: ReturnType<typeof useRun>
  history: RunHistoryState
  thread: ThreadState
  currentThread: ThreadState
} {
  const run = useRun(id)
  const history = useTaskHistory(id)
  const activeTurn = run.data?.status === 'running'
  const thread = useMemo(() => reduceThreadOnce(history.visibleEvents, activeTurn), [history.visibleEvents, activeTurn])
  const currentThread = useMemo(() => reduceThreadOnce(history.currentEvents, activeTurn), [history.currentEvents, activeTurn])
  return { run, history, thread, currentThread }
}

/**
 * The Overview tab (hearsay-tools/squawk#4726): `ActivityBoard`, the status card over the run's
 * work and the session's facts. The status pill's popover keeps the compact accordion. `page` is the whole page under the task header (switch
 * off, below 1280 px and on a phone); `side` is the side pane's content beside Session. The route
 * is `/tasks/:id/overview/*`; the sub-path picks the view (`activityView`). At
 * `/tasks/:id/overview/agent/:agentId` the list gives way to that subagent under a back row
 * (hearsay-tools/squawk#4712). A route that names no agent of the task shows the list, once the
 * history that can hold the agent has loaded (`canLoadOlderPage`); the URL does not change. At
 * `/tasks/:id/overview/task/:taskId` it gives way to a supervised task's read-only transcript
 * (hearsay-tools/squawk#4713); an id that `RunRelationships` does not list as supervised by this
 * task shows the list, once the relationships have loaded.
 */
export function TaskActivityView({ placement }: { placement: 'page' | 'side' }) {
  const { id } = useParams<{ id: string }>()
  const view = activityView(useLocation().pathname)
  const { run, history, thread, currentThread } = useTaskThreads(id)
  const loaded = history.isPending ? undefined : run.data
  const agent = useActivityAgent(loaded, view, history, thread, currentThread)
  const task = useActivityTask(loaded, view.kind === 'task' ? view.taskId : undefined)
  if (loaded && agent?.state === 'found') {
    return <AgentPlacement placement={placement}><ActivityAgent key={agent.agent.id} run={loaded} agent={agent.agent} thread={thread} currentThread={currentThread} /></AgentPlacement>
  }
  if (task.state === 'found') {
    return <AgentPlacement placement={placement}><ActivityTaskView key={task.task.workerId} supervisorId={task.supervisorId} task={task.task} relationships={task.relationships} /></AgentPlacement>
  }
  const content = loaded && agent?.state !== 'loading' && task.state !== 'loading'
    ? <ActivityBoard run={loaded} thread={thread} currentThread={currentThread} currentComplete={history.currentComplete} />
    : <p role="status" className="p-6 text-sm text-muted-foreground">{run.isError ? 'Could not load this task.' : LOADING[view.kind]}</p>
  return <ListPlacement placement={placement} agentRoute={view.kind !== 'list'}>{content}</ListPlacement>
}

/** The subagent an agent route names; it loads older pages, one at a time, while one may hold it. */
function useActivityAgent(loaded: ApiRun | undefined, view: ActivityView, history: RunHistoryState, thread: ThreadState, currentThread: ThreadState) {
  const canLoadOlder = canLoadOlderPage(history)
  const agent = loaded && view.kind === 'agent'
    ? findActivityAgent(loaded, view.agentId, thread, currentThread, { currentComplete: history.currentComplete, canLoadOlder })
    : undefined
  const loadOlder = agent?.state === 'loading' && history.currentComplete && canLoadOlder && !history.isFetchingOlder
  // One older page at a time: each loaded page changes `retainedPages` and asks again.
  useEffect(() => {
    if (loadOlder) void history.loadOlder()
  }, [loadOlder, history.loadOlder, history.retainedPages])
  return agent
}

const LOADING: Record<ActivityView['kind'], string> = { list: 'Loading overview…', agent: 'Loading the agent…', task: 'Loading the task…' }

/** An older page may hold the agent a route names. The history keeps `MAX_HISTORY_PAGES` pages and
 *  drops the newest one for each older page past that, which would move Session beside the tab
 *  away from the latest output: the lookup loads older pages only while the window can grow. */
function canLoadOlderPage(history: RunHistoryState): boolean {
  return history.hasOlder && history.olderError === undefined && history.retainedPages < MAX_HISTORY_PAGES
}

/** An agent or a supervised task: its transcript owns the view's one vertical scroll (ADR 0034),
 *  under the back row.
 *  On the whole page the layout holds the page to the viewport (`boundedPage`). */
function AgentPlacement({ placement, children }: { placement: 'page' | 'side'; children: ReactNode }) {
  if (placement === 'side') return <div data-slot="side-pane" data-tab="overview" className="flex h-full min-h-0 flex-col">{children}</div>
  return (
    <ReadingPage route="task-overview" density="full" fillHeight flushPadding className="overflow-clip">
      <div data-slot="activity-page" className="flex min-h-0 flex-1 flex-col">{children}</div>
    </ReadingPage>
  )
}

/** The list, or its loading row. The side pane scrolls on its own and marks itself the scroll root
 *  (ADR 0034). On the whole page the shell's main scrolls it, except on an agent or task route, which the
 *  layout holds to the viewport: there the list scrolls in a scroll root of its own. */
function ListPlacement({ placement, agentRoute, children }: { placement: 'page' | 'side'; agentRoute: boolean; children: ReactNode }) {
  if (placement === 'side') {
    return <div data-slot="side-pane" data-tab="overview" data-scroll-root className="h-full overflow-y-auto overscroll-contain p-3.5">{children}</div>
  }
  const list = (
    <div data-slot="activity-page" className="mx-auto w-full max-w-[73.75rem] px-4 py-4 md:px-9 md:py-6">{children}</div>
  )
  if (!agentRoute) return <ReadingPage route="task-overview" density="full" flushPadding>{list}</ReadingPage>
  return (
    <ReadingPage route="task-overview" density="full" fillHeight flushPadding className="overflow-clip">
      <div data-scroll-root className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{list}</div>
    </ReadingPage>
  )
}
