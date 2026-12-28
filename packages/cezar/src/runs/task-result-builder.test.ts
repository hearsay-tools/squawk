// real-clock: tests drive real git worktrees and static ISO fixtures without wall-clock calendar math.
import '../built-in-run-slots.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredTaskResult } from '@open-mercato/cezar-contract';
import { taskResultSchema } from '@open-mercato/cezar-contract/task-result';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { createOwnedWorkspace } from '../workspaces/workspace.ts';
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import { createWorktree } from '../git-worktree.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { artifactContentPath, artifactDirectory, publishArtifact } from '../task-files/artifact-kind.ts';
import { ContinuationAcceptance } from '../workflows/run/continuation-acceptance.ts';
import { MaintenanceClaims } from '../workflows/run/maintenance-claims.ts';
import type { RunModuleContext } from '../workflows/run/types.ts';
import { unused } from '../workflows/unused.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';
import { buildTaskResult, finalTaskMessage, readPublicTaskResult, revalidateRetainedTaskResult, taskResultEvent } from './task-result-builder.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';

sealTestRunners(claudeRunner, codexRunner);

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdtemp: vi.fn(actual.mkdtemp) };
});

const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];

function initRepo(): { root: string; dataDir: string; baseSha: string } {
  const root = mkdtempSync(join(tmpdir(), 'hsq-task-result-builder-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'gc.auto', '0'], { cwd: root });
  execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: root });
  writeFileSync(join(root, 'base.txt'), 'base line\n');
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: root });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dataDir = join(root, '.ai', 'squawk');
  mkdirSync(dataDir, { recursive: true });
  return { root, dataDir, baseSha };
}

