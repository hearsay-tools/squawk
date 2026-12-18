/**
 * Rebuildable SQLite forge read cache (`<home.cache>/forge-cache.db`, `node:sqlite`).
 *
 * Persists forge read payloads across server restarts with strict context isolation,
 * bounded LRU row and byte caps, automatic rebuild on missing/corrupt files, and quiet
 * degradation to bounded in-memory storage when `home.cache` is read-only or unavailable
 * (spec `.ai/specs/2026-12-18-forge-local-cache.md`, ADR 0045, VISION.md Principle 1).
 */
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Home } from '../home/home.ts';
import {
  BUSY_TIMEOUT_MS,
  FORGE_CACHE_APPLICATION_ID,
  FORGE_CACHE_SCHEMA_VERSION,
  ForgeCacheSchemaError,
  SQLITE_CANTOPEN,
  SQLITE_FULL,
  appendEvictionSidecar,
  applyDiskInvalidation,
  assertCacheDatabaseOwnership,
  claimEvictionDrainFiles,
  closeQuietly,
  createStatements,
  hasValidSqliteHeader,
  initializeOrValidateSchema,
  inspectSqliteHeader,
  invalidationMatchesKey,
  isPermissionError,
  isRebuildableError,
  isTransientLockError,
  mergeDiskInvalidation,
  parseEntryRow,
  prepareDatabaseTarget,
  probeDatabaseFile,
  probeEvictionSidecarFiles,
  readMaxAccessedAt,
  removeEvictionDrainFiles,
  rollbackQuietly,
  sqlitePrimaryCode,
  tightenDatabasePermissions,
  tightenWalPermissions,
  unlinkDatabaseFiles,
  type FileIdentity,
  type PendingDiskInvalidation,
  type StoreStatements,
} from './forge-cache-sqlite.ts';

export { FORGE_CACHE_APPLICATION_ID, FORGE_CACHE_SCHEMA_VERSION };
export const FORGE_CACHE_DB_FILE = 'forge-cache.db';
export const DEFAULT_MAX_ROWS = 2_000;
export const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024;

export function forgeCacheDbPath(home: Pick<Home, 'cache'>): string {
  return join(home.cache, FORGE_CACHE_DB_FILE);
}

export interface ForgeCacheKey {
  readonly contextKey: string;
  readonly forgeId: string;
  readonly method: string;
  readonly argsKey: string;
}

export interface ForgeCacheEntry extends ForgeCacheKey {
  readonly payloadJson: string;
  readonly syncedAt: number;
  readonly lastError: string | null;
  readonly retryAfter: number | null;
  readonly byteSize: number;
  readonly accessedAt: number;
}

export interface ForgeCacheWriteInput {
  readonly payloadJson: string;
  readonly syncedAt?: number | undefined;
  readonly lastError?: string | null | undefined;
  readonly retryAfter?: number | null | undefined;
}

export interface ForgeCacheErrorInput {
  readonly lastError: string | null;
  readonly retryAfter?: number | null | undefined;
}

export interface ForgeCacheAccessOptions {
  /** When false, never reads from or writes to SQLite; uses process-local memory only. Defaults to true. */
  readonly persistOnDisk?: boolean | undefined;
}

export type ForgeCacheStoreMode = 'sqlite-open' | 'memory-fallback' | 'closed';

export interface ForgeCacheStoreOptions {
  readonly home?: Pick<Home, 'cache'> | undefined;
  readonly cacheDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly maxRows?: number | undefined;
  readonly maxBytes?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly onWarning?: ((message: string) => void) | undefined;
  readonly memoryOnly?: boolean | undefined;
}

