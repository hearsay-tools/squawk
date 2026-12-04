import { z } from 'zod';
import { agentTmpDirMayExist, removeAgentTmpDir, sweepAgentTmpDirs } from './agent-tmpdir.ts';
import type { RunAccess, RunClaims, RunLookup, RunQueries, StoreHandle, TaskExecutions, TaskScopeControl } from './ports.ts';
import { deletionRefusal } from './removal-slots.ts';
import { workerEvidenceRunIds } from './worker-execution.ts';
import { noJitter, retryDelayMs, SCRATCH_BACKOFF, type Backoff } from '../core/retry-backoff.ts';

type Pending = {
  at: number;
  attempts: number;
  generation?: string | undefined;
  resourceId?: string | undefined;
  sweep?: boolean | undefined;
  finishedAt?: string | undefined;
  archived?: boolean | undefined;
};

/** The store slice `TaskScratchCleanup` reads; avoids importing `store.ts` or any feature. */
export interface ScratchCleanupStore extends RunLookup, Pick<StoreHandle, 'unavailable'> {
  readonly queries: Pick<RunQueries, 'listRuns' | 'listWorkerIds' | 'listQuarantinedRunIds'>;
  readonly claims: Pick<RunAccess, 'writeRefusal'> & Pick<RunClaims, 'listForeignClaimedRunIds'>;
  readonly taskExecutions: Pick<TaskExecutions, 'readTaskExecution' | 'readTaskExecutionState' | 'retainTaskScratchCleanup' | 'taskScratchResourcesSafe' | 'plainScopeOnlyScratchSafe'> & {
    readonly scopes?: Pick<TaskScopeControl, 'hasKeeper' | 'releaseKeeperIfIdle'> | undefined;
  };
}

const uuidSchema = z.uuid();

/**
 * Keep terminal cleanup intent in the generation checkpoint as well as the index. Retain and
 * retry unknown evidence. One timer serves pending cleanup.
 */
export class TaskScratchCleanup {
  private due = new Map<string, Pending>();
  private timer?: NodeJS.Timeout | undefined;
  /** The `at` the timer was armed for; with the clock, it decides what a tick takes. */
  private armedFor = 0;
  private ticking = false;
  private recoveryTimer?: NodeJS.Timeout | undefined;
  private enabled = true;
  // Private and overridable so tests need not wait out production cadence.
  private backoff: Backoff = SCRATCH_BACKOFF;
  constructor(
    private store: ScratchCleanupStore,
    private dataDir: string,
    private busy: (id: string) => boolean,
    private readAutosaveCleanupIds: (dataDir: string) => string[] | undefined,
  ) {}

  pause(): void {
    this.enabled = false;
    clearTimeout(this.timer); this.timer = undefined;
    this.due.clear();
    clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined;
  }
  recover(): void {
    // A store that could not open (#779) knows none of its runs: every scratch dir would look orphaned.
    if (this.store.unavailable) return;
    this.enabled = true;
    clearTimeout(this.recoveryTimer); this.recoveryTimer = undefined;
    const retained = workerEvidenceRunIds(this.dataDir);
    const autosaves = this.readAutosaveCleanupIds(this.dataDir);
    // Only runs that can own scratch matter: the live set, and every worker or quarantined run
    // by id (indexed, nothing decoded, #779). Other finished runs were reaped when they ended.
    const live = this.store.queries.listRuns();
    const owners = [...this.store.queries.listWorkerIds(), ...this.store.queries.listQuarantinedRunIds()];
    for (const id of new Set([...live.map(run => run.id), ...owners, ...(retained ?? [])])) this.schedule(id, { sweep: true });
    // The sweep independently reserves every private-evidence id, even if the index lost it, and
    // every run another process claims (#779): its live runs are not in this store's live set, and
    // their scratch is theirs.
    if (autosaves) sweepAgentTmpDirs(this.dataDir, [...new Set([...live.filter(run =>
      this.busy(run.id) || ['queued', 'running', 'waiting'].includes(run.status)).map(run => run.id), ...owners,
      ...this.store.claims.listForeignClaimedRunIds(), ...autosaves])]);
    if (!retained || !autosaves) { // failed enumeration must not permanently lose a wake source
      this.recoveryTimer = setTimeout(() => this.recover(), 60_000); this.recoveryTimer.unref?.();
    }
  }
  /** A cleanup intent: probe now. An id already pending for the same generation keeps its place
   * in the backoff, so a repeated terminal `run` event cannot reset it; a new generation, archive,
   * or new finish starts over. `immediate` runs attempt 0 synchronously when not already ticking
   * (plain-task end reaps), still arming backoff retries when a live scope or job holds scratch. */
  schedule(id: string, opts: { sweep?: boolean; immediate?: boolean } = {}): void {
    const pending = this.due.get(id);
    const run = this.store.getRun(id);
    if (pending && this.store.taskExecutions.readTaskExecution(id)?.generation === pending.generation &&
      pending.archived === Boolean(run?.archived) && pending.finishedAt === run?.finishedAt &&
      (!opts.sweep || pending.sweep)) return;
    const now = Date.now();
    if (opts.immediate && !this.ticking) {
      this.ticking = true;
      try {
        this.arm(id, 0, 0, now, opts.sweep);
        const entry = this.due.get(id);
        if (entry) this.probe(id, entry, now);
      } finally { this.ticking = false; }
      this.wake();
      return;
    }
    this.arm(id, 0, 0, now, opts.sweep);
  }

