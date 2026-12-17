import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { runnerHook, setupMonitoringFixture } from '../run-fixture.testkit.ts';
import { fixtureWorkSettled } from '../fixture-manager.testkit.ts';
import { seedSettlementRun } from '../run-settlement.testkit.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOW, RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { CLAUDE_SPEC_SUPPORT } from '../../runners/claude/spec-support.ts';
import { decodeRunRecord } from '../../runs/run-decode.ts';
import type { RunDatabase } from '../../runs/run-database.ts';
import type { RunOwnership } from '../../runs/run-claims-topic.ts';
import { RunStore } from '../../runs/store.ts';
import type { RunLifecycleEvents } from '../../runs/lifecycle.ts';
import { autosaveCommit } from '../../autosave-commit.ts';
import { isTaskExecutionEnded, isTerminalStatus, type TaskExecutionEndedStore } from './task-execution-ended.ts';

sealTestRunners();

vi.mock('../../git-worktree.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../git-worktree.ts')>(),
  worktreeDiff: vi.fn(async () => ''),
}));

vi.mock('../../autosave-commit.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../autosave-commit.ts')>(),
  autosaveCommit: vi.fn(async () => 'nothing-to-do' as const),
}));

function fakeStore(opts: {
  workerPhase?: 'queued' | 'starting' | 'complete' | undefined;
  taskExecution?: 'absent' | 'unknown' | 'queued' | 'starting' | 'complete' | undefined;
  taskExecutionRevision?: number | undefined;
  ownership?: RunOwnership | undefined;
  db?: RunDatabase | null;
} = {}): TaskExecutionEndedStore {
  return {
    ...(opts.taskExecution === undefined ? {} : {
      taskExecutions: {
        readTaskExecutionState: () => {
          if (opts.taskExecution === 'absent' || opts.taskExecution === 'unknown') return opts.taskExecution;
          return {
            generation: '00000000-0000-4000-8000-000000000099',
            phase: opts.taskExecution!,
            ...(opts.taskExecutionRevision === undefined ? {} : { executionRevision: opts.taskExecutionRevision }),
          };
        },
      },
    }),
    workerExecutions: {
      readWorkerExecution: () => opts.workerPhase
        ? { generation: 'gen-1', phase: opts.workerPhase, pids: [], updatedAt: NOW }
        : undefined,
    },
    claims: { runOwnership: () => opts.ownership },
    persistence: {
      artifactSource: () => ({ db: opts.db === undefined ? ({} as RunDatabase) : opts.db, dataDir: '/tmp', openFailure: undefined }),
    },
  };
}