export interface ForgeCacheStats {
  readonly mode: ForgeCacheStoreMode;
  readonly rowCount: number;
  readonly totalBytes: number;
  readonly diskRowCount: number;
  readonly diskBytes: number;
  readonly memoryRowCount: number;
  readonly memoryBytes: number;
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function normalizeEpochMs(value: number | undefined, fallback: number): number {
  const candidate = value === undefined ? fallback : value;
  return Number.isFinite(candidate) ? Math.trunc(candidate) : Math.trunc(fallback);
}

function normalizeOptionalEpochMs(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.trunc(value);
}

function memoryKey(key: ForgeCacheKey, persistedScope: boolean): string {
  return JSON.stringify([persistedScope ? 1 : 0, key.contextKey, key.forgeId, key.method, key.argsKey]);
}

function resolveDbPath(options: ForgeCacheStoreOptions): string | null {
  if (options.memoryOnly) return null;
  if (options.dbPath !== undefined) return options.dbPath;
  if (options.cacheDir !== undefined) return join(options.cacheDir, FORGE_CACHE_DB_FILE);
  if (options.home !== undefined) return forgeCacheDbPath(options.home);
  return null;
}

export class ForgeCacheStore {
  readonly dbPath: string | null;
  private readonly maxRows: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  private readonly now: () => number;
  private readonly onWarning: (message: string) => void;

  private modeState: ForgeCacheStoreMode = 'memory-fallback';
  private db: DatabaseSync | null = null;
  private statements: StoreStatements | null = null;
  private fileIdentity: FileIdentity | null = null;
  private ownershipConfirmed = false;
  private warnedFallback = false;
  private lastAccessTick = 0;

  private readonly memory = new Map<string, ForgeCacheEntry>();
  private memoryBytes = 0;
  private pendingDiskInvalidations: PendingDiskInvalidation[] = [];

  constructor(options: ForgeCacheStoreOptions = {}) {
    this.dbPath = resolveDbPath(options);
    this.maxRows = normalizeLimit(options.maxRows, DEFAULT_MAX_ROWS);
    this.maxBytes = normalizeLimit(options.maxBytes, DEFAULT_MAX_BYTES);
    this.maxEntryBytes = normalizeLimit(options.maxEntryBytes, DEFAULT_MAX_ENTRY_BYTES);
    this.now = options.now ?? Date.now;
    this.onWarning = options.onWarning ?? ((msg) => console.warn(msg));

    if (this.dbPath !== null) {
      this.openDatabase(true);
    }
  }

  get mode(): ForgeCacheStoreMode {
    return this.modeState;
  }

  get(key: ForgeCacheKey, options?: ForgeCacheAccessOptions): ForgeCacheEntry | undefined {
    if (this.modeState === 'closed') return undefined;

    const persistOnDisk = options?.persistOnDisk !== false;
    if (persistOnDisk && this.modeState === 'sqlite-open' && this.hasPendingDiskInvalidations()) {
      this.flushPendingDiskInvalidations();
    }

    const memHit = this.readMemory(key, persistOnDisk);
    if (memHit) return memHit;

    if (!persistOnDisk || this.modeState !== 'sqlite-open') {
      return undefined;
    }

    if (this.isPendingDiskInvalidated(key)) return undefined;

    const health = this.checkDatabaseFile();
    if (health === 'rebuilt' || health === 'fallback') return undefined;

    return this.readSqlite(key);
  }

  set(key: ForgeCacheKey, input: ForgeCacheWriteInput, options?: ForgeCacheAccessOptions): void {
    if (this.modeState === 'closed') return;

    const persistOnDisk = options?.persistOnDisk !== false;
    const byteSize = Buffer.byteLength(input.payloadJson, 'utf8');
    const syncedAt = normalizeEpochMs(input.syncedAt, this.now());
    const lastError = input.lastError ?? null;
    const retryAfter = normalizeOptionalEpochMs(input.retryAfter);

    if (byteSize > this.maxBytes || this.maxRows <= 0) {
      this.deleteMemory(key, persistOnDisk);
      if (persistOnDisk && this.modeState === 'sqlite-open') {
        this.deleteSqlite(key);
      }
      return;
    }

    const entry: ForgeCacheEntry = {
      ...key,
      payloadJson: input.payloadJson,
      syncedAt,
      lastError,
      retryAfter,
      byteSize,
      accessedAt: this.nextAccessedAt(),
    };

    const shouldPersist = this.modeState === 'sqlite-open' && persistOnDisk && byteSize <= this.maxEntryBytes;
    if (shouldPersist) {
      const pendingReady = !this.hasPendingDiskInvalidations() || this.flushPendingDiskInvalidations();
      if (pendingReady && this.modeState === 'sqlite-open') {
        this.deleteMemory(key, true);
        const outcome = this.writeSqlite(entry);
        if (outcome === 'written') return;
        if (outcome === 'transient') {
          this.enqueueDiskInvalidation({ kind: 'key', key });
        }
      } else if (this.modeState === 'sqlite-open') {
        this.enqueueDiskInvalidation({ kind: 'key', key });
      }
    } else if (persistOnDisk && this.modeState === 'sqlite-open' && byteSize > this.maxEntryBytes) {
      // Oversized entry replaces any older smaller disk row and lives in bounded memory only.
      this.deleteSqlite(key);
    }

    this.writeMemory(entry, persistOnDisk);
  }

