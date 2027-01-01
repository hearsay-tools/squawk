import { BesideProjectScope, useHostScope } from '@/api/project-scope-context'
import { useProjectRun } from '@/api/queries'
import { useRunHistory } from '@/api/run-history'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Link } from '@/lib/project-router'
import { REMOTE_SESSION_REFRESH_MS } from '@/routes/needs-you/remote-refresh'
import { TaskTranscript } from '@/routes/task-thread/task-transcript'
import { reduceThreadOnce } from '@/routes/task-thread/shared-thread'
type Session = { projectId: string; runId: string }

export function PeekSession({ projectId, runId }: Session) {
  const hostId = useHostScope()
  // Scope links inside the transcript without changing the workspace's API scope.
  return (
    <Sheet>
      <SheetTrigger asChild><Button type="button" variant="outline" size="sm">Peek at session</Button></SheetTrigger>
      <SheetContent size="task" className="gap-0" aria-describedby={undefined}>
        <BesideProjectScope projectId={projectId} hostId={hostId}>
          <SheetHeader className="flex-row items-center justify-between border-be pe-14">
            <SheetTitle>Session</SheetTitle>
            <Button asChild size="sm" variant="outline"><Link to={`/tasks/${encodeURIComponent(runId)}`}>Open task</Link></Button>
          </SheetHeader>
          <PeekTranscript key={`${projectId}/${runId}`} projectId={projectId} runId={runId} />
        </BesideProjectScope>
      </SheetContent>
    </Sheet>
  )
}

function PeekTranscript({ projectId, runId }: Session) {
  const hostId = useHostScope()
  const run = useProjectRun(projectId, runId, true, { remoteRefreshMs: REMOTE_SESSION_REFRESH_MS })
  const history = useRunHistory(runId, projectId)
  if (run.isError) return <p role="alert" className="p-4">Could not load this task.</p>
  // The full replay that stands in for a failed read is a live stream, which only this server has.
  if (hostId !== undefined && history.fallback) return <p role="alert" className="p-4">Could not load this session.</p>
  if (!run.data || history.isPending) return <p role="status" className="p-4">Loading session…</p>
  const active = run.data.status === 'running'
  return <TaskTranscript run={run.data} projectId={projectId} history={history}
    thread={reduceThreadOnce(history.visibleEvents, active)} currentThread={reduceThreadOnce(history.currentEvents, active)} />
}
