import { guardedJsonSql } from './guarded-json-sql.ts';
import { RUN_DATABASE_READABLE_FROM, RUN_DATABASE_SCHEMA_VERSION } from './run-database-version.ts';
import { runIndexAdoption, runIndexView } from './run-index-rows.ts';
import { CONVERSATION_ARCHIVE_COLUMNS } from './conversation-archive.ts';
import { RUN_INDEXES } from './run-indexes.ts';
import { claimOwnerLive } from './run-claims.ts';
import { warnFallbackRunSource } from './project-run-sources.ts';
import { cpSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, type SQLOutputValue, type StatementSync } from 'node:sqlite';
import { pathPresent } from '../project-paths.ts';
import { RunConflictError, type RunRowInput } from './run-database.ts';
import { toRunBindings, toRunRow } from './run-database-row.ts';

type RunChanges = { upserts: readonly RunRowInput[]; deletes: readonly string[]; adoptFallback?: readonly string[]; fence?: { owner: { session: string } } };

/** A write reached a run that is still read only under `.ai/squawk/`. The store refuses such
 *  writes first, so this error means a caller bypassed it. */
export class FallbackWriteRefusedError extends Error {
  constructor(readonly runId: string, source: string) {
    super(`Refused an automatic write to read-only run ${runId} from ${dirname(source)}. Use the binary that migrated the project.`);
    this.name = 'FallbackWriteRefusedError';
  }
}

/** A read projection over two stores. All writes still address main's real tables.
 * Prepared handles follow a deferred connection when an explicit write opens disk.
 * Normal one-directory connections never use this adapter. */
export class ProjectRunConnection {
  readonly connection: DatabaseSync;
  private current: DatabaseSync;
  private deferred: boolean;
  private copied: string[] = [];
  private attached = false;
  /** The attached fallback has `conversation_archive` (schema 16 and later). */
  private fallbackArchive = false;
  private sourceTable = 'project_json';

  constructor(initial: DatabaseSync, readonly target: string, readonly source: string,
    private readonly openDisk: () => DatabaseSync, private readonly jsonRows: readonly RunRowInput[] | undefined, deferred: boolean, private readonly sourceFailed?: () => void) {
    this.current = initial;
    this.deferred = deferred;
    this.configure(initial);
    this.connection = new Proxy(initial, { get: (_target, key) => {
      if (key === 'prepare') return (sql: string) => this.prepare(sql);
      const value = Reflect.get(this.current, key, this.current);
      return typeof value === 'function' ? value.bind(this.current) : value;
    } });
  }

  /** Called only before a run write or a family claim, never a query/cache read. */
  writable(): void {
    if (this.deferred) {
      mkdirSync(dirname(this.target), { recursive: true });
      this.switchToDisk();
      // A legacy database this process just created has nothing to import; an existing one keeps its marker.
      this.current.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('import-complete', 'project-write')").run();
    }
    mkdirSync(join(dirname(this.target), 'runs'), { recursive: true });
  }

  private switchToDisk(): void {
    const disk = this.openDisk();
    try { this.configure(disk); }
    catch (error) { disk.close(); throw error; }
    this.current.close();
    this.current = disk;
    this.deferred = false;
  }

  private refresh(): void {
    if (this.deferred && !this.current.isTransaction && pathPresent(this.target)) this.switchToDisk();
  }

  isFallback(id: string): boolean {
    this.refresh();
    return !this.current.prepare('SELECT 1 FROM main.runs WHERE id = ?').get(id) &&
      Boolean(this.current.prepare('SELECT 1 FROM project_runs WHERE id = ?').get(id));
  }

  hasFallback(id: string): boolean {
    this.refresh();
    return Boolean(this.current.prepare(`SELECT 1 FROM ${this.sourceTable} WHERE id = ?`).get(id));
  }

  /** A family is read only while any member's winning row is a fallback row. */
  familyHasFallback(family: string): boolean {
    this.refresh();
    return Boolean(this.current.prepare(`SELECT 1 FROM ${this.sourceTable} source WHERE (source.id = ? OR source.parent_run_id = ?)
      AND NOT EXISTS (SELECT 1 FROM main.runs legacy WHERE legacy.id = source.id) LIMIT 1`).get(family, family));
  }

