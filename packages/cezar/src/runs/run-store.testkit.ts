import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { RUNS_DB_FILE, RUNS_IMPORT_COMPLETE_KEY, RunDatabase, type RunRowInput } from './run-database.ts';
import { closeClaimSession } from './run-claims.ts';
import { encodeRunRow } from './run-row.ts';
import type { RunRecord, RunStore } from './store.ts';
import type { RunWrites, TranscriptFactsPort } from './ports.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).

const RUN_ADMISSION_KEY = 'maintenance-admission:';
const runCheckpoint = Symbol('run admission checkpoint');
type RunCheckpoint = unknown[] & { [runCheckpoint]?: Map<string, string> };

/**
 * The one way tests put runs on disk and read them back (#779). Every test that seeded or read
 * `runs.json` goes through here, so the storage format lives in one test file, not forty.
 *
 * Tests about the legacy import itself still write `runs.json`: that file is what they test.
 */

/**
 * Store `records` where `RunStore.open(dataDir)` reads them — `runs.db`, import complete —
 * replacing every run it held. Records are written as given, so a test can seed one the store
 * has to repair or reject: that is the store's job, not the seeder's. Creates `dataDir` and
 * nothing else in it, so a seeded project stays as cold as one no store has opened.
 */
export function seedRuns(dataDir: string, records: readonly unknown[]): void {
  mkdirSync(dataDir, { recursive: true });
  const rows = [...new Map(records.map((record) => {
    const row = seedRow(record as Record<string, unknown>);
    return [row.id, row] as const;
  })).values()];
  const db = RunDatabase.open(join(dataDir, RUNS_DB_FILE));
  try {
    const kept = new Set(rows.map((row) => row.id));
    const checkpoint = (records as RunCheckpoint)[runCheckpoint];
    const oldAdmissionKeys = db.listAll().map(row => `${RUN_ADMISSION_KEY}${row.id}`)
      .filter(key => db.getMeta(key) !== undefined);
    db.transaction({
      upserts: rows,
      deletes: db.listRevisions().map((row) => row.id).filter((id) => !kept.has(id)),
      meta: {
        [RUNS_IMPORT_COMPLETE_KEY]: JSON.stringify({ source: 'test seed', records: rows.length }),
        ...Object.fromEntries(oldAdmissionKeys.map(key => [key, null])),
      },
      ...(checkpoint ? { beforeCommit: () => Object.fromEntries([...checkpoint]
        .filter(([id]) => kept.has(id))
        .map(([id, raw]) => {
          const value = JSON.parse(raw) as Record<string, unknown>;
          const revision = db.get(id)?.revision;
          if (revision === undefined) throw new Error(`Admission checkpoint has no seeded row: ${id}`);
          return [`${RUN_ADMISSION_KEY}${id}`, JSON.stringify({ ...value, rowRevision: revision })];
        })) } : {}),
    });
  } finally {
    db.close();
  }
}

/** The store's own row for a well-formed record; a malformed one still gets the columns a row
 *  cannot be written without. */
function seedRow(record: Record<string, unknown>): RunRowInput {
  let encoded: RunRowInput | undefined;
  try {
    encoded = encodeRunRow(record as unknown as RunRecord);
  } catch {
    // e.g. `steps` that is not an array: the store's load path is what must cope with it.
  }
  return {
    ...encoded,
    id: String(record.id),
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    status: typeof record.status === 'string' ? record.status : '',
    archived: record.archived === true,
    // A row with the pre-schema-4 `activity`, or with a pre-schema-7 `delegation.wait`, was live
    // to the Squawk that wrote it, and the column is never recomputed on read (`isLiveRecord`
    // dropped `delegation.wait` at schema 7 and `activity` in phase 4b).
    live: 'activity' in record || hasDelegationWait(record) || (encoded?.live ?? ['queued', 'running', 'waiting'].includes(String(record.status))),
    data: JSON.stringify(record),
    summary: encoded?.summary ?? '{}',
    conversationMembers: encoded?.conversationMembers ?? null,
    automationRuns: encoded?.automationRuns ?? null,
  };
}

function hasDelegationWait(record: Record<string, unknown>): boolean {
  const delegation = record.delegation;
  return !!delegation && typeof delegation === 'object' && (delegation as { wait?: unknown }).wait !== undefined;
}

/** Overwrite stored columns of the row `id` as they stand, as a corrupted `runs.db` holds them:
 *  no encoding, no derived column recomputed. */
export function overwriteRunColumns(dataDir: string, id: string, columns: { data?: string; summary?: string }): void {
  const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
  try {
    for (const [column, value] of Object.entries(columns)) {
      db.prepare(`UPDATE runs SET ${column} = ? WHERE id = ?`).run(value, id);
    }
  } finally {
    db.close();
  }
}

/** The stored summary text of the row `id`, as another process reads it. */
export function readStoredSummary(dataDir: string, id: string): string | undefined {
  return persistedRows(dataDir).find((row) => row.id === id)?.summary;
}

/** The revision of the row `id`: it moves with every write. */
export function readRevision(dataDir: string, id: string): number | undefined {
  return persistedRows(dataDir).find((row) => row.id === id)?.revision;
}

/** The id of every run the store knows, held or only in `runs.db`, newest first. `listRuns()` is
 *  the live set only (#779), so a test about every run reads the list rows instead. */
export function runIds(store: RunStore): string[] {
  return store.queries.listRunSummaries().runs.map((run) => run.id);
}

