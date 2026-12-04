import { ReportsWatch, reportMetadataKey } from './reports-watch.ts';
import { z } from 'zod';
import { artifactGroupKey } from '@open-mercato/cezar-contract/artifacts';
import { matchesRunSearch } from '@open-mercato/cezar-contract/run-search';
import { reportTitle } from '@open-mercato/cezar-contract/report-title';
import type { ReportsQuery, ReportsResponse, Report } from '@open-mercato/cezar-contract/reports';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import type { RunDatabase } from '../../runs/run-database.ts';
import { REPORTS_BACKFILL_KEY, type IndexedArtifact, type ReportRow, type ReportCursor } from '../../runs/report-rows.ts';
import { parseStoredSummary } from '../../runs/run-summary-page.ts';
import type { RunLifecycleEvents, RunLifecycleSource } from '../../runs/lifecycle.ts';
import type { RunAccess, RunLookup, RunPersistence } from '../../runs/ports.ts';
import type { RunRecord } from '../../runs/store.ts';
import { artifactDirectoryInRunsRoot, artifactRunsRoot, scanArtifactsForIndex, checkArtifactContentForIndex } from '../../task-files/artifact-kind.ts';

export { REPORTS_BACKFILL_KEY } from '../../runs/report-rows.ts';
const cursorSchema = z.tuple([z.iso.datetime(), z.uuid()]);
/** What the index reads from a run store: its database, a run's record and files, the write-out
 *  before a read, and the lifecycle whose run changes drive the report watch. */
export interface ReportsStore extends RunLookup {
  readonly claims: Pick<RunAccess, 'sourceDataDir'>;
  readonly persistence: Pick<RunPersistence, 'flush' | 'reportSource'>;
  readonly lifecycle: RunLifecycleSource;
}
const instances = new WeakMap<ReportsStore, ReportsIndex>();
export function reportsIndex(store: ReportsStore): ReportsIndex {
  const { db, dataDir, openFailure } = store.persistence.reportSource();
  if (!db) throw openFailure ?? new Error('runs database unavailable');
  let index = instances.get(store);
  if (!index) { index = new ReportsIndex(db, store, dataDir); instances.set(store, index); }
  return index;
}
const cursor = (row: IndexedArtifact): ReportCursor => [row.createdAt, row.id];
const after = (row: IndexedArtifact, before: ReportCursor) => row.createdAt < before[0] || (row.createdAt === before[0] && row.id > before[1]);
function parseCursor(raw: string | undefined): ReportCursor | undefined | 'invalid' {
  if (!raw) return undefined;
  try { return cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString())); }
  catch { return 'invalid'; }
}
function report(row: ReportRow): Report | null {
  const summary = parseStoredSummary(row.summary);
  if (!summary) return null;
  return {
    id: row.id, runId: row.runId, name: row.name, title: reportTitle(row), createdAt: row.createdAt, size: row.size,
    taskTitle: summary.title, taskStatus: summary.status,
    groupKey: row.groupKey, versionCount: row.versionCount, versionIds: row.versionIds,
  };
}

export class ReportsIndex {
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private started = false;
  private projectBackfilled = false;
  private runsRoot?: string;
  private changes: ReportsWatch;
  private settlements = new Set<string>();
  state() { return this.changes.state(); }
  watch() { return this.changes.watch(); }
  markRead() { this.changes.markRead(); }
  onChange(listener: Parameters<ReportsWatch['onChange']>[0]) { return this.changes.onChange(listener); }


  private root(): string { return this.runsRoot ??= artifactRunsRoot(this.dataDir); }
  private async storage<T>(runId: string, read: (directory: string) => Promise<T>) {
    try {
      // A fallback run and a task the project move left in `.ai/cezar/` keep their artifacts there.
      const source = this.store.claims.sourceDataDir(runId);
      return await read(artifactDirectoryInRunsRoot(source === this.dataDir ? this.root() : artifactRunsRoot(source), runId));
    }
    catch (error) { return { state: 'indeterminate' as const, error }; }
  }

  constructor(private db: RunDatabase, private store: ReportsStore, private dataDir: string) {
    this.changes = new ReportsWatch(
      id => this.serial(async () => {
        if (!this.changes.watching()) return;
        if (!this.changes.due(id)) { this.changes.schedule(id); return; }
        this.store.persistence.flush(); await this.indexRun(id); this.settlements.delete(id);
      }),
      before => this.serial(async () => {
        if (!this.changes.watching()) return;
        this.store.persistence.flush();
        const ids = new Set(this.db.reports.dirty());
        for (const row of this.db.listLive()) if (this.changes.quiet(row.id, before)) ids.add(row.id);
        for (const id of ids) if (this.changes.due(id) && this.supportedRun(id)) await this.indexRun(id);
      }),
      () => {
        // Closing the last shelf must not cancel the existing terminal reconciliation guarantee.
        if (this.settlements.size) {
          this.settlements.clear();
          void this.reconcile(false).catch(error => console.warn(`[hsq] Reports settlement failed:`, error));
        }
      },
    );
    store.persistence.flush();
    for (const row of db.reports.summaries()) {
      const summary = parseStoredSummary(row.summary);
      this.changes.seed(row.runId, summary ? reportMetadataKey(summary) : undefined);
    }
    const unsubscribe = store.lifecycle.subscribe({
      'run.created': ({ run }) => this.watchRun(store.getRun(run.id) ?? run, false),
      'run.updated': ({ run, before, source }) => this.watchRun(source === 'conflict' ? run : store.getRun(run.id) ?? run, isLiveStatus(before.status)),
      'run.status-changed': this.onStatusChanged,
      'run.deleted': ({ runId }) => this.changes.deleted(runId),
      'store.closed': () => { this.closed = true; this.changes.close(); unsubscribe(); },
    });
  }