  /**
   * The database half of the fallback rule: no upsert of a row whose winning copy is a fallback row,
   * and no delete of an ID that has any fallback copy (rule A), unless the transaction adopts its
   * family. Family policy (mixed families, claims, held runs) stays in the store; this guard only
   * catches a store bypass. Checked here only while no legacy database exists, so a refused write
   * cannot create one; otherwise inside the transaction, after the fence (`preserveFamilies`).
   */
  beforeWrite(changes: RunChanges): ReadonlySet<string> {
    const adopted = new Set(changes.adoptFallback ?? []);
    this.assertAdoptable(adopted, changes.fence?.owner.session);
    if (this.deferred) this.assertWritable(changes, adopted);
    if (changes.upserts.length || changes.deletes.length || adopted.size) this.writable();
    return adopted;
  }

  /** A family with a fallback member is never claimed here; adoption copies it first. */
  /**
   * The claim rows of both physical databases, unmerged. `project_claims` lets the legacy row win
   * a family, so a stale claim there would hide a live one in the fallback database; a check that
   * asks whether any owner is live reads both.
   */
  physicalClaims(columns: string): Array<Record<string, SQLOutputValue>> {
    const main = this.current.prepare(`SELECT ${columns} FROM main.run_claims`).all();
    return this.attached ? [...main, ...this.current.prepare(`SELECT ${columns} FROM project_fallback.run_claims`).all()] : main;
  }

  claimable<T extends { family: string }>(take: readonly T[]): readonly T[] {
    const kept = take.filter(({ family }) => !this.familyHasFallback(family));
    if (kept.length) this.writable();
    return kept;
  }

  assertWritable(changes: RunChanges, adopted: ReadonlySet<string>): void {
    const refused = this.refusedRows(changes, adopted);
    if (refused.length) throw new FallbackWriteRefusedError(refused[0]!, this.source);
  }

  /** Every row the guard refuses: an upsert of a fallback-selected row, a delete of an ID with any fallback copy. */
  private refusedRows(changes: RunChanges, adopted: ReadonlySet<string>): string[] {
    return [...changes.upserts.filter(row => !adopted.has(row.parentRunId ?? row.id) && this.isFallback(row.id)).map(row => row.id),
      ...changes.deletes.filter(id => this.hasFallback(id))];
  }