  recordError(key: ForgeCacheKey, input: ForgeCacheErrorInput, options?: ForgeCacheAccessOptions): boolean {
    if (this.modeState === 'closed') return false;

    const persistOnDisk = options?.persistOnDisk !== false;
    if (persistOnDisk && this.modeState === 'sqlite-open' && this.hasPendingDiskInvalidations()) {
      this.flushPendingDiskInvalidations();
    }

    const retryAfter = normalizeOptionalEpochMs(input.retryAfter);
    const mapKey = memoryKey(key, persistOnDisk);
    const existing = this.memory.get(mapKey);
    if (existing) {
      const updated: ForgeCacheEntry = {
        ...existing,
        lastError: input.lastError,
        retryAfter,
        accessedAt: this.nextAccessedAt(),
      };
      this.memory.delete(mapKey);
      this.memory.set(mapKey, updated);
      return true;
    }

    if (!persistOnDisk || this.modeState !== 'sqlite-open') {
      return false;
    }

    if (this.isPendingDiskInvalidated(key)) return false;

    const health = this.checkDatabaseFile();
    if (health === 'rebuilt' || health === 'fallback') return false;

    return this.recordErrorSqlite(key, input.lastError, retryAfter);
  }

  delete(key: ForgeCacheKey, options?: ForgeCacheAccessOptions): boolean {
    if (this.modeState === 'closed') return false;
    if (options?.persistOnDisk === false) {
      return this.deleteMemory(key, false);
    }
    const removedPersisted = this.deleteMemory(key, true);
    const removedEphemeral = options?.persistOnDisk === undefined ? this.deleteMemory(key, false) : false;
    const removedMemory = removedPersisted || removedEphemeral;
    if (this.modeState === 'sqlite-open') {
      const removedDisk = this.deleteSqlite(key);
      return removedMemory || removedDisk;
    }
    this.tryPersistFallbackInvalidation({ kind: 'key', key });
    return removedMemory;
  }

  evictContext(contextKey: string): number {
    if (this.modeState === 'closed') return 0;
    let removed = this.evictMemoryWhere((entry) => entry.contextKey === contextKey);
    if (this.modeState === 'sqlite-open') {
      removed += this.runSqliteEvict({ kind: 'context', contextKey });
    } else {
      this.tryPersistFallbackInvalidation({ kind: 'context', contextKey });
    }
    return removed;
  }

  evictPrefix(contextKey: string, forgeId: string, method?: string): number {
    if (this.modeState === 'closed') return 0;
    let removed = this.evictMemoryWhere((entry) =>
      entry.contextKey === contextKey
      && entry.forgeId === forgeId
      && (method === undefined || entry.method === method),
    );
    if (this.modeState === 'sqlite-open') {
      removed += this.runSqliteEvict({ kind: 'prefix', contextKey, forgeId, method });
    } else {
      this.tryPersistFallbackInvalidation({ kind: 'prefix', contextKey, forgeId, method });
    }
    return removed;
  }

