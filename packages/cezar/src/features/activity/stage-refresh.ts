import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import { CHECKS_MAX, REFERENCE_STATUS_MAX } from '@hearsay-tools/squawk/plugin/contract/github';
import { isLiveStatus, isOpenWorkerStatus, stagePrKey } from '@hearsay-tools/squawk/plugin/contract/run-predicates';
import type { ActivityDemand } from './demand.ts';
import type { LoadedProject } from './sources.ts';

const INTERVAL = 60_000;
const LIMIT = Math.min(CHECKS_MAX, REFERENCE_STATUS_MAX);
type Resolver = ServerPluginContext['resolveCachedProjectForge'];
type Forge = NonNullable<Awaited<ReturnType<Resolver>>>;
type Store = LoadedProject['store'];

/** A finished parent with an open worker still works. Include the open workers themselves. */
function working(store: Store): Set<string> {
  const ids = new Set<string>();
  for (const run of store.queries.listRunSummaries({ archivedWindow: 0 }).runs) {
    if (run.delegation?.role === 'worker' && isOpenWorkerStatus(run.status)) {
      ids.add(run.delegation.parentRunId);
      ids.add(run.id);
    } else if (isLiveStatus(run.status)) ids.add(run.id);
  }
  return ids;
}

/** A forge without refStatus may still hold results from other readers. */
function heldStatuses(store: Store, forge: Forge, targets: Map<number, string[]>): void {
  const { client, remote } = forge;
  const numbers = [...targets.keys()];
  const states = client.cachedRefStatuses?.(numbers).prs;
  const reads = client.cachedPullRequestReads?.(numbers);
  for (const [number, ids] of targets) {
    const status = states?.[number];
    const { statusAt, merge } = reads?.[number] ?? {};
    for (const id of ids) {
      if (status) {
        const state = status === 'merged' || status === 'closed' ? status : 'open';
        store.stagePrs.observe(id, remote, number, { at: statusAt ?? 0, state });
      }
      if (merge) store.stagePrs.observe(id, remote, number, merge);
    }
  }
}

function targetsOf(store: Store, remote: Forge['remote'], active = working(store), cooling?: Map<number, number>): Map<number, string[]> {
  const targets = new Map<number, string[]>();
  for (const id of active) {
    if (store.claims.runOwnership(id) !== 'held') continue;
    const run = store.getRun(id);
    if (!run || run.stopping) continue;
    for (const pr of run.pullRequests ?? []) {
      if (!store.stagePrs.own(pr, remote)) continue;
      const state = run.stageHistory?.prs?.[stagePrKey(pr)]?.state;
      if (state === 'merged' || (!cooling && state === 'closed')) continue;
      if (state !== 'closed') cooling?.delete(pr.number);
      const ids = targets.get(pr.number) ?? [];
      ids.push(id);
      targets.set(pr.number, ids);
    }
  }
  return targets;
}

/** A single project owns one timer and at most one read. Keep the next eligible time across
 * disconnects, including HTTP-only readers. A short HTTP lease may expire before the next tick. */
class ProjectRefresh {
  private timer: NodeJS.Timeout | undefined;
  private next = 0;
  private busy = false;
  private warned = false;
  private offset = 0;
  private readonly closedUntil = new Map<number, number>();
  private stopped = false;
  private detach: () => void;

  constructor(readonly project: LoadedProject, private demand: ActivityDemand, private resolve: Resolver, remove: () => void) {
    this.detach = project.store.lifecycle.subscribe({ 'store.closed': () => { this.stop(); remove(); } });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.detach();
  }

  private wanted(): boolean {
    return !this.stopped && !this.project.store.isClosed && this.demand.has(this.project.id);
  }

