import { randomInt } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { guardedJsonSql } from './guarded-json-sql.ts';
import type { RunRowInput } from './run-database.ts';
import type { lazyStatements } from './run-database-lifecycle.ts';

// parent_run_id groups every descendant under the family root. Follow supervisorIdOf instead.
const supervisor = guardedJsonSql(`CASE WHEN json_extract(data, '$.delegation.role') IS NOT 'invalid'
  THEN coalesce(json_extract(data, '$.supervisorRunId'), json_extract(data, '$.delegation.supervisorRunId'), parent_run_id) END`, 0, ['data']);

/** Leave unreadable and opaque rows alone; they must still round-trip through the database. */
function stamp(column: 'data' | 'summary'): string {
  return `CASE WHEN ${guardedJsonSql(`json_type(${column}, '$.title') = 'text'`, 0, [column])}
    THEN json_set(${column}, '$.squawkCode', :code) ELSE ${column} END`;
}

/** All writes run under the caller's BEGIN IMMEDIATE. The mapping, not a copied record,
 * owns each code. The copies let ordinary reads and the SQL search prefilter use it directly. */
export class SquawkCodes {
  private readonly sql;

  constructor(db: DatabaseSync, prepare: typeof lazyStatements) {
    this.sql = prepare(db, {
      code: 'SELECT code FROM squawk_codes WHERE run_id = ?',
      owner: 'SELECT run_id, assigned_at FROM squawk_codes WHERE code = ?',
      retire: 'UPDATE squawk_codes SET run_id = NULL WHERE run_id = ?',
      next: 'SELECT coalesce(max(ordinal), 0) + 1 AS n FROM squawk_codes WHERE supervisor_code = ?',
      reserve: 'INSERT INTO squawk_codes VALUES (?, ?, ?, ?, ?)',
      slot: 'SELECT value FROM squawk_slots WHERE slot = ?',
      replace: 'INSERT OR REPLACE INTO squawk_slots VALUES (?, ?)',
      consume: 'DELETE FROM squawk_slots WHERE slot = ?',
      adopted: 'SELECT id FROM main.runs WHERE (id = :family OR parent_run_id = :family) AND archived = 0 ORDER BY seq',
      parent: `SELECT ${supervisor} AS supervisor FROM main.runs WHERE id = ?`,
      stamp: `UPDATE main.runs SET summary = ${stamp('summary')}, data = ${stamp('data')} WHERE id = :id`,
    });
  }

  code(id: string): string | undefined { return this.sql.code.get(id)?.code as string | undefined; }
  owner(code: string): { id: string; assignedAt: string } | undefined {
    const row = this.sql.owner.get(code);
    return row?.run_id ? { id: row.run_id as string, assignedAt: row.assigned_at as string } : undefined;
  }
  assignedAt(code: string): string | undefined { return this.sql.owner.get(code)?.assigned_at as string | undefined; }
  retire(id: string): void { this.sql.retire.run(id); }

  /** Draw without replacement in the current decimal range, even when only one slot remains. */
  private root(first: number): string {
    let end = 10_000;
    while (first >= end) end *= 10;
    const pick = randomInt(first, end);
    const value = (slot: number) => this.sql.slot.get(slot)?.value as number | undefined ?? slot;
    const drawn = value(pick);
    if (pick !== first) this.sql.replace.run(pick, value(first));
    this.sql.consume.run(first);
    return String(drawn).padStart(4, '0');
  }

  reserve(id: string, parent = ''): string {
    const n = this.sql.next.get(parent)!.n as number;
    const code = parent ? `${parent}.${n}` : this.root(n - 1);
    this.sql.reserve.run(code, id, new Date().toISOString(), parent, n);
    return code;
  }

  /** Walk upward before numbering downward. A missing or cyclic legacy link must not prevent
   * opening the database. Treat the highest reachable row as a root in that case. */
  ensure(id: string, assigned?: Map<string, string>): string {
    const path = new Set<string>();
    let current = id;
    let code = this.code(current);
    while (!code && !path.has(current)) {
      const row = this.sql.parent.get(current);
      if (!row) break;
      path.add(current);
      if (typeof row.supervisor !== 'string') break;
      current = row.supervisor;
      code = this.code(current);
    }
    for (const runId of [...path].reverse()) {
      code = this.reserve(runId, code);
      this.sql.stamp.run({ id: runId, code });
      assigned?.set(runId, code);
    }
    if (!code) throw new Error(`Unknown run: ${id}`);
    return code;
  }

  /** After all upserts, so a legacy import can put a child before its supervisor. */
  assign(rows: readonly RunRowInput[], adopted: ReadonlySet<string>): Map<string, string> {
    const codes = new Map<string, string>();
    for (const family of adopted) {
      for (const row of this.sql.adopted.all({ family })) this.ensure(row.id as string, codes);
    }
    for (const row of rows) {
      const existing = this.code(row.id);
      if (!existing) {
        if (!row.archived) this.ensure(row.id, codes);
      } else if (row.squawkCode !== existing) {
        this.sql.stamp.run({ id: row.id, code: existing });
        codes.set(row.id, existing);
      }
    }
    return codes;
  }
}
