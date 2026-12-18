/**
 * Low-level SQLite schema, statement, permission, and error-classification helpers
 * for `ForgeCacheStore` (`<home.cache>/forge-cache.db`).
 */
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { privateDirectory } from '../home/private-files.ts';
import type { ForgeCacheEntry, ForgeCacheKey } from './forge-cache-store.ts';

export const FORGE_CACHE_SCHEMA_VERSION = 1;
/** ASCII "SQFC" (Squawk Forge Cache) — identifies SQLite files created by ForgeCacheStore. */
export const FORGE_CACHE_APPLICATION_ID = 0x53514643;
export const BUSY_TIMEOUT_MS = 50;
export const EVICTIONS_SIDECAR_SUFFIX = '.evictions';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

// SQLite primary result codes (low byte of node:sqlite extended `errcode`).
const SQLITE_ERROR = 1;
const SQLITE_PERM = 3;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_READONLY = 8;
const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;
export const SQLITE_FULL = 13;
export const SQLITE_CANTOPEN = 14;
const SQLITE_PROTOCOL = 15;
const SQLITE_SCHEMA = 17;
const SQLITE_AUTH = 23;
const SQLITE_FORMAT = 24;
const SQLITE_NOTADB = 26;

const PERMISSION_FS_CODES = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR', 'EISDIR']);
const REBUILDABLE_SQLITE_CODES = new Set([
  SQLITE_CORRUPT,
  SQLITE_NOTADB,
  SQLITE_IOERR,
  SQLITE_FORMAT,
  SQLITE_SCHEMA,
  SQLITE_PROTOCOL,
]);
const PERMISSION_SQLITE_CODES = new Set([SQLITE_PERM, SQLITE_READONLY, SQLITE_AUTH]);

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS forge_cache_entries (
  context_key TEXT NOT NULL,
  forge_id TEXT NOT NULL,
  method TEXT NOT NULL,
  args_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  synced_at INTEGER NOT NULL,
  last_error TEXT,
  retry_after INTEGER,
  byte_size INTEGER NOT NULL,
  accessed_at INTEGER NOT NULL,
  PRIMARY KEY (context_key, forge_id, method, args_key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_forge_cache_accessed_at
  ON forge_cache_entries (accessed_at);

CREATE INDEX IF NOT EXISTS idx_forge_cache_prefix
  ON forge_cache_entries (context_key, forge_id, method);

CREATE TABLE IF NOT EXISTS forge_cache_applied_drains (
  drain_name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
) STRICT;
`;

const SELECT_COLUMNS = `
  context_key, forge_id, method, args_key,
  payload_json, synced_at, last_error, retry_after, byte_size, accessed_at
`;

const STATEMENTS_SQL = {
  get: `SELECT ${SELECT_COLUMNS} FROM forge_cache_entries WHERE context_key = ? AND forge_id = ? AND method = ? AND args_key = ?`,
  touch: `
    UPDATE forge_cache_entries
    SET accessed_at = MAX(?, COALESCE((SELECT MAX(accessed_at) FROM forge_cache_entries), 0) + 1)
    WHERE context_key = ? AND forge_id = ? AND method = ? AND args_key = ?
    RETURNING accessed_at
  `,
  upsert: `
    INSERT INTO forge_cache_entries (
      context_key, forge_id, method, args_key,
      payload_json, synced_at, last_error, retry_after, byte_size, accessed_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?, ?,
      MAX(?, COALESCE((SELECT MAX(accessed_at) FROM forge_cache_entries), 0) + 1)
    )
    ON CONFLICT (context_key, forge_id, method, args_key) DO UPDATE SET
      payload_json = excluded.payload_json,
      synced_at = excluded.synced_at,
      last_error = excluded.last_error,
      retry_after = excluded.retry_after,
      byte_size = excluded.byte_size,
      accessed_at = MAX(excluded.accessed_at, COALESCE((SELECT MAX(accessed_at) FROM forge_cache_entries), 0) + 1)
  `,
  recordError: `
    UPDATE forge_cache_entries
    SET last_error = ?, retry_after = ?,
        accessed_at = MAX(?, COALESCE((SELECT MAX(accessed_at) FROM forge_cache_entries), 0) + 1)
    WHERE context_key = ? AND forge_id = ? AND method = ? AND args_key = ?
  `,
  deleteOne: 'DELETE FROM forge_cache_entries WHERE context_key = ? AND forge_id = ? AND method = ? AND args_key = ?',
  evictContext: 'DELETE FROM forge_cache_entries WHERE context_key = ?',
  evictForge: 'DELETE FROM forge_cache_entries WHERE context_key = ? AND forge_id = ?',
  evictMethod: 'DELETE FROM forge_cache_entries WHERE context_key = ? AND forge_id = ? AND method = ?',
  listMethod: `SELECT ${SELECT_COLUMNS} FROM forge_cache_entries WHERE context_key = ? AND forge_id = ? AND method = ? ORDER BY args_key ASC`,
  totals: 'SELECT COUNT(*) AS row_count, COALESCE(SUM(byte_size), 0) AS total_bytes FROM forge_cache_entries',
  oldestSizes: 'SELECT byte_size FROM forge_cache_entries ORDER BY accessed_at ASC, rowid ASC',
  deleteOldest: `
    DELETE FROM forge_cache_entries
    WHERE rowid IN (
      SELECT rowid FROM forge_cache_entries
      ORDER BY accessed_at ASC, rowid ASC
      LIMIT ?
    )
  `,
  markDrainApplied: 'INSERT OR IGNORE INTO forge_cache_applied_drains (drain_name, applied_at) VALUES (?, ?)',
  pruneAppliedDrains: `
    DELETE FROM forge_cache_applied_drains
    WHERE drain_name NOT IN (
      SELECT drain_name FROM forge_cache_applied_drains
      ORDER BY applied_at DESC, rowid DESC
      LIMIT 200
    )
  `,
} as const;

export type StoreStatements = { readonly [K in keyof typeof STATEMENTS_SQL]: StatementSync };

export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
}

export type FileStatResult =
  | { readonly kind: 'file'; readonly identity: FileIdentity }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-file' }
  | { readonly kind: 'error'; readonly error: unknown };

export type PendingDiskInvalidation =
  | { readonly kind: 'context'; readonly contextKey: string }
  | { readonly kind: 'prefix'; readonly contextKey: string; readonly forgeId: string; readonly method?: string | undefined }
  | { readonly kind: 'key'; readonly key: ForgeCacheKey };

export class ForgeCacheSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForgeCacheSchemaError';
  }
}

export class ForgeCacheForeignDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForgeCacheForeignDatabaseError';
  }
}

export function sqlitePrimaryCode(error: unknown): number | undefined {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== 'ERR_SQLITE_ERROR') return undefined;
  const errcode = (error as { errcode?: unknown }).errcode;
  return typeof errcode === 'number' ? (errcode & 0xff) : undefined;
}

export function nodeFsCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function isTransientLockError(error: unknown): boolean {
  const code = sqlitePrimaryCode(error);
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

export function isPermissionError(error: unknown): boolean {
  const sqlCode = sqlitePrimaryCode(error);
  if (sqlCode !== undefined && PERMISSION_SQLITE_CODES.has(sqlCode)) return true;
  const fsCode = nodeFsCode(error);
  return fsCode !== undefined && PERMISSION_FS_CODES.has(fsCode);
}

export function isRebuildableError(error: unknown): boolean {
  if (error instanceof ForgeCacheSchemaError) return true;
  const sqlCode = sqlitePrimaryCode(error);
  if (sqlCode !== undefined && REBUILDABLE_SQLITE_CODES.has(sqlCode)) return true;
  if (sqlCode === SQLITE_ERROR && error instanceof Error) {
    return /no such table|malformed|database disk image/i.test(error.message);
  }
  return false;
}

export function probeDatabaseFile(path: string): FileStatResult {
  try {
    const st = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!st) return { kind: 'missing' };
    if (!st.isFile()) return { kind: 'not-file' };
    return { kind: 'file', identity: { dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs } };
  } catch (error) {
    return { kind: 'error', error };
  }
}

export function invalidationMatchesKey(inv: PendingDiskInvalidation, key: ForgeCacheKey): boolean {
  if (inv.kind === 'context') return key.contextKey === inv.contextKey;
  if (inv.kind === 'prefix') {
    return key.contextKey === inv.contextKey
      && key.forgeId === inv.forgeId
      && (inv.method === undefined || key.method === inv.method);
  }
  return key.contextKey === inv.key.contextKey
    && key.forgeId === inv.key.forgeId
    && key.method === inv.key.method
    && key.argsKey === inv.key.argsKey;
}

function invalidationCovers(broader: PendingDiskInvalidation, narrower: PendingDiskInvalidation): boolean {
  if (broader.kind === 'context') {
    const targetContext = narrower.kind === 'key' ? narrower.key.contextKey : narrower.contextKey;
    return targetContext === broader.contextKey;
  }
  if (broader.kind === 'prefix') {
    if (narrower.kind === 'context') return false;
    if (narrower.kind === 'key') return invalidationMatchesKey(broader, narrower.key);
    return narrower.contextKey === broader.contextKey
      && narrower.forgeId === broader.forgeId
      && (broader.method === undefined || narrower.method === broader.method);
  }
  return narrower.kind === 'key' && invalidationMatchesKey(broader, narrower.key);
}

export function mergeDiskInvalidation(
  list: PendingDiskInvalidation[],
  next: PendingDiskInvalidation,
): PendingDiskInvalidation[] {
  if (list.some((existing) => invalidationCovers(existing, next))) return list;
  const kept = list.filter((existing) => !invalidationCovers(next, existing));
  kept.push(next);
  return kept;
}

export function applyDiskInvalidation(stmts: StoreStatements, inv: PendingDiskInvalidation): number {
  if (inv.kind === 'context') return Number(stmts.evictContext.run(inv.contextKey).changes);
  if (inv.kind === 'prefix') {
    return inv.method === undefined
      ? Number(stmts.evictForge.run(inv.contextKey, inv.forgeId).changes)
      : Number(stmts.evictMethod.run(inv.contextKey, inv.forgeId, inv.method).changes);
  }
  const { key } = inv;
  return Number(stmts.deleteOne.run(key.contextKey, key.forgeId, key.method, key.argsKey).changes);
}

export type HeaderInspectResult =
  | { readonly kind: 'empty' }
  | { readonly kind: 'corrupt' }
  | { readonly kind: 'sqlite'; readonly applicationId: number };

const SQLITE_HEADER_MIN_APP_ID_BYTES = 72;

export function inspectSqliteHeader(path: string): HeaderInspectResult {
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.alloc(SQLITE_HEADER_MIN_APP_ID_BYTES);
      const read = readSync(fd, buf, 0, buf.length, 0);
      if (read === 0) return { kind: 'empty' };
      if (read < SQLITE_HEADER.length || !buf.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
        return { kind: 'corrupt' };
      }
      const applicationId = read >= SQLITE_HEADER_MIN_APP_ID_BYTES ? buf.readUInt32BE(68) : 0;
      return { kind: 'sqlite', applicationId };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { kind: 'corrupt' };
  }
}

export function hasValidSqliteHeader(path: string): boolean {
  const result = inspectSqliteHeader(path);
  return result.kind !== 'corrupt';
}

export function createPrivateFileIfMissing(path: string): boolean {
  try {
    const fd = openSync(path, 'wx', 0o600);
    closeSync(fd);
    if (process.platform !== 'win32') {
      chmodSync(path, 0o600);
    }
    return true;
  } catch (error) {
    if (nodeFsCode(error) === 'EEXIST') return false;
    throw error;
  }
}

export function tightenDatabasePermissions(path: string): void {
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600);
  }
}

/**
 * Prepare parent directory and inspect an existing file before opening SQLite.
 * Returns whether ownership/corruption permits destructive rebuild if SQLite open fails.
 */
export function prepareDatabaseTarget(dbPath: string): { readonly rebuildPermitted: boolean } {
  const parent = dirname(dbPath);
  privateDirectory(parent);
  if (process.platform !== 'win32') {
    accessSync(parent, constants.R_OK | constants.W_OK);
  }

  const existing = statSync(dbPath, { throwIfNoEntry: false });
  if (!existing) {
    createPrivateFileIfMissing(dbPath);
    return { rebuildPermitted: true };
  }
  if (!existing.isFile()) {
    throw Object.assign(new Error(`${dbPath} is not a regular file`), { code: 'EISDIR' });
  }
  if (process.platform !== 'win32') {
    accessSync(dbPath, constants.R_OK | constants.W_OK);
  }
  const header = inspectSqliteHeader(dbPath);
  if (header.kind === 'corrupt') {
    throw new ForgeCacheSchemaError('invalid SQLite header');
  }
  if (header.kind === 'sqlite' && header.applicationId !== 0 && header.applicationId !== FORGE_CACHE_APPLICATION_ID) {
    throw new ForgeCacheForeignDatabaseError(`${dbPath} has foreign SQLite application_id ${header.applicationId}`);
  }
  return { rebuildPermitted: header.kind === 'sqlite' && header.applicationId === FORGE_CACHE_APPLICATION_ID };
}

export function tightenWalPermissions(dbPath: string): void {
  if (process.platform === 'win32') return;
  for (const suffix of ['-wal', '-shm']) {
    try {
      chmodSync(`${dbPath}${suffix}`, 0o600);
    } catch {
      // ignore missing or transient sidecar files
    }
  }
}

export function evictionsSidecarPath(dbPath: string): string {
  return `${dbPath}${EVICTIONS_SIDECAR_SUFFIX}`;
}

export function listEvictionDrainFiles(dbPath: string): string[] {
  const dir = dirname(dbPath);
  const drainPrefix = `${basename(dbPath)}${EVICTIONS_SIDECAR_SUFFIX}.drain.`;
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(drainPrefix))
      .sort()
      .map((name) => join(dir, name));
  } catch (error) {
    if (nodeFsCode(error) === 'ENOENT') return [];
    throw error;
  }
}

export type SidecarDiscoveryResult = 'present' | 'absent' | 'error';

export function probeEvictionSidecarFiles(dbPath: string): SidecarDiscoveryResult {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}${EVICTIONS_SIDECAR_SUFFIX}`;
  try {
    const found = readdirSync(dir).some((name) => name === prefix || name.startsWith(`${prefix}.drain.`));
    return found ? 'present' : 'absent';
  } catch (error) {
    return nodeFsCode(error) === 'ENOENT' ? 'absent' : 'error';
  }
}

export function unlinkDatabaseFiles(dbPath: string): void {
  let drains: string[] = [];
  try {
    drains = listEvictionDrainFiles(dbPath);
  } catch {
    drains = [];
  }
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, evictionsSidecarPath(dbPath), ...drains];
  for (const file of targets) {
    rmSync(file, { force: true });
  }
}

