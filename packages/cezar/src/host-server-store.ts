/**
 * Remote host-server state store (`<state>/host-server.db`, `node:sqlite`).
 *
 * Holds the single start claim row (`{ pid, startToken, phase, port, version, starterInstallId }`)
 * and per-main-home pause records (spec § Architecture 2 step 3 & § 6, hearsay-tools/squawk#4539).
 *
 * Every start, pause, resume, and stop decision runs in one committed `BEGIN IMMEDIATE`
 * transaction that reads, decides, and writes. A database that cannot be read throws
 * `HostServerStoreError('unreadable', dbPath)` and is never deleted or overwritten.
 */
import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  hostPortSchema,
  hostServerClaimPhaseSchema,
  hostStarterInstallIdSchema,
  type HostServerClaimPhase,
} from '@open-mercato/cezar-contract/hosts';
import { recordedProcessLive, sameIncarnation, type RecordedProcess } from './core/process-stat.ts';
import type { Home } from './home/home.ts';
import { privateDirectory } from './home/private-files.ts';

export const HOST_SERVER_DB_FILE = 'host-server.db';

/** How long a writer waits for another process's short `BEGIN IMMEDIATE` transaction. */
const STORE_BUSY_TIMEOUT_MS = 10_000;

export function hostServerDbPath(home: Pick<Home, 'state'>): string {
  return join(home.state, HOST_SERVER_DB_FILE);
}

export interface HostServerClaim {
  pid: number;
  startToken?: string | undefined;
  phase: HostServerClaimPhase;
  port: number | null;
  version: string;
  starterInstallId: string;
  updatedAt: string;
}

export interface HostServerStoreDeps {
  isProcessLive?: ((entry: RecordedProcess) => boolean) | undefined;
  now?: (() => Date) | undefined;
}

export type HostServerStoreErrorCode = 'unreadable' | 'invalid_input';

export class HostServerStoreError extends Error {
  readonly code: HostServerStoreErrorCode;
  readonly dbPath: string;

  constructor(code: HostServerStoreErrorCode, dbPath: string, message: string) {
    super(message);
    this.name = 'HostServerStoreError';
    this.code = code;
    this.dbPath = dbPath;
  }
}

export interface ClaimStartInput {
  pid: number;
  startToken?: string | undefined;
  version: string;
  starterInstallId: string;
}

export type ClaimStartResult =
  | { outcome: 'claimed'; claim: HostServerClaim; replaced: boolean }
  | { outcome: 'already-claimed'; claim: HostServerClaim }
  | { outcome: 'paused'; starterInstallId: string };

export interface MarkRunningInput {
  pid: number;
  startToken?: string | undefined;
  port: number;
  starterInstallId: string;
}

export type MarkRunningResult =
  | { outcome: 'running'; claim: HostServerClaim }
  | { outcome: 'paused'; starterInstallId: string }
  | { outcome: 'lost-claim'; liveOwner?: HostServerClaim | undefined };

export interface HostServerStateSnapshot {
  dbPath: string;
  claim?: HostServerClaim | undefined;
  claimLive: boolean;
  paused: boolean;
  pausedStarters: string[];
}

export interface PauseAndReadResult {
  dbPath: string;
  paused: true;
  claim?: HostServerClaim | undefined;
  claimLive: boolean;
  ownedLiveClaim?: HostServerClaim | undefined;
  /** Identity of the record this call wrote. Absent when it kept an earlier record. */
  pausedAt?: string | undefined;
}

export interface ResumeHostServerResult {
  dbPath: string;
  /** A record of this starter remains, because it is not the one the caller named. */
  paused: boolean;
  wasPaused: boolean;
}

const CREATE_TABLES_SQL = `
CREATE TABLE start_claim (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  pid INTEGER NOT NULL,
  start_token TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('starting', 'running')),
  port INTEGER,
  version TEXT NOT NULL,
  starter_install_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE pause_records (
  starter_install_id TEXT PRIMARY KEY,
  paused_at TEXT NOT NULL
);
`;

function unreadableError(dbPath: string, detail: string): HostServerStoreError {
  return new HostServerStoreError(
    'unreadable',
    dbPath,
    `Host server store ${dbPath} cannot be read (${detail}).`,
  );
}

