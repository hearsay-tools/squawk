import { chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Home } from '../../home/home.ts';
import { privateDirectory } from '../../home/private-files.ts';
import { closeQuietly, createPrivateFileIfMissing, isTransientLockError, rollbackQuietly } from '../../server/forge-cache-sqlite.ts';

/**
 * The saved answers of the plugin registries, `<cache>/plugin-marketplace.db` (spec
 * 2026-12-25-plugin-marketplace § Cache). The first read or write opens the file. Every row can be
 * read again from its registry, so a damaged file or an unknown schema version is deleted and built
 * again, and a folder that refuses writes leaves the cache in memory. It holds no secret.
 */

const FILE = 'plugin-marketplace.db';
const SCHEMA_VERSION = 1;
const MAX_ENTRIES = 500;
const MAX_BYTES = 8 * 1024 * 1024;
/** Another Squawk server on the same home holds the file for one short transaction at most. */
const BUSY_TIMEOUT_MS = 250;

const SCHEMA = `
CREATE TABLE entries (
  key TEXT PRIMARY KEY, payload TEXT NOT NULL, etag TEXT,
  synced_at INTEGER NOT NULL, accessed_at INTEGER NOT NULL, bytes INTEGER NOT NULL
) STRICT;
PRAGMA user_version = ${SCHEMA_VERSION};
`;

const EVICT = `
DELETE FROM entries WHERE key IN (
  SELECT key FROM (
    SELECT key, ROW_NUMBER() OVER latest AS position, SUM(bytes) OVER latest AS total
    FROM entries WINDOW latest AS (ORDER BY accessed_at DESC, rowid DESC)
  ) WHERE position > ? OR total > ?
)`;

export interface CachedAnswer {
  readonly payload: string;
  readonly etag: string | null;
  readonly syncedAt: number;
}

export interface MarketplaceCacheOptions {
  readonly now?: (() => number) | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export class MarketplaceCache {
  private readonly path: string;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(home: Pick<Home, 'cache'>, options: MarketplaceCacheOptions = {}) {
    this.path = join(home.cache, FILE);
    this.now = options.now ?? Date.now;
    this.maxEntries = options.maxEntries ?? MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? MAX_BYTES;
  }

  /** The saved answers for `keys`, each marked as used now. A key with no answer is absent. */
  read(keys: readonly string[]): Map<string, CachedAnswer> {
    return this.run(db => {
      const found = new Map<string, CachedAnswer>();
      const read = db.prepare('UPDATE entries SET accessed_at = ? WHERE key = ? RETURNING payload, etag, synced_at AS syncedAt');
      for (const key of keys) {
        const row = read.get(this.now(), key);
        if (row) found.set(key, { payload: String(row.payload), etag: row.etag === null ? null : String(row.etag), syncedAt: Number(row.syncedAt) });
      }
      return found;
    }, new Map());
  }

  /** Save one answer as read now, then drop the longest unused rows over the limits. */
  write(key: string, payload: string, etag: string | null): void {
    const bytes = Buffer.byteLength(key) + Buffer.byteLength(payload) + Buffer.byteLength(etag ?? '');
    this.run(db => {
      db.prepare('INSERT OR REPLACE INTO entries (key, payload, etag, synced_at, accessed_at, bytes) VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, payload, etag, this.now(), this.now(), bytes);
      db.prepare(EVICT).run(this.maxEntries, this.maxBytes);
    }, undefined);
  }

  /** The registry said that a saved answer is still current. */
  renew(key: string): void {
    this.run(db => { db.prepare('UPDATE entries SET synced_at = ? WHERE key = ?').run(this.now(), key); }, undefined);
  }

  close(): void {
    this.closed = true;
    closeQuietly(this.db);
    this.db = null;
  }

  /**
   * One transaction. While another server holds the file, the cache answers `busy`. A file that
   * fails otherwise is built again once; when the new one fails too, the cache moves to memory.
   */
  private run<T>(work: (db: DatabaseSync) => T, busy: T): T {
    if (this.closed) return busy;
    for (const recover of [() => rebuiltDatabase(this.path), memoryDatabase]) {
      try {
        return transaction(this.db ??= openDatabase(this.path), work);
      } catch (error) {
        if (isTransientLockError(error)) return busy;
        closeQuietly(this.db);
        this.db = recover();
      }
    }
    return transaction(this.db!, work);
  }
}

function transaction<T>(db: DatabaseSync, work: (db: DatabaseSync) => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

function openDatabase(path: string): DatabaseSync {
  privateDirectory(join(path, '..'));
  if (!createPrivateFileIfMissing(path) && process.platform !== 'win32') chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    // The rows can be read again, so a power loss may cost the file but no write waits for the disk.
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA synchronous = OFF`);
    transaction(db, prepareSchema);
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

function prepareSchema(db: DatabaseSync): void {
  const tables = db.prepare('SELECT count(*) AS count FROM sqlite_master').get()!.count;
  if (tables === 0) db.exec(SCHEMA);
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  if (version !== SCHEMA_VERSION) throw new Error(`unknown schema version ${String(version)}`);
  if (db.prepare('PRAGMA quick_check(1)').get()!.quick_check !== 'ok') throw new Error('damaged file');
}

function rebuiltDatabase(path: string): DatabaseSync {
  try {
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true });
    return openDatabase(path);
  } catch {
    return memoryDatabase();
  }
}

function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return db;
}