function parseInvalidationLine(line: string): PendingDiskInvalidation {
  const parsed: unknown = JSON.parse(line);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ForgeCacheSchemaError('invalid eviction sidecar entry');
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.kind === 'context' && typeof obj.contextKey === 'string') {
    return { kind: 'context', contextKey: obj.contextKey };
  }
  if (
    obj.kind === 'prefix'
    && typeof obj.contextKey === 'string'
    && typeof obj.forgeId === 'string'
    && (obj.method === undefined || typeof obj.method === 'string')
  ) {
    return { kind: 'prefix', contextKey: obj.contextKey, forgeId: obj.forgeId, method: obj.method };
  }
  if (obj.kind === 'key' && typeof obj.key === 'object' && obj.key !== null) {
    const k = obj.key as Record<string, unknown>;
    if (
      typeof k.contextKey === 'string'
      && typeof k.forgeId === 'string'
      && typeof k.method === 'string'
      && typeof k.argsKey === 'string'
    ) {
      return {
        kind: 'key',
        key: { contextKey: k.contextKey, forgeId: k.forgeId, method: k.method, argsKey: k.argsKey },
      };
    }
  }
  throw new ForgeCacheSchemaError('malformed eviction sidecar record');
}

/**
 * Durably append one invalidation record to `<dbPath>.evictions` (`0600`, `fsync`).
 * Verifies the opened fd still matches the live path inode so a concurrent drainer's
 * atomic rename cannot orphan the appended line.
 */
