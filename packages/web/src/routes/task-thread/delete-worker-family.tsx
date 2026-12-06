import type { ApiRun } from '@open-mercato/cezar-api-client'
import { ownsDirectory } from '@open-mercato/cezar-api-client/contract/delegation'
import { useRunRelationships } from '@/api/queries'

type Worker = NonNullable<ReturnType<typeof useRunRelationships>['data']>['workers'][number]

/** What Delete does to one worker before it deletes the worker's history. */
function workerFate(worker: Worker): string {
  if (!worker.settled) return 'stopped, then deleted'
  const cleaned = worker.destroy?.phase === 'complete' && worker.destroy.remaining.length === 0
  return cleaned || !ownsDirectory(worker.workspace) ? 'deleted' : 'worktree and branch removed, then deleted'
}

const NOTE_CLASS = 'mt-3 text-sm text-muted-foreground'

/** The Delete dialog's note for a task that started workers: Delete removes each worker first.
 *  Until the worker list loads, or when it fails, the note still warns, without the list. */
export function DeleteWorkerFamilyNote({ run, id }: { run: ApiRun; id: string }) {
  // Only a root's Delete removes workers; a worker that started workers is refused until they are gone.
  const root = run.delegation?.role === 'root'
  const relationships = useRunRelationships(run.id, { enabled: root })
  if (!root) return null
  // A cached empty list may be stale while it refreshes: a worker started since then would go unwarned.
  if (!relationships.isSuccess || (relationships.isFetching && relationships.data.workers.length === 0)) {
    return (
      <p id={id} data-slot="delete-worker-family" className={NOTE_CLASS}>
        It also stops and deletes any worker this task started. Uncommitted changes and unlanded commits in their worktrees are discarded.
      </p>
    )
  }
  const workers = relationships.data.workers
  if (workers.length === 0) return null
  const titles = new Map((relationships.data.titles ?? []).map((entry) => [entry.id, entry.title]))
  const discards = workers.some((worker) => workerFate(worker) !== 'deleted')
  return (
    <div id={id} data-slot="delete-worker-family" className={NOTE_CLASS}>
      <p>
        It also deletes the {workers.length === 1 ? 'worker' : `${workers.length} workers`} this task started.
        {discards ? ' Uncommitted changes and unlanded commits in their worktrees are discarded.' : ''}
      </p>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        {workers.map((worker) => (
          <li key={worker.workerId}>
            <span className="font-medium text-foreground">{titles.get(worker.workerId) ?? worker.workerId}</span>
            {' — '}
            {workerFate(worker)}
          </li>
        ))}
      </ul>
    </div>
  )
}