describe('isTaskExecutionEnded', () => {
  it('checks worker completion proof regardless of isActive or executionEnded', () => {
    const worker = makeRunRecord({
      status: RUN_STATUS.done,
      delegation: {
        role: 'worker',
        parentRunId: '00000000-0000-4000-8000-000000000001',
        workspace: {
          ownerRunId: '00000000-0000-4000-8000-000000000001',
          resourceId: 'res-1',
          kind: 'shared',
          path: '/tmp/ws',
          hostRunId: '00000000-0000-4000-8000-000000000001',
          baselineSha: 'abc1234',
        },
        permissions: [],
      },
    });
    expect(isTaskExecutionEnded(worker, fakeStore({ workerPhase: 'starting', ownership: 'held' }), () => false)).toBe(false);
    expect(isTaskExecutionEnded(worker, fakeStore({ workerPhase: 'queued', ownership: 'held' }), () => false)).toBe(false);
    expect(isTaskExecutionEnded(worker, fakeStore({ workerPhase: undefined, ownership: 'held' }), () => false)).toBe(false);
    expect(isTaskExecutionEnded(worker, fakeStore({ workerPhase: 'complete', ownership: 'foreign' }), () => true)).toBe(true);
  });

  it('returns false when active, stopping, queued, or running even with a matching marker', () => {
    const base = makeRunRecord({
      status: RUN_STATUS.done,
      executionRevision: 2,
      executionEnded: { revision: 2, at: NOW },
    });
    const held = fakeStore({ ownership: 'held' });
    expect(isTaskExecutionEnded(base, held, () => true)).toBe(false);
    expect(isTaskExecutionEnded({ ...base, stopping: true }, held, () => false)).toBe(false);
    expect(isTaskExecutionEnded({ ...base, status: RUN_STATUS.queued }, held, () => false)).toBe(false);
    expect(isTaskExecutionEnded({ ...base, status: RUN_STATUS.running }, held, () => false)).toBe(false);
    expect(isTaskExecutionEnded(base, held, () => false)).toBe(true);
  });

  it('treats a terminal pre-E3 run with no marker as ended for held, free, orphaned, or no run DB', () => {
    for (const status of [RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled]) {
      expect(isTerminalStatus(status)).toBe(true);
      const run = makeRunRecord({ status, executionRevision: 0 });
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: 'held' }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: 'free' }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: 'orphaned' }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: undefined, db: null }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: undefined }), () => false)).toBe(false);
      expect(isTaskExecutionEnded(run, fakeStore({ ownership: 'foreign' }), () => false)).toBe(false);
    }
  });

  it.each(['held', 'free', 'orphaned'] as const)(
    'treats a terminal run with a lagging marker as ended when ownership is %s',
    ownership => {
      const run = makeRunRecord({
        status: RUN_STATUS.done,
        executionRevision: 3,
        executionEnded: { revision: 2, at: NOW },
      });
      expect(isTaskExecutionEnded(run, fakeStore({ ownership }), () => false)).toBe(true);
    },
  );

  it.each(['foreign', 'fallback', 'quarantined'] as const)(
    'keeps a terminal run with a lagging marker pending when ownership is %s',
    ownership => {
      const run = makeRunRecord({
        status: RUN_STATUS.done,
        executionRevision: 3,
        executionEnded: { revision: 2, at: NOW },
      });
      expect(isTaskExecutionEnded(run, fakeStore({ ownership }), () => false)).toBe(false);
      const matched = { ...run, executionEnded: { revision: 3, at: NOW } };
      expect(isTaskExecutionEnded(matched, fakeStore({ ownership }), () => false)).toBe(true);
    },
  );

  it('keeps a lagging marker pending for any unknown ownership value (allow-list)', () => {
    const run = makeRunRecord({
      status: RUN_STATUS.done,
      executionRevision: 1,
      executionEnded: { revision: 0, at: NOW },
    });
    const unknownOwnership = 'future-owner-state' as unknown as RunOwnership;
    expect(isTaskExecutionEnded(run, fakeStore({ ownership: unknownOwnership }), () => false)).toBe(false);
  });

  it('keeps a waiting run with no or lagging marker pending even when ownership is held', () => {
    const noMarker = makeRunRecord({ status: RUN_STATUS.waiting, executionRevision: 1 });
    const lagging = makeRunRecord({ status: RUN_STATUS.waiting, executionRevision: 1, executionEnded: { revision: 0, at: NOW } });
    expect(isTaskExecutionEnded(noMarker, fakeStore({ ownership: 'held' }), () => false)).toBe(false);
    expect(isTaskExecutionEnded(lagging, fakeStore({ ownership: 'held' }), () => false)).toBe(false);
  });

  it('salvages malformed executionEnded on decode without dropping the run', () => {
    const valid = makeRunRecord({
      status: RUN_STATUS.done,
      executionRevision: 1,
      executionEnded: { revision: 1, at: NOW },
    });
    expect(decodeRunRecord(JSON.stringify(valid))?.executionEnded).toEqual({ revision: 1, at: NOW });

    const malformed = { ...valid, executionEnded: { revision: -1, at: 'not-a-date', extra: true } };
    const salvaged = decodeRunRecord(JSON.stringify(malformed));
    expect(salvaged?.id).toBe(valid.id);
    expect(salvaged?.executionEnded).toBeUndefined();
  });

  describe('tri-state .execution.json proof for plain tasks (E4 S5)', () => {
    const uuid = '00000000-0000-4000-8000-0000000000aa';

    it('fails closed on unknown .execution.json even with matching executionEnded and held ownership', () => {
      const run = makeRunRecord({
        id: uuid,
        status: RUN_STATUS.done,
        executionRevision: 2,
        executionEnded: { revision: 2, at: NOW },
      });
      expect(isTaskExecutionEnded(run, fakeStore({ taskExecution: 'unknown', ownership: 'held' }), () => false)).toBe(false);
    });

    it.each(['queued', 'starting'] as const)('fails closed when present .execution.json has phase %s', phase => {
      const run = makeRunRecord({
        id: uuid,
        status: RUN_STATUS.done,
        executionRevision: 2,
        executionEnded: { revision: 2, at: NOW },
      });
      expect(isTaskExecutionEnded(run, fakeStore({ taskExecution: phase, ownership: 'held' }), () => false)).toBe(false);
    });

    it('requires revision agreement when .execution.json is present without falling through to E3 ownership (E4 B3)', () => {
      const stale = makeRunRecord({
        id: uuid,
        status: RUN_STATUS.done,
        executionRevision: 3,
        executionEnded: { revision: 2, at: NOW },
      });
      // Proof complete at N=2, run at N+1=3 terminal: must return false for EVERY ownership state, including orphaned/held/free.
      for (const ownership of ['held', 'free', 'orphaned', 'foreign', 'fallback', 'quarantined', 'future-owner-state' as unknown as RunOwnership] as const) {
        expect(isTaskExecutionEnded(stale, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 2, ownership }), () => false)).toBe(false);
        expect(isTaskExecutionEnded(stale, fakeStore({ taskExecution: 'complete', ownership }), () => false)).toBe(false);
      }
      // Proof disagrees with run revision even if executionEnded matched run.executionRevision.
      const matchedRun = { ...stale, executionEnded: { revision: 3, at: NOW } };
      expect(isTaskExecutionEnded(matchedRun, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 2, ownership: 'held' }), () => false)).toBe(false);
      expect(isTaskExecutionEnded(matchedRun, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 3, ownership: 'foreign' }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(matchedRun, fakeStore({ taskExecution: 'complete', ownership: 'foreign' }), () => false)).toBe(true);

      const waitingStale = { ...stale, status: RUN_STATUS.waiting };
      expect(isTaskExecutionEnded(waitingStale, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 2, ownership: 'held' }), () => false)).toBe(false);

      expect(isTaskExecutionEnded(matchedRun, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 3, ownership: 'held' }), () => true)).toBe(false);
      expect(isTaskExecutionEnded({ ...matchedRun, stopping: true }, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 3, ownership: 'held' }), () => false)).toBe(false);
      expect(isTaskExecutionEnded({ ...matchedRun, status: RUN_STATUS.running }, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 3, ownership: 'held' }), () => false)).toBe(false);
      expect(isTaskExecutionEnded({ ...matchedRun, status: RUN_STATUS.queued }, fakeStore({ taskExecution: 'complete', taskExecutionRevision: 3, ownership: 'held' }), () => false)).toBe(false);
    });

    it('falls back to E3 executionEnded + runOwnership when .execution.json is absent', () => {
      const lagging = makeRunRecord({
        id: uuid,
        status: RUN_STATUS.done,
        executionRevision: 2,
        executionEnded: { revision: 1, at: NOW },
      });
      expect(isTaskExecutionEnded(lagging, fakeStore({ taskExecution: 'absent', ownership: 'held' }), () => false)).toBe(true);
      expect(isTaskExecutionEnded(lagging, fakeStore({ taskExecution: 'absent', ownership: 'foreign' }), () => false)).toBe(false);
      const matched = { ...lagging, executionEnded: { revision: 2, at: NOW } };
      expect(isTaskExecutionEnded(matched, fakeStore({ taskExecution: 'absent', ownership: 'foreign' }), () => false)).toBe(true);
    });
  });
});

