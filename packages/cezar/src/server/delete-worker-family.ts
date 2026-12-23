import type { WorkerDestroyResult } from '@open-mercato/cezar-contract/delegation';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { denyTaskScope } from '../core/task-actor-policy.ts';
import type { RunRecord } from '../runs/store.ts';
import { supervisedWorkers } from '../runs/supervised.ts';
import { isFamilyRecord } from '../runs/task-rights.ts';
import {
  toLegacyWorkerDestroyResult,
  type DestroyOptions,
  type TaskCleanupPort,
} from '../workspaces/task-cleanup.ts';
import type { ProjectContext } from './project-context.ts';
import { USAGE_HOLD_REMOVAL_REFUSAL } from './run-checkout.ts';

/** Deletes one worker's history; answers the refusal, or undefined once it is deleted. */
type DeleteHistory = (workerId: string) => Promise<string | undefined>;

/** The family's outcome: a refusal, or the root's maintenance claim, still held, for the caller to release. */
export type FamilyDeletion = { refusal: string } | { release?: (() => void) | undefined };

/** Human `POST /runs/:id/worker-destroy` directly over `workspaces/task-cleanup.ts`. */
export async function destroyWorkerForOperator(
  project: ProjectContext,
  id: string,
  options: DestroyOptions,
  cleanup: TaskCleanupPort | undefined,
): Promise<{ status: 200 | 409; body: WorkerDestroyResult }> {
  const check = () => {
    const worker = project.store.getRun(id);
    if (worker?.delegation?.role !== 'worker' || worker.delegation.workspace.ownerRunId !== id) {
      denyTaskScope();
    }
    return worker;
  };
  check();
  if (!cleanup) {
    throw new DelegationPolicyError('unavailable_transport', 'Worker cleanup is unavailable');
  }
  const result = toLegacyWorkerDestroyResult(await cleanup.request(id, check, options));
  return { status: result.state === 'incomplete' ? 409 : 200, body: result };
}

/**
 * An operator's Delete of a root first removes its whole worker family. Each worker that is not
 * destroyed yet is destroyed (stopped, its worktree and branch removed, its result kept on the
 * root), then its history is deleted. Workers that other workers started go first, because a
 * worker's history is kept while the history of a worker it started exists.
 * The root's maintenance claim is held from before the first worker to the end, so a Continue
 * cannot resume the root while its workers go. On success the claim stays held: the caller
 * releases it in the same synchronous step as the root's own admission, which claims it again.
 */
export async function deleteWorkerFamily(
  project: ProjectContext,
  rootId: string,
  discardWork: boolean,
  cleanup: TaskCleanupPort | undefined,
  deleteHistory: DeleteHistory,
): Promise<FamilyDeletion> {
  const root = project.store.getRun(rootId);
  // A root without workers, or an active one, is left to the root's own admission.
  if (!isFamilyRecord(root) || !project.store.queries.listWorkersOf(rootId).length || project.manager.isActive(rootId)) return {};
  // A held root may still resume: refuse before any worker goes, as the root's own admission would.
  if (isUsageLimitHold(root)) return { refusal: USAGE_HOLD_REMOVAL_REFUSAL };
  const release = project.manager.claimForPublish(rootId);
  if (!release) return { refusal: 'the task is in use — stop it, or retry after its cleanup finishes' };
  try {
    const refusal = await deleteWorkers(project, rootId, discardWork, cleanup, deleteHistory);
    if (refusal) { release(); return { refusal }; }
    return { release };
  } catch (error) { release(); throw error; }
}

async function deleteWorkers(
  project: ProjectContext,
  rootId: string,
  discardWork: boolean,
  cleanup: TaskCleanupPort | undefined,
  deleteHistory: DeleteHistory,
): Promise<string | undefined> {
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
