import type { WorkerCapacity } from '@open-mercato/cezar-contract';
import type { RunRecord } from './store.ts';
import { grantsOf, hasSpawnRoom, receiptSupervisorId, receiptsOf, type Lookup } from './task-rights.ts';

/**
 * Fixed resource capacity and lifetime creation ceiling. Verified destroy reclaims capacity;
 * neither limit is a spending budget.
 */
export const WORKER_CAPACITY = 32;
export const WORKER_CREATION_LIMIT = 1_024;

/** Only verified complete destroy or completed history deletion releases one; a missing record
 * still consumes capacity. */
type SlotCounts = { outstanding: number; supervisedOutstanding: number; created: number };

function holdsSlot(worker: RunRecord | undefined): boolean {
  const owned = worker?.delegation;
  return !(owned?.role === 'worker' && owned.destroy?.phase === 'complete' && owned.destroy.remaining.length === 0);
}

/** Count family and supervisor slots together so one capacity decision reads each worker once. */
function countSlots(family: RunRecord, supervisorId: string | undefined, getRun: Lookup): SlotCounts {
  let outstanding = 0;
  let supervisedOutstanding = 0;
  const receipts = receiptsOf(family);
  for (const receipt of receipts) {
    if (receipt.deletion) continue;
    if (!holdsSlot(getRun(receipt.workerId))) continue;
    outstanding++;
    if (supervisorId !== undefined && receiptSupervisorId(family, receipt) === supervisorId) supervisedOutstanding++;
  }
  return { outstanding, supervisedOutstanding, created: receipts.length };
}

export function workerCapacity(family: RunRecord, getRun: Lookup): WorkerCapacity {
  const { outstanding, created } = countSlots(family, undefined, getRun);
  return { outstanding, limit: WORKER_CAPACITY, created, creationLimit: WORKER_CREATION_LIMIT };
}

/** The outstanding workers that count against `supervisor`'s own limit: the ones it started,
 *  by the receipts of its family record. A receipt whose record is gone still counts. */
export function supervisedOutstanding(family: RunRecord, supervisor: RunRecord, getRun: Lookup): number {
  return countSlots(family, supervisor.id, getRun).supervisedOutstanding;
}

/** What a refused creation says when the family has no free slot. */
export const OUTSTANDING_REFUSAL = 'Parent has 32 outstanding workers (accepted, live, or not verifiably destroyed). Collect results, then destroy finished workers to free capacity; incomplete cleanup holds its slot until a retry completes';

/** The refusal for a NEW creation, naming its recovery; undefined when a creation fits. */
export function capacityError(capacity: WorkerCapacity): string | undefined {
  if (capacity.created >= capacity.creationLimit) return 'Parent reached 1,024 worker creations; start a new task to delegate further';
  return capacity.outstanding >= capacity.limit ? OUTSTANDING_REFUSAL : undefined;
}

/** What a refused creation says when the caller holds no spawn grant. */
export const NO_SPAWN_GRANT = `This task cannot spawn Squawk workers.`;

/** What a refused creation says when the caller's own limit is full. */
export function ownLimitRefusal(outstanding: number, limit: number): string {
  return `You have ${outstanding} outstanding ${outstanding === 1 ? 'worker' : 'workers'} of the ${limit} you may have at a time (accepted, live, or not verifiably destroyed). Collect its result, then destroy a finished worker (worker destroy <worker-id>) before you start another`;
}

/**
 * Why `supervisor` may not start one more worker in `family`, or undefined. A creation needs room
 * in both: the family record (32 outstanding, 1,024 creations) and the supervisor's own limit.
 */
export function spawnCapacityRefusal(family: RunRecord, supervisor: RunRecord, getRun: Lookup): string | undefined {
  const grant = grantsOf(supervisor).spawn;
  if (!grant) return NO_SPAWN_GRANT;
  const { outstanding, supervisedOutstanding, created } = countSlots(family, supervisor.id, getRun);
  return capacityError({ outstanding, limit: WORKER_CAPACITY, created, creationLimit: WORKER_CREATION_LIMIT }) ??
    (hasSpawnRoom(supervisor, supervisedOutstanding) ? undefined : ownLimitRefusal(supervisedOutstanding, grant.live));
}