  /** The record as it stands now goes to the watch, not the write's snapshot: an earlier listener's
   *  nested write of the run reaches the index first. A conflict's payload is the other writer's record. */
  private watchRun(run: RunRecord, wasLive: boolean): void {
    this.changes.run(run, isLiveStatus(run.status) || wasLive, this.db.reports.forRun(run.id).length > 0);
  }

  /** A run that left the live set: its final scan, now or when the last shelf closes. */
  private onStatusChanged = ({ run, from, to }: RunLifecycleEvents['run.status-changed']): void => {
    if (!isLiveStatus(from) || isLiveStatus(to)) return;
    if (this.changes.watching()) this.settlements.add(run.id);
    else if (this.started) void this.reconcile(false, run.id).catch(error => console.warn(`[hsq] Reports reconciliation failed:`, error));
  };

  /** Only the post-listen boot hook and already-served lazy contexts call this. */
  start(): void {
    this.started = true;
    void this.backfill().catch(error => console.warn(`[hsq] Reports backfill failed:`, error));
  }
  /** Settles once the scans queued so far end. */
  idle(): Promise<void> { return this.queue; }
  private serial(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(async () => { if (!this.closed) await work(); });
    this.queue = next.catch(() => undefined);
    return next;
  }
  backfill(): Promise<void> {
    return this.serial(async () => {
      this.store.persistence.flush();
      if (this.db.getMeta(REPORTS_BACKFILL_KEY) && (!this.db.hasProjectSource || this.projectBackfilled)) return;
      let complete = true;
      for (const id of this.db.listIds()) {
        if (this.supportedRun(id) && !await this.indexRun(id)) complete = false;
      }
      if (!this.closed && complete) {
        this.db.transaction({ upserts: [], deletes: [], meta: { [REPORTS_BACKFILL_KEY]: new Date().toISOString() } });
        this.projectBackfilled = true;
      }
    });
  }
  private supportedRun(id: string): boolean {
    if (z.uuid().safeParse(id).success) return true;
    this.db.reports.deleteRun(id); // Legacy task IDs cannot own published snapshots or retry markers.
    return false;
  }
  reconcile(includeLive = true, settledId?: string): Promise<void> {
    return this.serial(async () => {
      this.store.persistence.flush();
      const ids = new Set(this.db.reports.dirty());
      if (includeLive) for (const row of this.db.listLive()) ids.add(row.id);
      if (settledId) ids.add(settledId);
      for (const id of ids) if (this.supportedRun(id)) await this.indexRun(id);
    });
  }
  private async indexRun(runId: string): Promise<boolean> {
    if (!this.supportedRun(runId)) return true;
    this.changes.scanned(runId);
    const previous = this.db.reports.forRun(runId);
    const revision = this.db.revisionOf(runId);
    const scan = await this.storage(runId, directory => scanArtifactsForIndex(directory, runId));
    if (scan.state === 'indeterminate') {
      console.warn(`[hsq] Report scan could not be completed: ${runId}`, scan.error);
      if (this.closed) return false;
      this.db.reports.retry(runId, revision);
      return false;
    }
    const artifacts: IndexedArtifact[] = scan.state === 'read'
      ? scan.value.artifacts
        .filter(a => /\.html?$/i.test(a.name))
        .map(a => ({ id: a.id, runId: a.runId, name: a.name, ...(a.title === undefined ? {} : { title: a.title }), createdAt: a.createdAt, size: a.size, groupKey: artifactGroupKey(a) }))
      : [];
    const uncertain = scan.state === 'read' ? scan.value.indeterminate : [];
    for (const cached of previous) if (uncertain.includes(cached.id)) artifacts.push(cached);
    const complete = uncertain.length === 0;
    if (!complete) console.warn(`[hsq] Report read could not be completed: ${runId}`);
    if (this.closed) return false;
    this.db.reports.replace(runId, artifacts, revision, complete);
    const current = this.db.reports.forRun(runId);
    const stable = (rows: IndexedArtifact[]) => JSON.stringify(rows.slice().sort((a, b) => a.id.localeCompare(b.id)));
    if (stable(previous) !== stable(current)) this.changes.content();
    if (current.length) {
      const row = this.db.getSummaries([runId])[0];
      const summary = row && parseStoredSummary(row.summary);
      if (summary) this.changes.updateMetadata(summary);
      else this.changes.seed(runId);
    } else this.changes.forget(runId);
    const kept = new Set(artifacts.map(a => a.id));
    for (const missing of previous) if (!kept.has(missing.id)) console.warn(`[hsq] Report missing or deleted: ${runId}/${missing.id}`);
    return complete;
  }
  private async present(row: ReportRow): Promise<boolean | null> {
    if (!this.supportedRun(row.runId)) return false;
    const check = await this.storage(row.runId, directory => checkArtifactContentForIndex(directory, row.runId, row.id, row.size));
    if (check.state === 'indeterminate') {
      this.db.reports.retry(row.runId, this.db.revisionOf(row.runId));
      console.warn(`[hsq] Report content could not be checked: ${row.runId}/${row.id}`, check.error);
      return null;
    }
    if (check.state === 'read' && check.value) return true;
    this.db.reports.drop(row.id);
    if (!this.db.reports.forRun(row.runId).length) this.changes.forget(row.runId);
    this.changes.content();
    console.warn(`[hsq] Report missing or deleted: ${row.runId}/${row.id}`);
    return false;
  }
  private matchingRows(q: string, runId?: string): ReportRow[] {
    const matches: ReportRow[] = [];
    const warned = new Set<string>();
    for (const row of this.db.reports.summaries(runId)) {
      const summary = parseStoredSummary(row.summary);
      if (!summary) {
        if (!warned.has(row.runId)) console.warn(`[hsq] Report source task could not be read: ${row.runId}`);
        warned.add(row.runId);
        continue;
      }
      if (!q || reportTitle(row).toLowerCase().includes(q) || row.name.toLowerCase().includes(q) || matchesRunSearch(summary, q, { scope: 'stored' })) matches.push(row);
    }
    return matches;
  }
  async list(query: ReportsQuery): Promise<ReportsResponse | { error: string }> {
    const parsedBefore = parseCursor(query.before);
    if (parsedBefore === 'invalid') return { error: 'before is not a cursor this server wrote' };
    let before = parsedBefore;
    await this.backfill();
    await this.reconcile();
    const q = query.q?.trim().toLowerCase() ?? '';
    let matches = this.matchingRows(q, query.runId);
    const filtered = q !== '' || query.runId !== undefined;
    const limit = query.limit ?? 50;
    const reports: Report[] = [];
    const emitted = new Set<string>();
    while (reports.length <= limit) {
      const count = limit + 1 - reports.length;
      const rows = filtered ? matches.filter(row => !before || after(row, before)).slice(0, count) : this.db.reports.page(before, count);
      if (!rows.length) break;
      const refresh = await this.collectPageRows(rows, q, filtered, emitted, reports, value => { before = value; });
      if (refresh) matches = this.matchingRows(q, query.runId);
    }
    const more = reports.length > limit;
    if (more) reports.pop();
    const last = reports.at(-1);
    return { reports, total: matches.length,
      nextCursor: more && last ? Buffer.from(JSON.stringify(cursor(last))).toString('base64url') : null };
  }
  private async collectPageRows(
    rows: readonly ReportRow[],
    q: string,
    filtered: boolean,
    emitted: Set<string>,
    reports: Report[],
    advance: (next: ReportCursor) => void,
  ): Promise<boolean> {
    for (const row of rows) {
      advance(cursor(row));
      const key = `${row.runId}\0${row.groupKey}`;
      if (emitted.has(key)) continue;
      const entry = report(row);
      const alive = entry ? await this.present(row) : false;
      if (entry && alive !== false) {
        emitted.add(key);
        reports.push(entry);
        continue;
      }
      if (alive === false && row.versionCount > 1) {
        const fallback = await this.promoteSurvivingVersion(row.runId, row.groupKey, q);
        if (fallback) { emitted.add(key); reports.push(fallback); }
        if (filtered) return true;
      }
    }
    return false;
  }
  private matchesQueryRow(row: ReportRow, q: string): boolean {
    if (!q) return true;
    const summary = parseStoredSummary(row.summary);
    return Boolean(summary && (reportTitle(row).toLowerCase().includes(q) || row.name.toLowerCase().includes(q) || matchesRunSearch(summary, q, { scope: 'stored' })));
  }
  private async promoteSurvivingVersion(runId: string, groupKey: string, q: string): Promise<Report | null> {
    for (;;) {
      const candidate = this.db.reports.latestForGroup(runId, groupKey);
      if (!candidate) return null;
      const entry = report(candidate);
      if (!entry) return null;
      if (await this.present(candidate) === false) continue;
      return this.matchesQueryRow(candidate, q) ? entry : null;
    }
  }
}
