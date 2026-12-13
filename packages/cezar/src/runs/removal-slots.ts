import { createListRegistry } from '../core/registry.ts';
import type { RunAccess, RunEventLog, TaskResults, WorkerExecutions, WorkerResults } from './ports.ts';
import type { RunRecord } from './store.ts';

/**
 * The removal slots (spec 2026-11-21-run-lifecycle-and-store-ports, "Removal slots"; owner decision
 * 2): the features that a run deletion, a worktree reclaim or a family archive must ask, as three
 * named slots in one process-wide registry. The core asks the registry and imports no feature. An
 * entry fills the registry with `registerBuiltInRunSlots()` (`built-in-run-slots.ts`) before the CLI
 * dispatch; a test seals it with only the slots it needs (`removal-slots.testkit.ts`).
 *
 * Fail closed: until the registry is sealed, every read throws an error that names the missing
 * registration, and each removal path reads it before its first side effect.
 */

/** What a deletion removes: a run's history, its worktree or worker resources, the agent tmp
 *  directory of an archived family member, or the agent tmp directory (scratch) of a run that ended
 *  or of an orphan the startup sweep found. */
export type DeletionKind = 'history' | 'worktree' | 'archive-tmp' | 'scratch';

/** What the run-end scratch reap knows about the run it reaps. Other paths pass none. */
export interface DeletionGateContext {
  /** The end this reap follows; a Continue clears it and the next end sets a new one. */
  readonly finishedAt?: string | undefined;
  readonly archived?: boolean | undefined;
}

/** Refuses a deletion while the feature still needs what it removes. */
export interface DeletionGate {
  readonly name: string;
  /** A reason refuses the deletion; undefined lets it go ahead. `dataDir` is the run's data dir.
   *  `context` comes only from the scratch reap at a run's end. */
  refuse(runId: string, kind: DeletionKind, dataDir: string, context?: DeletionGateContext): string | undefined;
  /** A reason refuses removing a scratch directory that belongs to no known run (an orphan the
   *  startup sweep found); undefined lets it go ahead. */
  refuseDirectory?(dir: string, kind: 'scratch'): string | undefined;
}

/** The store topics a reclaim preparation reads and commits to. */
export interface ReclaimStore {
  readonly taskResults: Pick<TaskResults, 'readTaskResult' | 'readTaskResultDiff' | 'taskResultSnapshotPath' | 'commitTaskResult'>;
  readonly workerResults: Pick<WorkerResults, 'readWorkerResult' | 'readWorkerResultDiff' | 'workerResultSnapshotPath' | 'commitWorkerResult'>;
  readonly eventLog: Pick<RunEventLog, 'readEventsAsync'>;
  readonly workerExecutions: Pick<WorkerExecutions, 'readWorkerExecution'>;
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
}

/** What a reclaim preparation gets from the reclaim: the repository and the store it reclaims in. */
export interface ReclaimContext {
  readonly repoRoot: string;
  /** The store topics the reclaim hands to each preparation. */
  readonly store: ReclaimStore;
  /** True when the operator explicitly requested discarding uncommitted/unverifiable work (owner D5). */
  readonly discardWork?: boolean | undefined;
}

/** Work that must finish before a reclaimed worktree goes. A rejection stops the reclaim. */
export interface ReclaimPreparation {
  readonly name: string;
  prepare(run: RunRecord, context: ReclaimContext): Promise<void>;
}

/** The checkout a removal goes ahead on, verified by the removal's own checks. */
export interface RemovalTarget {
  readonly runId: string;
  readonly worktreePath: string;
}

/**
 * Releases what a feature runs from a checkout before git removes it: awaited, best-effort and
 * never a veto. It runs inside a removal's checked `beforeRemove` callback, after the owner and
 * protection checks and under the repository mutation lock, so it must not take that lock again.
 * A removal refused before the callback releases nothing. It may resolve with an `end`, which runs
 * once after the removal ends, whether git removed the checkout or failed: a feature fences new
 * work on the checkout from `beforeRemove` until then.
 */
export interface RemovalRelease {
  readonly name: string;
  beforeRemove(target: RemovalTarget): Promise<void | (() => void)>;
}

/** One removal's release lifetime: `end` runs every release's end once. */
export interface RemovalLease {
  end(): void;
}

/** Removes what a feature keeps for a run when the run's history goes. */
export interface RemovalCleanup {
  readonly name: string;
  removed(runId: string, dataDir: string): void;
}

export interface RunSlots {
  readonly gates?: readonly DeletionGate[] | undefined;
  readonly preparations?: readonly ReclaimPreparation[] | undefined;
  readonly cleanups?: readonly RemovalCleanup[] | undefined;
  readonly releases?: readonly RemovalRelease[] | undefined;
}

