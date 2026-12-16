// real-clock: only checks that the assignment timestamp round-trips as UTC, not its value.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { RUNS_DB_FILE, RunDatabase } from './run-database.ts';
import { lazyStatements } from './run-database-lifecycle.ts';
import { MIGRATIONS } from './run-database-migrations.ts';
import { encodeRunRow } from './run-row.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { SquawkCodes } from './squawk-codes.ts';
import { RunStore, type RunRecord } from './store.ts';
import { spawnCapacityRefusal } from './task-capacity.ts';

let dir: string;
let path: string;
const opened: { close(): void }[] = [];
function track<T extends { close(): void }>(db: T): T { opened.push(db); return db; }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'squawk-codes-'));
  path = join(dir, RUNS_DB_FILE);
});
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});
const input = { title: 'example', task: 'work', workflow: 'quick-task', steps: [] };
function record(id: string, archived = false): RunRecord {
  return { ...input, id, archived, createdAt: '2026-01-02T03:04:05.000Z', status: RUN_STATUS.done, tokensUsed: 0 };
}

it('reserves a root before publication, including across connections, and resolves archived runs', () => {
  const first = track(RunStore.open(dir));
  const second = track(RunStore.open(dir));
  const run = first.createRun(input);
  const code = run.squawkCode!;
  expect(code).toMatch(/^\d{4}$/);
  expect(first.codes.resolveSquawkCode(code)).toBe(run.id);
  expect(second.codes.resolveSquawkCode(code)).toBeUndefined();
  expect(second.createRun(input).squawkCode).not.toBe(code);
  const assignedAt = first.codes.squawkCodeAssignedAt(code)!;
  expect(new Date(assignedAt).toISOString()).toBe(assignedAt);
  first.archive.setArchived(run.id, true);
  expect(second.codes.resolveSquawkCode(code)).toBe(run.id);
  expect(second.codes.squawkCodeAssignedAt(code)).toBe(assignedAt);
  expect(second.getRun(run.id)?.squawkCode).toBe(code);
  expect(second.codes.ensureSquawkCode(run.id)).toBe(code);
  expect(second.codes.resolveSquawkCode(`@${code}`)).toBeUndefined();
});

