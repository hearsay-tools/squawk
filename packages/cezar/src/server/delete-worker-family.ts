import type { RunRecord } from '../runs/store.ts';
import { supervisedWorkers } from '../runs/supervised.ts';
import type { TaskCleanupPort } from '../workspaces/task-cleanup.ts';
import type { ProjectContext } from './project-context.ts';
import { destroyWorkerForOperator } from './task-actor-runs.ts';

/** Deletes one worker's history; answers the refusal, or undefined once it is deleted. */
type DeleteHistory = (workerId: string) => Promise<string | undefined>;

/**
 * An operator's Delete of a root first removes its whole worker family. Each worker that is not
 * destroyed yet is destroyed (stopped, its worktree and branch removed, its result kept on the
 * root), then its history is deleted. Workers that other workers started go first, because a
 * worker's history is kept while the history of a worker it started exists.
 * Answers the refusal that stopped it, or undefined when no worker of the family remains.
 */
export async function deleteWorkerFamily(
  project: ProjectContext,
  rootId: string,
  discardWork: boolean,
  cleanup: TaskCleanupPort | undefined,
  deleteHistory: DeleteHistory,
): Promise<string | undefined> {
  const root = project.store.getRun(rootId);
  // An active root is refused by the root's own admission, before any worker is touched.
  if (root?.delegation?.role !== 'root' || project.manager.isActive(rootId)) return undefined;
  for (;;) {
    const workers = project.store.queries.listWorkersOf(rootId);
    if (!workers.length) return undefined;
    // Each pass deletes the workers that started no worker whose history still exists.
    const leaves = workers.filter(worker => supervisedWorkers(project.store.queries, worker).length === 0);
    if (!leaves.length) return `workers ${workers.map(worker => worker.id).join(', ')} could not be ordered for deletion — delete them one by one`;
    for (const worker of leaves) {
      const refusal = await deleteFamilyWorker(project, worker, discardWork, cleanup, deleteHistory);
      if (refusal) return refusal;
    }
  }
}

async function deleteFamilyWorker(
  project: ProjectContext,
  worker: RunRecord,
  discardWork: boolean,
  cleanup: TaskCleanupPort | undefined,
  deleteHistory: DeleteHistory,
): Promise<string | undefined> {
  const destroy = worker.delegation?.role === 'worker' ? worker.delegation.destroy : undefined;
  if (destroy?.phase !== 'complete' || destroy.remaining.length) {
    try {
      const destroyed = await destroyWorkerForOperator(project, worker.id, discardWork ? { discardWork: true } : {}, cleanup);
      if (destroyed.body.state !== 'complete') {
        const remaining = destroyed.body.remaining?.length ? ` (remaining: ${destroyed.body.remaining.join(', ')})` : '';
        return `worker ${worker.id} cleanup incomplete${remaining}${destroyed.body.error ? `: ${destroyed.body.error}` : ''} — retry deletion`;
      }
    } catch (error) {
      return `worker ${worker.id} cleanup failed: ${error instanceof Error ? error.message : String(error)} — retry deletion`;
    }
  }
  const refusal = await deleteHistory(worker.id);
  return refusal && `worker ${worker.id} history deletion failed: ${refusal} — retry deletion`;
}
