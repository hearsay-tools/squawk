import { isDeepStrictEqual } from 'node:util';
import { derivedStage, isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import type { UiToolItem } from '../core/ui-events.ts';
import { worktreeShortstat } from '../git-worktree.ts';
import type { RunEvent, RunRecord, RunStore } from './store.ts';

// Turn end may overtake a stuck read after one gap. Each stat uses a private index;
// if neither temporary location works, git locks the real index and a read may fail.
const GAP = 10_000;
const LONG_COMMAND = 60_000;
const BOUNDARIES = new Set(['turn.started', 'turn.completed', 'session.started', 'session.ended']);
const WRITES = new Set(['execute', 'edit', 'move', 'delete']);

/** Only canonical tool kinds, also for native children. A completion may be the first event. */
export function fileTool(event: Pick<RunEvent, 'type'> & { item?: unknown }): UiToolItem | undefined {
  if (event.type !== 'item.started' && event.type !== 'item.updated' && event.type !== 'item.completed') return;
  const item = event.item as UiToolItem | undefined;
  return item?.kind === 'tool' && WRITES.has(item.toolKind) ? item : undefined;
}

type ReadKind = 'probe' | 'end' | 'report';

type Queue = { task: Promise<void>; issued: number; floor: number };

function beforeEnd(prior: Promise<void>, invalidate: () => void): Promise<void> {
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      invalidate();
      resolve();
    }, GAP).unref();
    void prior.then(() => { clearTimeout(timer); resolve(); });
  });
}

class Turn {
  readonly commands = new Set<string>();
  minute: NodeJS.Timeout | undefined;
  trailing: NodeJS.Timeout | undefined;
  busy = false;
  pending = false;
  found = false;

  clear(): void {
    clearTimeout(this.minute);
    clearTimeout(this.trailing);
    this.commands.clear();
  }
}

function planning(run: RunRecord | undefined): boolean {
  return !!run?.worktreePath && run.status === 'running' && !run.stopping &&
    (run.workflowDef?.steps.length ?? 0) <= 1 && derivedStage(run) === 'plan';
}

/** One queue per task for probes, reports and turn-end bookkeeping. A cancelled read still
 *  owns its slot until git returns. The turn token fences probes, not the final stat. */
export class StageFiles {
  private readonly turns = new Map<string, Turn>();
  private readonly nextProbe = new Map<string, number>();
  private readonly reads = new Map<string, Queue>();

  constructor(private readonly store: RunStore) {
    store.lifecycle.subscribe({
      'run.event': ({ runId, event, synthetic }) => { if (!synthetic) this.observe(runId, event); },
      'run.updated': ({ run, source }) => {
        if (source === 'conflict' || !isLiveStatus(run.status)) this.nextProbe.delete(run.id);
        if (!this.turns.has(run.id)) return;
        if (source === 'conflict' || run.stopping || run.status !== 'running') this.drop(run.id);
        else if (run.diffStat?.files) this.found(run.id);
      },
      'run.deleted': ({ runId }) => { this.nextProbe.delete(runId); this.drop(runId); },
      'store.closed': () => { this.nextProbe.clear(); for (const id of this.turns.keys()) this.drop(id); },
    });
  }

  private drop(id: string): void {
    this.turns.get(id)?.clear();
    this.turns.delete(id);
  }

  private found(id: string): void {
    const turn = this.turns.get(id);
    if (!turn) return;
    turn.found = true;
    turn.clear();
  }

  private observe(id: string, event: RunEvent): void {
    if (BOUNDARIES.has(event.type)) return this.drop(id);
    const item = fileTool(event);
    if (!item || this.turns.get(id)?.found) return;
    const turn = this.turns.get(id) ?? new Turn();
    if (event.type === 'item.completed') turn.commands.delete(item.id);
    if (!planning(this.store.getRun(id))) return;
    this.turns.set(id, turn);
    if (event.type === 'item.completed') this.request(id, turn);
    else if (item.toolKind === 'execute') {
      turn.commands.add(item.id);
      this.minute(id, turn);
    }
  }

  private minute(id: string, turn: Turn): void {
    if (turn.minute || !turn.commands.size || turn.found) return;
    turn.minute = setTimeout(() => {
      turn.minute = undefined;
      if (!turn.commands.size) return;
      this.request(id, turn);
      this.minute(id, turn);
    }, LONG_COMMAND).unref();
  }

  private request(id: string, turn: Turn): void {
    turn.pending = true;
    if (turn.busy || turn.trailing) return;
    const delay = (this.nextProbe.get(id) ?? 0) - performance.now();
    if (delay > 0) {
      turn.trailing = setTimeout(() => {
        turn.trailing = undefined;
        this.request(id, turn);
      }, delay).unref();
      return;
    }
    turn.busy = true;
    turn.pending = false;
    const valid = () => this.turns.get(id) === turn && !turn.found && planning(this.store.getRun(id)) && this.store.claims.runOwnership(id) === 'held';
    void this.refresh(id, 'probe', valid).finally(() => {
      turn.busy = false;
      if (turn.pending && valid()) this.request(id, turn);
    });
  }

  refresh(id: string, kind: ReadKind, valid: () => boolean): Promise<void> {
    const queue = this.reads.get(id) ?? { task: Promise.resolve(), issued: 0, floor: 0 };
    const prior = queue.task;
    const sequence = ++queue.issued;
    // Invalidate every older read, even across a queued end. Its timer must never undo
    // a newer report's fence if that report gives up waiting for git.
    const invalidate = () => { queue.floor = Math.max(queue.floor, sequence); };
    if (kind === 'report') invalidate();
    const bounded = kind === 'end' && sequence > 1;
    const wait = bounded ? beforeEnd(prior, invalidate) : prior;
    const current = () => sequence >= queue.floor && !this.store.isClosed && valid() && this.store.claims.runOwnership(id) === 'held';
    const task = wait.then(() => this.read(id, kind, current))
      .catch(() => { /* Git and checkpoint failures must not stop a turn or a report. */ });
    // Only the end caller may return early. A probe must wait for both physical reads.
    const drained = bounded ? Promise.all([prior, task]).then(() => {}) : task;
    queue.task = drained;
    this.reads.set(id, queue);
    void drained.then(() => {
      if (this.reads.get(id)?.task === drained) this.reads.delete(id);
    });
    return task;
  }

  private async read(id: string, kind: ReadKind, valid: () => boolean): Promise<void> {
    if (!valid()) return;
    const run = this.store.getRun(id);
    if (!run?.worktreePath) return;
    const turn = this.turns.get(id);
    if (turn && kind === 'probe') {
      turn.pending = false;
      this.nextProbe.set(id, performance.now() + GAP);
    }
    const { worktreePath, baseBranch, branch, startedAt } = run;
    // A review can repoint its worktree. Branch and start time keep the reviewed branch's
    // own commits out of this task's diff (open-mercato/cezar#751).
    const diffStat = await worktreeShortstat(worktreePath, baseBranch ?? 'HEAD', { taskBranch: branch, runStartedAt: startedAt });
    if (!valid()) return;
    const current = this.store.getRun(id);
    if (current?.worktreePath !== worktreePath || current.branch !== branch || current.baseBranch !== baseBranch) return;
    if (!diffStat) {
      if (kind === 'end') this.store.eventLog.appendEvent(id, { type: 'note', message: 'diff stat unavailable — git diff --shortstat failed in the worktree' });
      return;
    }
    if (kind === 'probe' && !diffStat.files && !diffStat.repointed) return;
    if (kind === 'end' || !isDeepStrictEqual(current.diffStat, diffStat)) this.store.updateRun(id, { diffStat });
  }
}