it('numbers by direct supervisor, keeps receipt retries stable and gives each sibling a new suffix', () => {
  const store = track(RunStore.open(dir));
  const root = store.createRun(input);
  store.updateRun(root.id, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
  function spawn(requestId: string, supervisorRunId?: string) {
    const id = randomUUID();
    return store.createOwnedRun(input, root.id, requestId, {
      role: 'worker', spawnGrant: { kinds: ['owned-isolated'], live: 2 }, permissions: [], parentRunId: root.id, supervisorRunId,
      workspace: { ownerRunId: id, resourceId: randomUUID(), kind: 'owned-isolated',
        path: join(dir, id), branch: `cez/${id.slice(0, 8)}`, baselineSha: 'a'.repeat(40) },
    }, 'a'.repeat(64), spawnCapacityRefusal);
  }
  const request = randomUUID();
  const worker = spawn(request);
  expect(worker.squawkCode).toBe(`${root.squawkCode}.1`);
  expect(spawn(request).id).toBe(worker.id);
  expect(spawn(randomUUID()).squawkCode).toBe(`${root.squawkCode}.2`);
  setRunStatus(store, worker.id, RUN_STATUS.running);
  const child = spawn(randomUUID(), worker.id);
  expect(child.squawkCode).toBe(`${root.squawkCode}.1.1`);
  expect(store.codes.resolveSquawkCode(child.squawkCode!)).toBe(child.id);
});

it('migrates active rows and just their archived ancestor chain, even in reverse insertion order', () => {
  const old = new DatabaseSync(path);
  old.exec(MIGRATIONS.slice(0, 17).join('\n') + '\nPRAGMA user_version = 17;');
  const insert = old.prepare(`INSERT INTO runs (id, created_at, status, archived, live, parent_run_id, revision, summary, data)
    VALUES (?, 'then', 'done', ?, 0, ?, 1, ?, ?)`);
  const root = randomUUID(), worker = randomUUID(), child = randomUUID();
  for (const [id, parent, supervisor] of [[child, root, worker], [worker, root, root], [root, null, null], ['old', null, null]] as const) {
    const run = record(id, id !== child);
    insert.run(id, Number(run.archived), parent, encodeRunRow(run).summary, JSON.stringify({ ...run, supervisorRunId: supervisor ?? undefined }));
  }
  old.close();
  const db = track(RunDatabase.open(path));
  const code = db.squawkCode(root)!;
  expect(code).toMatch(/^\d{4}$/);
  expect(db.squawkCode(worker)).toBe(`${code}.1`);
  expect(db.squawkCode(child)).toBe(`${code}.1.1`);
  expect(db.squawkCode('old')).toBeUndefined();
  expect(db.searchRootSummaries([code]).map(row => row.id)).toContain(root);
  expect(JSON.parse(db.get(child)!.summary)).toMatchObject({ squawkCode: `${code}.1.1` });
  expect(track(RunDatabase.open(path)).squawkCode(child)).toBe(`${code}.1.1`);
});

it('imports legacy archives without assigning on browse, then assigns on ensure or restore', () => {
  writeFileSync(join(dir, 'runs.json'), JSON.stringify([record('current'), { ...record('old', true), squawkCode: '0001' }, record('restore', true)]));
  const store = track(RunStore.open(dir));
  expect(store.queries.listRunSummaries().runs).toHaveLength(3);
  expect(store.getRun('current')?.squawkCode).toMatch(/^\d{4}$/);
  expect(store.getRun('old')?.squawkCode).toBeUndefined();
  expect(store.codes.squawkCode('old')).toBeUndefined();
  expect(() => store.codes.ensureSquawkCode('missing')).toThrow();
  const code = store.codes.ensureSquawkCode('old');
  expect(store.codes.resolveSquawkCode(code)).toBe('old');
  expect(store.getRun('old')?.squawkCode).toBe(code);
  expect(store.codes.squawkCode('restore')).toBeUndefined();
  const restored = store.archive.setArchived('restore', false)!;
  expect(restored.squawkCode).toMatch(/^\d{4}$/);
  expect(restored.squawkCode).not.toBe(code);
});

it('rolls allocations back with failed writes and never reuses a deleted worker or root code', () => {
  const db = track(RunDatabase.open(path));
  const root = encodeRunRow(record('root'));
  const worker = { ...encodeRunRow(record('worker')), parentRunId: root.id };
  db.transaction({ upserts: [root], deletes: [] });
  const code = db.squawkCode(root.id)!;
  expect(() => db.transaction({ upserts: [worker], deletes: [], beforeCommit: () => { throw new Error('abort'); } })).toThrow();
  expect(db.squawkCode(worker.id)).toBeUndefined();
  db.transaction({ upserts: [worker], deletes: [] });
  expect(db.squawkCode(worker.id)).toBe(`${code}.1`);
  db.transaction({ upserts: [], deletes: [worker.id] });
  expect(db.codeOwner(`${code}.1`)).toBeUndefined();
  db.transaction({ upserts: [worker], deletes: [] });
  expect(db.squawkCode(worker.id)).toBe(`${code}.2`);
  db.transaction({ upserts: [], deletes: [worker.id, root.id] });
  db.transaction({ upserts: [root], deletes: [] });
  expect(db.squawkCode(root.id)).not.toBe(code);
  expect(db.codeOwner(code)).toBeUndefined();
});

it('exhausts the entire four-digit range without replacement and expands again at six digits', () => {
  const db = track(new DatabaseSync(':memory:'));
  db.exec(MIGRATIONS[17]!);
  const codes = new SquawkCodes(db, lazyStatements);
  db.exec('BEGIN IMMEDIATE');
  const roots = new Set(Array.from({ length: 10_000 }, (_, i) => codes.reserve(String(i))));
  expect(roots.size).toBe(10_000);
  expect(roots.has('0000')).toBe(true);
  expect([...roots].every(code => /^\d{4}$/.test(code))).toBe(true);
  expect(codes.reserve('next')).toMatch(/^[1-9]\d{4}$/);
  // Skip to the last consumed ordinal without fabricating another 89,999 runs.
  db.exec("UPDATE squawk_codes SET ordinal = 100000 WHERE run_id = 'next'");
  expect(codes.reserve('expanded')).toMatch(/^[1-9]\d{5}$/);
  db.exec('COMMIT');
});

it('ensuring an archived child refreshes cached ancestors and preserves unrelated archives', () => {
  const root = randomUUID(), child = randomUUID();
  writeFileSync(join(dir, 'runs.json'), JSON.stringify([
    record(root, true), { ...record(child, true), supervisorRunId: root }, record('unrelated', true),
  ]));
  const store = track(RunStore.open(dir));
  store.queries.withReadCache(() => {
    expect(store.getRun(root)?.squawkCode).toBeUndefined();
    const code = store.codes.ensureSquawkCode(child);
    expect(code).toBe(`${store.getRun(root)?.squawkCode}.1`);
    expect(store.codes.squawkCode('unrelated')).toBeUndefined();
    expect(store.codes.ensureSquawkCode(child)).toBe(code);
  });
});

it('a competing writer cannot see or steal an uncommitted assignment', () => {
  const db = track(RunDatabase.open(path));
  const other = track(RunDatabase.open(path));
  const row = encodeRunRow(record('concurrent', true));
  db.transaction({ upserts: [row], deletes: [] });
  db.transaction({ upserts: [{ ...row, archived: false }], deletes: [], beforeCommit: () => {
    expect(other.squawkCode(row.id)).toBeUndefined();
    expect(() => other.ensureCodes(row.id)).toThrow(/locked/);
  } });
  const code = db.squawkCode(row.id);
  expect(code).toMatch(/^\d{4}$/);
  expect(other.ensureCodes(row.id).get(row.id)).toBe(code);
  // An old copy saved after ensure must not erase the assignment.
  other.transaction({ upserts: [row], deletes: [] });
  expect(JSON.parse(db.get(row.id)!.summary).squawkCode).toBe(code);
});
