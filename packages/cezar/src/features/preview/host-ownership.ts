import { resolve } from 'node:path';
import type { RunLookup } from '../../runs/ports.ts';
import type { RunContext } from './host.ts';

/**
 * Who may act on a run's Preview (spec 2026-12-12-empty-layer-baseline "Preview lifetime"): the
 * execution a settled end belongs to, and the checkouts a removal is going ahead on. The host
 * reads both before it admits new work.
 */

/** The checkout a removal goes ahead on (`runs/removal-slots.ts`). */
export type PreviewRemovalTarget = { runId: string; worktreePath: string };

/** Run statuses an execution settles in: a pane's automatic resume never restarts Preview there. */
export const SETTLED_STATUSES: ReadonlySet<string> = new Set(['review', 'done', 'failed', 'cancelled']);

/** The execution a run is on: a worker's own revision, else the task's. */
export function executionRevision(run: ReturnType<RunLookup['getRun']>): number {
  return (run?.delegation?.role === 'worker' ? run.delegation.executionRevision : run?.executionRevision) ?? 0;
}

/** The highest execution revision whose settled end each run (by data dir) already applied. */
export class SettledEnds {
  private readonly through = new Map<string, number>();

  /** True the first time an end of `revision` or newer arrives; a duplicate or older end is false. */
  admit(dataDir: string, runId: string, revision: number): boolean {
    const key = `${dataDir}\0${runId}`;
    if ((this.through.get(key) ?? -1) >= revision) return false;
    this.through.set(key, revision);
    return true;
  }

  /** The run's history is gone. */
  forget(dataDir: string, runId: string): void {
    this.through.delete(`${dataDir}\0${runId}`);
  }
}

/** Checkouts a removal is going ahead on, by resolved path. */
export class RemovalFences {
  private readonly removing = new Map<string, number>();

  /** Fence `worktreePath` until the returned end runs; a second end does nothing. */
  begin(worktreePath: string): () => void {
    const path = resolve(worktreePath);
    this.removing.set(path, (this.removing.get(path) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.removing.get(path) ?? 1) - 1;
      if (left > 0) this.removing.set(path, left);
      else this.removing.delete(path);
    };
  }

  has(worktreePath: string): boolean {
    return this.removing.has(resolve(worktreePath));
  }
}

/** Whether the run's current execution ended settled: a pane's automatic resume shows that. */
export function executionSettled(ctx: Pick<RunContext, 'runId' | 'store'>): boolean {
  const run = ctx.store.getRun(ctx.runId);
  return !!run && SETTLED_STATUSES.has(run.status);
}
