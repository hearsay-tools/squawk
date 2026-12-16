import { useEffect } from 'react'
import { subscribeLive, onLiveReconcile } from '@/api/live-coordinator'
import { useQuery } from '@tanstack/react-query'
import type { RunEvent } from '@open-mercato/cezar-api-client'
import { apiBase } from '@open-mercato/cezar-api-client/utils/project-scope'
import { getRunHistoryContext } from '@/api/client'
import { ProjectScopeContext } from '@/api/project-scope-context'
import { useProjectRun } from '@/api/queries'
import { useRunHistory } from '@/api/run-history'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Link } from '@/lib/project-router'
import { TaskTranscript } from '../task-thread/activity-task-view'
import { PermissionCard } from '../task-thread/permission-card'
import { hasLiveSession } from '../task-thread/run-actions'
import { reduceThreadOnce } from '../task-thread/shared-thread'
import type { ThreadPermission } from '../task-thread/thread-state'

type Session = { projectId: string; runId: string }

function usePermissionContext(projectId: string, runId: string) {
  const context = useQuery({
    queryKey: [projectId, 'runs', 'permissions', runId],
    queryFn: ({ signal }) => getRunHistoryContext(runId, { projectId, signal }),
    gcTime: 0,
    refetchOnMount: 'always',
  })
  const { refetch } = context
  const afterSeq = context.data?.asOfSeq
  useEffect(() => {
    if (afterSeq === undefined) return
    const refresh = () => { void refetch() }
    const release = subscribeLive({ kind: 'run', projectId, runId, afterSeq }, {
      frame: frame => {
        if ('type' in frame && frame.type === 'event' && frame.event.type.startsWith('permission.')) refresh()
      },
      reset: refresh,
    })
    const detach = onLiveReconcile(refresh)
    return () => { release(); detach() }
  }, [afterSeq, projectId, runId, refetch])
  return context
}

function pendingPermissions(events: RunEvent[]) {
  return reduceThreadOnce(events, false).turns.flatMap(turn => turn.items).filter((entry): entry is ThreadPermission =>
    entry.kind === 'permission' && entry.status === 'pending')
}

/** The current-state context includes approvals outside the newest transcript page. */
export function PermissionDecisionRow({ projectId, runId, onResolved, onStale }: Session & {
  onResolved: () => void
  onStale: () => void
}) {
  const run = useProjectRun(projectId, runId, true, { refetchOnMount: 'always' })
  const context = usePermissionContext(projectId, runId)
  if (run.isError || context.isError) {
    return <p role="alert">Could not load permissions. <Button variant="outline" size="sm" onClick={() => {
      void run.refetch()
      void context.refetch()
    }}>Retry</Button></p>
  }
  if (!run.data || !run.isFetchedAfterMount || !context.data) return <p role="status">Loading permissions…</p>
  const [permission] = pendingPermissions(context.data.contextEvents as RunEvent[])
  if (!hasLiveSession(run.data) || !permission) return <p role="status">No pending permission request.</p>
  // The POST invalidates context. Join that read instead of deciding from the
  // pre-submit count: another request may have arrived while this one was open.
  const finish = async (settle: () => void) => {
    const latest = await context.refetch({ cancelRefetch: false })
    if (!latest.isSuccess) return
    const pending = pendingPermissions(latest.data.contextEvents as RunEvent[])
    if (!pending.some(item => item.requestId !== permission.requestId)) settle()
  }
  return (
    <PermissionCard
      key={`${projectId}/${runId}/${permission.requestId}`}
      permission={permission}
      runId={runId}
      projectId={projectId}
      sessionOpen
      onResolved={() => void finish(onResolved)}
      onStale={() => void finish(onStale)}
    />
  )
}

export function PeekSession({ projectId, runId }: Session) {
  // Scope links inside the transcript without changing the workspace's API scope.
  return (
    <Sheet>
      <SheetTrigger asChild><Button type="button" variant="outline" size="sm">Peek at session</Button></SheetTrigger>
      <SheetContent size="task" className="gap-0" aria-describedby={undefined}>
        <ProjectScopeContext.Provider value={{ projectId, apiBase: apiBase(projectId) }}>
          <SheetHeader className="flex-row items-center justify-between border-be pe-14">
            <SheetTitle>Session</SheetTitle>
            <Button asChild size="sm" variant="outline"><Link to={`/tasks/${encodeURIComponent(runId)}`}>Open task</Link></Button>
          </SheetHeader>
          <PeekTranscript key={`${projectId}/${runId}`} projectId={projectId} runId={runId} />
        </ProjectScopeContext.Provider>
      </SheetContent>
    </Sheet>
  )
}

function PeekTranscript({ projectId, runId }: Session) {
  const run = useProjectRun(projectId, runId)
  const history = useRunHistory(runId, projectId)
  if (run.isError) return <p role="alert" className="p-4">Could not load this task.</p>
  if (!run.data || history.isPending) return <p role="status" className="p-4">Loading session…</p>
  const active = run.data.status === 'running'
  return <TaskTranscript run={run.data} projectId={projectId} history={history}
    thread={reduceThreadOnce(history.visibleEvents, active)} currentThread={reduceThreadOnce(history.currentEvents, active)} />
}