  private configure(db: DatabaseSync): void {
    let table: string;
    let attached = false;
    try { table = this.jsonRows ? this.jsonTable(db) : this.attach(db); attached = !this.jsonRows; }
    catch (error) {
      this.sourceFailed?.();
      try { db.exec('DETACH DATABASE project_fallback'); } catch { /* attach may have failed before publication */ }
      warnFallbackRunSource(this.source, error); table = this.jsonTable(db);
    }
    const columns = db.prepare('PRAGMA main.table_info(runs)').all();
    const sourceNames = new Set(db.prepare(`PRAGMA ${attached ? 'project_fallback' : 'temp'}.table_info(${attached ? 'runs' : 'project_json'})`).all().map(row => row.name));
    // Negative source sequences preserve insertion order and never collide with main's rowids.
    const sourceColumns = columns.map(({ name, dflt_value }) => {
      if (name === 'seq') return 'seq - 9007199254740991 AS seq';
      if (!sourceNames.has(name)) return `${dflt_value ?? 'NULL'} AS ${name}`;
      // A fallback's code belongs to a different allocation table. Adoption assigns a local one.
      if (name === 'data' || name === 'summary') {
        return `CASE WHEN ${guardedJsonSql(`json_type(${name}, '$.squawkCode') IS NOT NULL`, 0, [name])}
          THEN json_remove(${name}, '$.squawkCode') ELSE ${name} END AS ${name}`;
      }
      return String(name);
    }).join(', ');
    db.exec(`CREATE TEMP VIEW project_runs AS SELECT * FROM main.runs UNION ALL
      SELECT ${sourceColumns} FROM ${table} source WHERE NOT EXISTS (SELECT 1 FROM main.runs legacy WHERE legacy.id = source.id)`);
    // A fallback row's index rows come from its record: an older fallback may not have the table.
    for (const { index } of RUN_INDEXES) db.exec(runIndexView(index, table));
    this.fallbackArchive = attached && hasTable(db, 'project_fallback', 'conversation_archive');
    // A fallback root's archived ledger entries read as main's do; a root main also holds wins.
    if (hasTable(db, 'main', 'conversation_archive')) {
      db.exec(`CREATE TEMP VIEW project_conversation_archive AS SELECT ${CONVERSATION_ARCHIVE_COLUMNS} FROM main.conversation_archive${this.fallbackArchive
        ? ` UNION ALL SELECT ${CONVERSATION_ARCHIVE_COLUMNS} FROM project_fallback.conversation_archive source
          WHERE NOT EXISTS (SELECT 1 FROM main.runs legacy WHERE legacy.id = source.root_id)` : ''}`);
    }
    this.attached = attached;
    this.sourceTable = table;
    const claims = attached ? 'SELECT * FROM project_fallback.run_claims' : 'SELECT * FROM main.run_claims WHERE 0';
    db.exec(`CREATE TEMP VIEW project_claims AS SELECT * FROM main.run_claims UNION ALL
      SELECT * FROM (${claims}) source WHERE NOT EXISTS (SELECT 1 FROM main.run_claims legacy WHERE legacy.family = source.family)`);
  }

  private attach(db: DatabaseSync): string {
    const url = pathToFileURL(this.source);
    url.searchParams.set('mode', 'ro');
    db.prepare('ATTACH DATABASE ? AS project_fallback').run(url.href);
    const version = Number(db.prepare('PRAGMA project_fallback.user_version').get()!.user_version);
    if (version < RUN_DATABASE_READABLE_FROM || version > RUN_DATABASE_SCHEMA_VERSION) throw new Error(`Unsupported fallback run schema: ${version}`);
    db.prepare('SELECT 1 FROM project_fallback.run_claims LIMIT 1').get();
    return 'project_fallback.runs';
  }

  private jsonTable(db: DatabaseSync): string {
    db.exec('CREATE TEMP TABLE project_json AS SELECT * FROM main.runs WHERE 0');
    const insert = db.prepare(`INSERT INTO project_json
      (seq, id, created_at, finished_at, status, archived, live, parent_run_id, client_request_id,
       group_id, worktree_path, branch, base_branch, revision, data, summary)
      VALUES (:seq, :id, :createdAt, :finishedAt, :status, :archived, :live, :parentRunId,
       :clientRequestId, :groupId, :worktreePath, :branch, :baseBranch, :revision, :data, :summary)`);
    this.jsonRows?.forEach((row, index) => insert.run({ ...toRunBindings(row, 1), seq: index + 1 }));
    return 'project_json';
  }

  private prepare(sql: string): StatementSync {
    const projected = projectReadTables(sql);
    let owner = this.current;
    let statement = owner.prepare(projected);
    return new Proxy(statement, { get: (_target, key) => {
      this.refresh();
      if (owner !== this.current) { owner = this.current; statement = owner.prepare(projected); }
      const value = Reflect.get(statement, key, statement);
      return typeof value === 'function' ? value.bind(statement) : value;
    } });
  }

  /** A live process still owns the family, under either directory: adoption must wait for it.
   *  `session` is the adopter's own claim session, which may already hold the legacy claim. */
  assertAdoptable(families: Iterable<string>, session?: string): void {
    for (const family of families) {
      const legacy = this.current.prepare('SELECT session, pid, start_token AS startToken FROM main.run_claims WHERE family = ?').get(family);
      if (legacy && legacy.session !== session && claimOwnerLive({ session: String(legacy.session), pid: Number(legacy.pid), startToken: legacy.startToken === null ? null : String(legacy.startToken) })) {
        throw new Error(`Run family ${family} is in use by another process: ${dirname(this.target)}`);
      }
      const sourceClaim = this.attached ? this.current.prepare('SELECT session, pid, start_token AS startToken FROM project_fallback.run_claims WHERE family = ?').get(family) : undefined;
      if (sourceClaim && claimOwnerLive({ session: String(sourceClaim.session), pid: Number(sourceClaim.pid), startToken: sourceClaim.startToken === null ? null : String(sourceClaim.startToken) })) {
        throw new Error(`Fallback family is in use by another process: ${dirname(this.source)}`);
      }
    }
  }