  listEntries(
    contextKey: string,
    forgeId: string,
    method: string,
    options?: ForgeCacheAccessOptions,
  ): ForgeCacheEntry[] {
    if (this.modeState === 'closed') return [];

    const persistOnDisk = options?.persistOnDisk !== false;
    const scopePrefix = persistOnDisk ? '[1,' : '[0,';
    const byKey = new Map<string, ForgeCacheEntry>();
    if (persistOnDisk && this.modeState === 'sqlite-open') {
      if (this.hasPendingDiskInvalidations()) {
        this.flushPendingDiskInvalidations();
      }
      const health = this.checkDatabaseFile();
      if (health === 'ok' || health === 'reopened') {
        for (const entry of this.listSqlite(contextKey, forgeId, method)) {
          if (!this.isPendingDiskInvalidated(entry)) {
            byKey.set(memoryKey(entry, true), entry);
          }
        }
      }
    }

    for (const [k, entry] of this.memory) {
      if (
        k.startsWith(scopePrefix)
        && entry.contextKey === contextKey
        && entry.forgeId === forgeId
        && entry.method === method
      ) {
        byKey.set(k, { ...entry });
      }
    }

    return [...byKey.values()].sort((a, b) => (a.argsKey < b.argsKey ? -1 : a.argsKey > b.argsKey ? 1 : 0));
  }

  stats(): ForgeCacheStats {
    if (this.modeState === 'closed') {
      return {
        mode: 'closed',
        rowCount: 0,
        totalBytes: 0,
        diskRowCount: 0,
        diskBytes: 0,
        memoryRowCount: 0,
        memoryBytes: 0,
      };
    }

    let diskRowCount = 0;
    let diskBytes = 0;
    if (this.modeState === 'sqlite-open') {
      if (this.hasPendingDiskInvalidations()) {
        this.flushPendingDiskInvalidations();
      }
      const health = this.checkDatabaseFile();
      if (health === 'ok' || health === 'reopened') {
        const totals = this.readSqliteTotals();
        diskRowCount = totals.rowCount;
        diskBytes = totals.totalBytes;
      }
    }

    return {
      mode: this.modeState,
      rowCount: diskRowCount + this.memory.size,
      totalBytes: diskBytes + this.memoryBytes,
      diskRowCount,
      diskBytes,
      memoryRowCount: this.memory.size,
      memoryBytes: this.memoryBytes,
    };
  }

  close(): void {
    if (this.modeState === 'closed') return;
    if (this.modeState === 'sqlite-open' && this.hasPendingDiskInvalidations()) {
      this.flushPendingDiskInvalidations(250);
    }
    this.modeState = 'closed';
    this.closeHandle();
    this.memory.clear();
    this.memoryBytes = 0;
    this.pendingDiskInvalidations = [];
  }

  private nextAccessedAt(): number {
    const current = Math.trunc(this.now());
    const safe = Number.isFinite(current) ? current : 0;
    this.lastAccessTick = safe > this.lastAccessTick ? safe : this.lastAccessTick + 1;
    return this.lastAccessTick;
  }

  private closeHandle(): void {
    closeQuietly(this.db);
    this.db = null;
    this.statements = null;
    this.fileIdentity = null;
  }

  private refreshFileIdentity(): void {
    if (this.dbPath === null || this.modeState !== 'sqlite-open') return;
    const probe = probeDatabaseFile(this.dbPath);
    if (probe.kind === 'file') {
      this.fileIdentity = probe.identity;
    } else if (probe.kind === 'error') {
      this.degradeToMemoryFallback(probe.error);
    } else if (probe.kind === 'not-file') {
      this.degradeToMemoryFallback(new Error(`${this.dbPath} is not a regular file`));
    } else {
      this.fileIdentity = null;
    }
  }

  private degradeToMemoryFallback(error: unknown): void {
    this.closeHandle();
    this.pendingDiskInvalidations = [];
    if (this.modeState !== 'closed') {
      this.modeState = 'memory-fallback';
    }
    if (this.warnedFallback) return;
    this.warnedFallback = true;
    const detail = error instanceof Error ? error.message : String(error);
    this.onWarning(`ForgeCacheStore degraded to in-memory storage (${this.dbPath ?? 'memory'}): ${detail}`);
  }

