import { assertRunSlotsSealed, deletionRefusal } from '../../runs/removal-slots.ts';
import { workerEvidenceRunIds } from '../../runs/worker-execution.ts';
import { removeAgentTmpDir } from '../../runs/agent-tmpdir.ts';
import { resolveWorktreeRetention } from '../../config.ts';
import { reclaimWorktrees } from '../../runs/retention.ts';
import type { TaskScratchCleanup } from '../../runs/scratch-cleanup.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import type { MaintenanceClaims } from './maintenance-claims.ts';
import type { WorktreeAutosave } from './worktree-autosave.ts';
import type { RunLine } from './run-line.ts';

export type TaskCleanupFacade = Pick<FacadeHost, 'active' | 'claimWorktreeReclaim'>;

export interface TaskCleanupPeers {
  readonly line: Pick<RunLine, 'hasStarting' | 'hasQueued'>;
  readonly claims: Pick<MaintenanceClaims, 'has'>;
  readonly worktreeAutosave: Pick<WorktreeAutosave, 'autosaveCleanupBlocker'>;
  readonly workerScratchCleanup: Pick<TaskScratchCleanup, 'schedule'>;
}

export class TaskCleanup {
  /** The retention pass running now, and the one pass queued behind it. */
  private retentionRunning: Promise<void> | undefined;
  private retentionQueued: Promise<void> | undefined;

  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: TaskCleanupFacade,
    private readonly peers: TaskCleanupPeers,
  ) {}

  /** Scratch belongs to the task, not its current agent process (#515).
   * Terminal status alone is not process-exit proof: an active session or an
   * unfinished private worker generation must retain its files until exit. */
  reapTerminalScratch(runId: string): void {
    assertRunSlotsSealed();
    const run = this.context.store.getRun(runId);
    const disposition = terminalScratchDisposition(runId, run, {
      active: () => this.facade.active.has(runId),
      starting: () => this.peers.line.hasStarting(runId),
      queued: () => this.peers.line.hasQueued(runId),
      claimed: () => this.peers.claims.has(runId),
      autosaveBlocker: () => this.peers.worktreeAutosave.autosaveCleanupBlocker(runId),
      privateWorkers: () => workerEvidenceRunIds(this.context.dataDir),
    });
    if (disposition === 'keep') return;
    if (disposition === 'schedule') {
      this.peers.workerScratchCleanup.schedule(runId, run?.delegation?.role !== 'worker' ? { immediate: true } : undefined);
      return;
    }
    // The removal slots get the last word (`runs/removal-slots.ts`): a refusal keeps the scratch.
    // The run's end lets a gate keep it past this end, as a job's does (hearsay-tools/squawk#3138).
    if (deletionRefusal(runId, 'scratch', this.context.dataDir, { finishedAt: run?.finishedAt, archived: run?.archived })) return;
    removeAgentTmpDir(this.context.dataDir, runId);
  }

  /** Reclaim finished worktrees beyond the keep-limit (#483) — directory only,
   *  `cez/<id8>` branch kept — then sweep the branches whose work landed
   *  (hearsay-tools/cezarion#2268). Best-effort; a failure never affects run
   *  lifecycle. `review`/live runs are excluded by the selector. */
  enforceRetention(): Promise<void> {
    // One pass at a time: a run that settles during a pass asks for one more after it, since the
    // running pass may have listed the runs before that one settled.
    if (this.retentionQueued) return this.retentionQueued;
    if (!this.retentionRunning) return this.startRetentionPass();
    const queued = this.retentionRunning.then(() => {
      this.retentionQueued = undefined;
      return this.context.disposed() ? undefined : this.startRetentionPass();
    });
    this.retentionQueued = this.context.work.track('enforceRetention', queued);
    return this.retentionQueued;
  }

  private startRetentionPass(): Promise<void> {
    const pass: Promise<void> = this.context.work.track('enforceRetention', this.enforceRetentionWork()).finally(() => {
      if (this.retentionRunning === pass) this.retentionRunning = undefined;
    });
    this.retentionRunning = pass;
    return pass;
  }

  private async enforceRetentionWork(): Promise<void> {
    try {
      const keep = await resolveWorktreeRetention(this.context.repoRoot, this.context.home);
      await reclaimWorktrees(this.context.repoRoot, this.context.store, keep, {
        claim: (run) => this.facade.claimWorktreeReclaim(run.id),
        home: this.context.home,
      });
      if (!this.context.store.unavailable) this.context.sweepBranches?.(keep);
    } catch {
      // retention is best-effort; swallow so terminal transitions never break.
    }
  }
}

export function terminalScratchDisposition(runId: string, run: RunRecord | undefined, reads: {
  active(): boolean; starting(): boolean; queued(): boolean; claimed(): boolean;
  autosaveBlocker(): string | undefined; privateWorkers(): string[] | undefined;
}): 'keep' | 'schedule' | 'remove' {
  if (!run || ['queued', 'running', 'waiting'].includes(run.status)) return 'keep';
  if (reads.active() || reads.starting() || reads.queued() || reads.claimed() || !!reads.autosaveBlocker()) return 'keep';
  const privateWorkers = reads.privateWorkers();
  if (run.delegation?.role === 'worker' || run.delegation?.role === 'invalid' || !privateWorkers || privateWorkers.includes(runId)) return 'schedule';
  return 'remove';
}