  /** Explicit adoption only: inside the primary transaction, after its ownership and row fences passed. */
  preserveFamilies(families: ReadonlySet<string>, changes: RunChanges): void {
    this.assertAdoptable(families, changes.fence?.owner.session);
    for (const family of families) {
      const rows = this.current.prepare(`SELECT * FROM project_runs WHERE id = ? OR parent_run_id = ?`).all(family, family);
      const presentIds = new Set(rows.map(row => row.id as string));
      for (const row of rows) {
        const id = row.id as string;
        if (!this.isFallback(id)) continue;
        this.copyRunFiles(id);
        if (id === family) this.copyRetainedWorkerResults(row.data, presentIds);
        this.current.prepare(`INSERT INTO main.meta (key, value) VALUES ('commit-seq', ?)
          ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`)
          .run(String(row.revision));
        const columns = Object.keys(row).filter(key => key !== 'seq');
        this.current.prepare(`INSERT INTO main.runs (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
          .run(...columns.map(key => row[key] as string | number | null));
        for (const { index } of RUN_INDEXES) this.current.prepare(runIndexAdoption(index)).run({ id });
        if (this.fallbackArchive) this.adoptArchive(id);
      }
    }
    // Inside the transaction, after the fence: another process may have added a fallback copy since the
    // writer queued this change. Each refused row is a conflict, so the store settles it per row and
    // commits the rest of its batch instead of retrying the refused change forever.
    const refused = this.refusedRows(changes, new Set());
    if (refused.length) throw new RunConflictError(refused.map(id => {
      const row = this.current.prepare('SELECT * FROM project_runs WHERE id = ?').get(id);
      return { id, reason: 'fallback' as const, current: row ? toRunRow(row) : undefined };
    }));
  }

  /** An adopted root's archived ledger entries and their members come with its row. */
  private adoptArchive(id: string): void {
    this.current.prepare(`INSERT OR IGNORE INTO main.conversation_archive (${CONVERSATION_ARCHIVE_COLUMNS})
      SELECT ${CONVERSATION_ARCHIVE_COLUMNS} FROM project_fallback.conversation_archive WHERE root_id = ?`).run(id);
    for (const table of ['conversation_archive_members', 'conversation_members']) {
      this.current.prepare(`INSERT OR IGNORE INTO main.${table} (root_id, member_id)
        SELECT root_id, member_id FROM project_fallback.conversation_archive_members WHERE root_id = ?`).run(id);
    }
  }

  commitFiles(): void { this.copied = []; }
  rollbackFiles(): void {
    for (const path of this.copied) rmSync(path, { recursive: true, force: true });
    this.copied = [];
  }

  private copyRunPath(path: string, destination: string): void {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Cannot preserve redirected fallback run file: ${path}`);
    if (pathPresent(destination)) {
      if (sameRunFiles(path, destination)) return;
      throw new Error(`Legacy run sidecar already exists without its record: ${destination}`);
    }
    this.copied.push(destination);
    cpSync(path, destination, { recursive: true, force: false, errorOnExist: true, dereference: false });
  }

  private copyRunFiles(id: string): void {
    const source = join(dirname(this.source), 'runs');
    if (!pathPresent(source)) return;
    const target = join(dirname(this.target), 'runs');
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source)) {
      if (!name.startsWith(`${id}.`) && !name.startsWith(`${id}-`)) continue;
      this.copyRunPath(join(source, name), join(target, name));
    }
  }

