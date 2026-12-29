import { createFailureControl } from '../../scripts/mock-failure-control.mjs';
import { heldSignal } from './owned-input-delivery.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { runnerDefinition } from './runner-registry.ts';
import { describeHarnessPart, type HarnessPartScope, type HarnessRegistration } from './harness-parity-registrar.testkit.ts';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import * as gitWorktree from '../git-worktree.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { agentTmpDir, resolveAgentTmpDir } from '../runs/agent-tmpdir.ts';
import { hasPendingAsk } from '../runs/run-store.testkit.ts';
import { hasOpenAgentQuestion } from '../workflows/run/question-cards.ts';
import { apiRequest } from '../server/loopback-request.testkit.ts';
import { createApp } from '../server/server.ts';
import { cleanupCheckpoint, seedSettledFamily } from '../workflows/delegation-reconcile.testkit.ts';
import { fixtureWork, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { IDLE_TIMEOUT_MS, type RunManager } from '../workflows/run.ts';
import { answerThroughRoute } from './harness-parity-permission-route.testkit.ts';
import { promptFor } from './harness-parity-core.testkit.ts';
import { harnessSignal } from './harness-signal.testkit.ts';
import { driveObservedRun } from './harness-parity-run-tier.testkit.ts';
import { settlementGroups, type IdleClosedAnswer, type PendingScratchObservation, type SettlementCells } from './harness-parity-settlement.rows.testkit.ts';
import { livenessClock } from '../workflows/liveness-clock.testkit.ts';
import { driveRun } from './workflow-parity-core.testkit.ts';

/** Keep the exact fire-and-forget settlement promise owned by the fixture. */
function observeSettlements(manager: RunManager) {
  const work = fixtureWork(manager);
  const track = work.track.bind(work);
  const pending: Promise<unknown>[] = [];
  const spy = vi.spyOn(work, 'track').mockImplementation((label, promise) => {
    if (label === 'settleSuccess') pending.push(promise);
    return track(label, promise);
  });
  return { pending, restore: () => spy.mockRestore() };
}

/** Hold the product's next worktree diff until `release`; `entered` ends when the product calls it. */
function holdNextDiff() {
  const called = harnessSignal();
  let release: ((diff: string) => void) | undefined;
  const spy = vi.spyOn(gitWorktree, 'worktreeDiff').mockImplementationOnce(() => new Promise(resolve => { release = resolve; called.wake(); }));
  return {
    entered: () => called.until(() => release !== undefined, 'the held worktree diff to start'),
    release: (diff: string) => release?.(diff),
    restore: () => spy.mockRestore(),
  };
}

/** R28, R29 and R30: a multi-Continue run finishes as done, review or cancelled and closes every live step. */
const multiContinueCell = (backend: string, status: 'done' | 'review' | 'cancelled') => async () => {
  vi.stubEnv('HSQ_REVIEW_GATE', status === 'review' ? '1' : '0');
  try {
    await driveObservedRun(backend, 'baseline', record => record?.status === 'waiting', 30_000,
      async ({ store, manager, runId, repoRoot, idle }) => {
        for (let turn = 0; turn < 2; turn++) {
          await idle.advance(IDLE_TIMEOUT_MS);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          // Idle close remains a park, not successful task completion.
          expect(store.getRun(runId)?.status).toBe('waiting');
          expect(store.getRun(runId)?.steps.every(step => step.status === 'waiting' && !step.finishedAt)).toBe(true);
          expect(manager.continueRun(runId, { text: promptFor(backend, 'baseline') }).ok).toBe(true);
          await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
        }
        const before = store.getRun(runId)!;
        expect(before.steps.map(step => step.id)).toEqual(['task', 'continue-1', 'continue-2']);
        // driveRun uses an in-place repository; expose that real diff to the gate.
        store.updateRun(runId, { worktreePath: repoRoot, baseBranch: 'main' });
        writeFileSync(join(repoRoot, 'a.txt'), 'changed for review\n');
        if (status === 'cancelled') {
          const diff = holdNextDiff();
          try {
            expect(manager.finish(runId)).toBe(true);
            await diff.entered();
            expect(manager.cancel(runId)).toBe(true);
          } finally {
            diff.release('changed');
            diff.restore();
          }
        } else expect(manager.finish(runId)).toBe(true);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        const completed = store.getRun(runId)!;
        expect(completed.status).toBe(status);
        expect(completed.steps.map(step => step.status)).toEqual(['done', status === 'cancelled' ? 'cancelled' : 'done', 'done']);
        for (const step of completed.steps) expect(step.finishedAt).toBeDefined();
        expect(completed.currentStepId).toBeUndefined();
      });
  } finally { vi.unstubAllEnvs(); }
};

/** R33 and R34: a stale Finish loses to a Continue that starts and idle-closes, or that queues. */
const supersededCell = (backend: string, queued: boolean) => async () => {
  await driveObservedRun(backend, 'baseline', record => record?.status === 'waiting', 30_000,
    async ({ store, manager, runId, repoRoot, idle, semaphore }) => {
      const idleClose = async () => {
        await idle.advance(IDLE_TIMEOUT_MS);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(store.getRun(runId)?.status).toBe('waiting');
      };
      await idleClose();
      store.updateRun(runId, { worktreePath: repoRoot, baseBranch: 'main' });
      const diff = holdNextDiff();
      // Observe the real fire-and-forget settlement, including its config I/O.
      const settlement = observeSettlements(manager);
      // Hold only scheduler capacity; the run and its idle close use native wires.
      const capacity = queued ? vi.spyOn(semaphore, 'busy').mockReturnValue(Number.MAX_SAFE_INTEGER) : undefined;
      try {
        expect(manager.finish(runId)).toBe(true);
        await diff.entered();
        expect(settlement.pending).toHaveLength(1);
        const pending = settlement.pending[0]!;
        expect(manager.continueRun(runId, { text: promptFor(backend, 'baseline') }, queued).ok).toBe(true);
        if (!queued) {
          await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
          await idleClose();
        }
        expect(fixtureWork(manager).liveSessions.size).toBe(0);
        const before = structuredClone(store.getRun(runId)!);
        expect(before.status).toBe(queued ? 'queued' : 'waiting');
        expect(before.steps.at(-1)).toMatchObject({ id: 'continue-1', status: queued ? 'pending' : 'waiting' });
        diff.release('changed');
        await pending;
        const after = store.getRun(runId)!;
        expect(after.status).toBe(before.status);
        expect(after.steps).toEqual(before.steps);
        expect(after.finishedAt).toBeUndefined();
        expect(store.eventLog.readEvents(runId).some(event => event.type === 'lifecycle' &&
          (event.message === 'run finished' || (typeof event.message === 'string' && event.message.startsWith('changes ready for review'))))).toBe(false);
      } finally {
        diff.release('changed');
        await Promise.allSettled(settlement.pending);
        diff.restore();
        settlement.restore();
        // Cancel queued work before restoring capacity so teardown cannot launch it.
        manager.cancel(runId);
        capacity?.mockRestore();
      }
    });
};

/** R31 and R32: an accepted fresh or Continue Finish settles when the manager is disposed during diff I/O. */
const disposalCell = (backend: string, continuation: boolean) => async () => {
  vi.stubEnv('HSQ_REVIEW_GATE', '0');
  try {
    await driveObservedRun(backend, 'baseline', record => record?.status === 'waiting', 30_000,
      async ({ store, manager, runId, repoRoot, idle }) => {
        if (continuation) {
          await idle.advance(IDLE_TIMEOUT_MS);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          expect(manager.continueRun(runId, { text: promptFor(backend, 'baseline') }).ok).toBe(true);
          await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
        }
        store.updateRun(runId, { worktreePath: repoRoot, baseBranch: 'main' });
        const diff = holdNextDiff();
        // dispose clears active immediately. Observe actual engine cleanup,
        // so assertions and fixture deletion wait for the settlement callback.
        const settlement = observeSettlements(manager);
        try {
          expect(manager.finish(runId)).toBe(true);
          await diff.entered();
          manager.dispose();
          diff.release('changed');
          expect(settlement.pending).toHaveLength(1);
          await Promise.all(settlement.pending);
          const completed = store.getRun(runId)!;
          expect(completed.status).toBe('done');
          expect(completed.finishedAt).toBeDefined();
          expect(completed.currentStepId).toBeUndefined();
          expect(completed.steps).toHaveLength(continuation ? 2 : 1);
          for (const step of completed.steps) expect(step).toMatchObject({ status: STEP_STATUS.done, finishedAt: expect.any(String) });
        } finally {
          diff.release('changed');
          diff.restore();
          settlement.restore();
        }
      });
  } finally { vi.unstubAllEnvs(); }
};

/** The shipped idle timer, frozen; `whenArmed` ends once the product arms it (its `setTimeout` call). */
function idleClock(runId: string) {
  const armed = harnessSignal();
  const clock = livenessClock({ kind: 'idle-close', runId, delayMs: IDLE_TIMEOUT_MS }, armed.wake);
  return Object.assign(clock, { whenArmed: () => armed.until(() => clock.pending > 0, 'the idle timer to arm') });
}

const SETTLEMENT_CELLS: SettlementCells = {
  R132: backend => async () => {
    const dir = mkdtempSync(join(realpathSync('/tmp'), 'done-fault-'));
    try {
      const wire = createFailureControl(dir, { mode: 'gated-once' });
      let generation: string | undefined;
      const { record, events } = await driveRun(backend, 'provider-error-controlled', run => !!run && ['done', 'failed', 'waiting'].includes(run.status), 30_000, undefined, {
        env: { HSQ_MOCK_FAILURE_CONTROL: wire.path },
        beforeStart: ({ manager }) => {
          const handlers = manager.squawkToolHandlers.bind(manager);
          vi.spyOn(manager, 'squawkToolHandlers').mockImplementation((id, key) => {
            generation = key;
            return handlers(id, key);
          });
        },
        during: async ({ manager, runId }) => {
          await heldSignal(wire).when();
          try { expect(manager.acceptDone(runId, generation!, { summary: 'Work complete' }).ok).toBe(true); }
          finally { wire.release(); }
        },
      });
      expect(record).toMatchObject({ status: RUN_STATUS.done, steps: [{ status: STEP_STATUS.done }] });
      expect(events.filter(e => e.type === 'note' && String(e.message).startsWith('Runner error after squawk_done: '))).toHaveLength(1);
      expect(events.filter(e => e.type === 'error' || (e.type === 'session.error' && e.fatal))).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  },
  R20: backend => async () => {
    await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId, repoRoot }) => {
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      expect(manager.finish(runId)).toBe(true);
      await waitForProduct(manager, store, () => !manager.isActive(runId) && store.taskExecutions.readTaskExecution(runId)?.phase === 'complete');
      const unrelated = seedSettledFamily(store, repoRoot);
      // Other checkpoint work can also list workers. Check what reconciliation actually receives.
      const passes: Set<string>[] = [];
      const detach = manager.setFamilyReconcileParticipant({
        beforeFamilyPass: family => { passes.push(new Set(family.map(run => run.id))); },
        familiesAwaiting: () => [],
      });
      const families = vi.spyOn(store.queries, 'listWorkersOf');
      const reads = vi.spyOn(store.eventLog, 'readEvents');
      try {
        cleanupCheckpoint(store, runId);
        expect(store.taskExecutions.readTaskExecution(runId)?.phase).toBe('complete');
        expect(passes).not.toHaveLength(0);
        for (const members of passes) expect(members).toEqual(new Set([parentRunId, runId]));
        expect(new Set(families.mock.calls.map(([id]) => id))).toEqual(new Set([parentRunId]));
        expect(reads.mock.calls.map(([id]) => id)).not.toContain(unrelated.parentId);
        expect(reads.mock.calls.map(([id]) => id)).not.toContain(unrelated.workerId);
      } finally { detach(); families.mockRestore(); reads.mockRestore(); }
    });
  },
  R28: backend => multiContinueCell(backend, 'done'),
  R29: backend => multiContinueCell(backend, 'review'),
  R30: backend => multiContinueCell(backend, 'cancelled'),
  R33: backend => supersededCell(backend, false),
  R34: backend => supersededCell(backend, true),
  R31: backend => disposalCell(backend, false),
  R32: backend => disposalCell(backend, true),
  R22: backend => async () => {
    await driveObservedRun(backend, 'baseline', record => record?.status === 'waiting', 30_000,
      async ({ store, manager, runId, repoRoot, idle }) => {
        const original = resolveAgentTmpDir(join(repoRoot, '.ai/squawk'), runId);
        const dirs = new Set([agentTmpDir(join(repoRoot, '.ai/squawk'), runId), original]);
        const nextRoot = mkdtempSync(join(realpathSync('/tmp'), 'cez-next-'));
        const keys = ['TMPDIR', 'TEMP', 'TMP'] as const;
        const previous = keys.map(key => process.env[key]);
        try {
          for (const key of keys) process.env[key] = nextRoot;
          for (const dir of dirs) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'notes'), 'keep across turns');
          }
          for (let turn = 0; turn < 2; turn++) {
            await idle.advance(IDLE_TIMEOUT_MS);
            await waitForProduct(manager, store, () => !manager.isActive(runId));
            expect(store.getRun(runId)?.status).toBe('waiting');
            for (const dir of dirs) expect(readFileSync(join(dir, 'notes'), 'utf8')).toBe('keep across turns');
            expect(resolveAgentTmpDir(join(repoRoot, '.ai/squawk'), runId)).toBe(original);
            expect(manager.continueRun(runId, { text: promptFor(backend, 'baseline') }).ok).toBe(true);
            await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
            for (const dir of dirs) expect(readFileSync(join(dir, 'notes'), 'utf8')).toBe('keep across turns');
          }
          expect(manager.finish(runId)).toBe(true);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          expect(['done', 'review']).toContain(store.getRun(runId)?.status);
          for (const dir of dirs) expect(existsSync(dir)).toBe(false);
        } finally {
          keys.forEach((key, index) => {
            if (previous[index] === undefined) delete process.env[key];
            else process.env[key] = previous[index];
          });
          rmSync(nextRoot, { recursive: true, force: true });
        }
      });
  },
  R23: backend => ({
    assert(observation: PendingScratchObservation) {
      expect(observation.active).toBe(false);
      expect(observation.status).toBe(RUN_STATUS.waiting);
      expect(observation.phase).toBe('complete');
      expect(observation.scratch).toBe('pending answer');
    },
    observe: async () => {
      let idle: ReturnType<typeof idleClock> | undefined;
      let observation!: { active: boolean; status: string | undefined; phase: string | undefined; scratch: string };
      try {
        await withOwnedInputRun(backend, 'ask', async ({ manager, store, runId, repoRoot }) => {
          idle = idleClock(runId);
          manager.enqueueOwnedRun(runId);
          // bound: the public native or portable ask frame identifies the parked question.
          await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'ask.requested'));
          const scratch = resolveAgentTmpDir(join(repoRoot, '.ai/squawk'), runId);
          writeFileSync(join(scratch, 'notes'), 'pending answer');
          // bound: the parked question, native or portable, arms its shipped idle timer.
          await idle.whenArmed();
          await idle.advance(IDLE_TIMEOUT_MS);
          // bound: idle expiry closes the owned process and releases its active run.
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          observation = { active: manager.isActive(runId), status: store.getRun(runId)?.status,
            phase: store.taskExecutions.readTaskExecution(runId)?.phase, scratch: readFileSync(join(scratch, 'notes'), 'utf8') };
        });
        return observation;
      } finally { idle?.restore(); }
    },
  }),
  R129: (backend, ask) => ({
    assert(observation: IdleClosedAnswer) {
      expect(observation.closedWhileAsking).toEqual({ active: false, status: RUN_STATUS.waiting, pendingAsk: true });
      expect(observation.status).toBe(RUN_STATUS.done);
      expect(observation.pendingAsk).toBe(false);
      expect(observation.openHumanWaits).toEqual([]);
      expect(observation.idleCloses).toBe(1);
      expect(observation.delivered).toEqual([expect.objectContaining({ source: 'parent' })]);
      expect(observation.reopened).toBe(1);
    },
    observe: async () => {
      let idle: ReturnType<typeof idleClock> | undefined;
      let observation!: IdleClosedAnswer;
      try {
        await withOwnedInputRun(backend, ask.scenario, async ({ manager, store, runId, answer }) => {
          const hasOpenAsk = () => hasPendingAsk(store, runId) || hasOpenAgentQuestion(store.getRun(runId));
          idle = idleClock(runId);
          manager.enqueueOwnedRun(runId);
          // bound: the native ask frame parks the run with its question open.
          await waitForProduct(manager, store, () => store.getRun(runId)?.status === RUN_STATUS.waiting && hasOpenAsk());
          // bound: the parked native ask arms its shipped idle timer.
          await idle.whenArmed();
          await idle.advance(IDLE_TIMEOUT_MS);
          // bound: idle expiry closes the native process and releases its active run.
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          const closedWhileAsking = { active: manager.isActive(runId), status: store.getRun(runId)?.status, pendingAsk: hasOpenAsk() };
          idle.restore();
          const answerSeq = store.eventLog.readEvents(runId).length;
          // The reopened session does not hear its task again (hearsay-tools/squawk#3882), so the
          // answer carries the mock's plan to finish once answered.
          await answer(`${ask.answer}\n\nmock:resume-cezar-done`);
          // bound: the answer reopens the session, whose turn ends the run.
          await waitForProduct(manager, store, () => !manager.isActive(runId) && ['done', 'review', 'failed'].includes(store.getRun(runId)?.status ?? ''), 30_000);
          const events = store.eventLog.readEvents(runId);
          const run = store.getRun(runId);
          observation = {
            closedWhileAsking, status: run?.status, pendingAsk: hasOpenAsk(),
            openHumanWaits: (run?.waits ?? []).filter(wait => wait.kind === WAIT_KIND.human && wait.phase === WAIT_PHASE.open),
            idleCloses: events.filter(event => event.type === 'lifecycle' && /session closed after \d+m of inactivity/.test(String(event.message))).length,
            delivered: events.filter(event => event.type === 'human-input-delivered'),
            reopened: events.slice(answerSeq).filter(event => event.type === 'session.started').length,
          };
        });
        return observation;
      } finally { idle?.restore(); }
    },
  }),
  P1: (backend, decision, echo) => async () => {
    let repoRoot = '';
    const observation = await driveRun(backend, 'approval', run => !!run && ['done', 'review'].includes(run.status), 30_000, async ({ store, manager, runId }) => {
      // Continue builds ActiveRun at a second site. Old capabilities must stay
      // retired while a fresh native approval parks the resumed generation.
      const first = store.eventLog.readEvents(runId).find(event => event.type === 'permission.requested')!;
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(manager.continueRun(runId, { text: 'mock:approval' })).toEqual({ ok: true });
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).filter(event => event.type === 'permission.requested').length === 2);
      const request = store.eventLog.readEvents(runId).filter(event => event.type === 'permission.requested')[1]!;
      expect(request.requestId).not.toBe(first.requestId);
      expect(store.getRun(runId)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });
      const old = (first.options as Array<{ id: string }>)[0]!;
      expect(manager.respondPermission(runId, first.requestId as string, old.id)).toBe(false);
      const choice = (request.options as Array<{ id: string; label: string }>).find(option => option.label.toLowerCase().includes(decision))!;
      expect(manager.respondPermission(runId, request.requestId as string, choice.id)).toBe(true);
      await waitForProduct(manager, store, () => ['done', 'review'].includes(store.getRun(runId)?.status ?? '') && !manager.isActive(runId));
    }, {
      autonomous: true,
      beforeStart: context => { repoRoot = context.repoRoot; },
      during: async ({ store, manager, runId }) => {
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'permission.requested'));
        expect(store.getRun(runId)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });
        const request = store.eventLog.readEvents(runId).find(event => event.type === 'permission.requested')!;
        const options = request.options as Array<{ id: string; label: string }>;
        const choice = options.find(option => option.label.toLowerCase().includes(decision));
        expect(choice).toBeDefined();
        expect(manager.sendMessage(runId, [{ type: 'text', text: 'accept' }])).toBe(false);
        const live = [...fixtureWork(manager).liveSessions].find(session => session.open);
        expect(live?.sendAgentMessage([{ type: 'text', text: 'steer during open permission' }])).toBe(false);
        expect(manager.respondPermission(runId, request.requestId as string, 'not-offered')).toBe(false);
        const app = createApp({ home: testHome(), repoRoot, store, manager, version: 'test' });
        const response = await apiRequest(app, `/api/v1/runs/${runId}/permissions`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: request.requestId, optionId: choice!.id }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ delivered: true });
        expect(manager.respondPermission(runId, request.requestId as string, choice!.id)).toBe(false);
      },
    });
    expect(observation.events).toContainEqual(expect.objectContaining({ type: 'permission.resolved', optionId: expect.any(String) }));
    expect(observation.events).toContainEqual(expect.objectContaining({ type: 'turn.completed' }));
    expect(observation.events.filter(event => event.type === 'text').map(event => event.text).join('')).toContain(echo);
    expect(observation.record?.hasPendingPermission).toBe(false);
    expect(observation.events.some(event => event.type === 'ask.requested')).toBe(false);
  },
  P2: backend => async () => {
    const observation = await driveRun(backend, 'permission-default', run => !!run && ['done', 'review'].includes(run.status), 30_000);
    expect(observation.events.some(event => event.type === 'permission.requested')).toBe(false);
    expect(observation.record?.hasPendingPermission).toBeFalsy();
    expect(observation.events.filter(event => event.type === 'text').map(event => event.text).join('')).toContain(runnerDefinition(backend).mock.defaultApprovalEcho ?? 'Approval response: {"reply":"once"}');
    expect(observation.events).toContainEqual(expect.objectContaining({ type: 'turn.completed' }));
  },
  P9: (backend, label, action) => async () => {
    let repoRoot = '';
    // bound: hang guard for the live mock run; the predicate waits on the run settling, and a stuck card fails here instead of at the test timeout.
    const observation = await driveRun(backend, 'mcp-approval', run => !!run && ['done', 'review'].includes(run.status), 30_000, undefined, {
      beforeStart: context => { repoRoot = context.repoRoot; },
      during: async ({ store, manager, runId }) => {
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'permission.requested'));
        expect(store.getRun(runId)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });
        const request = store.eventLog.readEvents(runId).find(event => event.type === 'permission.requested')!;
        expect(request.title).toBe('Codex requests an MCP tool call');
        const choice = (request.options as Array<{ id: string; label: string }>).find(option => option.label === label)!;
        expect(manager.sendMessage(runId, [{ type: 'text', text: 'accept' }])).toBe(false);
        const response = await answerThroughRoute(repoRoot, store, manager, runId, request, choice.id);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ delivered: true });
      },
    });
    expect(observation.events).toContainEqual(expect.objectContaining({ type: 'permission.resolved', optionId: expect.any(String) }));
    expect(observation.events.filter(event => event.type === 'text').map(event => event.text).join(''))
      .toContain(`Approval response: ${JSON.stringify({ action, content: null, _meta: null })}`);
    expect(observation.record?.hasPendingPermission).toBe(false);
  },
};

export const SETTLEMENT_GROUPS = settlementGroups(SETTLEMENT_CELLS);

/** Register the settlement part's cells for one runner: `harness-<runner>-settlement-parity.test.ts`. */
export function describeHarnessParity(scope: HarnessPartScope, registration?: HarnessRegistration): void {
  describeHarnessPart('settlement', SETTLEMENT_GROUPS, scope, registration);
}
