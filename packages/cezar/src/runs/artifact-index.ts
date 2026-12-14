import { z } from 'zod';
import { artifactGroupKey } from '@open-mercato/cezar-contract/artifacts';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import { toRunSummary, type RunSummary } from '@open-mercato/cezar-contract/runs';
import { artifactDirectoryInRunsRoot, artifactRunsRoot, scanArtifactsForIndex, checkArtifactContentForIndex } from '../task-files/artifact-kind.ts';
import { ARTIFACTS_BACKFILL_KEY, type IndexedArtifact, type ArtifactGroup } from './artifact-rows.ts';
import type { RunLifecycleSource } from './lifecycle.ts';
import type { RunAccess, RunLookup, RunPersistence } from './ports.ts';
import type { RunDatabase } from './run-database.ts';
import { parseStoredSummary } from './run-summary-page.ts';

interface Source extends RunLookup {
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
  readonly persistence: Pick<RunPersistence, 'flush' | 'artifactSource'>;
  readonly lifecycle: RunLifecycleSource;
}

export type ArtifactVersionGroup = Omit<ArtifactGroup, 'summary'> & { summary: RunSummary | undefined };

interface Observer {
  run(summary: RunSummary, liveOrSettling: boolean): void;
  deleted(id: string): void;
  closed(): void;
  scanned(id: string): void;
  changed(id: string, previous: IndexedArtifact[], current: IndexedArtifact[], summary?: RunSummary): void;
}

const instances = new WeakMap<Source, ArtifactIndex>();
/** All consumers of a project share its scan queue, including plugins outside the product. */
export function artifactIndex(store: Source): ArtifactIndex {
  const existing = instances.get(store);
  if (existing) return existing;
  const { db, dataDir, openFailure } = store.persistence.artifactSource();
  if (!db) throw openFailure ?? new Error('runs database unavailable');
  const index = new ArtifactIndex(db, store, dataDir);
  instances.set(store, index);
  return index;
}

class ArtifactIndex {
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private projectBackfilled = false;
  private runsRoot?: string;
  private observers = new Set<Observer>();