const options = { name: 'The removal slots', bootHint: 'call registerBuiltInRunSlots(), then sealBuiltInRunSlots().' };
const gates = createListRegistry<DeletionGate>(options);
const preparations = createListRegistry<ReclaimPreparation>(options);
const cleanups = createListRegistry<RemovalCleanup>(options);
const releases = createListRegistry<RemovalRelease>(options);

function registerSlot<T>(registry: { register(slot: T): void }, slot: T): void {
  try { registry.register(slot); } catch (error) {
    if (runSlotsSealed()) throw new Error('The removal slots are sealed: register every slot before sealRunSlots().');
    throw error;
  }
}

/** Throws what `registerRunSlots` would throw for these slots, without registering them. */
export function checkRunSlotsRegistration(slots: RunSlots): void {
  for (const slot of slots.gates ?? []) gates.check(slot);
  for (const slot of slots.preparations ?? []) preparations.check(slot);
  for (const slot of slots.cleanups ?? []) cleanups.check(slot);
  for (const slot of slots.releases ?? []) releases.check(slot);
}

/** Add slots, in call order. Registering the same slot object again does nothing. */
export function registerRunSlots(slots: RunSlots): void {
  for (const slot of slots.gates ?? []) registerSlot(gates, slot);
  for (const slot of slots.preparations ?? []) registerSlot(preparations, slot);
  for (const slot of slots.cleanups ?? []) registerSlot(cleanups, slot);
  for (const slot of slots.releases ?? []) registerSlot(releases, slot);
}

/** Close the registry: removals may run, and no new slot may register. */
export function sealRunSlots(): void {
  gates.seal();
  preparations.seal();
  cleanups.seal();
  releases.seal();
}

/** Whether this process sealed its removal slots. Never throws. */
export function runSlotsSealed(): boolean {
  return gates.isSealed();
}

/** Throws unless the registry is sealed. A removal path calls it before its first side effect. */
export function assertRunSlotsSealed(): void {
  if (!runSlotsSealed()) {
    throw new Error('No removal slot is registered: call registerBuiltInRunSlots() then sealBuiltInRunSlots() from built-in-run-slots.ts at the process entry, '
      + 'or seal the slots this test uses with sealTestRunSlots() from runs/removal-slots.testkit.ts.');
  }
}

/** The first gate's reason to refuse this deletion, in registration order. */
export function deletionRefusal(runId: string, kind: DeletionKind, dataDir: string, context?: DeletionGateContext): string | undefined {
  assertRunSlotsSealed();
  for (const gate of gates.values()) {
    const reason = gate.refuse(runId, kind, dataDir, context);
    if (reason) return reason;
  }
  return undefined;
}

/** The first gate's reason to keep this un-keyed scratch directory, in registration order. */
export function directoryDeletionRefusal(dir: string, kind: 'scratch'): string | undefined {
  assertRunSlotsSealed();
  for (const gate of gates.values()) {
    const reason = gate.refuseDirectory?.(dir, kind);
    if (reason) return reason;
  }
  return undefined;
}

/** Run every preparation in registration order; the first rejection stops the rest. */
export async function prepareReclaim(run: RunRecord, context: ReclaimContext): Promise<void> {
  assertRunSlotsSealed();
  for (const preparation of preparations.values()) await preparation.prepare(run, context);
}

/** Run every cleanup in registration order, then throw the first failure. */
export function runRemovalCleanups(runId: string, dataDir: string): void {
  assertRunSlotsSealed();
  const failures: unknown[] = [];
  for (const cleanup of cleanups.values()) {
    try { cleanup.removed(runId, dataDir); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw failures[0];
}

/**
 * Await every release in registration order before a checkout goes. A failed release is skipped:
 * it neither blocks the removal nor stops the releases after it. The caller ends the lease once
 * the removal ended, in a `finally`.
 */
export async function releaseBeforeRemoval(target: RemovalTarget): Promise<RemovalLease> {
  assertRunSlotsSealed();
  const ends: Array<() => void> = [];
  for (const release of releases.values()) {
    try {
      const end = await release.beforeRemove(target);
      if (typeof end === 'function') ends.push(end);
    } catch { /* best-effort: the removal goes ahead */ }
  }
  let ended = false;
  return {
    end() {
      if (ended) return;
      ended = true;
      for (const end of ends) {
        try { end(); } catch { /* every other end still runs */ }
      }
    },
  };
}

/**
 * Run `remove` with the releases' lifetime around it: `begin` is the removal's checked
 * `beforeRemove` callback, and every lease it took ends once `remove` settles. Unsealed slots
 * refuse here, before `remove` starts: a removal path may swallow what `begin` throws.
 */
export async function withRemovalRelease<T>(target: RemovalTarget, remove: (begin: () => Promise<void>) => Promise<T>): Promise<T> {
  assertRunSlotsSealed();
  const leases: RemovalLease[] = [];
  try {
    return await remove(async () => { leases.push(await releaseBeforeRemoval(target)); });
  } finally {
    for (const lease of leases) lease.end();
  }
}