  private openDatabase(allowRebuild: boolean): boolean {
    if (this.dbPath === null) return false;
    const dbPath = this.dbPath;
    let db: DatabaseSync | null = null;
    let rebuildPermitted = false;
    try {
      const target = prepareDatabaseTarget(dbPath);
      rebuildPermitted = target.rebuildPermitted;

      db = new DatabaseSync(dbPath);
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      assertCacheDatabaseOwnership(db, dbPath);
      rebuildPermitted = true;
      tightenDatabasePermissions(dbPath);

      const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
      if (String(journal?.journal_mode ?? '').toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL');
      }
      db.exec('PRAGMA synchronous = NORMAL');
      initializeOrValidateSchema(db);
      tightenWalPermissions(dbPath);

      this.attachOpenDatabase(db, dbPath);
      return this.modeState === 'sqlite-open';
    } catch (error) {
      closeQuietly(db);
      const corruptHeader = error instanceof ForgeCacheSchemaError && error.message === 'invalid SQLite header';
      if (allowRebuild && (rebuildPermitted || corruptHeader) && !isPermissionError(error) && isRebuildableError(error)) {
        return this.rebuildDatabase();
      }
      this.degradeToMemoryFallback(error);
      return false;
    }
  }

  private attachOpenDatabase(db: DatabaseSync, dbPath: string): void {
    this.db = db;
    this.statements = createStatements(db);
    this.ownershipConfirmed = true;
    const maxAt = readMaxAccessedAt(db);
    if (maxAt > this.lastAccessTick) this.lastAccessTick = maxAt;
    const probe = probeDatabaseFile(dbPath);
    this.fileIdentity = probe.kind === 'file' ? probe.identity : null;
    this.modeState = 'sqlite-open';
    const sidecars = probeEvictionSidecarFiles(dbPath);
    if (sidecars === 'error') {
      this.degradeToMemoryFallback(new Error(`cannot list eviction sidecars for ${dbPath}`));
    } else if (sidecars === 'present') {
      this.flushPendingDiskInvalidations();
    }
  }

  private rebuildDatabase(): boolean {
    if (this.dbPath === null || this.modeState === 'closed') return false;
    this.closeHandle();
    try {
      unlinkDatabaseFiles(this.dbPath);
    } catch (error) {
      this.degradeToMemoryFallback(error);
      return false;
    }
    this.pendingDiskInvalidations = [];
    return this.openDatabase(false);
  }

  private checkDatabaseFile(): 'ok' | 'reopened' | 'rebuilt' | 'fallback' {
    if (this.modeState !== 'sqlite-open' || this.dbPath === null) return 'fallback';
    const probe = probeDatabaseFile(this.dbPath);
    if (probe.kind === 'error') {
      this.degradeToMemoryFallback(probe.error);
      return 'fallback';
    }
    if (probe.kind === 'not-file') {
      this.degradeToMemoryFallback(new Error(`${this.dbPath} is not a regular file`));
      return 'fallback';
    }
    if (probe.kind === 'missing') {
      return this.rebuildDatabase() ? 'rebuilt' : 'fallback';
    }
    const current = probe.identity;
    if (this.fileIdentity && (current.dev !== this.fileIdentity.dev || current.ino !== this.fileIdentity.ino)) {
      this.closeHandle();
      if (!this.openDatabase(true)) return 'fallback';
      return 'reopened';
    }
    if (this.fileIdentity && (current.size !== this.fileIdentity.size || current.mtimeNs !== this.fileIdentity.mtimeNs)) {
      if (!hasValidSqliteHeader(this.dbPath)) {
        return this.rebuildDatabase() ? 'rebuilt' : 'fallback';
      }
      this.fileIdentity = current;
    }
    return 'ok';
  }

  private handleSqliteError(error: unknown): 'transient' | 'rebuilt' | 'fallback' {
    if (isTransientLockError(error)) return 'transient';
    if (isPermissionError(error) || sqlitePrimaryCode(error) === SQLITE_FULL || sqlitePrimaryCode(error) === SQLITE_CANTOPEN) {
      this.degradeToMemoryFallback(error);
      return 'fallback';
    }
    if (isRebuildableError(error)) {
      return this.rebuildDatabase() ? 'rebuilt' : 'fallback';
    }
    this.degradeToMemoryFallback(error);
    return 'fallback';
  }

