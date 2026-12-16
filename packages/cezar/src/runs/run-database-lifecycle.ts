import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { SquawkCodes } from './squawk-codes.ts';
import { MIGRATIONS } from './run-database-migrations.ts';
import { RUN_DATABASE_SCHEMA_VERSION } from './run-database-version.ts';

/**
 * Low-level SQLite lifecycle helpers extracted from `run-database.ts` to keep the main database
 * module focused on queries and transactions.
 */

/** Connections to a damaged database that could not be closed safely (`closeLeavingFiles`). */
const leftOpen: DatabaseSync[] = [];

/**
 * Close `db` without letting SQLite touch the files of a damaged database. The last connection to
 * close checkpoints the WAL into the database file and then deletes `-wal` and `-shm`: over a
 * malformed page that rewrites the damaged file and removes what may be the only intact copy of
 * the latest commits. A read-only connection opened first keeps a shared lock on the file, so the
 * closing one is not the last and does neither; the read-only one cannot write, so its own close
 * does neither either. Any failure on the way still closes `db` the same guarded way or not at all.
 */
export function closeLeavingFiles(db: DatabaseSync, path: string): void {
  if (!db.isOpen) return;
  let guard: DatabaseSync | undefined;
  try {
    guard = new DatabaseSync(path, { readOnly: true });
    // A read takes the shared lock; a WAL database keeps it for as long as the connection is open.
    guard.prepare('PRAGMA user_version').get();
  } catch {
    // Without a guard, leaving the connection open is the only close that changes nothing. Held
    // here so garbage collection cannot close it either; the process lets it go when it exits.
    guard?.close();
    leftOpen.push(db);
    return;
  }
  try {
    db.close();
  } finally {
    guard.close();
  }
}

export function readSchemaVersion(db: DatabaseSync): number {
  return db.prepare('PRAGMA user_version').get()!.user_version as number;
}

/**
 * Bring `db` to `RUN_DATABASE_SCHEMA_VERSION`, or refuse a newer one. A current database is only
 * read, never written. The version is re-read inside the write transaction, so two processes
 * opening a fresh file at once cannot both run the same migration.
 */
export function migrateRunDatabase(
  db: DatabaseSync,
  supported: number,
  unsupportedError: (found: number, supported: number) => Error,
): void {
  const found = readSchemaVersion(db);
  if (found > supported) throw unsupportedError(found, supported);
  if (found === RUN_DATABASE_SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    let version = readSchemaVersion(db);
    if (version > supported) throw unsupportedError(version, supported);
    for (; version < RUN_DATABASE_SCHEMA_VERSION; version++) {
      db.exec(MIGRATIONS[version]!);
      if (version === 17) {
        const codes = new SquawkCodes(db, lazyStatements);
        for (const row of db.prepare('SELECT id FROM runs WHERE archived = 0 ORDER BY seq').all()) codes.ensure(row.id as string);
      }
    }
    db.exec(`PRAGMA user_version = ${RUN_DATABASE_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    rollback(db);
    throw error;
  }
}

/** Undo an open transaction, if there is one. Never throws: the caller is already handling the
 *  error that got it here, and a failed rollback must not replace that error with its own. SQLite
 *  rolls back by itself on FULL, IOERR and BUSY, which is why "no transaction" is not a failure. */
export function rollback(db: DatabaseSync): void {
  try {
    if (db.isTransaction) db.exec('ROLLBACK');
  } catch {
    // The connection is closed or broken; whatever the transaction held is gone with it.
  }
}

/** Prepare only statements this connection uses; retain each until the connection closes. */
export function lazyStatements<T extends Record<string, string>>(db: DatabaseSync, sql: T): { readonly [K in keyof T]: StatementSync } {
  const statements = {} as { readonly [K in keyof T]: StatementSync };
  for (const key of Object.keys(sql) as (keyof T)[]) {
    Object.defineProperty(statements, key, {
      configurable: true,
      get() {
        const statement = db.prepare(sql[key]!);
        Object.defineProperty(statements, key, { value: statement });
        return statement;
      },
    });
  }
  return statements;
}
