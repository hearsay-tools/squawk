// real-clock: static fixture timestamps are stored in SQLite rows and never compared to wall clock.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';

import { RUN_DATABASE_SCHEMA_VERSION, RUNS_DB_FILE } from './run-database.ts';
import { RunStore } from './store.ts';
import { supervisedRunsOf } from './supervised.ts';
import { supervisorIdOf } from './task-rights.ts';
import { taskWorkspaceOf } from './task-workspace.ts';

/**
 * Saved runs stay a one-way door across the persistence move (hearsay-tools/squawk#4043): the
 * fixture is a dump of `runs.db` and an event file written by the code before the move
 * (`.ai/qa/4043/make-saved-runs-fixture.ts` at that commit), with what that code read back and
 * wrote back. This code must read the same records and write the same rows, byte for byte.
 */
interface SavedRunsFixture {
  ids: { plain: string; archived: string; root: string; extras: string };
  before: { userVersion: number; schema: string[]; tables: Record<string, Array<Record<string, unknown>>> };
  events: string;
  decoded: Record<string, unknown>;
  after: { runs: Array<Record<string, unknown>> };
}
const fixture = JSON.parse(readFileSync(new URL('./__fixtures__/saved-runs-13c09e5a.json', import.meta.url), 'utf8')) as SavedRunsFixture;

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cez-saved-runs-'));
  const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
  for (const sql of fixture.before.schema) db.exec(sql);
  db.exec(`PRAGMA user_version = ${fixture.before.userVersion}`);
  for (const [table, rows] of Object.entries(fixture.before.tables)) {
    for (const row of rows) {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => row[column] as string | number | null));
    }
  }
  db.close();
  mkdirSync(join(dataDir, 'runs'), { recursive: true });
  writeFileSync(join(dataDir, 'runs', `${fixture.ids.plain}.ndjson`), fixture.events);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

const storedRuns = () => {
  const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE), { readOnly: true });
  try { return db.prepare('SELECT * FROM runs ORDER BY seq').all(); } finally { db.close(); }
};

describe('runs saved before the persistence move', () => {
  it('read back as the same records, with the same events', () => {
    const store = RunStore.open(dataDir);
    try {
      for (const [key, id] of Object.entries(fixture.ids)) expect(JSON.parse(JSON.stringify(store.getRun(id))), key).toEqual(fixture.decoded[key]);
      expect(store.eventLog.readEvents(fixture.ids.plain)).toEqual(fixture.events.trim().split('\n').map((line) => JSON.parse(line)));
    } finally {
      store.close();
    }
    expect(storedRuns()).toEqual(fixture.before.tables.runs);
  });

  it('write back the same rows: a debounced save, a committed write, a newer writer\'s field and an untouched row', () => {
    const store = RunStore.open(dataDir);
    try {
      store.updateRun(fixture.ids.plain, { title: 'plain, renamed' });
      store.updateRun(fixture.ids.extras, { title: 'extras, renamed' });
      store.persistence.flush();
      store.updateRun(fixture.ids.root, { allowWorkers: true });
    } finally {
      store.close();
    }
    expect(storedRuns()).toEqual(fixture.after.runs);
  });
});