function validateStarterId(dbPath: string, starterInstallId: string): string {
  const parsed = hostStarterInstallIdSchema.safeParse(starterInstallId);
  if (!parsed.success) {
    throw new HostServerStoreError(
      'invalid_input',
      dbPath,
      parsed.error.issues[0]?.message ?? 'invalid starterInstallId',
    );
  }
  return parsed.data;
}

function withHostServerDb<T>(
  dbPath: string,
  options: { readOnly: boolean },
  use: (db: DatabaseSync) => T,
): T {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, options);
    db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS}`);
    return use(db);
  } catch (error) {
    if (error instanceof HostServerStoreError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw unreadableError(dbPath, detail);
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on an unreadable handle
    }
  }
}

function ensureStoreSchema(
  db: DatabaseSync,
  dbPath: string,
  createIfEmpty: boolean,
): { empty: boolean } {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: unknown }>;
  const names = new Set(rows.map((row) => String(row.name)));
  if (names.size === 0) {
    if (createIfEmpty) {
      db.exec(CREATE_TABLES_SQL);
      return { empty: false };
    }
    return { empty: true };
  }
  if (!names.has('start_claim') || !names.has('pause_records')) {
    throw unreadableError(dbPath, 'missing required host-server tables');
  }
  return { empty: false };
}

function parseClaimRow(dbPath: string, row: Record<string, unknown>): HostServerClaim {
  const pid = row.pid;
  const startToken = row.start_token;
  const phase = hostServerClaimPhaseSchema.safeParse(row.phase);
  const port = row.port;
  const version = row.version;
  const starterInstallId = row.starter_install_id;
  const updatedAt = row.updated_at;

  if (
    typeof pid !== 'number'
    || !Number.isSafeInteger(pid)
    || pid < 1
    || (startToken !== null && startToken !== undefined && typeof startToken !== 'string')
    || !phase.success
    || typeof version !== 'string'
    || version.length === 0
    || typeof starterInstallId !== 'string'
    || starterInstallId.length === 0
    || typeof updatedAt !== 'string'
  ) {
    throw unreadableError(dbPath, 'malformed start_claim row');
  }

  let parsedPort: number | null = null;
  if (port !== null && port !== undefined) {
    const validPort = hostPortSchema.safeParse(port);
    if (!validPort.success) throw unreadableError(dbPath, 'invalid port in start_claim row');
    parsedPort = validPort.data;
  }
  if (phase.data === 'running' && parsedPort === null) {
    throw unreadableError(dbPath, 'running start_claim row is missing port');
  }

  return {
    pid,
    ...(typeof startToken === 'string' && startToken.length > 0 ? { startToken } : {}),
    phase: phase.data,
    port: parsedPort,
    version,
    starterInstallId,
    updatedAt,
  };
}

function selectClaim(db: DatabaseSync, dbPath: string): HostServerClaim | undefined {
  const row = db
    .prepare('SELECT pid, start_token, phase, port, version, starter_install_id, updated_at FROM start_claim WHERE id = 1')
    .get() as Record<string, unknown> | undefined;
  return row === undefined ? undefined : parseClaimRow(dbPath, row);
}

function selectPausedAt(db: DatabaseSync, starterInstallId: string): string | undefined {
  const row = db
    .prepare('SELECT paused_at FROM pause_records WHERE starter_install_id = ?')
    .get(starterInstallId);
  return row === undefined ? undefined : String(row.paused_at);
}

function hasPauseRecord(db: DatabaseSync, starterInstallId: string): boolean {
  return selectPausedAt(db, starterInstallId) !== undefined;
}

/**
 * A new `paused_at`. The value is the identity of the record, so it never repeats the one it
 * replaces. Six random digits below the millisecond (the most that `Date` reads) keep it apart
 * from a removed one too, when the clock went back.
 */
function newPausedAt(now: Date, replaced: string | undefined): string {
  let value: string;
  do {
    value = now.toISOString().replace('Z', `${String(randomInt(1e6)).padStart(6, '0')}Z`);
  } while (value === replaced);
  return value;
}

function listPausedStarters(db: DatabaseSync): string[] {
  const rows = db
    .prepare('SELECT starter_install_id FROM pause_records ORDER BY starter_install_id')
    .all() as Array<{ starter_install_id: unknown }>;
  return rows.map((row) => String(row.starter_install_id));
}

function isClaimLive(claim: HostServerClaim | undefined, deps: HostServerStoreDeps): boolean {
  if (!claim) return false;
  const check = deps.isProcessLive ?? recordedProcessLive;
  return check({
    pid: claim.pid,
    ...(claim.startToken !== undefined ? { startToken: claim.startToken } : {}),
  });
}

function sameClaimOwner(
  claim: HostServerClaim,
  pid: number,
  startToken: string | undefined,
): boolean {
  if (claim.pid !== pid) return false;
  if (claim.startToken === undefined && startToken === undefined) return true;
  if (claim.startToken === undefined || startToken === undefined) return false;
  return sameIncarnation(claim.startToken, startToken);
}

function runWriteTransaction<T>(
  dbPath: string,
  work: (db: DatabaseSync) => T,
): T {
  privateDirectory(dirname(dbPath));
  return withHostServerDb(dbPath, { readOnly: false }, (db) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      ensureStoreSchema(db, dbPath, true);
      const result = work(db);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // transaction may not be active
      }
      throw error;
    }
  });
}

/**
 * First action of `hsq serve --start-claim <starterInstallId>`: atomically check for a pause
 * record or live claim, and if clear, write this process's `starting` claim row.
 */
export function claimHostServerStart(
  home: Pick<Home, 'state'>,
  input: ClaimStartInput,
  deps: HostServerStoreDeps = {},
): ClaimStartResult {
  const dbPath = hostServerDbPath(home);
  const starterInstallId = validateStarterId(dbPath, input.starterInstallId);
  if (!Number.isSafeInteger(input.pid) || input.pid < 1) {
    throw new HostServerStoreError('invalid_input', dbPath, `invalid pid ${String(input.pid)}`);
  }
  if (!input.version || input.version.trim().length === 0) {
    throw new HostServerStoreError('invalid_input', dbPath, 'version must not be empty');
  }
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  return runWriteTransaction(dbPath, (db): ClaimStartResult => {
    if (hasPauseRecord(db, starterInstallId)) {
      return { outcome: 'paused', starterInstallId };
    }
    const existing = selectClaim(db, dbPath);
    if (existing && isClaimLive(existing, deps)) {
      return { outcome: 'already-claimed', claim: existing };
    }
    const next: HostServerClaim = {
      pid: input.pid,
      ...(input.startToken !== undefined && input.startToken.length > 0 ? { startToken: input.startToken } : {}),
      phase: 'starting',
      port: null,
      version: input.version,
      starterInstallId,
      updatedAt: nowIso,
    };
    db.prepare(`
      INSERT INTO start_claim (id, pid, start_token, phase, port, version, starter_install_id, updated_at)
      VALUES (1, ?, ?, 'starting', NULL, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        pid = excluded.pid,
        start_token = excluded.start_token,
        phase = excluded.phase,
        port = excluded.port,
        version = excluded.version,
        starter_install_id = excluded.starter_install_id,
        updated_at = excluded.updated_at
    `).run(next.pid, next.startToken ?? null, next.version, next.starterInstallId, next.updatedAt);
    return { outcome: 'claimed', claim: next, replaced: existing !== undefined };
  });
}

/**
 * Promote this process's `starting` claim to `running` with its bound port after the server
 * listens and holds its cockpit lease. Never recreates a deleted claim; reports `paused` if a
 * stop recorded a pause while starting.
 */
export function markHostServerRunning(
  home: Pick<Home, 'state'>,
  input: MarkRunningInput,
  deps: HostServerStoreDeps = {},
): MarkRunningResult {
  const dbPath = hostServerDbPath(home);
  const starterInstallId = validateStarterId(dbPath, input.starterInstallId);
  const validPort = hostPortSchema.safeParse(input.port);
  if (!validPort.success) {
    throw new HostServerStoreError('invalid_input', dbPath, validPort.error.issues[0]?.message ?? 'invalid port');
  }
  const nowIso = (deps.now ?? (() => new Date()))().toISOString();

  return runWriteTransaction(dbPath, (db): MarkRunningResult => {
    if (hasPauseRecord(db, starterInstallId)) {
      return { outcome: 'paused', starterInstallId };
    }
    const existing = selectClaim(db, dbPath);
    if (!existing) {
      return { outcome: 'lost-claim' };
    }
    if (!sameClaimOwner(existing, input.pid, input.startToken)) {
      return isClaimLive(existing, deps)
        ? { outcome: 'lost-claim', liveOwner: existing }
        : { outcome: 'lost-claim' };
    }
    db.prepare(`
      UPDATE start_claim
      SET phase = 'running', port = ?, updated_at = ?
      WHERE id = 1
    `).run(validPort.data, nowIso);
    return {
      outcome: 'running',
      claim: { ...existing, phase: 'running', port: validPort.data, updatedAt: nowIso },
    };
  });
}

/**
 * Read-only snapshot of `<state>/host-server.db`. Never creates the database file when absent;
 * throws `HostServerStoreError('unreadable', dbPath)` when an existing file cannot be read.
 */
export function readHostServerState(
  home: Pick<Home, 'state'>,
  starterInstallId?: string,
  deps: HostServerStoreDeps = {},
): HostServerStateSnapshot {
  const dbPath = hostServerDbPath(home);
  const checkedStarter = starterInstallId !== undefined ? validateStarterId(dbPath, starterInstallId) : undefined;
  if (!existsSync(dbPath)) {
    return { dbPath, claimLive: false, paused: false, pausedStarters: [] };
  }
  return withHostServerDb(dbPath, { readOnly: true }, (db) => {
    const schema = ensureStoreSchema(db, dbPath, false);
    if (schema.empty) {
      return { dbPath, claimLive: false, paused: false, pausedStarters: [] };
    }
    const claim = selectClaim(db, dbPath);
    const pausedStarters = listPausedStarters(db);
    const paused = checkedStarter !== undefined ? pausedStarters.includes(checkedStarter) : false;
    return {
      dbPath,
      ...(claim !== undefined ? { claim } : {}),
      claimLive: isClaimLive(claim, deps),
      paused,
      pausedStarters,
    };
  });
}

/**
 * Atomic `stop` decision: write the pause record for `starterInstallId` and read the start claim
 * in one `BEGIN IMMEDIATE` transaction. Only a live claim whose `starterInstallId` matches is
 * returned as `ownedLiveClaim` to be signalled.
 *
 * A stop by the user always writes a new record. With `keepExisting` (a stop for an update) an
 * earlier record stays as it is, and the result has no `pausedAt`.
 */
export function pauseAndReadHostServerClaim(
  home: Pick<Home, 'state'>,
  starterInstallId: string,
  deps: HostServerStoreDeps = {},
  options: { keepExisting?: boolean | undefined } = {},
): PauseAndReadResult {
  const dbPath = hostServerDbPath(home);
  const validStarter = validateStarterId(dbPath, starterInstallId);
  const now = (deps.now ?? (() => new Date()))();

  return runWriteTransaction(dbPath, (db) => {
    const existing = selectPausedAt(db, validStarter);
    const pausedAt = options.keepExisting && existing !== undefined ? undefined : newPausedAt(now, existing);
    if (pausedAt !== undefined) {
      db.prepare(`
        INSERT INTO pause_records (starter_install_id, paused_at)
        VALUES (?, ?)
        ON CONFLICT (starter_install_id) DO UPDATE SET paused_at = excluded.paused_at
      `).run(validStarter, pausedAt);
    }
    const claim = selectClaim(db, dbPath);
    const live = isClaimLive(claim, deps);
    const ownedLiveClaim = live && claim && claim.starterInstallId === validStarter ? claim : undefined;
    return {
      dbPath,
      paused: true as const,
      ...(claim !== undefined ? { claim } : {}),
      claimLive: live,
      ...(ownedLiveClaim !== undefined ? { ownedLiveClaim } : {}),
      ...(pausedAt !== undefined ? { pausedAt } : {}),
    };
  });
}

/**
 * Atomic `resume` decision: remove the pause record for `starterInstallId` in one
 * `BEGIN IMMEDIATE` transaction. With `pausedAt` (an update) it removes only that record, so a
 * pause that the user wrote since then stays.
 */
export function resumeHostServer(
  home: Pick<Home, 'state'>,
  starterInstallId: string,
  pausedAt?: string,
): ResumeHostServerResult {
  const dbPath = hostServerDbPath(home);
  const validStarter = validateStarterId(dbPath, starterInstallId);

  return runWriteTransaction(dbPath, (db) => {
    const wasPaused = hasPauseRecord(db, validStarter);
    if (pausedAt === undefined) {
      db.prepare('DELETE FROM pause_records WHERE starter_install_id = ?').run(validStarter);
    } else {
      db.prepare('DELETE FROM pause_records WHERE starter_install_id = ? AND paused_at = ?').run(validStarter, pausedAt);
    }
    return { dbPath, paused: hasPauseRecord(db, validStarter), wasPaused };
  });
}