  private readMemory(key: ForgeCacheKey, persistedScope: boolean): ForgeCacheEntry | undefined {
    const mapKey = memoryKey(key, persistedScope);
    const existing = this.memory.get(mapKey);
    if (!existing) return undefined;
    const touched: ForgeCacheEntry = { ...existing, accessedAt: this.nextAccessedAt() };
    this.memory.delete(mapKey);
    this.memory.set(mapKey, touched);
    return { ...touched };
  }

  private writeMemory(entry: ForgeCacheEntry, persistedScope: boolean): void {
    const mapKey = memoryKey(entry, persistedScope);
    const prev = this.memory.get(mapKey);
    if (prev) {
      this.memoryBytes -= prev.byteSize;
      this.memory.delete(mapKey);
    }
    this.memory.set(mapKey, entry);
    this.memoryBytes += entry.byteSize;
    this.evictMemoryToBounds();
  }

  private deleteMemory(key: ForgeCacheKey, persistedScope: boolean): boolean {
    const mapKey = memoryKey(key, persistedScope);
    const existing = this.memory.get(mapKey);
    if (!existing) return false;
    this.memory.delete(mapKey);
    this.memoryBytes -= existing.byteSize;
    return true;
  }

  private evictMemoryWhere(predicate: (entry: ForgeCacheEntry) => boolean): number {
    let removed = 0;
    for (const [k, entry] of this.memory) {
      if (!predicate(entry)) continue;
      this.memory.delete(k);
      this.memoryBytes -= entry.byteSize;
      removed++;
    }
    return removed;
  }

  private evictMemoryToBounds(): void {
    while (this.memory.size > this.maxRows || this.memoryBytes > this.maxBytes) {
      const oldestKey = this.memory.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.memory.get(oldestKey);
      this.memory.delete(oldestKey);
      if (oldest) this.memoryBytes -= oldest.byteSize;
    }
  }

  private readSqlite(key: ForgeCacheKey): ForgeCacheEntry | undefined {
    const stmts = this.statements;
    if (!stmts) return undefined;
    try {
      const row = stmts.get.get(key.contextKey, key.forgeId, key.method, key.argsKey) as Record<string, unknown> | undefined;
      if (!row) return undefined;
      const entry = parseEntryRow(row);
      const accessedAt = this.nextAccessedAt();
      return this.touchSqliteRow(entry, accessedAt);
    } catch (error) {
      this.handleSqliteError(error);
      return undefined;
    }
  }

  private touchSqliteRow(entry: ForgeCacheEntry, accessedAt: number): ForgeCacheEntry | undefined {
    const stmts = this.statements;
    if (!stmts) return entry;
    try {
      const row = stmts.touch.get(accessedAt, entry.contextKey, entry.forgeId, entry.method, entry.argsKey) as
        | { accessed_at?: unknown }
        | undefined;
      const committedAt = typeof row?.accessed_at === 'number' ? row.accessed_at : accessedAt;
      if (committedAt > this.lastAccessTick) this.lastAccessTick = committedAt;
      this.refreshFileIdentity();
      return { ...entry, accessedAt: committedAt };
    } catch (error) {
      const outcome = this.handleSqliteError(error);
      return outcome === 'rebuilt' ? undefined : entry;
    }
  }

