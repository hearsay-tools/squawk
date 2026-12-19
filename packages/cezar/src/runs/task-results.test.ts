// real-clock: tests use static ISO fixtures and real SQLite/filesystem timestamps without clock-dependent calendar math.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { StoredTaskResult, WorkerCollectedResult } from '@open-mercato/cezar-contract';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { workerResultToStoredTaskResult } from '@open-mercato/cezar-contract/task-result';
import { planProjectMigration } from '../project-migration/plan.ts';
import { decodeRunRow } from './run-decode.ts';
import { collectRawExtras, encodeRawRecord } from './raw-record.ts';
import { RUN_DATABASE_SCHEMA_VERSION, RUNS_DB_FILE, RUNS_IMPORT_COMPLETE_KEY, RunDatabase } from './run-database.ts';
import { encodeRunRow } from './run-row.ts';
import { sealTestRunSlots } from './removal-slots.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore } from './store.ts';

sealTestRunSlots();

const SHA = 'a'.repeat(40);
const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T10:05:00.000Z';
const T0 = '2026-12-01T09:55:00.000Z';
const posix = process.platform !== 'win32';

function makeStoredTaskResult(runId: string, overrides: Partial<StoredTaskResult> = {}): StoredTaskResult {
  const snapshotId = randomUUID();
  return {
    taskId: runId,
    revision: 0,
    observedAt: T1,
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    settled: true,
    partial: false,
    runner: 'codex',
    model: 'gpt-5',
    baselineSha: SHA,
    workspace: {
      kind: 'owned',
      state: 'available',
      path: `/tmp/worktrees/${runId}`,
      branch: `cez/${runId.slice(0, 8)}`,
      baselineSha: SHA,
    },
    summary: {
      state: 'available',
      text: 'Task finished cleanly.',
      source: 'assistant',
      seq: 4,
      truncated: false,
      totalLines: 1,
    },
    head: { state: 'available', sha: SHA },
    diff: { state: 'available', snapshotId, truncated: false },
    artifacts: { state: 'available', items: [], truncated: false },
    ...overrides,
  };
}

function makeLegacyWorkerResult(parentRunId: string, workerId: string, snapshotId: string, path: string, overrides: Partial<WorkerCollectedResult> = {}): WorkerCollectedResult {
  return {
    workerId,
    parentRunId,
    revision: 0,
    observedAt: T1,
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    partial: false,
    settled: true,
    backend: 'claude',
    baselineSha: SHA,
    workspace: {
      ownerRunId: workerId,
      resourceId: randomUUID(),
      kind: 'owned-isolated',
      path: `/tmp/worktrees/${workerId}`,
      branch: `cez/${workerId.slice(0, 8)}`,
      baselineSha: SHA,
      state: 'available',
    },
    cleanup: 'retained',
    summary: { state: 'available', text: 'Legacy worker done.', source: 'assistant', seq: 2, truncated: false, totalLines: 1 },
    head: { state: 'available', sha: SHA },
    diff: { state: 'available', snapshotId, path, truncated: false },
    artifacts: { state: 'available', items: [], truncated: false },
    ...overrides,
  };
}