  /**
   * Admission for one arm: no due entry when scratch is absent, foreign, live, or still running.
   * Retain still runs before that last gate so older complete checkpoints stay reconstructed.
   */
  private scratchCleanupDue(id: string): false | Pick<Pending, 'generation' | 'resourceId' | 'finishedAt' | 'archived'> {
    if (!this.enabled || this.store.unavailable || !uuidSchema.safeParse(id).success) return false;
    // The scratch check first: most ids have none, and a finished record is decoded to ask (#779).
    if (!agentTmpDirMayExist(this.dataDir, id)) return false;
    // Another process's run (#779, plan step 3): cleaning up after it is its owner's job, or the
    // job of whoever adopts it once that owner is gone.
    if (this.store.claims.writeRefusal(id)) return false;
    const run = this.store.getRun(id);
    if (run && ['queued', 'running', 'waiting'].includes(run.status)) return false;
    // Reconstruct older complete checkpoints while the valid terminal index still exists.
    try { this.store.taskExecutions.retainTaskScratchCleanup(id); } catch { /* retry unreadable evidence */ }
    const proof = this.store.taskExecutions.readTaskExecution(id);
    if (run && run.delegation?.role !== 'invalid' && proof && proof.phase !== 'complete') return false;
    return { generation: proof?.generation, resourceId: proof?.scratchCleanup?.resourceId, finishedAt: run?.finishedAt, archived: Boolean(run?.archived) };
  }

  private arm(id: string, attempts: number, delay: number, from = Date.now(), sweep?: boolean): void {
    this.due.delete(id);
    const proof = this.scratchCleanupDue(id);
    if (!proof) return;
    this.due.set(id, { at: from + delay, attempts, ...proof, ...(sweep ? { sweep: true } : {}) });
    if (!this.ticking) this.wake();
  }

  private wake(): void {
    clearTimeout(this.timer); this.timer = undefined;
    if (!this.enabled || !this.due.size) return;
    let next = Infinity;
    for (const { at } of this.due.values()) next = Math.min(next, at);
    this.armedFor = next;
    this.timer = setTimeout(() => this.tick(), Math.max(0, next - Date.now()));
    this.timer.unref?.();
  }

  private tick(): void {
    this.timer = undefined;
    if (!this.enabled) return;
    // Ids due within 5 % of the fast cadence ride along, and every id this tick retains is
    // re-armed from the same instant, so they stay together.
    const now = Date.now();
    const dueBy = Math.max(this.armedFor, now) + this.backoff.fastMs / 20;
    this.ticking = true;
    try {
      for (const [id, pending] of [...this.due]) if (pending.at <= dueBy) this.probe(id, pending, now);
    } finally { this.ticking = false; }
    this.wake();
  }

  private probe(id: string, { attempts, generation, resourceId, sweep }: Pending, now: number): void {
    this.due.delete(id);
    const executionState = this.store.taskExecutions.readTaskExecutionState(id);
    const execution = typeof executionState === 'object' ? executionState : undefined;
    // No await between ownership/generation + holder proof and rm. Admission is synchronous
    // too, so a queued stale callback can never touch the next generation's scratch.
    try {
      if (this.store.taskExecutions.scopes?.hasKeeper(id)) void this.store.taskExecutions.scopes.releaseKeeperIfIdle(id);
      const run = this.store.getRun(id);
      // Plain-task end reaps pass `{ finishedAt, archived }` BEFORE checking `safe` so a contained
      // running `hsq job` (which makes `scopes.empty` false) still stamps `.hsq-job-kept` before exit (E4 C1).
      const context = !sweep && run && run.delegation?.role !== 'worker'
        ? { finishedAt: run.finishedAt, archived: run.archived }
        : undefined;
      const refused = deletionRefusal(id, 'scratch', this.dataDir, context);
      const safe = generation
        ? Boolean(execution?.generation === generation && execution.scratchCleanup &&
            execution.scratchCleanup.resourceId === resourceId && !this.busy(id) &&
            this.store.taskExecutions.taskScratchResourcesSafe(id, generation, resourceId))
        : Boolean(executionState === 'absent' && !this.busy(id) &&
            this.store.taskExecutions.plainScopeOnlyScratchSafe(id));
      if (safe && refused === undefined) removeAgentTmpDir(this.dataDir, id);
    } catch { /* Transient evidence/read failures retain the durable intent for another wake. */ }
    // Uncertainty has no age limit or force-delete exit; it backs off instead.
    this.arm(id, attempts + 1, retryDelayMs(attempts, this.backoff, noJitter), now, sweep);
  }
}