  private writeSqlite(entry: ForgeCacheEntry, allowRetry = true): 'written' | 'transient' | 'fallback' {
    const health = this.checkDatabaseFile();
    if (health === 'fallback') return 'fallback';

    const db = this.db;
    const stmts = this.statements;
    if (!db || !stmts) return 'fallback';

    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        stmts.upsert.run(
          entry.contextKey,
          entry.forgeId,
          entry.method,
          entry.argsKey,
          entry.payloadJson,
          entry.syncedAt,
          entry.lastError,
          entry.retryAfter,
          entry.byteSize,
          entry.accessedAt,
        );
        this.enforceSqliteBounds(stmts);
        db.exec('COMMIT');
      } catch (inner) {
        rollbackQuietly(db);
        throw inner;
      }
      if (this.dbPath !== null) tightenWalPermissions(this.dbPath);
      this.refreshFileIdentity();
      return 'written';
    } catch (error) {
      const outcome = this.handleSqliteError(error);
      if (outcome === 'rebuilt' && allowRetry) {
        return this.writeSqlite(entry, false);
      }
      return outcome === 'transient' ? 'transient' : 'fallback';
    }
  }

  private enforceSqliteBounds(stmts: StoreStatements): void {
    let totals = stmts.totals.get() as { row_count: number; total_bytes: number };
    const excessRows = Number(totals.row_count) - this.maxRows;
    if (excessRows > 0) {
      stmts.deleteOldest.run(excessRows);
      totals = stmts.totals.get() as { row_count: number; total_bytes: number };
    }

    let toFree = Number(totals.total_bytes) - this.maxBytes;
    if (toFree <= 0) return;

    let deleteCount = 0;
    for (const row of stmts.oldestSizes.iterate() as IterableIterator<{ byte_size: number }>) {
      toFree -= Number(row.byte_size);
      deleteCount++;
      if (toFree <= 0) break;
    }
    if (deleteCount > 0) {
      stmts.deleteOldest.run(deleteCount);
    }
  }

  private recordErrorSqlite(key: ForgeCacheKey, lastError: string | null, retryAfter: number | null): boolean {
    const stmts = this.statements;
    if (!stmts) return false;
    try {
      const accessedAt = this.nextAccessedAt();
      const result = stmts.recordError.run(
        lastError,
        retryAfter,
        accessedAt,
        key.contextKey,
        key.forgeId,
        key.method,
        key.argsKey,
      );
      this.refreshFileIdentity();
      return Number(result.changes) > 0;
    } catch (error) {
      this.handleSqliteError(error);
      return false;
    }
  }

  private hasPendingDiskInvalidations(): boolean {
    if (this.dbPath !== null) {
      const status = probeEvictionSidecarFiles(this.dbPath);
      if (status === 'error') {
        this.degradeToMemoryFallback(new Error(`cannot list eviction sidecars for ${this.dbPath}`));
        return false;
      }
      if (status === 'present') return true;
    }
    return this.pendingDiskInvalidations.length > 0;
  }

  private isPendingDiskInvalidated(key: ForgeCacheKey): boolean {
    return this.pendingDiskInvalidations.some((inv) => invalidationMatchesKey(inv, key));
  }

  private enqueueDiskInvalidation(inv: PendingDiskInvalidation): void {
    this.pendingDiskInvalidations = mergeDiskInvalidation(this.pendingDiskInvalidations, inv);
    if (this.dbPath === null) return;
    try {
      appendEvictionSidecar(this.dbPath, inv);
    } catch (error) {
      if (!isPermissionError(error)) {
        try {
          unlinkDatabaseFiles(this.dbPath);
        } catch {
          // ignore unlink failure on unwritable storage
        }
      }
      this.degradeToMemoryFallback(error);
    }
  }

  private tryPersistFallbackInvalidation(inv: PendingDiskInvalidation): void {
    if (this.dbPath === null) return;
    if (!this.ownershipConfirmed) {
      const header = inspectSqliteHeader(this.dbPath);
      if (header.kind !== 'sqlite' || header.applicationId !== FORGE_CACHE_APPLICATION_ID) return;
      this.ownershipConfirmed = true;
    }
    try {
      appendEvictionSidecar(this.dbPath, inv);
    } catch {
      // storage is still unwritable; instance remains in memory-fallback without throwing
    }
  }

  private loadPendingMaskFromSidecars(): void {
    if (this.dbPath === null) return;
    try {
      const claimed = claimEvictionDrainFiles(this.dbPath);
      this.pendingDiskInvalidations = claimed.invalidations;
    } catch (error) {
      this.handleSqliteError(error);
    }
  }

  private flushPendingDiskInvalidations(busyTimeoutMs?: number): boolean {
    if (this.dbPath === null) return true;
    const health = this.checkDatabaseFile();
    if (health === 'rebuilt' || health === 'fallback') return true;
    const db = this.db;
    const stmts = this.statements;
    if (!db || !stmts) return false;

    try {
      if (busyTimeoutMs !== undefined) {
        db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      }
      let drainFiles: string[] = [];
      const appliedAt = this.nextAccessedAt();
      db.exec('BEGIN IMMEDIATE');
      try {
        // Claim and record consumed drain IDs inside the write lock so neither concurrent
        // drainers nor leftover post-commit drain files can replay against newer writes.
        const claimed = claimEvictionDrainFiles(this.dbPath);
        drainFiles = claimed.files;
        for (const batch of claimed.batches) {
          const inserted = Number(stmts.markDrainApplied.run(batch.name, appliedAt).changes);
          if (inserted === 0) continue;
          for (const inv of batch.invalidations) {
            applyDiskInvalidation(stmts, inv);
          }
        }
        db.exec('COMMIT');
      } catch (inner) {
        rollbackQuietly(db);
        throw inner;
      }
      this.pendingDiskInvalidations = [];
      if (drainFiles.length > 0) {
        const retiredNames = removeEvictionDrainFiles(drainFiles);
        if (retiredNames.length > 0) {
          this.retireAppliedDrainIds(db, stmts, retiredNames);
        }
      }
      this.refreshFileIdentity();
      return true;
    } catch (error) {
      const outcome = this.handleSqliteError(error);
      if (outcome === 'transient') {
        this.loadPendingMaskFromSidecars();
        return false;
      }
      return outcome === 'rebuilt' || outcome === 'fallback';
    } finally {
      if (busyTimeoutMs !== undefined && this.db === db && db.isOpen) {
        try {
          db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
        } catch {
          // ignore timeout restore error on closing or broken handle
        }
      }
    }
  }

  private retireAppliedDrainIds(db: DatabaseSync, stmts: StoreStatements, names: readonly string[]): void {
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const name of names) {
          stmts.deleteAppliedDrain.run(name);
        }
        db.exec('COMMIT');
      } catch (inner) {
        rollbackQuietly(db);
        throw inner;
      }
    } catch {
      // Drain files are already unlinked; keeping retired IDs until later cleanup is safe.
    }
  }

  private deleteSqlite(key: ForgeCacheKey): boolean {
    return this.runSqliteEvict({ kind: 'key', key }) > 0;
  }

  private runSqliteEvict(inv: PendingDiskInvalidation): number {
    const health = this.checkDatabaseFile();
    if (health === 'rebuilt') return 0;
    if (health === 'fallback') {
      this.tryPersistFallbackInvalidation(inv);
      return 0;
    }
    const db = this.db;
    const stmts = this.statements;
    if (!db || !stmts) return 0;

    if (this.hasPendingDiskInvalidations() && !this.flushPendingDiskInvalidations()) {
      if (this.modeState === 'sqlite-open') {
        this.enqueueDiskInvalidation(inv);
      } else if (this.modeState === 'memory-fallback') {
        this.tryPersistFallbackInvalidation(inv);
      }
      return 0;
    }

    if (this.modeState !== 'sqlite-open' || !this.statements) {
      if (this.modeState === 'memory-fallback') {
        this.tryPersistFallbackInvalidation(inv);
      }
      return 0;
    }
    try {
      const changes = applyDiskInvalidation(this.statements, inv);
      this.refreshFileIdentity();
      return changes;
    } catch (error) {
      const outcome = this.handleSqliteError(error);
      if (outcome === 'transient') {
        this.enqueueDiskInvalidation(inv);
      } else if (outcome === 'fallback') {
        this.tryPersistFallbackInvalidation(inv);
      }
      return 0;
    }
  }

  private listSqlite(contextKey: string, forgeId: string, method: string): ForgeCacheEntry[] {
    const stmts = this.statements;
    if (!stmts) return [];
    try {
      const rows = stmts.listMethod.all(contextKey, forgeId, method) as Record<string, unknown>[];
      return rows.map(parseEntryRow);
    } catch (error) {
      this.handleSqliteError(error);
      return [];
    }
  }

  private readSqliteTotals(): { rowCount: number; totalBytes: number } {
    const stmts = this.statements;
    if (!stmts) return { rowCount: 0, totalBytes: 0 };
    try {
      const row = stmts.totals.get() as { row_count: number; total_bytes: number };
      return { rowCount: Number(row.row_count), totalBytes: Number(row.total_bytes) };
    } catch (error) {
      this.handleSqliteError(error);
      return { rowCount: 0, totalBytes: 0 };
    }
  }
}