describe('task-owned result storage (E2 S1)', () => {
  let root: string;
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-task-results-'));
    dataDir = join(root, '.ai', 'squawk');
    store = RunStore.open(dataDir, { keepLive: true });
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('commits, redacts, deduplicates, prunes stale snapshots, and removes plain task results on delete', () => {
    const run = store.createRun({ title: 'plain task', workflow: 'quick-task', task: 'build', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.review);
    const secret = 'tok-super-secret-value-12345';
    store.redaction.registerSessionSecret(secret);

    const firstSnapshot = store.taskResults.commit(
      run.id,
      makeStoredTaskResult(run.id, {
        summary: { state: 'available', text: `Output ${secret}`, source: 'assistant', seq: 1, truncated: false, totalLines: 1 },
      }),
      `+diff ${secret}\n`,
    );
    const first = firstSnapshot.result;
    const dir = join(dataDir, 'runs', `${run.id}-results`);
    const filesAfterFirst = readdirSync(dir);
    expect(filesAfterFirst).toHaveLength(1);
    if (posix) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, filesAfterFirst[0]!)).mode & 0o777).toBe(0o600);
    }
    expect(first.summary.state === 'available' && first.summary.text).not.toContain(secret);
    expect(firstSnapshot.diffSnapshot).toContain('[REDACTED]');
    expect(store.taskResults.read(run.id)?.diffSnapshot).toContain('[REDACTED]');
    expect(store.getRun(run.id)?.result?.snapshotId).toBe(first.diff.state === 'available' ? first.diff.snapshotId : undefined);

    // Unchanged evidence at a later timestamp (even with unredacted diff.bytes) writes no new file and keeps stored observedAt.
    const deduped = store.taskResults.commit(
      run.id,
      {
        ...first,
        observedAt: T2,
        diff: first.diff.state === 'available' ? { ...first.diff, snapshotId: randomUUID(), bytes: Buffer.byteLength(`+diff ${secret}\n`, 'utf8') } : first.diff,
      },
      `+diff ${secret}\n`,
    ).result;
    expect(deduped.observedAt).toBe(first.observedAt);
    expect(readdirSync(dir)).toEqual(filesAfterFirst);

    // ignoreCleanup treats changed cleanup phase on identical evidence as already durable.
    const sameIgnoringCleanup = store.taskResults.commit(
      run.id,
      { ...first, observedAt: T2, cleanup: 'cleaning' },
      `+diff ${secret}\n`,
      { ignoreCleanup: true },
    ).result;
    expect(sameIgnoringCleanup.observedAt).toBe(first.observedAt);
    expect(readdirSync(dir)).toEqual(filesAfterFirst);

    // Changed diff auto-mints a fresh snapshotId, writes a new snapshot, and prunes the stale one.
    const providedId = randomUUID();
    const second = store.taskResults.commit(
      run.id,
      { ...first, observedAt: T2, diff: { state: 'available', snapshotId: providedId, truncated: false } },
      '+updated patch\n',
    ).result;
    expect(second.diff.state === 'available' && second.diff.snapshotId).not.toBe(providedId);
    expect(readdirSync(dir)).toEqual([`${second.diff.state === 'available' ? second.diff.snapshotId : ''}.json`]);
    expect(store.taskResults.read(run.id)?.diffSnapshot).toBe('+updated patch\n');

    // Reopening from disk preserves the result pointer and snapshot.
    store.close();
    store = RunStore.open(dataDir, { keepLive: true });
    expect(store.taskResults.read(run.id)).toEqual({ result: second, diffSnapshot: '+updated patch\n' });

    // Deleting the plain task removes its `<runId>-results/` directory once flushed.
    expect(store.retention.deleteRun(run.id)).toBe(true);
    store.persistence.flush();
    expect(existsSync(dir)).toBe(false);
  });

  it('rejects obsolete observedAt, obsolete revision, and revision/status mismatch', () => {
    const run = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'build', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.review);
    const saved = store.taskResults.commit(run.id, makeStoredTaskResult(run.id, { observedAt: T1 }), '+v1\n').result;

    expect(() => store.taskResults.commit(
      run.id,
      makeStoredTaskResult(run.id, { observedAt: T0 }),
      '+older\n',
    )).toThrow('task result is obsolete');

    expect(() => store.taskResults.commit(
      run.id,
      makeStoredTaskResult(run.id, { revision: 1, observedAt: T2 }),
      '+wrong-rev\n',
    )).toThrow('task result revision changed');

    expect(() => store.taskResults.commit(
      run.id,
      makeStoredTaskResult(run.id, { status: RUN_STATUS.done, observedAt: T2 }),
      '+wrong-status\n',
    )).toThrow('task result revision changed');

    expect(store.taskResults.read(run.id)?.result).toEqual(saved);
  });

  it('rejects corrupted, truncated, pointer-mismatched, oversized (>3 MiB), symlinked, and FIFO snapshots', () => {
    const run = store.createRun({ title: 'hardened', workflow: 'quick-task', task: 'build', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.review);
    const saved = store.taskResults.commit(run.id, makeStoredTaskResult(run.id), '+good\n').result;
    const snapshotPath = saved.diff.state === 'available' ? saved.diff.path! : '';
    expect(store.taskResults.read(run.id)?.result).toEqual(saved);

    // 1. Corrupted JSON.
    writeFileSync(snapshotPath, '{not valid json');
    expect(store.taskResults.read(run.id)).toBeUndefined();

    // 2. Truncated / schema-invalid JSON.
    writeFileSync(snapshotPath, JSON.stringify({ result: { taskId: run.id } }));
    expect(store.taskResults.read(run.id)).toBeUndefined();

    // 3. Pointer mismatch (observedAt differs from RunRecord.result).
    writeFileSync(snapshotPath, JSON.stringify({ result: { ...saved, observedAt: T2 }, diffSnapshot: '+good\n' }));
    expect(store.taskResults.read(run.id)).toBeUndefined();

    // 4. Oversized file (> 3 MiB = 3,145,728 bytes).
    writeFileSync(snapshotPath, ' '.repeat(3_145_729));
    expect(store.taskResults.read(run.id)).toBeUndefined();

    if (posix) {
      // 5. Symlinked snapshot file.
      const target = join(root, 'outside.json');
      writeFileSync(target, JSON.stringify({ result: saved, diffSnapshot: '+good\n' }));
      rmSync(snapshotPath, { force: true });
      symlinkSync(target, snapshotPath);
      expect(store.taskResults.read(run.id)).toBeUndefined();

      // 6. FIFO (named pipe) must be rejected without blocking the event loop.
      rmSync(snapshotPath, { force: true });
      execFileSync('mkfifo', [snapshotPath]);
      expect(store.taskResults.read(run.id)).toBeUndefined();
    }
  });

  it('reads legacy pre-E2 worker snapshots under <parentId>-worker-results/ without moving them and drops retired runners', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    const snapshotId = randomUUID();
    const legacyDir = join(dataDir, 'runs', `${parentId}-worker-results`);
    mkdirSync(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, `${workerId}.${snapshotId}.json`);
    const legacyResult = makeLegacyWorkerResult(parentId, workerId, snapshotId, legacyPath, { backend: 'cursor' });
    writeFileSync(legacyPath, JSON.stringify({ result: legacyResult, diffSnapshot: '+legacy patch\n' }));

    const parent = {
      id: parentId, title: 'parent', workflow: 'quick-task', task: 'parent', status: RUN_STATUS.waiting,
      createdAt: T0, tokensUsed: 0, archived: false, steps: [],
      delegation: {
        role: 'root' as const, permissions: [],
        receipts: [{ workerId, requestId: randomUUID(), requestHash: 'b'.repeat(64) }],
        results: [{ workerId, revision: 0, snapshotId, observedAt: T1, lastExecutionOutcome: 'review-ready' as const }],
      },
    };
    const worker = {
      id: workerId, title: 'worker', workflow: 'quick-task', task: 'worker', status: RUN_STATUS.review,
      createdAt: T0, tokensUsed: 0, archived: false, steps: [],
      delegation: {
        role: 'worker' as const, parentRunId: parentId, permissions: [],
        workspace: {
          ownerRunId: workerId, resourceId: legacyResult.workspace.resourceId, kind: 'owned-isolated' as const,
          path: legacyResult.workspace.path, branch: legacyResult.workspace.kind === 'owned-isolated' ? legacyResult.workspace.branch : 'cez/w',
          baselineSha: SHA,
        },
      },
    };
    store.close();
    const db = RunDatabase.open(join(dataDir, RUNS_DB_FILE));
    db.transaction({ upserts: [encodeRunRow(parent), encodeRunRow(worker)], deletes: [], meta: { [RUNS_IMPORT_COMPLETE_KEY]: 'fixture' } });
    db.close();

    store = RunStore.open(dataDir, { keepLive: true });
    const legacyRead = store.taskResults.read(workerId, { scope: 'legacy', parentId });
    expect(legacyRead).toBeDefined();
    expect(legacyRead?.result.runner).toBeUndefined(); // retired 'cursor' dropped on read
    expect(legacyRead?.result.workspace.resourceId).toBe(legacyResult.workspace.resourceId);
    expect(legacyRead?.diffSnapshot).toBe('+legacy patch\n');

    const parentScopedRead = store.taskResults.read(workerId, { parentId });
    expect(parentScopedRead).toEqual(legacyRead);

    const taskRead = store.taskResults.read(workerId);
    expect(taskRead?.result).toMatchObject({ taskId: workerId, parentRunId: parentId, revision: 0, settled: true });
    expect(taskRead?.result.runner).toBeUndefined();
    expect(taskRead?.diffSnapshot).toBe('+legacy patch\n');

    // Committing equivalent StoredTaskResult with acknowledge: true deduplicates against the legacy snapshot
    // and records workerAcknowledgements without rewriting or creating <workerId>-results/.
    const dedupedAck = store.taskResults.commit(
      workerId,
      { ...legacyRead!.result, observedAt: T2, diff: { state: 'available', snapshotId: randomUUID(), truncated: false } },
      '+legacy patch\n',
      { parentId, acknowledge: true },
    );
    expect(dedupedAck.result.observedAt).toBe(T1);
    expect(store.getRun(parentId)?.workerAcknowledgements).toEqual([
      { workerId, revision: 0, status: RUN_STATUS.review, observedAt: T1 },
    ]);

    // Legacy file stays untouched on disk and no new `<workerId>-results/` directory is created on read or matched ack.
    expect(existsSync(legacyPath)).toBe(true);
    expect(existsSync(join(dataDir, 'runs', `${workerId}-results`))).toBe(false);
  });

  it('retains a deleted worker snapshot under <workerId>-results/ via parent.delegation.results[] until root deletion and refuses resourceId mismatch', () => {
    const parentId = randomUUID();
    const workerId = randomUUID();
    const snapshotId = randomUUID();
    const resourceId = randomUUID();
    const ownedDir = join(dataDir, 'runs', `${workerId}-results`);
    mkdirSync(ownedDir, { recursive: true });
    const ownedPath = join(ownedDir, `${snapshotId}.json`);
    const workerResult = makeLegacyWorkerResult(parentId, workerId, snapshotId, ownedPath, {
      cleanup: 'complete',
      outcome: 'destroyed',
      workspace: {
        ownerRunId: workerId, resourceId, kind: 'owned-isolated',
        path: `/tmp/worktrees/${workerId}`, branch: `cez/${workerId.slice(0, 8)}`, baselineSha: SHA, state: 'deleted',
      },
    });
    writeFileSync(ownedPath, JSON.stringify({ result: workerResult, diffSnapshot: '+retained\n' }));

    const parent = {
      id: parentId, title: 'root', workflow: 'quick-task', task: 'root', status: RUN_STATUS.done,
      createdAt: T0, tokensUsed: 0, archived: false, steps: [],
      delegation: {
        role: 'root' as const, permissions: [],
        receipts: [{ workerId, requestId: randomUUID(), requestHash: 'c'.repeat(64),
          deletion: { phase: 'complete' as const, revision: 0, resourceId, generation: randomUUID() } }],
        results: [{ workerId, revision: 0, snapshotId, observedAt: T1, lastExecutionOutcome: 'review-ready' as const }],
      },
    };
    store.close();
    const db = RunDatabase.open(join(dataDir, RUNS_DB_FILE));
    db.transaction({ upserts: [encodeRunRow(parent)], deletes: [], meta: { [RUNS_IMPORT_COMPLETE_KEY]: 'fixture' } });
    db.close();

    store = RunStore.open(dataDir, { keepLive: true });
    const expectedStored = workerResultToStoredTaskResult(workerResult, '+retained\n');
    expect(store.taskResults.read(workerId, { scope: 'deleted', parentId })).toEqual({
      result: expectedStored,
      diffSnapshot: '+retained\n',
    });

    // Tampering workspace.resourceId in the retained snapshot must cause scope: 'deleted' to refuse.
    const mismatched = { ...expectedStored, workspace: { ...expectedStored.workspace, resourceId: randomUUID() } };
    writeFileSync(ownedPath, JSON.stringify({ result: mismatched, diffSnapshot: '+retained\n' }));
    expect(store.taskResults.read(workerId, { scope: 'deleted', parentId })).toBeUndefined();

    // Restoring matching canonical StoredTaskResult lets root deletion succeed and removes <workerId>-results/.
    writeFileSync(ownedPath, JSON.stringify({ result: expectedStored, diffSnapshot: '+retained\n' }));
    expect(store.taskResults.read(workerId, { scope: 'deleted', parentId })?.result).toEqual(expectedStored);
    expect(store.retention.deleteRun(parentId)).toBe(true);
    expect(existsSync(ownedDir)).toBe(false);
  });

  it('enforces acknowledge and retainOnParent ownership and settled invariants on unified commit', () => {
    const parent = store.createRun({ title: 'root', workflow: 'quick-task', task: 'coord', steps: [] });
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'sub', steps: [] });
    const resourceId = randomUUID();
    setRunStatus(store, parent.id, RUN_STATUS.waiting, {
      delegation: {
        role: 'root',
        permissions: ['spawn', 'inspect'],
        receipts: [{ workerId: worker.id, requestId: randomUUID(), requestHash: 'd'.repeat(64) }],
      },
    });
    setRunStatus(store, worker.id, RUN_STATUS.running, {
      delegation: {
        role: 'worker',
        parentRunId: parent.id,
        permissions: [],
        workspace: {
          ownerRunId: worker.id,
          resourceId,
          kind: 'owned-isolated',
          path: `/tmp/worktrees/${worker.id}`,
          branch: `cez/${worker.id.slice(0, 8)}`,
          baselineSha: SHA,
        },
      },
    });

    const parentResults = () => {
      const delegation = store.getRun(parent.id)!.delegation;
      return delegation?.role === 'root' ? delegation.results : undefined;
    };
    const baseWorkerResult = makeStoredTaskResult(worker.id, {
      parentRunId: parent.id,
      status: RUN_STATUS.running,
      outcome: 'running',
      lastExecutionOutcome: 'running',
      settled: false,
      partial: true,
      cleanup: 'retained',
      workspace: {
        kind: 'owned',
        state: 'available',
        path: `/tmp/worktrees/${worker.id}`,
        resourceId,
        branch: `cez/${worker.id.slice(0, 8)}`,
        baselineSha: SHA,
      },
    });

    // Forbids acknowledge or retainOnParent without parentId, or with mismatched parentId.
    expect(() => store.taskResults.commit(worker.id, baseWorkerResult, '+x\n', { acknowledge: true })).toThrow('missing result ownership');
    expect(() => store.taskResults.commit(worker.id, baseWorkerResult, '+x\n', { retainOnParent: true })).toThrow('missing result ownership');
    expect(() => store.taskResults.commit(worker.id, baseWorkerResult, '+x\n', { parentId: randomUUID() })).toThrow('missing result ownership');

    // Unsettled worker with acknowledge: true MUST NOT write workerAcknowledgements.
    store.taskResults.commit(worker.id, baseWorkerResult, '+wip\n', { parentId: parent.id, acknowledge: true });
    expect(store.getRun(parent.id)!.workerAcknowledgements).toBeUndefined();
    expect(parentResults()).toBeUndefined();

    // Settled worker without acknowledge writes run.result only (no acknowledgement, no parent.delegation.results).
    setRunStatus(store, worker.id, RUN_STATUS.review);
    const settledResult = {
      ...baseWorkerResult,
      observedAt: T2,
      status: RUN_STATUS.review,
      outcome: 'review-ready' as const,
      lastExecutionOutcome: 'review-ready' as const,
      settled: true,
      partial: false,
    };
    const committed = store.taskResults.commit(worker.id, settledResult, '+done\n', { parentId: parent.id });
    expect(committed.result.diff.state).toBe('available');
    const committedSnap = committed.result.diff.state === 'available' ? committed.result.diff.snapshotId : '';
    expect(store.getRun(worker.id)!.result!.snapshotId).toBe(committedSnap);
    expect(store.getRun(parent.id)!.workerAcknowledgements).toBeUndefined();
    expect(parentResults()).toBeUndefined();

    // Matched commit with acknowledge: true and retainOnParent: true updates parent metadata without rewriting snapshot.
    const matched = store.taskResults.commit(worker.id, settledResult, '+done\n', {
      parentId: parent.id,
      acknowledge: true,
      retainOnParent: true,
    });
    expect(matched.result.observedAt).toBe(committed.result.observedAt);
    expect(store.getRun(parent.id)!.workerAcknowledgements).toEqual([
      { workerId: worker.id, revision: 0, status: RUN_STATUS.review, observedAt: committed.result.observedAt },
    ]);
    expect(parentResults()!.find(r => r.workerId === worker.id)!.snapshotId).toBe(committedSnap);
  });

  it('keeps RUN_DATABASE_SCHEMA_VERSION >= 16 and preserves new top-level fields through raw-record.ts (Decision 8)', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBeGreaterThanOrEqual(16);
    const workerId = randomUUID();
    const snapshotId = randomUUID();
    const raw = {
      id: randomUUID(),
      title: 'root with E2 fields',
      workflow: 'quick-task',
      task: 'coordinate',
      status: RUN_STATUS.review,
      createdAt: T0,
      tokensUsed: 0,
      archived: false,
      steps: [],
      result: { revision: 2, snapshotId, observedAt: T1, lastExecutionOutcome: 'review-ready' as const },
      executionRevision: 2,
      executionStartSeq: 12,
      workerAcknowledgements: [{ workerId, revision: 1, status: RUN_STATUS.review, observedAt: T1 }],
    };

    // Current binary decodes all four fields cleanly.
    const decoded = decodeRunRow(JSON.stringify(raw));
    expect(decoded?.run.result).toEqual(raw.result);
    expect(decoded?.run.executionRevision).toBe(2);
    expect(decoded?.run.executionStartSeq).toBe(12);
    expect(decoded?.run.workerAcknowledgements).toEqual(raw.workerAcknowledgements);

    // Simulated older binary strips unknown top-level fields on parse, then preserves them on write via raw-record.ts.
    const { result: _r, executionRevision: _er, executionStartSeq: _es, workerAcknowledgements: _wa, ...olderParsed } = raw;
    const extras = collectRawExtras(raw, olderParsed);
    expect(extras).toBeDefined();
    const encoded = encodeRawRecord({ ...olderParsed, title: 'edited by older binary' }, extras);
    const roundTripped = JSON.parse(encoded.data) as typeof raw;
    expect(roundTripped.title).toBe('edited by older binary');
    expect(roundTripped.result).toEqual(raw.result);
    expect(roundTripped.executionRevision).toBe(2);
    expect(roundTripped.executionStartSeq).toBe(12);
    expect(roundTripped.workerAcknowledgements).toEqual(raw.workerAcknowledgements);

    // Salvage drops malformed entries while keeping valid acknowledgements and the row itself.
    const salvaged = decodeRunRow(JSON.stringify({
      ...raw,
      result: { bad: true },
      executionRevision: -1,
      executionStartSeq: 'bad',
      workerAcknowledgements: [raw.workerAcknowledgements[0], { workerId: 'not-a-uuid' }],
    }));
    expect(salvaged).toBeDefined();
    expect(salvaged?.run.result).toBeUndefined();
    expect(salvaged?.run.executionRevision).toBeUndefined();
    expect(salvaged?.run.executionStartSeq).toBeUndefined();
    expect(salvaged?.run.workerAcknowledgements).toEqual(raw.workerAcknowledgements);
  });

  it('plans path rewrites for task-owned <runId>-results/*.json during project migration', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'hsq-task-results-mig-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const legacy = join(repo, '.ai', 'cezar');
      const runId = randomUUID();
      const snapshotId = randomUUID();
      const resultsDir = join(legacy, 'runs', `${runId}-results`);
      mkdirSync(resultsDir, { recursive: true });
      const snapshotPath = join(resultsDir, `${snapshotId}.json`);
      const worktreePath = join(legacy, 'worktrees', runId);
      const artifactPath = join(legacy, 'runs', `${runId}-images`, 'shot.png');
      const snapshot = makeStoredTaskResult(runId, {
        workspace: { kind: 'owned', state: 'available', path: worktreePath, branch: 'cez/test', baselineSha: SHA },
        diff: { state: 'available', snapshotId, path: snapshotPath, truncated: false, bytes: 5 },
        artifacts: { state: 'available', items: [{ state: 'available', id: 'shot.png', kind: 'attachment', path: artifactPath }], truncated: false },
      });
      writeFileSync(snapshotPath, JSON.stringify({ result: snapshot, diffSnapshot: '+x\n' }));
      const plan = await planProjectMigration(repo);
      const taskRewrites = plan.rewrites.flatMap((rewrite) => rewrite.kind === 'task-result' && 'field' in rewrite ? [rewrite.field] : []);
      expect(taskRewrites).toEqual([
        ['result', 'workspace', 'path'],
        ['result', 'diff', 'path'],
        ['result', 'artifacts', 'items', '0', 'path'],
      ]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
