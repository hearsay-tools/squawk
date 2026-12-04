import type { WorkerCollectedResult, WorkerOperation } from '@open-mercato/cezar-contract';
import type { WorkerWorkspace } from '@open-mercato/cezar-contract/delegation';
import type { Caller } from '../core/session-credentials.ts';
import {
  authorizeTaskAnswer,
  authorizeTaskCancelWait,
  authorizeTaskList,
  authorizeTaskOperation,
  authorizeTaskRetainedResult,
  authorizeTaskSpawn,
  authorizeTaskSpawnReplay,
} from '../core/task-actor-policy.ts';
import type { RunRecord } from '../runs/store.ts';
import type { Lookup } from '../runs/task-rights.ts';

export { NO_SPAWN_GRANT } from '../runs/task-capacity.ts';
export {
  kindRefusal,
  requireMessagingAllowed,
  requireWorkersAllowed,
  WORKERS_OFF,
  workspaceChoiceOf,
} from '../core/task-actor-policy.ts';
export type { WorkerOperation } from '@open-mercato/cezar-contract';

/** projectId is the service's trusted store context; RunRecord itself has no project field. */
export function authorizeWorker(
  caller: Caller,
  target: RunRecord | undefined,
  operation: WorkerOperation,
  parent: RunRecord | undefined,
  projectId: string,
): void {
  authorizeTaskOperation(caller, parent, target, projectId, operation, { legacySteerHint: true });
}

/** Authorizes answering a supervised task's pending question (hearsay-tools/squawk#4779). */
export function authorizeSupervisorAnswer(
  caller: Caller,
  target: RunRecord | undefined,
  supervisor: RunRecord | undefined,
  projectId: string,
): asserts supervisor is RunRecord {
  authorizeTaskAnswer(caller, supervisor, target, projectId);
}

/** Listing is an inspection of the authenticated parent's durable receipts. */
export function authorizeWorkerList(
  caller: Caller,
  parent: RunRecord | undefined,
  projectId: string,
): asserts parent is RunRecord {
  authorizeTaskList(caller, parent, projectId);
}

/** Check before receipt lookup: replay skips the creation cap, never authority or lifecycle. */
export function authorizeSpawnReplay(
  caller: Caller,
  parent: RunRecord | undefined,
  projectId: string,
): asserts parent is RunRecord {
  authorizeTaskSpawnReplay(caller, parent, projectId, { skipSpawnGate: true });
}

/** Authorizes a NEW creation of a `kind` worker against the caller's spawn grant, capacity and ceiling. */
export function authorizeSpawn(
  caller: Caller,
  parent: RunRecord | undefined,
  projectId: string,
  getRun: Lookup,
  kind: WorkerWorkspace['kind'],
): void {
  authorizeTaskSpawn(caller, parent, projectId, getRun, kind, { skipSpawnGate: true });
}

/** Cancellation and settled receipt reads share ownership and the wait grant. */
export function authorizeCancelWait(
  caller: Caller,
  parent: RunRecord | undefined,
  projectId: string,
): void {
  authorizeTaskCancelWait(caller, parent, projectId);
}

/** A deleted worker's retained result read. */
export function authorizeRetainedResult(
  caller: Caller,
  parent: RunRecord | undefined,
  projectId: string,
  workerId: string,
  result: WorkerCollectedResult | undefined,
  family: RunRecord | undefined,
): void {
  authorizeTaskRetainedResult(caller, parent, projectId, workerId, result, family);
}
