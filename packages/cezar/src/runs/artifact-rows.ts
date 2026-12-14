import type { DatabaseSync } from 'node:sqlite';

export const ARTIFACTS_BACKFILL_KEY = 'artifacts-backfill-complete';
export const ARTIFACTS_MIGRATION = `
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, name TEXT NOT NULL,
    title TEXT, created_at TEXT NOT NULL, size INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX artifacts_created_at ON artifacts (created_at DESC, id);
  CREATE INDEX artifacts_run_id ON artifacts (run_id);
`;
export const ARTIFACTS_GROUPING_MIGRATION = `
  -- Schema 17 rebuilds the artifacts cache with group_key and clears backfill completion so
  -- ReportsIndex repopulates every owned task's HTML snapshots from disk with canonical group keys.
  DROP TABLE IF EXISTS artifacts;
  CREATE TABLE artifacts (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, name TEXT NOT NULL,
    title TEXT, created_at TEXT NOT NULL, size INTEGER NOT NULL,
    group_key TEXT
  ) STRICT;
  CREATE INDEX artifacts_created_at ON artifacts (created_at DESC, id DESC);
  CREATE INDEX artifacts_run_id ON artifacts (run_id);
  CREATE INDEX artifacts_run_group ON artifacts (run_id, group_key, created_at DESC, id DESC);
  DELETE FROM meta WHERE key = 'reports-backfill-complete';
`;
export interface IndexedArtifact {
  id: string; runId: string; name: string; title?: string | undefined; createdAt: string; size: number; groupKey: string;
}
export type ArtifactGroup = IndexedArtifact & { summary: string; versionCount: number; versionIds: string[] };
export type ArtifactCursor = readonly [string, string];
const instances = new WeakMap<DatabaseSync, ArtifactRows>();
type Execute = <T>(work: () => T) => T;
export function artifactRows(db: DatabaseSync, execute: Execute): ArtifactRows {
  let rows = instances.get(db);
  if (!rows) { rows = new ArtifactRows(db, execute); instances.set(db, rows); }
  return rows;
}
function artifact(row: Record<string, unknown>): IndexedArtifact {
  const id = row.id as string;
  return {
    id,
    runId: row.run_id as string,
    name: row.name as string,
    ...(row.title === null ? {} : { title: row.title as string }),
    createdAt: row.created_at as string,
    size: row.size as number,
    groupKey: (row.group_key as string | null | undefined) ?? id,
  };
}
function parseVersionIds(raw: unknown, fallbackId: string): string[] {
  if (typeof raw !== 'string') return [fallbackId];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 && parsed.every(item => typeof item === 'string') ? parsed : [fallbackId];
  } catch { return [fallbackId]; }
}
function artifactGroup(row: Record<string, unknown>): ArtifactGroup {
  const base = artifact(row);
  const versionIds = parseVersionIds(row.version_ids, base.id);
  const versionCount = typeof row.version_count === 'number' && row.version_count >= 1 ? row.version_count : versionIds.length;
  return { ...base, summary: row.summary as string, versionCount, versionIds };
}

const GROUPED_CTE = `
  WITH selected AS (
    SELECT * FROM artifacts WHERE EXISTS (
      SELECT 1 FROM json_each(?) WHERE value = '' OR lower(substr(name, -length(value))) = lower(value)
    )
  ), grouped AS (
    SELECT a.*,
           COALESCE(a.group_key, a.id) AS eff_group,
           ROW_NUMBER() OVER (
             PARTITION BY a.run_id, COALESCE(a.group_key, a.id)
             ORDER BY a.created_at DESC, a.id DESC
           ) AS rn,
           COUNT(*) OVER (
             PARTITION BY a.run_id, COALESCE(a.group_key, a.id)
           ) AS version_count
    FROM selected a
  )
`;
const GROUPED_SELECT = `
  SELECT g.id, g.run_id, g.name, g.title, g.created_at, g.size, g.eff_group AS group_key,
         g.version_count,
         (SELECT json_group_array(v.id ORDER BY v.created_at ASC, v.id ASC)
            FROM selected v
           WHERE v.run_id = g.run_id AND COALESCE(v.group_key, v.id) = g.eff_group) AS version_ids,
         r.summary
    FROM grouped g
    JOIN runs r ON r.id = g.run_id
`;

