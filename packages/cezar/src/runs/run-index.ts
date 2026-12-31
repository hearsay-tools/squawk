import { finishedTotal, storedFinished, type FinishedTotal } from './finished-since.ts';
import { cachedRunIndex } from './run-index-cache.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSummarySchema, toRunSummary, type RunSummary } from '@open-mercato/cezar-contract/runs';

import { RUNS_DB_FILE, RUNS_IMPORT_COMPLETE_KEY, RunDatabase, type RunSummaryRow } from './run-database.ts';
import { LEGACY_INDEX_FILE } from './legacy-index.ts';
import { upgradeLegacyNotify } from './legacy-run-rows.ts';
import { openWorkerLinks, openWorkersByRoot } from './open-workers.ts';
import { decodeRunRecord, parseRunRecords, type RunRecord } from './run-decode.ts';
import type { RepoHandle } from './store.ts';
import { LOAD_REPAIR_SQL } from './store-open.ts';
import { reconcileLoadedRun } from './loaded-run-exits.ts';
import { mayRescopeRow, repoScopeMetaKey, rescopeRun } from './run-references.ts';
import { matchesRunSearch, searchTokens, sqlPrefilterTokens } from '@open-mercato/cezar-contract/run-search';

/** A cold project's runs as list rows, and whether older archived roots were left out. */
export interface ColdRunIndex {
  runs: RunSummary[];
  truncated: boolean;
  /** True when reading the cold store or a fallback source failed. */
  unreadable?: boolean;
  /** The open workers of each root, with `roots`. Absent when they could not be read. */
  openWorkers?: Record<string, string[]> | undefined;
}

/** How many archived root runs the run lists carry per project (#864): `GET /run-summaries?archived=recent`
 *  and `GET /workspace/runs-index`. Unarchived runs are never cut; older archived runs page in
 *  through `GET /run-summaries/archived` and the workspace search. */
export const ARCHIVED_WINDOW = 200;

const EMPTY: ColdRunIndex = { runs: [], truncated: false };

/** Projects whose unreadable rows this process has already reported: ⌘K reads the index on every
 *  keystroke's request, and one warning per project is enough. */
const reportedUnreadable = new Set<string>();

/**
 * Read project history without ownership or recovery side effects. Prefer completed SQLite
 * imports; never fall back to stale JSON when that database is unreadable. Share run decoding
 * and normalization with the store.
 */
export function readRunIndexFromDisk(
  dataDir: string,
  options: { handle?: RepoHandle | null | undefined; archivedWindow?: number; roots?: boolean } = {},
): ColdRunIndex {
  let unreadable = false;
  const index = cachedRunIndex(dataDir, options, (failed) => {
    const onFailed = (): void => {
      unreadable = true;
      failed();
    };
    return readCold(
      dataDir,
      EMPTY,
      (db) => {
        const window = readDatabase(db, dataDir, options);
        if (!options.roots) return window;
        try {
          return { ...window, openWorkers: openWorkersByRoot(db.listOpenWorkers()) };
        } catch {
          // The rows are good. Only `failed`: the answer is not cached, so the next read asks again.
          failed();
          return window;
        }
      },
      () => readLegacyIndex(dataDir, options, onFailed),
      onFailed,
    );
  });
  return unreadable ? { ...index, unreadable: true } : index;
}

/**
 * A cold project's ROOT runs, archived or not, that match `query` (`matchesRunSearch`), newest
 * first: at most `limit`, and whether more matched. The workspace search behind ⌘K (#864), with
 * the same side-effect-free contract as `readRunIndexFromDisk`.
 */
export function searchRunIndexFromDisk(
  dataDir: string,
  query: string,
  options: { handle?: RepoHandle | null | undefined; limit: number },
): ColdRunIndex {
  return readCold(dataDir, EMPTY, (db) => searchDatabase(db, dataDir, query, options), () => {
    const { runs } = readLegacyIndex(dataDir, options);
    return firstMatches(runs.filter((run) => run.delegation?.role !== 'worker'), query, options.limit);
  });
}

export function readFinishedSince(dataDir: string, since: number): FinishedTotal | null {
  return readCold<FinishedTotal | null>(dataDir, null, db => storedFinished(db, since), () => {
    const file = join(dataDir, LEGACY_INDEX_FILE);
    if (!existsSync(file)) return { count: 0 };
    const records = parseRunRecords(JSON.parse(readFileSync(file, 'utf8')));
    return records.success ? finishedTotal(records.data, since) : null;
  });
}

/** The source rule both readers share: an imported `runs.db` is the only source, a `runs.db` that
 *  cannot be read contributes `empty`, and before the import the legacy `runs.json` is read. */