/**
 * Every persisted record, newest first, as stored: parsed JSON, not schema-checked, so a test can
 * also corrupt one and seed it back. Empty when nothing has been written. Reads committed rows
 * only, as another process would. `any`, exactly like the `JSON.parse` of `runs.json` it replaces.
 */
export function readPersistedRuns(dataDir: string): any[] {
  const db = RunDatabase.openReadOnly(join(dataDir, RUNS_DB_FILE));
  if (!db) return [];
  try {
    const rows = db.listAll();
    const records = rows.map((row) => JSON.parse(row.data)) as RunCheckpoint;
    const admissions = new Map<string, string>();
    for (const row of rows) {
      const raw = db.getMeta(`${RUN_ADMISSION_KEY}${row.id}`);
      if (raw === undefined) continue;
      const admission = JSON.parse(raw) as { rowRevision?: unknown };
      if (admission.rowRevision !== row.revision) throw new Error(`Stale run admission metadata in test checkpoint for ${row.id}`);
      admissions.set(row.id, raw);
    }
    Object.defineProperty(records, runCheckpoint, { value: admissions });
    return records;
  } finally { db.close(); }
}

/** Every persisted record AND its stored summary as text — what a test searches when it asserts
 *  that something (a secret, a dropped field) never reached disk. */
export function readPersistedText(dataDir: string): string {
  return persistedRows(dataDir).map((row) => `${row.data}\n${row.summary}`).join('\n');
}

function persistedRows(dataDir: string): Array<{ id: string; data: string; summary: string; revision: number }> {
  const db = RunDatabase.openReadOnly(join(dataDir, RUNS_DB_FILE));
  if (!db) return [];
  try {
    return db.listAll();
  } finally {
    db.close();
  }
}

/**
 * Make store writes fail the way an unavailable disk would, for real: another connection holds
 * the database's write lock, so each store transaction gives up as busy after its timeout and
 * writes nothing. Call the returned function to let go. The database must already exist (open a
 * store first).
 */
export function blockRunWrites(dataDir: string): () => void {
  const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
  db.exec('BEGIN IMMEDIATE');
  return () => {
    if (!db.isOpen) return;
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  };
}

/**
 * Keep the lines a deliberate `blockRunWrites` fault makes the store and the manager log ("failed
 * to save runs.db: … database is locked") out of the test output. Anything else logged meanwhile
 * still prints. Call the returned function to stop.
 */
export function muteLockedDatabaseLogs(): () => void {
  const original = { error: console.error, warn: console.warn };
  const filter = (level: 'error' | 'warn') => (...args: unknown[]) => {
    if (!args.some((arg) => String(arg).includes('database is locked'))) original[level](...args);
  };
  console.error = filter('error');
  console.warn = filter('warn');
  return () => {
    console.error = original.error;
    console.warn = original.warn;
  };
}

/**
 * End `store` the way a crash ends its process (#779, plan step 3): nothing still pending is
 * written, the connection goes, and the claims it held stay in `runs.db` under a session no live
 * process has open, so the next store on the project takes them over as a restart would.
 * `close()` is the clean shutdown instead: it writes what is pending and releases the claims.
 * Like a closed store, a crashed one still answers reads for what it held and saves nothing.
 */
export function crashStore(store: RunStore): void {
  const internals = store as unknown as { db: { close(): void } | null; owner: { session: string } | undefined };
  const persistence = store.persistence as unknown as { saveTimer: NodeJS.Timeout | null };
  if (persistence.saveTimer) clearTimeout(persistence.saveTimer);
  persistence.saveTimer = null;
  internals.db?.close();
  internals.db = null;
  if (internals.owner) closeClaimSession(internals.owner.session);
}

/**
 * Whether the transcript holds a question with no delivery receipt yet: the fact the record's
 * `hasPendingHumanAsk` summary mirrored until phase 4b (hearsay-tools/cezarion#1236). The open
 * human wait is the display fact; this is the delivery one.
 */
export function hasPendingAsk(store: { readonly transcriptFacts: TranscriptFactsPort }, runId: string): boolean {
  return store.transcriptFacts.transcriptFacts(runId).pendingAsk !== undefined;
}


/** The one test-only staging reach: pins publication of every row before its first event. */
export function commitStagedRuns(store: RunStore, staged: Map<string, RunRecord>): void {
  store.persistence.commitIndex(staged);
}

/** Seed a fixture status through the ordinary update path, including its persistence rules.
 * Tests may construct states that no run exit can reach. Production must use store.move. */
export function setRunStatus(
  store: RunWrites,
  id: string,
  status: RunRecord['status'],
  extras: Partial<Omit<RunRecord, 'id' | 'steps' | 'status' | 'waits' | 'lastWaits'>> & { waits?: never; lastWaits?: never } = {},
): RunRecord | undefined {
  const update = store.updateRun as (id: string, patch: Partial<Omit<RunRecord, 'id' | 'steps'>>) => RunRecord | undefined;
  return update.call(store, id, { ...extras, status });
}

/** Seed wait fixtures through the unchecked update path. Production uses wait commits. */
export function seedWaits(
  store: RunWrites,
  runId: string,
  patch: Partial<Pick<RunRecord, 'waits' | 'lastWaits'>>,
): RunRecord | undefined {
  const update = store.updateRun as (id: string, patch: Partial<Pick<RunRecord, 'waits' | 'lastWaits'>>) => RunRecord | undefined;
  return update.call(store, runId, patch);
}
