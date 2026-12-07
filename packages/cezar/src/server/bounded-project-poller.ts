import { projectPaths } from '../project-paths.ts';
import { withProjectAdmission } from './cockpit-ownership.ts';

/**
 * Shared bounded background project poller base class used by `ArchiveOnMergeCoordinator`,
 * `CompletionActionCoordinator`, and `CardAutoClearCoordinator` (max 4 projects per tick,
 * optional per-tick abort budget, `withProjectAdmission` guard, keyset cursors, and backoff).
 */

export interface PollableProject {
  readonly id: string;
  readonly root: string;
  readonly status?: string | undefined;
}

export interface BoundedProjectPollerOptions {
  readonly interval?: number | undefined;
  readonly maxProjectsPerTick?: number | undefined;
  readonly tickTimeoutMs?: number | undefined;
  readonly checkAdmission?: boolean | undefined;
}

export abstract class BoundedProjectPoller<TProject extends PollableProject> {
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private busy = false;
  private stopped = false;
  private generation = 0;
  private abort?: AbortController | undefined;
  private projectCursor = 0;
  private readonly cursors = new Map<string, number>();
  private readonly failures = new Map<string, { count: number; nextAt: number }>();
  private readonly interval: number;
  private readonly maxProjectsPerTick: number;
  private readonly tickTimeoutMs: number | undefined;
  private readonly checkAdmission: boolean;

  constructor(options: BoundedProjectPollerOptions = {}) {
    this.interval = options.interval ?? 60_000;
    this.maxProjectsPerTick = options.maxProjectsPerTick ?? 4;
    this.tickTimeoutMs = options.tickTimeoutMs;
    this.checkAdmission = options.checkAdmission ?? true;
  }

  protected abstract listProjects(): Promise<readonly TProject[]>;
  protected abstract tickProject(project: TProject, signal: AbortSignal, current: () => boolean): Promise<void>;
  protected onPrune(_activeIds: ReadonlySet<string>): void {}
  protected onInvalidate(): void {}
  protected afterTick(): void {}

  protected get isStopped(): boolean { return this.stopped; }
  protected cursorOf(projectId: string): number { return this.cursors.get(projectId) ?? 0; }
  protected setCursor(projectId: string, seq: number): void { this.cursors.set(projectId, seq); }
  protected isBackedOff(projectId: string): boolean { return (this.failures.get(projectId)?.nextAt ?? 0) > Date.now(); }
  protected clearFailure(projectId: string): void { this.failures.delete(projectId); }

  protected recordFailure(projectId: string, maxCapMs = 900_000): void {
    const count = Math.min(5, (this.failures.get(projectId)?.count ?? 0) + 1);
    this.failures.set(projectId, {
      count,
      nextAt: Date.now() + Math.min(maxCapMs, this.interval * 2 ** (count - 1)),
    });
  }

  start(): void {
    if (this.timer || this.busy) return;
    this.stopped = false;
    const poll = async () => {
      await this.tick();
      if (!this.stopped) {
        this.timer = setTimeout(poll, this.interval);
        this.timer.unref?.();
      }
    };
    this.timer = setTimeout(poll, 0);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.invalidate();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  invalidate(): void {
    this.generation++;
    this.abort?.abort();
    this.onInvalidate();
  }

  async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const generation = this.generation;
    const abort = new AbortController();
    this.abort = abort;
    const timeout = this.tickTimeoutMs !== undefined
      ? setTimeout(() => abort.abort(), this.tickTimeoutMs)
      : undefined;
    timeout?.unref?.();
    const current = () => !this.stopped && generation === this.generation && !abort.signal.aborted;
    try {
      const projects = (await this.listProjects()).filter((project) => project.status !== 'missing');
      const ids = new Set(projects.map((project) => project.id));
      for (const id of this.cursors.keys()) {
        if (!ids.has(id)) {
          this.cursors.delete(id);
          this.failures.delete(id);
        }
      }
      this.onPrune(ids);
      if (projects.length && current()) {
        for (let i = 0; i < Math.min(this.maxProjectsPerTick, projects.length) && current(); i++) {
          const project = projects[this.projectCursor++ % projects.length]!;
          const runOne = () => this.tickProject(project, abort.signal, current);
          if (this.checkAdmission) {
            await withProjectAdmission(projectPaths(project.root).write, runOne, () => undefined);
          } else {
            await runOne();
          }
        }
      }
      this.afterTick();
    } catch {
      // A registry outage leaves state untouched until the next bounded poll.
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
      this.abort = undefined;
      this.busy = false;
    }
  }
}