function readCold<T>(dataDir: string, empty: T, fromDatabase: (db: RunDatabase) => T, fromLegacy: () => T, failed?: () => void): T {
  let db: RunDatabase | null = null;
  try {
    db = RunDatabase.openReadOnly(join(dataDir, RUNS_DB_FILE));
  } catch {
    failed?.();
    db?.close();
    return empty;
  }
  if (db) {
    try {
      if (db.getMeta(RUNS_IMPORT_COMPLETE_KEY) !== undefined) return fromDatabase(db);
    } catch {
      failed?.();
      return empty;
    } finally {
      db.close();
    }
  }
  return fromLegacy();
}

/** The newest `limit` of `runs` that match, and whether another one did. */
function firstMatches(runs: readonly RunSummary[], query: string, limit: number): ColdRunIndex {
  const matched: RunSummary[] = [];
  for (const run of runs) {
    if (!matchesRunSearch(run, query)) continue;
    if (matched.length === limit) return { runs: matched, truncated: true };
    matched.push(run);
  }
  return { runs: matched, truncated: false };
}

/** `runs` (newest first) with archived roots past `archivedWindow` cut, and whether any were. */
function applyWindow<T extends { archived: boolean }>(runs: T[], archivedWindow: number | undefined): { runs: T[]; truncated: boolean } {
  if (archivedWindow === undefined) return { runs, truncated: false };
  let archived = 0;
  const kept = runs.filter((run) => !run.archived || ++archived <= archivedWindow);
  return { runs: kept, truncated: archived > archivedWindow };
}

function readDatabase(db: RunDatabase, dataDir: string, { handle, archivedWindow, roots }: { handle?: RepoHandle | null | undefined; archivedWindow?: number; roots?: boolean }): ColdRunIndex {
  // One archived root past the window is how "there are older ones" is known without counting.
  const rows = archivedWindow === undefined ? db.listSummaries() : db.listWindowSummaries(archivedWindow + 1, { roots });
  return applyWindow(projectRows(db, rows, dataDir, handle), archivedWindow);
}

