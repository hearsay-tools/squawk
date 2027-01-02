import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { assertHomePath } from '../home/boundary.ts';
import type { Home } from '../home/home.ts';
import { privateDirectory, syncDirectory } from '../home/private-files.ts';
import { ownProcessStartToken } from '../home/process-identity.ts';


type PackageHome = Pick<Home, 'pluginsManifest' | 'installedPlugins'>;
export const attemptSchema = z.strictObject({
  operation: z.string().min(1), token: z.uuid(), port: z.number().int().positive().max(65535),
  pid: z.number().int().positive(), startToken: z.string().min(1),
});
export type MaintenanceAttempt = z.infer<typeof attemptSchema>;
const ticketSchema = z.strictObject({
  token: z.uuid(), pid: z.number().int().positive().max(2147483647), startToken: z.string().trim().min(1).optional(),
  port: z.number().int().nonnegative().max(65535), kind: z.enum(['package', 'task']),
}).refine(row => row.kind !== 'package' || !row.port, 'Invalid package ticket');
export interface Permit { release(): void }

// Publish a complete, private rollback-journal database or nothing. Once the directory exists,
// an absent DB (like an absent singleton) is damage, not permission to start over.
function database(root: string): string {
  const dir = join(assertHomePath(root, root), '.maintenance');
  const path = join(dir, 'gate.db');
  // A sibling witness survives deletion of the database directory. Publish it before
  // any ticket or fence, including on first-use races between separate processes.
  const witness = `${dir}-initialized`;
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (lstatSync(witness, { throwIfNoEntry: false }) && !lstatSync(dir, { throwIfNoEntry: false })) throw new Error('Missing maintenance database');
    privateDirectory(dirname(dir));
    const stage = mkdtempSync(`${dir}-`);
    try {
      const db = new DatabaseSync(join(stage, 'gate.db'));
      try {
        db.exec(`BEGIN;
          CREATE TABLE gate(id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, attempt TEXT, revision INTEGER NOT NULL) STRICT;
          INSERT INTO gate VALUES(1,1,NULL,0);
          CREATE TABLE tickets(token TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
          CREATE TABLE arrivals(sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, prior TEXT, boundary TEXT NOT NULL) STRICT;
          COMMIT;`);
      } finally { db.close(); }
      syncDirectory(stage);
      try { renameSync(stage, dir); } catch (error) { if (!lstatSync(dir, { throwIfNoEntry: false })) throw error; }
      syncDirectory(dirname(dir));
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) throw new Error('Invalid maintenance database');
  if (!lstatSync(witness, { throwIfNoEntry: false })) {
    mkdirSync(witness, { recursive: true, mode: 0o700 });
    syncDirectory(root);
  }
  if (!lstatSync(witness).isDirectory()) throw new Error('Invalid maintenance witness');
  return path;
}

export interface Gate {
  db: DatabaseSync;
  schema: string;
  attempt: MaintenanceAttempt | undefined;
  revision: number;
}

function readGate(db: DatabaseSync, schema: string): Gate {
  const row = db.prepare(`SELECT * FROM ${schema}.gate WHERE id=1`).get();
  if (row?.version !== 2 || typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision)) throw new Error('Unknown maintenance state');
  const attempt = row.attempt === null ? undefined : attemptSchema.parse(JSON.parse(String(row.attempt)));
  return { db, schema, attempt, revision: row.revision };
}

// A manifest and release tree can be shared independently (split XDG roots). Attach the
// distinct databases in canonical order. SQLite's rollback super-journal commits them together.
export function transaction<T>(roots: readonly string[], work: (gates: Gate[]) => T): T {
  const files = roots.map(database);
  const order = [...new Set(files)].sort();
  const db = new DatabaseSync(order[0]!);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const schemas = order.map((path, i) => {
      if (i === 0) return 'main';
      db.prepare(`ATTACH DATABASE ? AS gate${i}`).run(path);
      return `gate${i}`;
    });
    db.exec('BEGIN IMMEDIATE');
    for (const schema of schemas) initializeQueueOrder(db, schema);
    const result = work(files.map(path => readGate(db, schemas[order.indexOf(path)]!)));
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

// Upgrade existing gates atomically. Legacy arrivals keep their existing order.
function initializeQueueOrder(db: DatabaseSync, schema: string): void {
  const state = db.prepare(`SELECT version FROM ${schema}.gate WHERE id=1`).get();
  const exists = db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name='queue_order'`).get();
  if (state?.version === 2 && exists) return;
  if (state?.version !== 1 || exists) throw new Error('Unknown maintenance queue state');
  db.exec(`CREATE TABLE ${schema}.queue_order(sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, acceptance TEXT NOT NULL) STRICT`);
  db.exec(`INSERT INTO ${schema}.queue_order(id, acceptance) SELECT id, 'legacy:' || sequence FROM ${schema}.arrivals ORDER BY sequence`);
  db.exec(`UPDATE ${schema}.gate SET version=2 WHERE id=1`);
}

export function packageRoots(home: PackageHome): string[] {
  return [dirname(home.pluginsManifest), dirname(home.installedPlugins)];
}

// Only ESRCH proves absence. A reused PID may delay maintenance, never permit a takeover.
// Compare the entire claim again before reaping: an arrival during the probe wins.
export function deadTickets(roots: string[]): Set<string> {
  const rows = transaction(roots, gates => gates.flatMap(({ db, schema }) =>
    db.prepare(`SELECT body FROM ${schema}.tickets`).all()));
  const dead = new Set<string>();
  for (const { body } of rows) {
    const claim = ticketSchema.parse(JSON.parse(String(body)));
    try { process.kill(claim.pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') dead.add(String(body)); }
  }
  return dead;
}

export function assertNoCrossings({ db, schema }: Gate, port: number, dead: Set<string>): void {
  for (const row of db.prepare(`SELECT * FROM ${schema}.tickets`).all()) {
    const claim = ticketSchema.parse(JSON.parse(String(row.body)));
    if (row.token !== claim.token) throw new Error('Unknown maintenance ticket');
    if (claim.port && claim.port !== port) continue;
    if (!dead.has(String(row.body))) throw new Error(`Maintenance blocked: ${claim.kind} activity`);
    db.prepare(`DELETE FROM ${schema}.tickets WHERE token=?`).run(claim.token);
  }
}

export function ticket(kind: 'package' | 'task', port = 0) {
  const claim = { token: randomUUID(), pid: process.pid, startToken: ownProcessStartToken(), port, kind };
  return {
    acquire({ db, schema }: Gate) {
      db.prepare(`INSERT INTO ${schema}.tickets VALUES(?,?)`).run(claim.token, JSON.stringify(claim));
    },
    release({ db, schema }: Gate) {
      if (!db.prepare(`DELETE FROM ${schema}.tickets WHERE token=?`).run(claim.token).changes) throw new Error('Lost maintenance ticket');
    },
  };
}

/** A shared permit, not the CLI writer mutex. A cockpit and its child each hold one. */
export function beginPackageActivity(home: PackageHome): Permit {
  const roots = [...new Set(packageRoots(home))];
  const activity = ticket('package');
  transaction(roots, gates => {
    for (const gate of gates) {
      if (gate.attempt) throw new Error('Maintenance in progress. Try again after the restart.');
      activity.acquire(gate);
    }
  });
  return { release: () => transaction(roots, gates => gates.forEach(activity.release)) };
}

export function restoreWithPackagePermit<T>(home: Home, file: string, restore: () => T): T {
  const permit = file === 'plugins.json' ? beginPackageActivity(home) : undefined;
  try { return restore(); } finally { permit?.release(); }
}