/** Prepared once per connection. Only replace() owns a transaction; mark/delete join the run write. */
export class ArtifactRows {
  private statements;
  constructor(private db: DatabaseSync, private execute: Execute) {
    this.statements = {
      live: db.prepare('SELECT live FROM runs WHERE id = ?'),
      exists: db.prepare('SELECT 1 FROM runs WHERE id = ?'),
      mark: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      // Keep reading pending work from homes written before the index included all artifact kinds.
      dirty: db.prepare("SELECT key FROM meta WHERE key >= 'reports-dirty:' AND key < 'reports-dirty;'"),
      clear: db.prepare('DELETE FROM meta WHERE key = ? AND CAST(value AS INTEGER) <= ?'),
      retry: db.prepare(`INSERT INTO meta (key, value) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`),
      clearRun: db.prepare('DELETE FROM meta WHERE key = ?'),
      deleteRun: db.prepare('DELETE FROM artifacts WHERE run_id = ?'),
      drop: db.prepare('DELETE FROM artifacts WHERE id = ?'),
      insert: db.prepare('INSERT INTO artifacts (id, run_id, name, title, created_at, size, group_key) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      count: db.prepare('SELECT COUNT(*) AS total FROM (SELECT 1 FROM artifacts a JOIN runs r ON r.id = a.run_id GROUP BY a.run_id, COALESCE(a.group_key, a.id))'),
      allRaw: db.prepare('SELECT a.* FROM artifacts a JOIN runs r ON r.id = a.run_id ORDER BY a.created_at DESC, a.id DESC'),
      all: db.prepare(`${GROUPED_CTE} ${GROUPED_SELECT} WHERE g.rn = 1 ORDER BY g.created_at DESC, g.id DESC`),
      allForRun: db.prepare(`${GROUPED_CTE} ${GROUPED_SELECT} WHERE g.rn = 1 AND g.run_id = ? ORDER BY g.created_at DESC, g.id DESC`),
      first: db.prepare(`${GROUPED_CTE} ${GROUPED_SELECT} WHERE g.rn = 1 ORDER BY g.created_at DESC, g.id DESC LIMIT ?`),
      page: db.prepare(`${GROUPED_CTE} ${GROUPED_SELECT}
        WHERE g.rn = 1 AND (g.created_at < ? OR (g.created_at = ? AND g.id < ?))
        ORDER BY g.created_at DESC, g.id DESC LIMIT ?`),
      perRun: db.prepare('SELECT * FROM artifacts WHERE run_id = ?'),
    };
  }
  markDirty(id: string, live: boolean, revision: number): void {
    this.execute(() => { if (live || this.statements.live.get(id)?.live === 1) this.statements.mark.run(`reports-dirty:${id}`, String(revision)); });
  }
  retry(id: string, revision?: number): void { this.execute(() => this.statements.retry.run(`reports-dirty:${id}`, String(revision ?? 0), id)); }
  dirty(): string[] { return this.execute(() => this.statements.dirty.all().map(row => { return (row.key as string).slice('reports-dirty:'.length); })); }
  deleteRun(id: string): void { this.execute(() => { this.statements.deleteRun.run(id); this.statements.clearRun.run(`reports-dirty:${id}`); }); }
  drop(id: string): void { this.execute(() => this.statements.drop.run(id)); }
  count(): number { return this.execute(() => this.statements.count.get()!.total as number); }
  page(before: ArtifactCursor | undefined, limit: number, suffixes: readonly string[] = ['']): ArtifactGroup[] {
    return this.execute(() => {
      const filter = JSON.stringify(suffixes);
      const rows = before ? this.statements.page.all(filter, before[0], before[0], before[1], limit) : this.statements.first.all(filter, limit);
      return rows.map(artifactGroup);
    });
  }
  /** Every grouped latest cached row with its task summary, newest first; only one task's rows when `runId` is given. */
  *summaries(runId?: string, suffixes: readonly string[] = ['']): Generator<ArtifactGroup> {
    const filter = JSON.stringify(suffixes);
    const iterator = this.execute(() => runId === undefined ? this.statements.all.iterate(filter) : this.statements.allForRun.iterate(filter, runId));
    for (let next = this.execute(() => iterator.next()); !next.done; next = this.execute(() => iterator.next())) {
      yield artifactGroup(next.value);
    }
  }
  forRun(id: string): IndexedArtifact[] { return this.execute(() => this.statements.perRun.all(id).map(artifact)); }
  list(): IndexedArtifact[] { return this.execute(() => this.statements.allRaw.all().map(artifact)); }
  replace(runId: string, artifacts: readonly IndexedArtifact[], revision?: number, complete = true): void {
    this.execute(() => {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.statements.deleteRun.run(runId);
      if (this.statements.exists.get(runId)) {
        for (const a of artifacts) this.statements.insert.run(a.id, runId, a.name, a.title ?? null, a.createdAt, a.size, a.groupKey);
      }
      if (complete) this.statements.clear.run(`reports-dirty:${runId}`, revision ?? -1);
      else this.retry(runId, revision);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) { try { this.db.exec('ROLLBACK'); } catch { /* Preserve the original write failure. */ } }
      throw error;
    }
    });
  }
}