describe('core task result builder (E2 S2)', { timeout: 30_000 }, () => {
  let root: string;
  let dataDir: string;
  let baseSha: string;
  let store: RunStore;

  beforeEach(() => {
    ({ root, dataDir, baseSha } = initRepo());
    store = RunStore.open(dataDir, { keepLive: true });
  });

  afterEach(async () => {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(mkdtemp).mockReset().mockImplementation(actual.mkdtemp);
    vi.restoreAllMocks();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('builds a live result for a standalone worktree task and projects host-path-free public TaskResult', async () => {
    const run = store.createRun({ title: 'standalone', workflow: 'quick-task', task: 'implement', runner: 'codex', model: 'gpt-5', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.review, {
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      startedAt: '2026-12-01T10:00:00.000Z',
    });
    // The settled run leaves memory at the save, so the next read (appendEvent below) decodes its runs.db row.
    store.persistence.flush();
    writeFileSync(join(wt.path, 'feature.ts'), 'export const answer = 42;\n');
    execFileSync('git', ['add', 'feature.ts'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'add feature'], { cwd: wt.path });
    writeFileSync(join(wt.path, 'untracked.txt'), 'draft note\n');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt.path, encoding: 'utf8' }).trim();
    const summaryEvent = store.eventLog.appendEvent(run.id, { type: 'text', text: 'Implemented feature.\nSecond line.' });
    const sourceFile = join(root, 'report.md');
    writeFileSync(sourceFile, '# report\n');
    const artifact = await publishArtifact(artifactDirectory(dataDir, run.id), run.id, sourceFile);

    const activeBuilt = await buildTaskResult(root, store, store.getRun(run.id)!, { isActive: true });
    expect(activeBuilt.result).toMatchObject({ settled: false, partial: true });

    const built = await buildTaskResult(root, store, store.getRun(run.id)!, { isActive: false });
    expect(built.source).toBe('live');
    expect(built.result).toMatchObject({
      taskId: run.id,
      revision: 0,
      status: RUN_STATUS.review,
      outcome: 'review-ready',
      lastExecutionOutcome: 'review-ready',
      settled: true,
      partial: false,
      runner: 'codex',
      model: 'gpt-5',
      workspace: { kind: 'owned', state: 'available', path: wt.path, branch: wt.branch },
      summary: { state: 'available', text: 'Implemented feature.\nSecond line.', source: 'assistant', seq: summaryEvent.seq, truncated: false, totalLines: 2 },
      head: { state: 'available', sha: headSha },
      diff: { state: 'available', truncated: false },
      artifacts: { state: 'available', truncated: false, items: [{ state: 'available', id: `published:${artifact.id}`, kind: 'published', name: 'report.md' }] },
    });
    expect(built.diffSnapshot).toContain('feature.ts');
    expect(built.diffSnapshot).toContain('untracked.txt');
    // Strictly read-only: no snapshot committed to runs.db.
    expect(store.getRun(run.id)?.result).toBeUndefined();

    const publicResult = taskResultSchema.parse(await readPublicTaskResult(root, store, store.getRun(run.id)!, {
      isActive: false,
      includeDiff: true,
      maxChars: 20,
    }));
    expect(publicResult.source).toBe('live');
    expect('path' in publicResult.workspace).toBe(false);
    expect(publicResult.diff).toMatchObject({ state: 'available', truncated: false, patchTruncated: true });
    if (publicResult.diff.state === 'available') {
      expect(publicResult.diff.patch?.length).toBe(20);
    }
    if (publicResult.artifacts.state === 'available') {
      expect('path' in publicResult.artifacts.items[0]!).toBe(false);
    }
  });

  it('keeps assistant and image evidence and failure sequence without retaining tool output', async () => {
    const run = store.createRun({ title: 'result', workflow: 'quick-task', task: 'check', steps: [] });
    const first = store.eventLog.appendEvent(run.id, { type: 'text', text: 'first' });
    const last = store.eventLog.appendEvent(run.id, { type: 'item.completed', item: { kind: 'message', role: 'assistant', text: 'last' } });
    const image = store.eventLog.appendEvent(run.id, { type: 'image', url: `/api/runs/${run.id}/images/shot.png` });
    const tool = store.eventLog.appendEvent(run.id, { type: 'item.completed', item: { kind: 'tool', output: 'discard' } });
    const events = await store.eventLog.readEventsAsync(run.id, taskResultEvent);
    expect(events).toEqual([first, last, image, { seq: tool.seq, ts: tool.ts, type: tool.type }]);
    expect(finalTaskMessage(run, events)).toMatchObject({ text: 'last', seq: last.seq });
    expect(finalTaskMessage({ ...run, status: RUN_STATUS.failed, error: 'failed' }, events)).toMatchObject({ source: 'failure', seq: tool.seq });
  });

  it('builds a result for a --no-worktree task with project workspace and unsupported diff', async () => {
    const run = store.createRun({ title: 'no-wt', workflow: 'quick-task', task: 'check', worktree: false, steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.done);
    store.eventLog.appendEvent(run.id, { type: 'text', text: 'Checked directly in repo.' });

    const built = await buildTaskResult(root, store, store.getRun(run.id)!);
    expect(built.source).toBe('live');
    expect(built.diffSnapshot).toBeUndefined();
    expect(built.result).toMatchObject({
      taskId: run.id,
      status: RUN_STATUS.done,
      outcome: 'completed',
      settled: true,
      partial: false,
      workspace: { kind: 'project', state: 'available', path: root },
      head: { state: 'available', sha: baseSha },
      diff: { state: 'unavailable', reason: 'unsupported' },
      summary: { state: 'available', text: 'Checked directly in repo.', source: 'assistant' },
    });
  });

  it('builds an unavailable/missing result for a queued task before its worktree exists', async () => {
    const run = store.createRun({ title: 'queued', workflow: 'quick-task', task: 'wait in line', steps: [] });

    const built = await buildTaskResult(root, store, store.getRun(run.id)!);
    expect(built.source).toBe('live');
    expect(built.diffSnapshot).toBeUndefined();
    expect(built.result).toMatchObject({
      taskId: run.id,
      revision: 0,
      status: RUN_STATUS.queued,
      outcome: 'running',
      lastExecutionOutcome: 'running',
      settled: false,
      partial: true,
      workspace: { kind: 'owned', state: 'unavailable' },
      summary: { state: 'unavailable', reason: 'no-assistant-output' },
      head: { state: 'unavailable', reason: 'missing' },
      diff: { state: 'unavailable', reason: 'missing' },
      artifacts: { state: 'available', items: [], truncated: false },
    });
  });

  it('marks a failed non-worker task settled and partial with failure summary', async () => {
    const run = store.createRun({ title: 'failed', workflow: 'quick-task', task: 'explode', steps: [] });
    store.eventLog.appendEvent(run.id, { type: 'text', text: 'Partial output' });
    setRunStatus(store, run.id, RUN_STATUS.failed, { error: 'runner exited 1' });

    const built = await buildTaskResult(root, store, store.getRun(run.id)!, { isActive: false });
    expect(built.result).toMatchObject({
      status: RUN_STATUS.failed,
      outcome: 'failed',
      lastExecutionOutcome: 'failed',
      settled: true,
      partial: true,
      error: 'runner exited 1',
      summary: { state: 'available', source: 'failure', text: 'Runner failure: runner exited 1' },
    });
  });

  it('bumps executionRevision and executionStartSeq on both non-worker Continue paths and applies D6 summary fallback', async () => {
    const makeAcceptance = () => {
      const ctx = {
        store,
        repoRoot: root,
        dataDir,
        home: testHome(),
        disposed: () => false,
        work: { track: <T>(_name: string, promise: Promise<T>) => promise },
      } as unknown as RunModuleContext;
      const claims = new MaintenanceClaims(ctx, {
        isActive: () => false,
        autosaveCleanupBlocker: () => undefined,
        hasExecution: () => false,
        scheduleScratchCleanup: () => undefined,
      });
      const host = {
        isActive: () => false,
        ownedJob: () => { throw new Error('unused'); },
        executionBlockedByRootFinish: () => false,
        finishWorkerExecution: async () => undefined,
        canResumeWorkerWake: () => false,
        clearWakeBackoff: () => undefined,
        dropActive: () => undefined,
        pump: async () => undefined,
        runContinuation: async () => undefined,
        workerStep: () => undefined,
        isUntouchedCancelledRun: (r: RunRecord) => !r.steps.some((s) => s.startedAt),
        isSyntheticContinuation: () => false,
      };
      return new ContinuationAcceptance(
        ctx,
        host,
        claims,
        { deferContinuation: () => false, enqueueJob: () => undefined, enqueueContinuation: () => undefined, markStarting: () => undefined, unmarkStarting: () => undefined } as never,
        { beginWorkerExecution: () => undefined } as never,
        { toQueuedMessage: (_runId: string, content: unknown[]) => ({ id: randomUUID(), text: String((content[0] as { text?: string })?.text ?? ''), createdAt: '2026-12-01T10:00:00.000Z' }) } as never,
        { clearAutoResume: () => undefined } as never,
        unused('autosave'),
        { pendingWorkerFallback: () => undefined, supersedeWorkerFallback: () => undefined } as never,
        unsupervisedSettlement(store, new Map()),
      );
    };

    const acceptance = makeAcceptance();

    // Path 1: commitUntouchedContinuation (cancelled before first step started)
    const untouched = store.createRun({
      title: 'untouched',
      workflow: 'quick-task',
      workflowDef: { name: 'quick-task', source: 'built-in', steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }] },
      task: 'initial',
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    const untouchedEvent = store.eventLog.appendEvent(untouched.id, { type: 'text', text: 'Prior note' });
    setRunStatus(store, untouched.id, RUN_STATUS.cancelled);
    expect(acceptance.admitContinuation(untouched.id, { text: 'try again' }, false, undefined)).toEqual({ ok: true });
    expect(store.getRun(untouched.id)).toMatchObject({
      executionRevision: 1,
      executionStartSeq: untouchedEvent.seq,
    });

    // Path 2: checkpointContinuation (resumed from review)
    const resumed = store.createRun({
      title: 'resumed',
      workflow: 'quick-task',
      workflowDef: { name: 'quick-task', source: 'built-in', steps: [{ id: 'work', name: 'Work', prompt: '{{task}}' }] },
      task: 'initial',
      steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }],
    });
    store.updateStep(resumed.id, 'work', { status: STEP_STATUS.done, startedAt: '2026-12-01T10:00:00.000Z', sessionId: 'sess-1', backend: 'claude' });
    const firstMsg = store.eventLog.appendEvent(resumed.id, { type: 'text', text: 'Revision 0 summary' });
    setRunStatus(store, resumed.id, RUN_STATUS.review);
    expect(acceptance.admitContinuation(resumed.id, { text: 'follow up' }, false, undefined)).toEqual({ ok: true });
    expect(store.getRun(resumed.id)).toMatchObject({
      executionRevision: 1,
      executionStartSeq: firstMsg.seq,
    });

    // Owner D6: no assistant message in revision 1 yet -> falls back to newest non-blank assistant message of whole run.
    const fallbackBuilt = await buildTaskResult(root, store, store.getRun(resumed.id)!);
    expect(fallbackBuilt.result).toMatchObject({
      revision: 1,
      summary: { state: 'available', text: 'Revision 0 summary', seq: firstMsg.seq },
    });

    // Once revision 1 produces a new assistant message, that message wins.
    const secondMsg = store.eventLog.appendEvent(resumed.id, { type: 'text', text: 'Revision 1 summary' });
    const nextBuilt = await buildTaskResult(root, store, store.getRun(resumed.id)!);
    expect(nextBuilt.result).toMatchObject({
      revision: 1,
      summary: { state: 'available', text: 'Revision 1 summary', seq: secondMsg.seq },
    });
  });

  it('builds a worker task result directly from core workspaces/ and preserves strict worker summary scoping', async () => {
    const parent = store.createRun({ title: 'root', workflow: 'quick-task', task: 'coordinate', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.waiting, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
    const workerId = randomUUID();
    const workspace = await createOwnedWorkspace(root, workerId, baseSha);
    const worker = store.createOwnedRun(
      { title: 'worker', workflow: 'quick-task', task: 'subtask', steps: [] },
      parent.id,
      randomUUID(),
      { role: 'worker', parentRunId: parent.id, permissions: [], workspace },
      'a'.repeat(64),
      spawnCapacityRefusal,
    );
    writeFileSync(join(workspace.path, 'worker.txt'), 'worker change\n');
    execFileSync('git', ['add', '.'], { cwd: workspace.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'worker work'], { cwd: workspace.path });
    const workerHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace.path, encoding: 'utf8' }).trim();
    store.eventLog.appendEvent(worker.id, { type: 'text', text: 'Worker rev 0 summary' });
    setRunStatus(store, worker.id, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    const gen = store.taskExecutions.commitTaskExecutionStart(worker.id, { subject: 'worker' });
    store.taskExecutions.commitTaskExecutionComplete(worker.id, gen);

    const built = await buildTaskResult(root, store, store.getRun(worker.id)!);
    expect(built.result).toMatchObject({
      taskId: worker.id,
      parentRunId: parent.id,
      revision: 0,
      settled: true,
      partial: false,
      workspace: { kind: 'owned', state: 'available', resourceId: workspace.resourceId, branch: workspace.branch, baselineSha: baseSha },
      head: { state: 'available', sha: workerHead },
      diff: { state: 'available', truncated: false },
      summary: { state: 'available', text: 'Worker rev 0 summary' },
    });
    expect(built.diffSnapshot).toContain('worker.txt');

    // Workers keep strict current-execution summary scoping after Continue (no D6 fallback).
    store.commitWorkerContinuation(worker.id, 'continue-line');
    const afterContinue = await buildTaskResult(root, store, store.getRun(worker.id)!);
    expect(afterContinue.result).toMatchObject({
      revision: 1,
      settled: false,
      partial: true,
      summary: { state: 'unavailable', reason: 'no-assistant-output' },
    });
  });

  it('leaves the real Git index byte-identical and reports diff unavailable when no scratch location is writable', async () => {
    const run = store.createRun({ title: 'no-scratch', workflow: 'quick-task', task: 'read', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.review, { worktreePath: wt.path, branch: wt.branch, baseBranch: 'main' });
    writeFileSync(join(wt.path, 'untracked.txt'), 'must not be added to real index\n');

    const indexPath = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd: wt.path, encoding: 'utf8' }).trim();
    const indexBefore = readFileSync(indexPath);
    const statusBefore = execFileSync('git', ['status', '--porcelain=v1'], { cwd: wt.path, encoding: 'utf8' });

    vi.mocked(mkdtemp).mockRejectedValue(new Error('EACCES: read-only filesystem'));

    const built = await buildTaskResult(root, store, store.getRun(run.id)!);
    expect(built.diffSnapshot).toBeUndefined();
    expect(built.result.diff).toEqual({ state: 'unavailable', reason: 'unreadable', detail: 'no private index' });
    expect(readFileSync(indexPath)).toEqual(indexBefore);
    expect(execFileSync('git', ['status', '--porcelain=v1'], { cwd: wt.path, encoding: 'utf8' })).toBe(statusBefore);
  });

  it('anchors a worktree that checked out another branch at that branch as the run found it', async () => {
    // Create an existing branch with prior commits BEFORE the run starts.
    execFileSync('git', ['checkout', '-q', '-b', 'existing-pr'], { cwd: root });
    writeFileSync(join(root, 'prior-pr.txt'), 'existing branch commit before run\n');
    execFileSync('git', ['add', 'prior-pr.txt'], { cwd: root });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'prior PR work'], {
      cwd: root,
      env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-01T08:00:00Z', GIT_AUTHOR_DATE: '2026-12-01T08:00:00Z' },
    });
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: root });

    const run = store.createRun({ title: 'repointed', workflow: 'quick-task', task: 'review PR', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    const runStartedAt = '2026-12-01T10:00:00.000Z';
    setRunStatus(store, run.id, RUN_STATUS.review, {
      worktreePath: wt.path,
      branch: wt.branch,
      baseBranch: 'main',
      startedAt: runStartedAt,
    });

    // Agent switches to `existing-pr` and commits a small fix during the run.
    execFileSync('git', ['checkout', '-q', 'existing-pr'], { cwd: wt.path });
    writeFileSync(join(wt.path, 'review-fix.txt'), 'tiny fix from this task\n');
    execFileSync('git', ['add', 'review-fix.txt'], { cwd: wt.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'review fix'], {
      cwd: wt.path,
      env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-01T10:05:00Z', GIT_AUTHOR_DATE: '2026-12-01T10:05:00Z' },
    });

    const built = await buildTaskResult(root, store, store.getRun(run.id)!);
    expect(built.result.diff.state).toBe('available');
    expect(built.diffSnapshot).toContain('review-fix.txt');
    expect(built.diffSnapshot).not.toContain('prior-pr.txt');
  });

  it('keeps a durable pre-removal snapshot readable after manual worktree removal even if the deleted-state update did not run', async () => {
    const run = store.createRun({ title: 'manual-remove-crash', workflow: 'quick-task', task: 'ship', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.done, { worktreePath: wt.path, branch: wt.branch, baseBranch: 'main' });
    writeFileSync(join(wt.path, 'durable.txt'), 'survives crash before deleted mark\n');
    const captured = await buildTaskResult(root, store, store.getRun(run.id)!);
    store.taskResults.commit(run.id, captured.result, captured.diffSnapshot);

    // Simulate manual removal clearing worktreePath before markTaskResultWorktreeDeleted runs.
    rmSync(wt.path, { recursive: true, force: true });
    store.updateRun(run.id, { worktreePath: undefined, branch: undefined });

    const pub = await readPublicTaskResult(root, store, store.getRun(run.id)!, { includeDiff: true });
    expect(pub).toMatchObject({
      source: 'stored',
      workspace: { kind: 'owned', state: 'deleted' },
      head: { state: 'deleted', reason: 'missing', sha: baseSha },
      diff: { state: 'available', patch: expect.stringContaining('durable.txt') },
    });
  });

  it('recovers a snapshot committed by concurrent reclaim while event reading awaits', async () => {
    const run = store.createRun({ title: 'concurrent-reclaim', workflow: 'quick-task', task: 'ship', steps: [] });
    const wt = await createWorktree(root, run.id, 'main');
    setRunStatus(store, run.id, RUN_STATUS.done, { worktreePath: wt.path, branch: wt.branch, baseBranch: 'main' });
    writeFileSync(join(wt.path, 'raced.txt'), 'captured during readEventsAsync\n');
    const snapshot = await buildTaskResult(root, store, store.getRun(run.id)!);

    const racingStore = {
      taskResults: store.taskResults,
      claims: store.claims,
      eventLog: {
        readEventsAsync: async (id: string) => {
          store.taskResults.commit(id, snapshot.result, snapshot.diffSnapshot);
          rmSync(wt.path, { recursive: true, force: true });
          return store.eventLog.readEventsAsync(id);
        },
      },
    };
    const pub = await readPublicTaskResult(root, racingStore, store.getRun(run.id)!, { includeDiff: true });
    expect(pub).toMatchObject({
      source: 'stored',
      diff: { state: 'available', patch: expect.stringContaining('raced.txt') },
    });
  });

  it('reports corrupt published artifacts as unavailable instead of deleted during revalidation', async () => {
    const workerId = randomUUID();
    const parentId = randomUUID();
    const artifactsDir = artifactDirectory(dataDir, workerId);
    const corruptSrc = join(root, 'corrupt.md');
    const deletedSrc = join(root, 'deleted.md');
    writeFileSync(corruptSrc, 'original bytes');
    writeFileSync(deletedSrc, 'gone bytes');
    const corrupt = await publishArtifact(artifactsDir, workerId, corruptSrc);
    const deleted = await publishArtifact(artifactsDir, workerId, deletedSrc);

    const previous: StoredTaskResult = {
      taskId: workerId,
      parentRunId: parentId,
      revision: 0,
      observedAt: '2026-12-01T10:00:00.000Z',
      status: RUN_STATUS.done,
      outcome: 'completed',
      lastExecutionOutcome: 'completed',
      partial: false,
      settled: true,
      baselineSha: baseSha,
      workspace: { resourceId: randomUUID(), kind: 'owned', state: 'deleted', path: join(root, 'wt'), branch: 'cez/test', baselineSha: baseSha },
      cleanup: 'complete',
      summary: { state: 'unavailable', reason: 'no-assistant-output' },
      head: { state: 'unavailable', reason: 'unverified', sha: baseSha },
      diff: { state: 'deleted', reason: 'missing' },
      artifacts: {
        state: 'available',
        truncated: false,
        items: [
          { state: 'available', id: `published:${corrupt.id}`, kind: 'published', name: 'corrupt.md', size: 14, path: artifactContentPath(artifactsDir, corrupt.id) },
          { state: 'available', id: `published:${deleted.id}`, kind: 'published', name: 'deleted.md', size: 10, path: artifactContentPath(artifactsDir, deleted.id) },
        ],
      },
    };

    // Tamper content bytes (sha256 mismatch) and delete the second entry.
    writeFileSync(artifactContentPath(artifactsDir, corrupt.id), 'tampered bytes');
    rmSync(join(artifactsDir, deleted.id), { recursive: true, force: true });
    const revalidated = await revalidateRetainedTaskResult(root, previous, dataDir);
    expect(revalidated.artifacts).toMatchObject({
      state: 'available',
      items: [
        { state: 'unavailable', reason: 'unreadable', id: `published:${corrupt.id}`, kind: 'published', name: 'corrupt.md', size: 14 },
        { state: 'deleted', reason: 'missing', id: `published:${deleted.id}`, kind: 'published', name: 'deleted.md', size: 10 },
      ],
    });
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'reports unreadable published artifacts as unavailable instead of deleted during revalidation',
    async () => {
      const workerId = randomUUID();
      const parentId = randomUUID();
      const artifactsDir = artifactDirectory(dataDir, workerId);
      const unreadableSrc = join(root, 'unreadable.md');
      writeFileSync(unreadableSrc, 'secret bytes');
      const unreadable = await publishArtifact(artifactsDir, workerId, unreadableSrc);
      const unreadableContent = artifactContentPath(artifactsDir, unreadable.id);
      const previous: StoredTaskResult = {
        taskId: workerId,
        parentRunId: parentId,
        revision: 0,
        observedAt: '2026-12-01T10:00:00.000Z',
        status: RUN_STATUS.done,
        outcome: 'completed',
        lastExecutionOutcome: 'completed',
        partial: false,
        settled: true,
        baselineSha: baseSha,
        workspace: { resourceId: randomUUID(), kind: 'owned', state: 'deleted', path: join(root, 'wt'), branch: 'cez/test', baselineSha: baseSha },
        cleanup: 'complete',
        summary: { state: 'unavailable', reason: 'no-assistant-output' },
        head: { state: 'unavailable', reason: 'unverified', sha: baseSha },
        diff: { state: 'deleted', reason: 'missing' },
        artifacts: {
          state: 'available',
          truncated: false,
          items: [
            { state: 'available', id: `published:${unreadable.id}`, kind: 'published', name: 'unreadable.md', size: 12, path: unreadableContent },
          ],
        },
      };

      chmodSync(unreadableContent, 0o000);
      try {
        const revalidated = await revalidateRetainedTaskResult(root, previous, dataDir);
        expect(revalidated.artifacts).toMatchObject({
          state: 'available',
          items: [
            { state: 'unavailable', reason: 'unreadable', id: `published:${unreadable.id}`, kind: 'published', name: 'unreadable.md', size: 12 },
          ],
        });
      } finally {
        chmodSync(unreadableContent, 0o600);
      }
    },
  );

  it('keeps artifacts masked as History deletion is in progress when files still exist on disk', async () => {
    const workerId = randomUUID();
    const parentId = randomUUID();
    const artifactsDir = artifactDirectory(dataDir, workerId);
    const source = join(root, 'masked.md');
    writeFileSync(source, '# still on disk');
    const artifact = await publishArtifact(artifactsDir, workerId, source);
    const imagesDir = join(dataDir, 'runs', `${workerId}-images`);
    mkdirSync(imagesDir, { recursive: true });
    const attachmentPath = join(imagesDir, 'shot.png');
    writeFileSync(attachmentPath, 'png-bytes');

    const previous: StoredTaskResult = {
      taskId: workerId,
      parentRunId: parentId,
      revision: 0,
      observedAt: '2026-12-01T10:00:00.000Z',
      status: RUN_STATUS.done,
      outcome: 'completed',
      lastExecutionOutcome: 'completed',
      partial: false,
      settled: true,
      baselineSha: baseSha,
      workspace: { resourceId: randomUUID(), kind: 'owned', state: 'deleted', path: join(root, 'wt'), branch: 'cez/test', baselineSha: baseSha },
      cleanup: 'complete',
      summary: { state: 'unavailable', reason: 'no-assistant-output' },
      head: { state: 'unavailable', reason: 'unverified', sha: baseSha },
      diff: { state: 'deleted', reason: 'missing' },
      artifacts: {
        state: 'available',
        truncated: false,
        items: [
          { state: 'unavailable', reason: 'unreadable', detail: 'History deletion is in progress', id: `published:${artifact.id}`, kind: 'published', path: artifactContentPath(artifactsDir, artifact.id) },
          { state: 'unavailable', reason: 'unreadable', detail: 'History deletion is in progress', id: 'shot.png', kind: 'attachment', path: attachmentPath },
        ],
      },
    };

    const revalidated = await revalidateRetainedTaskResult(root, previous, dataDir);
    expect(revalidated.artifacts).toEqual(previous.artifacts);
  });
});