  /** Copy retained `<workerId>-results/` directories for workers already deleted from the fallback family. */
  private copyRetainedWorkerResults(rawData: unknown, presentIds: ReadonlySet<string>): void {
    const source = join(dirname(this.source), 'runs');
    if (!pathPresent(source)) return;
    const target = join(dirname(this.target), 'runs');
    for (const workerId of retainedWorkerIds(rawData)) {
      if (presentIds.has(workerId)) continue;
      const name = `${workerId}-results`;
      const path = join(source, name);
      if (!pathPresent(path)) continue;
      mkdirSync(target, { recursive: true });
      this.copyRunPath(path, join(target, name));
    }
  }
}

const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function retainedWorkerIds(rawData: unknown): string[] {
  if (typeof rawData !== 'string') return [];
  let parsed: unknown;
  try { parsed = JSON.parse(rawData); } catch { return []; }
  const delegation = (parsed as { delegation?: { role?: unknown; receipts?: unknown; results?: unknown } } | null)?.delegation;
  if (!delegation || delegation.role !== 'root') return [];
  const ids = new Set<string>();
  for (const list of [delegation.receipts, delegation.results]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const workerId = (entry as { workerId?: unknown } | null)?.workerId;
      if (typeof workerId === 'string' && UUID_ID.test(workerId)) ids.add(workerId);
    }
  }
  return [...ids];
}

function hasTable(db: DatabaseSync, schema: string, table: string): boolean {
  return db.prepare(`SELECT 1 FROM ${schema}.sqlite_schema WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}

const PROJECT_VIEWS: Record<string, string> = { runs: 'project_runs', run_claims: 'project_claims', conversation_archive: 'project_conversation_archive',
  ...Object.fromEntries(RUN_INDEXES.map(({ index }) => [index.table, `project_${index.table}`])) };
/** Match only table references. Quoted text and comments are opaque to the projection. A view has
 *  no index, so an index hint on a projected table is dropped. */
const PROJECT_READ = new RegExp(String.raw`('(?:''|[^'])*'|"(?:""|[^"])*"|${'`'}[^${'`'}]*${'`'}|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/)|\b(FROM|JOIN)(\s+)(${Object.keys(PROJECT_VIEWS).join('|')})\b(?:(\s+(?:AS\s+)?[a-z_]\w*)?\s+(?:INDEXED\s+BY\s+\w+|NOT\s+INDEXED)\b)?`, 'gi');

function projectReadTables(sql: string): string {
  return sql.replace(PROJECT_READ,
    (match, quoted: string | undefined, keyword: string, space: string, table: string, hintAlias: string | undefined, offset: number) => {
      // A DELETE target stays the primary table; every other reference, nested reads in writes included, is a read.
      if (quoted || /\bDELETE\s*$/i.test(sql.slice(0, offset))) return match;
      const view = `${keyword}${space}${PROJECT_VIEWS[table.toLowerCase()]}`;
      if (/(?:INDEXED\s+BY\s+\w+|NOT\s+INDEXED)$/i.test(match)) return `${view}${hintAlias ?? ` AS ${table}`}`;
      const next = /^\s+(?:AS\s+)?([a-z_]\w*|"|`|\[)/i.exec(sql.slice(offset + match.length))?.[1];
      const aliased = next && !/^(WHERE|JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|GROUP|ORDER|LIMIT|UNION|INTERSECT|EXCEPT|ON|USING|NOT)$/i.test(next);
      return `${view}${aliased ? '' : ` AS ${table}`}`;
    });
}

/** A previous process may have copied a sidecar before its SQLite transaction committed. */
function sameRunFiles(source: string, target: string): boolean {
  const from = lstatSync(source), to = lstatSync(target);
  if (from.isFile() && to.isFile()) return readFileSync(source).equals(readFileSync(target));
  if (!from.isDirectory() || !to.isDirectory()) return false;
  const names = readdirSync(source).sort(), existing = readdirSync(target).sort();
  return names.length === existing.length && names.every((name, index) =>
    name === existing[index] && sameRunFiles(join(source, name), join(target, name)));
}