describe('non-worker executionEnded marker and final autosave timing', () => {
  const f = setupMonitoringFixture();
  let observerStore: RunStore | undefined;

  beforeEach(() => {
    runnerHook.runner = {
      backend: 'claude',
      specSupport: CLAUDE_SPEC_SUPPORT,
      systemPromptOnResume: 'resent',
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }),
      interrupt: async () => {},
      startSession: () => ({
        open: false,
        result: Promise.resolve({ text: 'done', toolCalls: [], tokensUsed: 0 }),
        sendMessage: () => false,
        sendAgentMessage: () => false,
        end: () => {},
        interrupt: () => {},
        discardQueuedMessages: () => {},
        holdsHumanInput: () => false,
      }),
    };
    vi.stubEnv('HSQ_REVIEW_GATE', '0');
  });

  afterEach(() => {
    observerStore?.close();
    observerStore = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('writes executionEnded and emits run.execution-ended only after final autosave so foreign stores stay pending', async () => {
    const wtDir = join(f.repoRoot, '.autosave-wt');
    mkdirSync(wtDir, { recursive: true });
    const id = seedSettlementRun(f.store, f.repoRoot, false);
    f.store.updateRun(id, {
      worktreePath: wtDir,
      executionRevision: 0,
      executionEnded: { revision: 0, at: NOW },
    });
    f.store.persistence.flush();

    let markEnteredAutosave!: () => void;
    const enteredAutosave = new Promise<void>(resolve => { markEnteredAutosave = resolve; });
    let releaseAutosave!: () => void;
    const autosaveGate = new Promise<void>(resolve => { releaseAutosave = resolve; });
    vi.mocked(autosaveCommit).mockImplementation(async () => {
      markEnteredAutosave();
      await autosaveGate;
      return 'nothing-to-do';
    });

    const endedEvents: RunLifecycleEvents['run.execution-ended'][] = [];
    const unsubscribe = f.store.lifecycle.subscribe({
      'run.execution-ended': event => { if (event.runId === id) endedEvents.push(event); },
    });
    try {
      expect(f.manager.continueRun(id, { text: 'finish work', runner: 'claude' })).toMatchObject({ ok: true });
      await enteredAutosave;

      // Status is already terminal while final autosave is still in flight; the marker still lags
      // at revision 0 while executionRevision is 1.
      const midRun = f.store.getRun(id)!;
      expect(midRun.status).toBe(RUN_STATUS.done);
      expect(midRun.executionRevision).toBe(1);
      expect(midRun.executionEnded?.revision).toBe(0);
      expect(endedEvents).toHaveLength(0);
      expect(isTaskExecutionEnded(midRun, f.store, runId => f.manager.isActive(runId))).toBe(false);

      // Flush the terminal status write to SQLite while final autosave is still in flight.
      // A second process reading the same DB sees ownership === 'foreign' and isActive === false,
      // yet still reports not ended because executionEnded lags executionRevision.
      f.store.persistence.flush();
      observerStore = RunStore.open(join(f.repoRoot, '.ai/squawk'), { keepLive: true });
      const foreignMid = observerStore.getRun(id)!;
      expect(observerStore.claims.runOwnership(id)).toBe('foreign');
      expect(foreignMid.status).toBe(RUN_STATUS.done);
      expect(isTaskExecutionEnded(foreignMid, observerStore, () => false)).toBe(false);

      // Release final autosave: #dropActive writes executionEnded, flushes, and emits once.
      releaseAutosave();
      await fixtureWorkSettled(f.repoRoot);

      const finalRun = f.store.getRun(id)!;
      expect(finalRun.executionEnded?.revision).toBe(1);
      expect(f.store.taskExecutions.readTaskExecution(id)?.phase).toBe('complete');
      expect(endedEvents).toHaveLength(1);
      expect(endedEvents[0]).toMatchObject({ runId: id, revision: 1, status: RUN_STATUS.done, settled: true });
      expect(isTaskExecutionEnded(finalRun, f.store, runId => f.manager.isActive(runId))).toBe(true);

      // The second process now reads the committed marker and sees the task as ended.
      const foreignFinal = observerStore.getRun(id)!;
      expect(foreignFinal.executionEnded?.revision).toBe(1);
      expect(isTaskExecutionEnded(foreignFinal, observerStore, () => false)).toBe(true);
    } finally {
      releaseAutosave?.();
      unsubscribe();
    }
  });
});