export function appendEvictionSidecar(dbPath: string, inv: PendingDiskInvalidation): void {
  const sidecar = evictionsSidecarPath(dbPath);
  const line = `${JSON.stringify(inv)}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const fd = openSync(sidecar, 'a', 0o600);
    let sameInode = false;
    try {
      writeSync(fd, line, null, 'utf8');
      fsyncSync(fd);
      if (process.platform !== 'win32') {
        chmodSync(sidecar, 0o600);
      }
      const fdStat = fstatSync(fd, { bigint: true });
      const pathStat = statSync(sidecar, { bigint: true, throwIfNoEntry: false });
      sameInode = pathStat !== undefined && pathStat.dev === fdStat.dev && pathStat.ino === fdStat.ino;
    } finally {
      closeSync(fd);
    }
    if (sameInode) return;
  }
  throw new Error(`could not confirm durable eviction sidecar write for ${sidecar}`);
}

export interface ClaimedDrainBatch {
  readonly file: string;
  readonly name: string;
  readonly invalidations: PendingDiskInvalidation[];
}

/**
 * Atomically claim `<dbPath>.evictions` into a `.drain.<pid>.<uuid>` file (if present)
 * and read all existing drain files. Throws `ForgeCacheSchemaError` on corrupt content
 * so the caller fails closed by rebuilding the database.
 */
export function claimEvictionDrainFiles(dbPath: string): {
  readonly files: string[];
  readonly batches: ClaimedDrainBatch[];
  readonly invalidations: PendingDiskInvalidation[];
} {
  const sidecar = evictionsSidecarPath(dbPath);
  if (statSync(sidecar, { throwIfNoEntry: false })?.isFile()) {
    const drainPath = `${sidecar}.drain.${process.pid}.${randomUUID()}`;
    try {
      renameSync(sidecar, drainPath);
    } catch (error) {
      if (nodeFsCode(error) !== 'ENOENT') throw error;
    }
  }

  const files = listEvictionDrainFiles(dbPath);
  const batches: ClaimedDrainBatch[] = [];
  let invalidations: PendingDiskInvalidation[] = [];
  for (const file of files) {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if (nodeFsCode(error) === 'ENOENT') continue;
      throw error;
    }
    let batchItems: PendingDiskInvalidation[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = parseInvalidationLine(trimmed);
        batchItems = mergeDiskInvalidation(batchItems, parsed);
        invalidations = mergeDiskInvalidation(invalidations, parsed);
      } catch (error) {
        throw error instanceof ForgeCacheSchemaError
          ? error
          : new ForgeCacheSchemaError(`corrupt eviction sidecar ${file}`);
      }
    }
    batches.push({ file, name: basename(file), invalidations: batchItems });
  }

  return { files, batches, invalidations };
}

export function removeEvictionDrainFiles(files: readonly string[]): void {
  for (const file of files) {
    try {
      rmSync(file, { force: true });
    } catch {
      // ignore already-removed drain files
    }
  }
}

export function rollbackQuietly(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {
    // ignore rollback errors on broken handles
  }
}

export function closeQuietly(db: DatabaseSync | null): void {
  if (!db) return;
  try {
    if (db.isOpen) db.close();
  } catch {
    // ignore close errors on broken handles
  }
}

export function createStatements(db: DatabaseSync): StoreStatements {
  const result = {} as Record<string, StatementSync>;
  for (const [name, sql] of Object.entries(STATEMENTS_SQL)) {
    Object.defineProperty(result, name, {
      configurable: true,
      get() {
        const stmt = db.prepare(sql);
        Object.defineProperty(result, name, { value: stmt });
        return stmt;
      },
    });
  }
  return result as StoreStatements;
}

export function parseEntryRow(row: Record<string, unknown>): ForgeCacheEntry {
  return {
    contextKey: String(row.context_key),
    forgeId: String(row.forge_id),
    method: String(row.method),
    argsKey: String(row.args_key),
    payloadJson: String(row.payload_json),
    syncedAt: Number(row.synced_at),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    retryAfter: row.retry_after === null || row.retry_after === undefined ? null : Number(row.retry_after),
    byteSize: Number(row.byte_size),
    accessedAt: Number(row.accessed_at),
  };
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined;
  return typeof row?.user_version === 'number' ? row.user_version : -1;
}

function readApplicationId(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA application_id').get() as { application_id?: unknown } | undefined;
  return typeof row?.application_id === 'number' ? row.application_id : -1;
}

function hasAnySchemaObject(db: DatabaseSync): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() !== undefined;
}

/**
 * Verify an existing SQLite file is either completely blank or positively owned by
 * `ForgeCacheStore` (`application_id === FORGE_CACHE_APPLICATION_ID`) before mutating
 * permissions, switching journal mode, or allowing a rebuild unlink.
 */
export function assertCacheDatabaseOwnership(db: DatabaseSync, dbPath: string): void {
  const appId = readApplicationId(db);
  if (appId === FORGE_CACHE_APPLICATION_ID) return;
  if (appId !== 0) {
    throw new ForgeCacheForeignDatabaseError(`${dbPath} has foreign SQLite application_id ${appId}`);
  }
  if (readUserVersion(db) !== 0 || hasAnySchemaObject(db)) {
    throw new ForgeCacheForeignDatabaseError(`${dbPath} is an unmarked existing SQLite database`);
  }
}

export function readMaxAccessedAt(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(accessed_at) AS max_at FROM forge_cache_entries').get() as { max_at?: unknown } | undefined;
  return typeof row?.max_at === 'number' && Number.isFinite(row.max_at) ? Math.trunc(row.max_at) : 0;
}

export function initializeOrValidateSchema(db: DatabaseSync): void {
  const version = readUserVersion(db);
  if (version === 0) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = readUserVersion(db);
      if (current === 0) {
        if (hasAnySchemaObject(db)) {
          throw new ForgeCacheSchemaError('unexpected schema objects at user_version 0');
        }
        db.exec(CREATE_SCHEMA_SQL);
        db.exec(`PRAGMA application_id = ${FORGE_CACHE_APPLICATION_ID}`);
        db.exec(`PRAGMA user_version = ${FORGE_CACHE_SCHEMA_VERSION}`);
      } else if (current !== FORGE_CACHE_SCHEMA_VERSION) {
        throw new ForgeCacheSchemaError(`unexpected user_version ${current}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
    return;
  }

  if (version !== FORGE_CACHE_SCHEMA_VERSION) {
    throw new ForgeCacheSchemaError(`unexpected user_version ${version}`);
  }

  // Verify required tables/columns and B-tree integrity on an existing database.
  db.prepare(`SELECT ${SELECT_COLUMNS} FROM forge_cache_entries LIMIT 0`).all();
  db.prepare('SELECT drain_name, applied_at FROM forge_cache_applied_drains LIMIT 0').all();
  const check = db.prepare('PRAGMA quick_check(1)').get() as Record<string, unknown> | undefined;
  const status = check ? Object.values(check)[0] : undefined;
  if (status !== 'ok') {
    throw new ForgeCacheSchemaError(`integrity check failed: ${String(status)}`);
  }
}