  constructor(private db: RunDatabase, private store: Source, private dataDir: string) {
    store.persistence.flush();
    const off = store.lifecycle.subscribe({
      'run.created': ({ run }) => this.updated(toRunSummary(store.getRun(run.id) ?? run), false),
      'run.updated': ({ run, before, source }) => {
        // Nested writes can arrive first. Only a conflict carries another writer's authoritative record.
        const latest = source === 'conflict' ? run : store.getRun(run.id) ?? run;
        this.updated(toRunSummary(latest), isLiveStatus(before.status));
      },
      'run.status-changed': ({ run, from, to }) => {
        if (isLiveStatus(from) && !isLiveStatus(to)) {
          void this.refresh(run.id).catch(error => console.warn('[hsq] Artifact settlement failed:', error));
        }
      },
      'run.deleted': ({ runId }) => { for (const listener of this.observers) listener.deleted(runId); },
      'store.closed': () => {
        this.closed = true;
        off();
        for (const listener of this.observers) listener.closed();
        this.observers.clear();
      },
    });
  }
  private updated(summary: RunSummary, wasLive: boolean) {
    for (const listener of this.observers) listener.run(summary, wasLive || isLiveStatus(summary.status));
  }
  subscribe(listener: Observer) {
    this.observers.add(listener);
    return () => { this.observers.delete(listener); };
  }
  private root(): string { return this.runsRoot ??= artifactRunsRoot(this.dataDir); }
  private async storage<T>(runId: string, read: (directory: string) => Promise<T>) {
    try {
      const source = this.store.claims.sourceDataDir(runId);
      return await read(artifactDirectoryInRunsRoot(source === this.dataDir ? this.root() : artifactRunsRoot(source), runId));
    } catch (error) { return { state: 'indeterminate' as const, error }; }
  }
  idle(): Promise<void> { return this.queue; }
  private serial(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => { if (!this.closed) { this.store.persistence.flush(); await work(); } });
    this.queue = next.catch(() => undefined);
    return next;
  }
  async list(): Promise<readonly IndexedArtifact[]> {
    await this.backfill();
    await this.reconcile();
    return this.db.artifacts.list();
  }
  *groups(suffixes: readonly string[], runId?: string): Generator<ArtifactVersionGroup> {
    for (const row of this.db.artifacts.summaries(runId, suffixes)) {
      yield { ...row, summary: parseStoredSummary(row.summary) };
    }
  }
  forRun(id: string) { return this.db.artifacts.forRun(id); }
  backfill(): Promise<void> {
    return this.serial(async () => {
      if (this.db.getMeta(ARTIFACTS_BACKFILL_KEY) && (!this.db.hasProjectSource || this.projectBackfilled)) return;
      let complete = true;
      for (const id of this.db.listIds()) {
        if (this.closed) return;
        if (this.supportedRun(id) && !await this.indexRun(id)) complete = false;
      }
      if (!this.closed && complete) {
        this.db.transaction({ upserts: [], deletes: [], meta: { [ARTIFACTS_BACKFILL_KEY]: new Date().toISOString() } });
        this.projectBackfilled = true;
      }
    });
  }
  private supportedRun(id: string): boolean {
    if (z.uuid().safeParse(id).success) return true;
    this.db.artifacts.deleteRun(id);
    return false;
  }
  refresh(id: string, due: () => boolean = () => true) {
    return this.serial(async () => { if (due() && this.supportedRun(id)) await this.indexRun(id); });
  }
  reconcile(includeLive = true, due: (id: string, dirty: boolean) => boolean = () => true) {
    return this.serial(async () => {
      const dirty = new Set(this.db.artifacts.dirty());
      const ids = new Set(dirty);
      if (includeLive) for (const row of this.db.listLive()) ids.add(row.id);
      for (const id of ids) {
        if (this.closed) return;
        if (due(id, dirty.has(id)) && this.supportedRun(id)) await this.indexRun(id);
      }
    });
  }
  private notify(id: string, previous: IndexedArtifact[]) {
    if (!this.observers.size || this.closed) return;
    const current = this.forRun(id);
    const row = current.length ? this.db.getSummaries([id])[0] : undefined;
    const summary = row && parseStoredSummary(row.summary);
    for (const listener of this.observers) listener.changed(id, previous, current, summary);
  }
  private async indexRun(runId: string): Promise<boolean> {
    for (const listener of this.observers) listener.scanned(runId);
    const previous = this.db.artifacts.forRun(runId);
    const revision = this.db.revisionOf(runId);
    const scan = await this.storage(runId, directory => scanArtifactsForIndex(directory, runId));
    if (scan.state === 'indeterminate') {
      console.warn(`[hsq] Artifact scan could not be completed: ${runId}`, scan.error);
      if (this.closed) return false;
      this.db.artifacts.retry(runId, revision);
      return false;
    }
    const artifacts: IndexedArtifact[] = scan.state === 'read'
      ? scan.value.artifacts
        .map(a => ({ id: a.id, runId: a.runId, name: a.name, ...(a.title === undefined ? {} : { title: a.title }), createdAt: a.createdAt, size: a.size, groupKey: artifactGroupKey(a) }))
      : [];
    const uncertain = scan.state === 'read' ? scan.value.indeterminate : [];
    for (const cached of previous) if (uncertain.includes(cached.id)) artifacts.push(cached);
    const complete = uncertain.length === 0;
    if (!complete) console.warn(`[hsq] Artifact read could not be completed: ${runId}`);
    if (this.closed) return false;
    this.db.artifacts.replace(runId, artifacts, revision, complete);
    this.notify(runId, previous);
    return complete;
  }
  async present(row: IndexedArtifact): Promise<boolean | null> {
    if (this.closed || !this.supportedRun(row.runId)) return false;
    const cached = this.forRun(row.runId).find(item => item.id === row.id);
    if (!cached) return false;
    const check = await this.storage(cached.runId, directory => checkArtifactContentForIndex(directory, cached.runId, cached.id, cached.size));
    if (this.closed) return false;
    if (check.state === 'indeterminate') {
      this.db.artifacts.retry(cached.runId, this.db.revisionOf(cached.runId));
      console.warn(`[hsq] Artifact content could not be checked: ${cached.runId}/${cached.id}`, check.error);
      return null;
    }
    if (check.state === 'read' && check.value) return true;
    const previous = this.forRun(cached.runId);
    this.db.artifacts.drop(cached.id);
    this.notify(cached.runId, previous);
    console.warn(`[hsq] Artifact missing or deleted: ${cached.runId}/${cached.id}`);
    return false;
  }
}
