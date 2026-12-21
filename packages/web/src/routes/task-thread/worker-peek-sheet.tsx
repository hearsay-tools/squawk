import { useMemo, type ReactNode } from 'react'
import { EyeIcon } from 'lucide-react'

import type { WorkerInspection } from '@open-mercato/cezar-api-client'
import { ApiError } from '@/api/client'
import { useRun } from '@/api/queries'
import { useRunHistory } from '@/api/run-history'
import { CodedTitle } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Link } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

import { needsYouCapability } from './preview/needs-you'
import { WorkerGlyph, shownWorkerStatus, workerAgentLine, workerStatusLabel, type ShownWorkerStatus } from './run-relationships'
import { reduceThreadOnce } from './shared-thread'
import { TaskTranscript } from './task-transcript'

/** Secondary Peek button on a worker row (hearsay-tools/squawk#5641). State is owned by
 *  `WorkerRoster` so a worker moving from `In progress` to `Finished` never closes an open sheet. */
export function WorkerPeekTrigger({ workerId, onPeek }: { workerId: string; onPeek: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-slot="worker-peek-trigger"
      aria-label={`Peek at worker ${workerId}`}
      title="Peek at session"
      className="shrink-0 text-muted-foreground hover:text-foreground"
      onClick={onPeek}
    >
      <EyeIcon aria-hidden="true" className="size-3.5" />
    </Button>
  )
}

/** Controlled `<Sheet>` reusing the same `<TaskTranscript>` mechanism as `PeekSession` on Needs you. */
export function WorkerPeekSheet({ workerId, worker, shown, title, onClose }: {
  workerId: string | null
  worker: WorkerInspection | undefined
  shown: ShownWorkerStatus | undefined
  title: ReactNode
  onClose: () => void
}) {
  const agent = worker ? workerAgentLine(worker) : undefined
  return (
    <Sheet open={workerId !== null} onOpenChange={(next) => { if (!next) onClose() }}>
      <SheetContent size="task" className="gap-0" aria-describedby={undefined}>
        {workerId !== null ? (
          <WorkerPeekBody key={workerId} workerId={workerId} worker={worker} shown={shown} title={title} agent={agent} onNavigate={onClose} />
        ) : null}
      </SheetContent>
    </Sheet>
  )
}

function WorkerPeekBody({ workerId, worker, shown, title, agent, onNavigate }: {
  workerId: string
  worker: WorkerInspection | undefined
  shown: ShownWorkerStatus | undefined
  title: ReactNode
  agent: string | undefined
  onNavigate: () => void
}) {
  const run = useRun(workerId)
  const history = useRunHistory(workerId)
  const deleted = run.error instanceof ApiError && run.error.status === 404
  const status = run.data?.status ?? worker?.status
  const effectiveShown = status ? shownWorkerStatus(status, run.data) : shown
  const heading = run.data ? <CodedTitle code={run.data.squawkCode} title={runTitle(run.data)} /> : title
  const openPath = needsYouCapability(run.data, run.isError) ? `/tasks/${encodeURIComponent(workerId)}/needs-you` : `/tasks/${encodeURIComponent(workerId)}`
  const active = run.data?.status === 'running'
  const thread = useMemo(() => reduceThreadOnce(history.visibleEvents, active), [history.visibleEvents, active])
  const currentThread = useMemo(() => reduceThreadOnce(history.currentEvents, active), [history.currentEvents, active])
  const subtitle = [
    effectiveShown ? workerStatusLabel(effectiveShown).toLowerCase() : undefined,
    agent,
  ].filter(Boolean).join(' · ')

  return (
    <>
      <SheetHeader className="flex-row items-center justify-between gap-3 border-be pe-14">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <WorkerGlyph status={effectiveShown} />
          <div className="min-w-0 flex-1">
            <SheetTitle className="truncate text-sm font-medium">{heading}</SheetTitle>
            {subtitle ? (
              <p data-slot="worker-peek-meta" className="truncate text-xs text-muted-foreground">{subtitle}</p>
            ) : null}
          </div>
        </div>
        {deleted ? null : (
          <Button asChild size="sm" variant="outline" className="shrink-0">
            <Link to={openPath} data-slot="worker-peek-open-task" onClick={onNavigate}>Open task</Link>
          </Button>
        )}
      </SheetHeader>
      {run.data && !history.isPending ? (
        <TaskTranscript run={run.data} history={history} thread={thread} currentThread={currentThread} />
      ) : (
        <p role="status" data-slot="worker-peek-state" className="p-6 text-sm text-muted-foreground">
          {deleted ? "This task's history is gone." : run.isError ? 'Could not load this task.' : 'Loading session…'}
        </p>
      )}
    </>
  )
}