function searchDatabase(db: RunDatabase, dataDir: string, query: string, { handle, limit }: { handle?: RepoHandle | null | undefined; limit: number }): ColdRunIndex {
  // Match on the stored summary first, so only candidates pay for a decode; each candidate is
  // projected and matched again, because reading it cold can drop a foreign
  // reference it matched on. The scan stops at one match past the limit counted AFTER that, so
  // dropped candidates can never use up the cap and hide an older real match (#864 review).
  const matched: RunSummary[] = [];
  // Repair can introduce an issue number or URL, but cannot introduce an unrelated prose word.
  const repairIssueAttribution = searchTokens(query).some(token =>
    /^#?\d+$/.test(token) || /(?:^|\/)issues\/\d+/i.test(token));
  // Share repair reads without projecting beyond the first extra match. Bound memory even
  // for callers asking for a large page.
  const pending: RunSummaryRow[] = [];
  function flush(): void {
    if (!pending.length) return;
    for (const projected of projectRows(db, pending, dataDir, handle)) {
      if (matchesRunSearch(projected, query)) matched.push(projected);
    }
    pending.length = 0;
  }
  db.visitRootSummaries(sqlPrefilterTokens(query), (row) => {
    const summary = parseSummary(row.summary);
    // A pending link may show once the row is projected.
    if (summary !== undefined && !rowMoves(db, row, summary, handle) && (!repairIssueAttribution || summary.markerRefs?.issue === undefined) && !matchesRunSearch(summary, query)) return true;
    pending.push(row);
    if (pending.length >= Math.min(64, limit + 1 - matched.length)) flush();
    return matched.length <= limit;
  }, { includeIssueMarked: repairIssueAttribution });
  flush();
  return matched.length > limit ? { runs: matched.slice(0, limit), truncated: true } : { runs: matched, truncated: false };
}

/** `mayRescopeRow` for a reader; one without a scope shows the row as it is stored. */
function rowMoves(db: RunDatabase, row: RunSummaryRow, summary: RunSummary, handle: RepoHandle | null | undefined): boolean {
  return handle !== undefined && mayRescopeRow(row, summary, handle, () => handle ? db.getMeta(repoScopeMetaKey(handle, row.id)) : undefined);
}

/** Rows as list rows: the stored summary when reading cold cannot change it, else the decoded
 *  record projected as the store would. The store's own selection (`LOAD_REPAIR_SQL`, and
 *  `mayRescopeRow` with a handle) decides which rows those are. A row that decodes to
 *  nothing is left out. */
function projectRows(db: RunDatabase, rows: readonly RunSummaryRow[], dataDir: string, handle?: RepoHandle | null): RunSummary[] {
  const summaries = rows.map((row) => parseSummary(row.summary));
  const repaired = new Set(rows.length === 0 ? [] : db.listKeysWhere(
    `id IN (SELECT value FROM json_each(?)) AND (${LOAD_REPAIR_SQL})`,
    [JSON.stringify(rows.map((row) => row.id))],
  ).map((key) => key.id));
  const decode = rows.map((row, i) => {
    const summary = summaries[i];
    return summary === undefined || repaired.has(row.id) || rowMoves(db, row, summary, handle);
  });
  const records = new Map(db.getMany(rows.filter((_, i) => decode[i]).map((row) => row.id)).map((row) => [row.id, decodeRunRecord(row.data)]));
  const runs: RunSummary[] = [];
  let unreadable = 0;
  rows.forEach((row, i) => {
    if (!decode[i]) {
      runs.push(summaries[i]!);
      return;
    }
    // A row that decodes to nothing is one the store leaves out of its list rows too.
    const record = records.get(row.id);
    if (record) {
      const rev = String(row.revision);
      runs.push(coldSummary(record, handle, {
        skipPrReferenceHeal: db.getMeta(`pr-reference-heal:${row.id}`) === rev,
        skipIssueAttributionHeal: db.getMeta(`issue-attribution:${row.id}`) === rev,
      }));
    } else unreadable++;
  });
  if (unreadable > 0 && !reportedUnreadable.has(dataDir)) {
    reportedUnreadable.add(dataDir);
    console.warn(`[hsq] ${unreadable} run(s) in ${join(dataDir, RUNS_DB_FILE)} could not be read; they are left out of the run index and left in the database untouched.`);
  }
  return runs;
}

function parseSummary(text: string): RunSummary | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    if (raw && typeof raw === 'object') upgradeLegacyNotify(raw as Record<string, unknown>);
    const parsed = runSummarySchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function readLegacyIndex(dataDir: string, { handle, archivedWindow, roots }: { handle?: RepoHandle | null | undefined; archivedWindow?: number; roots?: boolean }, failed?: () => void): ColdRunIndex {
  try {
    const records = readLegacyRecords(dataDir);
    // The window leaves archived workers out, as `RunDatabase.listWindowSummaries` does, and
    // with `roots` every worker.
    const listed = archivedWindow === undefined
      ? records
      : records.filter((run) => run.delegation?.role !== 'worker' || (!run.archived && !roots));
    // Reconciling never moves `createdAt` or `archived`, so the window is cut before projecting.
    const newest = listed.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const { runs: kept, truncated } = applyWindow(newest, archivedWindow);
    const openWorkers = roots ? { openWorkers: openWorkersByRoot(openWorkerLinks(records)) } : {};
    return { runs: kept.map((run) => coldSummary(run, handle)), truncated, ...openWorkers };
  } catch {
    failed?.();
    // Corrupt or unreadable index. A project that cannot be read contributes nothing to the
    // index rather than failing the whole workspace's search — the same degrade-quietly rule
    // the rest of the registry follows.
    return EMPTY;
  }
}

/** The legacy `runs.json` records; none when the file is absent. A record that does not parse
 *  costs that record only, exactly as its import will (store.ts). Throws on an unreadable file. */
function readLegacyRecords(dataDir: string): RunRecord[] {
  const indexPath = join(dataDir, LEGACY_INDEX_FILE);
  if (!existsSync(indexPath)) return [];
  const raw: unknown = JSON.parse(readFileSync(indexPath, 'utf8'));
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: unknown) => {
    const parsed = parseRunRecords([entry]);
    return parsed.success ? parsed.data : [];
  });
}

/**
 * One record read cold, as its list row. `reconcileLoadedRun` mutates, which is safe here in a way
 * it is not in the store: the record was just parsed into a fresh object nothing else holds.
 * `keepLive`, as `serve` opens a project: a live run keeps its status, because the cockpit that
 * owns it, or recovery once this one builds the project, decides how it ends
 * (hearsay-tools/squawk#967). No process here holding it does not make it failed.
 */
function coldSummary(
  run: RunRecord,
  handle?: RepoHandle | null,
  heal?: { skipPrReferenceHeal?: boolean; skipIssueAttributionHeal?: boolean },
): RunSummary {
  reconcileLoadedRun(run, { keepLive: true, repoHandle: handle, ...heal });
  rescopeRun(run, handle);
  return toRunSummary(run);
}
