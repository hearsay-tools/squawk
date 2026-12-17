import { ReportsWatch, reportMetadataKey } from './reports-watch.ts';
import { z, type CockpitTaskTab } from '@hearsay-tools/squawk/plugin';
import { artifactIndex, matchesRunSearch, type IndexedArtifact, type ArtifactVersionGroup, type ArtifactCursor } from '@hearsay-tools/squawk/plugin/feature';
import { reportTitle, type ReportsQuery, type ReportsResponse, type Report } from './contract.ts';

const MAX_TAB_TITLE_CHARS = 120;

function tabTitle(row: ArtifactVersionGroup): string {
  const cleaned = reportTitle(row).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const trimmed = [...cleaned].slice(0, MAX_TAB_TITLE_CHARS).join('').trim();
  return trimmed || row.id;
}

const suffixes = ['.htm', '.html'];
const html = (row: IndexedArtifact) => suffixes.some(suffix => row.name.toLowerCase().endsWith(suffix));
const signature = (rows: IndexedArtifact[]) => JSON.stringify(rows.filter(html).sort((a, b) => a.id.localeCompare(b.id)));
const cursorSchema = z.tuple([z.iso.datetime(), z.uuid()]);
type Source = Parameters<typeof artifactIndex>[0];
const instances = new WeakMap<Source, ReportsIndex>();
export function reportsIndex(store: Source): ReportsIndex {
  let index = instances.get(store);
  if (!index) { index = new ReportsIndex(store); instances.set(store, index); }
  return index;
}
const cursor = (row: IndexedArtifact): ArtifactCursor => [row.createdAt, row.id];
const after = (row: IndexedArtifact, before: ArtifactCursor) => row.createdAt < before[0] || (row.createdAt === before[0] && row.id < before[1]);
function parseCursor(raw: string | undefined): ArtifactCursor | undefined | 'invalid' {
  if (!raw) return undefined;
  try { return cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString())); }
  catch { return 'invalid'; }
}
function report(row: ArtifactVersionGroup): Report | null {
  const summary = row.summary;
  if (!summary) return null;
  return {
    id: row.id, runId: row.runId, name: row.name, title: reportTitle(row), createdAt: row.createdAt, size: row.size,
    taskTitle: summary.title, taskStatus: summary.status,
    groupKey: row.groupKey, versionCount: row.versionCount, versionIds: row.versionIds,
  };
}

export class ReportsIndex {
  private changes: ReportsWatch;
  private artifacts: ReturnType<typeof artifactIndex>;
  state() { return this.changes.state(); }
  watch() { return this.changes.watch(); }
  markRead() { this.changes.markRead(); }
  onChange(listener: Parameters<ReportsWatch['onChange']>[0]) { return this.changes.onChange(listener); }
  onContentChange(listener: Parameters<ReportsWatch['onContentChange']>[0]) { return this.changes.onContentChange(listener); }

  constructor(readonly store: Source) {
    const artifacts = this.artifacts = artifactIndex(store);
    const changes: ReportsWatch = this.changes = new ReportsWatch(
      id => artifacts.refresh(id, () => {
        if (!changes.watching()) return false;
        if (changes.due(id)) return true;
        changes.schedule(id);
        return false;
      }),
      before => artifacts.reconcile(true, (id, dirty) => changes.watching() && changes.due(id) && (dirty || changes.quiet(id, before))),
    );
    for (const row of artifacts.groups(suffixes)) {
      const summary = row.summary;
      changes.seed(row.runId, summary ? reportMetadataKey(summary) : undefined);
    }
    artifacts.subscribe({
      run: (summary, live) => changes.run(summary, live, artifacts.forRun(summary.id).some(html)),
      deleted: id => changes.deleted(id),
      closed: () => changes.close(),
      scanned: id => changes.scanned(id),
      changed(id, previous, current, summary) {
        if (signature(previous) !== signature(current)) changes.content(id);
        if (!current.some(html)) changes.forget(id);
        else if (summary) changes.updateMetadata(summary);
        else changes.seed(id);
      },
    });
  }
  start(): void {
    void this.backfill().catch(error => console.warn('[hsq] Artifact backfill failed:', error));
  }
  idle() { return this.artifacts.idle(); }
  backfill() { return this.artifacts.backfill(); }
  reconcile(includeLive = true) { return this.artifacts.reconcile(includeLive); }
  private matchingRows(q: string, runId?: string): ArtifactVersionGroup[] {
    const matches: ArtifactVersionGroup[] = [];
    const warned = new Set<string>();
    for (const row of this.artifacts.groups(suffixes, runId)) {
      const summary = row.summary;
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
    const unfilteredTotal = q || query.runId ? undefined : matches.length;
    const limit = query.limit ?? 50;
    const reports: Report[] = [];
    while (reports.length <= limit) {
      const count = limit + 1 - reports.length;
      const rows = matches.filter(row => !before || after(row, before)).slice(0, count);
      if (!rows.length) break;
      const promoted = await this.collectPageRows(rows, reports, value => { before = value; });
      if (promoted) matches = this.matchingRows(q, query.runId);
    }
    const more = reports.length > limit;
    if (more) reports.pop();
    const last = reports.at(-1);
    return { reports, total: unfilteredTotal ?? matches.length,
      nextCursor: more && last ? Buffer.from(JSON.stringify(cursor(last))).toString('base64url') : null };
  }
  private async collectPageRows(
    rows: readonly ArtifactVersionGroup[],
    reports: Report[],
    advance: (next: ArtifactCursor) => void,
  ): Promise<boolean> {
    for (const row of rows) {
      advance(cursor(row));
      const entry = report(row);
      if (!entry) continue;
      const alive = await this.artifacts.present(row);
      if (alive !== false) reports.push(entry);
      else if (row.versionCount > 1) return true;
    }
    return false;
  }
  async taskTabs(runId: string): Promise<CockpitTaskTab[]> {
    this.markRead();
    await this.artifacts.refresh(runId);
    for (;;) {
      const rows = [...this.artifacts.groups(suffixes, runId)];
      const tabs: CockpitTaskTab[] = [];
      let promoted = false;
      for (const row of rows) {
        const alive = await this.artifacts.present(row);
        if (alive === false) {
          if (row.versionCount > 1) {
            promoted = true;
            break;
          }
          continue;
        }
        tabs.push({
          id: row.id,
          title: tabTitle(row),
          // Newest version first so deterministic truncation preserves the newest 64 IDs.
          matchIds: [...row.versionIds].reverse(),
          target: { kind: 'artifact', artifactId: row.id },
        });
      }
      if (!promoted) return tabs;
    }
  }
}