describe('saved runs with optional E4 workspace fields', () => {
  const SHA = 'a'.repeat(40);
  const ROOT_ID = '11111111-1111-4111-8111-111111111111';
  const WORKER_OWNED_ID = '22222222-2222-4222-8222-222222222222';
  const WORKER_SHARED_ID = '33333333-3333-4333-8333-333333333333';
  const RES_OWNED = '44444444-4444-4444-8444-444444444444';
  const RES_SHARED = '55555555-5555-4555-8555-555555555555';

  function insertRawRun(seq: number, record: Record<string, unknown>): void {
    const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    try {
      const delegation = record.delegation as { parentRunId?: string } | undefined;
      db.prepare(`INSERT INTO runs (
        seq, id, created_at, finished_at, status, archived, live,
        parent_run_id, client_request_id, group_id, worktree_path, branch, base_branch, revision, summary, data
      ) VALUES (?, ?, ?, NULL, ?, 0, 0, ?, NULL, NULL, ?, ?, ?, 1, ?, ?)`).run(
        seq,
        String(record.id),
        String(record.createdAt),
        String(record.status),
        delegation?.parentRunId ?? null,
        typeof record.worktreePath === 'string' ? record.worktreePath : null,
        typeof record.branch === 'string' ? record.branch : null,
        typeof record.baseBranch === 'string' ? record.baseBranch : null,
        JSON.stringify({ id: record.id, title: record.title, status: record.status, createdAt: record.createdAt, archived: false }),
        JSON.stringify(record),
      );
    } finally {
      db.close();
    }
  }

  function rawRecord(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      title: `run ${id}`,
      workflow: 'quick-task',
      task: 'work',
      status: RUN_STATUS.done,
      createdAt: '2026-12-03T12:00:00.000Z',
      tokensUsed: 0,
      archived: false,
      steps: [],
      ...extra,
    };
  }

  it('keeps schema version 16 and decodes saved pre-E4 shapes, E4 workspace fields, and malformed values', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(16);
    insertRawRun(100, rawRecord('plain-no-wt', { worktree: false, baseBranch: SHA }));
    insertRawRun(101, rawRecord('plain-removed', { status: RUN_STATUS.done }));
    insertRawRun(102, rawRecord('plain-reclaimed', { worktreeReclaimedAt: '2026-12-02T00:00:00.000Z', branch: 'cez/reclaim' }));
    insertRawRun(103, rawRecord(WORKER_OWNED_ID, {
      delegation: {
        role: 'worker',
        parentRunId: ROOT_ID,
        permissions: [],
        workspace: { ownerRunId: WORKER_OWNED_ID, resourceId: RES_OWNED, kind: 'owned-isolated', path: '/wt/w1', branch: 'cez/22222222', baselineSha: SHA },
      },
    }));
    insertRawRun(104, rawRecord(WORKER_SHARED_ID, {
      delegation: {
        role: 'worker',
        parentRunId: ROOT_ID,
        permissions: [],
        workspace: { ownerRunId: WORKER_SHARED_ID, resourceId: RES_SHARED, kind: 'shared', path: '/wt/root', hostRunId: ROOT_ID, baselineSha: SHA },
      },
    }));
    insertRawRun(105, rawRecord('e4-fields', {
      workspace: { kind: 'owned', resourceId: RES_OWNED, path: '/wt/e4', branch: 'cez/e4', baselineSha: SHA },
      workspaceRemoval: { mode: 'reclaim', requestedAt: '2026-12-03T12:05:00.000Z' },
    }));
    insertRawRun(106, rawRecord('e4-malformed', {
      workspace: { kind: 'owned', resourceId: 'not-a-uuid' },
      workspaceRemoval: { mode: 'invalid' },
    }));

    const store = RunStore.open(dataDir);
    try {
      expect(taskWorkspaceOf(store.getRun('plain-no-wt')!)).toEqual({ kind: 'project', origin: 'legacy' });
      expect(taskWorkspaceOf(store.getRun('plain-removed')!)).toEqual({ kind: 'owned', origin: 'removed' });
      expect(taskWorkspaceOf(store.getRun('plain-reclaimed')!)).toEqual({ kind: 'owned', branch: 'cez/reclaim', origin: 'legacy' });
      expect(taskWorkspaceOf(store.getRun(WORKER_OWNED_ID)!)).toEqual({
        kind: 'owned', resourceId: RES_OWNED, path: '/wt/w1', branch: 'cez/22222222', baselineSha: SHA, origin: 'delegation',
      });
      expect(taskWorkspaceOf(store.getRun(WORKER_SHARED_ID)!)).toEqual({
        kind: 'shared', resourceId: RES_SHARED, path: '/wt/root', hostRunId: ROOT_ID, baselineSha: SHA, origin: 'delegation',
      });

      const withE4 = store.getRun('e4-fields')!;
      expect(withE4.workspace).toEqual({ kind: 'owned', resourceId: RES_OWNED, path: '/wt/e4', branch: 'cez/e4', baselineSha: SHA });
      expect(withE4.workspaceRemoval).toEqual({ mode: 'reclaim', requestedAt: '2026-12-03T12:05:00.000Z' });
      expect(taskWorkspaceOf(withE4)).toEqual({ kind: 'owned', resourceId: RES_OWNED, path: '/wt/e4', branch: 'cez/e4', baselineSha: SHA, origin: 'record' });

      const salvaged = store.getRun('e4-malformed')!;
      expect(salvaged.workspace).toBeUndefined();
      expect(salvaged.workspaceRemoval).toBeUndefined();

      // S4: new plain tasks emit top-level `workspace` (`owned` by default without `baselineSha`, `project` for `--no-worktree`).
      const createdPlain = store.createRun({ title: 'plain', task: 't', workflow: 'quick-task', steps: [] });
      expect(createdPlain.workspace).toEqual({
        kind: 'owned',
        resourceId: expect.any(String),
        path: expect.stringMatching(/worktrees[/\\]/),
        branch: `cez/${createdPlain.id.slice(0, 8)}`,
      });
      expect(createdPlain.workspace && 'baselineSha' in createdPlain.workspace ? createdPlain.workspace.baselineSha : undefined).toBeUndefined();
      const createdProject = store.createRun({ title: 'project', task: 't', workflow: 'quick-task', worktree: false, steps: [] });
      expect(createdProject.workspace).toEqual({ kind: 'project' });
    } finally {
      store.close();
    }
  });

  it('decodes saved pre-E5 and E5 supervisor shapes on schema 16, salvages malformed supervisorRunId, and round-trips', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(16);
    const SUB_WORKER_ID = '66666666-6666-4666-8666-666666666666';
    const E5_SUPERVISED_ID = '77777777-7777-4777-8777-777777777777';
    const INVALID_DELEGATION_ID = '88888888-8888-4888-8888-888888888888';
    const MALFORMED_SUPERVISOR_ID = '99999999-9999-4999-8999-999999999999';
    const PLAIN_SUPERVISOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

    insertRawRun(200, rawRecord(ROOT_ID, {
      delegation: { role: 'root', permissions: ['spawn', 'inspect', 'wait'], receipts: [] },
    }));
    insertRawRun(201, rawRecord(PLAIN_SUPERVISOR_ID));
    // Pre-E5 direct worker (no top-level supervisorRunId).
    insertRawRun(202, rawRecord(WORKER_OWNED_ID, {
      delegation: {
        role: 'worker',
        parentRunId: ROOT_ID,
        permissions: [],
        workspace: { ownerRunId: WORKER_OWNED_ID, resourceId: RES_OWNED, kind: 'owned-isolated', path: '/wt/w1', branch: 'cez/22222222', baselineSha: SHA },
      },
    }));
    // Pre-E5 sub-worker (delegation.supervisorRunId only, no top-level supervisorRunId).
    insertRawRun(203, rawRecord(SUB_WORKER_ID, {
      delegation: {
        role: 'worker',
        parentRunId: ROOT_ID,
        supervisorRunId: WORKER_OWNED_ID,
        permissions: [],
        workspace: { ownerRunId: SUB_WORKER_ID, resourceId: RES_SHARED, kind: 'shared', path: '/wt/w1', hostRunId: WORKER_OWNED_ID, baselineSha: SHA },
      },
    }));
    // E5 non-delegation supervised task (top-level supervisorRunId, indexed on parent_run_id).
    const db = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    try {
      const nonDelegation = rawRecord(E5_SUPERVISED_ID, { supervisorRunId: PLAIN_SUPERVISOR_ID });
      db.prepare(`INSERT INTO runs (
        seq, id, created_at, finished_at, status, archived, live,
        parent_run_id, client_request_id, group_id, worktree_path, branch, base_branch, revision, summary, data
      ) VALUES (?, ?, ?, NULL, ?, 0, 0, ?, NULL, NULL, NULL, NULL, NULL, 1, ?, ?)`).run(
        204, E5_SUPERVISED_ID, String(nonDelegation.createdAt), String(nonDelegation.status), PLAIN_SUPERVISOR_ID,
        JSON.stringify({ id: E5_SUPERVISED_ID, title: nonDelegation.title, status: nonDelegation.status, createdAt: nonDelegation.createdAt, archived: false, workflow: 'quick-task', workflowLabel: 'quick-task', tokensUsed: 0, supervisorRunId: PLAIN_SUPERVISOR_ID }),
        JSON.stringify(nonDelegation),
      );
    } finally {
      db.close();
    }
    // Quarantined delegation with top-level supervisorRunId still reports undefined supervisor.
    insertRawRun(205, rawRecord(INVALID_DELEGATION_ID, {
      delegation: { role: 'invalid' },
      supervisorRunId: ROOT_ID,
    }));
    // Malformed top-level supervisorRunId is salvaged to undefined without evicting the row.
    insertRawRun(206, rawRecord(MALFORMED_SUPERVISOR_ID, {
      supervisorRunId: 'not-a-uuid',
    }));

    const store = RunStore.open(dataDir);
    try {
      expect(supervisorIdOf(store.getRun(ROOT_ID))).toBeUndefined();
      expect(supervisorIdOf(store.getRun(PLAIN_SUPERVISOR_ID))).toBeUndefined();
      expect(supervisorIdOf(store.getRun(WORKER_OWNED_ID))).toBe(ROOT_ID);
      expect(supervisorIdOf(store.getRun(SUB_WORKER_ID))).toBe(WORKER_OWNED_ID);
      expect(supervisorIdOf(store.getRun(E5_SUPERVISED_ID))).toBe(PLAIN_SUPERVISOR_ID);
      expect(store.getRun(E5_SUPERVISED_ID)?.supervisorRunId).toBe(PLAIN_SUPERVISOR_ID);
      expect(supervisorIdOf(store.getRun(INVALID_DELEGATION_ID))).toBeUndefined();
      expect(store.getRun(MALFORMED_SUPERVISOR_ID)).toBeDefined();
      expect(store.getRun(MALFORMED_SUPERVISOR_ID)?.supervisorRunId).toBeUndefined();
      expect(supervisorIdOf(store.getRun(MALFORMED_SUPERVISOR_ID))).toBeUndefined();

      // supervisedRunsOf finds pre-E5 family workers, sub-workers, and cold non-delegation rows.
      expect(supervisedRunsOf(store, ROOT_ID).map((r) => r.id)).toEqual([WORKER_OWNED_ID]);
      expect(supervisedRunsOf(store, WORKER_OWNED_ID).map((r) => r.id)).toEqual([SUB_WORKER_ID]);
      expect(supervisedRunsOf(store, PLAIN_SUPERVISOR_ID).map((r) => r.id)).toEqual([E5_SUPERVISED_ID]);
      // listWorkersOf stays delegation-worker-only.
      expect(store.queries.listWorkersOf(PLAIN_SUPERVISOR_ID)).toEqual([]);

      // Rewriting the non-delegation supervised row preserves supervisorRunId and parent_run_id across reopen.
      store.updateRun(E5_SUPERVISED_ID, { title: 'round-tripped' });
      store.persistence.flush();
    } finally {
      store.close();
    }

    const reopened = RunStore.open(dataDir);
    try {
      expect(reopened.getRun(E5_SUPERVISED_ID)?.supervisorRunId).toBe(PLAIN_SUPERVISOR_ID);
      expect(supervisedRunsOf(reopened, PLAIN_SUPERVISOR_ID).map((r) => r.id)).toEqual([E5_SUPERVISED_ID]);
      const summary = reopened.queries.listRunSummaries().runs.find((r) => r.id === E5_SUPERVISED_ID);
      expect(summary?.supervisorRunId).toBe(PLAIN_SUPERVISOR_ID);
    } finally {
      reopened.close();
    }
  });
});