  schedule(): void {
    if (!this.wanted()) {
      clearTimeout(this.timer);
      this.timer = undefined;
      return;
    }
    if (this.busy || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.wanted()) return;
      this.busy = true;
      this.next = performance.now() + INTERVAL;
      void this.refresh().catch(error => {
        if (!this.warned) console.warn(`[hsq] stage refresh failed for project ${this.project.id}; retrying next minute`, error);
        this.warned = true;
      }).finally(() => {
        this.busy = false;
        this.schedule();
      });
    }, Math.max(0, this.next - performance.now())).unref();
  }

  private batch(candidates: Map<number, string[]>): number[] {
    const now = performance.now();
    for (const [number, until] of this.closedUntil) {
      if (!candidates.has(number) || now >= until) this.closedUntil.delete(number);
    }
    // Rotate oversized projects rather than exceed either limit or starve later PRs.
    const numbers = [...candidates.keys()].filter(n => !this.closedUntil.has(n)).sort((a, b) => a - b);
    this.offset = numbers.length <= LIMIT ? 0 : this.offset % numbers.length;
    const batch = numbers.slice(this.offset, this.offset + LIMIT);
    this.offset += batch.length;
    return batch;
  }

  private async statuses(forge: Forge, targets: Map<number, string[]>, prs: number[]): Promise<Set<string> | undefined> {
    const { client, remote } = forge;
    const { store } = this.project;
    if (!client.refStatus) {
      heldStatuses(store, forge, targets);
      return;
    }
    const start = Date.now();
    const answer = await client.refStatus({ prs }, { refresh: true }).catch(() => null);
    if (this.stopped || store.isClosed || !answer?.available || (answer.sync && answer.sync.status !== 'fresh')) return;
    const active = working(store);
    for (const number of prs) {
      const status = answer.prs[number];
      if (!status) continue;
      const state = status === 'merged' || status === 'closed' ? status : 'open';
      for (const id of targets.get(number)!) {
        if (active.has(id)) store.stagePrs.observe(id, remote, number, { at: answer.startedAt ?? start, state });
      }
      if (state === 'closed' && answer.recheckAfterMs) this.closedUntil.set(number, performance.now() + answer.recheckAfterMs);
    }
    return active;
  }

  private async refresh(): Promise<void> {
    const { store, root } = this.project;
    const forge = await this.resolve(root).catch(() => null);
    if (!forge || !this.wanted()) return;
    const candidates = targetsOf(store, forge.remote, working(store), this.closedUntil);
    const prs = this.batch(candidates);
    if (!prs.length) return;
    const active = await this.statuses(forge, candidates, prs);
    if (this.wanted()) await this.checks(forge, prs, active);
  }

  private async checks({ client, remote }: Forge, prs: number[], afterStatus?: Set<string>): Promise<void> {
    if (!client.checks) return;
    const { store } = this.project;
    const targets = targetsOf(store, remote, afterStatus);
    const batch = prs.filter(number => targets.has(number));
    if (!batch.length) return;
    const start = Date.now();
    const answer = await client.checks(batch, { refresh: true }).catch(() => null);
    if (this.stopped || store.isClosed || !answer?.available || (answer.sync && answer.sync.status !== 'fresh')) return;
    const active = working(store);
    for (const number of batch) {
      const checks = answer.checks[number];
      if (checks === undefined) continue;
      for (const id of targets.get(number)!) {
        if (active.has(id)) store.stagePrs.observe(id, remote, number, { checks, at: answer.startedAt ?? start });
      }
    }
  }
}

/** Track only stores the Activity sources loaded. Scheduling never reads git, the store or the
 * forge from a snapshot build. Project removal, server shutdown and demand loss stop the timer. */
export class StageRefresh {
  private readonly projects = new Map<string, ProjectRefresh>();
  private readonly detach: () => void;
  private closed = false;

  constructor(private demand: ActivityDemand, private resolve: Resolver) {
    this.detach = demand.onChange(id => {
      if (id !== undefined) this.projects.get(id)?.schedule();
      else for (const project of this.projects.values()) project.schedule();
    });
  }

  loaded(project: LoadedProject): void {
    if (this.closed || project.store.isClosed) return;
    const prior = this.projects.get(project.id);
    if (prior?.project.store === project.store) return;
    prior?.stop();
    const fresh = new ProjectRefresh(project, this.demand, this.resolve, () => this.projects.delete(project.id));
    this.projects.set(project.id, fresh);
    fresh.schedule();
  }

  release(): void {
    this.closed = true;
    this.detach();
    for (const project of this.projects.values()) project.stop();
    this.projects.clear();
  }
}
