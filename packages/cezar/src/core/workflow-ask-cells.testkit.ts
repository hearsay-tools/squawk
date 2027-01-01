import '../core-registries.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { autoEndObservationClock, observationClock } from './observation-clock.testkit.ts';
import { AUTO_END_DELAY_MS } from './runner-runtime.ts';
import { IDLE_TIMEOUT_MS } from '../workflows/run.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { workflowAsk } from './workflow-ask-rows.testkit.ts';
import { SQUAWK_ASK_QUESTION, promptFor } from './harness-parity-core.testkit.ts';
import { driveRun } from './workflow-parity-core.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { workflowDefSchema } from '../workflows/types.ts';
import { createFixtureManager, drainFixtureManagers, fixtureWork, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { readPersistedRuns, seedRuns } from '../runs/run-store.testkit.ts';
import { openQuestionCards, questionCardAskSeq } from '../workflows/run/question-cards.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).

const STEP_TIMEOUT_MS = 2_000;

/** Keep the authored deadline independent of native-process startup and expire it after the ask. */
function holdStepDeadline() {
  const now = Date.now;
  // A runner can compute its remaining delay from Date; fix the clock only until that timer is armed.
  const startupClock = vi.spyOn(Date, 'now').mockReturnValue(now());
  const schedule = globalThis.setTimeout;
  const deadlines: Array<() => void> = [];
  const clock = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    // bound: the test's 30 s guard owns a hang; this deadline is released explicitly below.
    const timer = schedule(callback, delay === STEP_TIMEOUT_MS ? 2_147_483_647 : delay, ...args);
    if (delay === STEP_TIMEOUT_MS) {
      startupClock.mockRestore();
      deadlines.push(() => { clearTimeout(timer); callback(...args); });
    }
    return timer;
  });
  return () => {
    expect(deadlines).toHaveLength(1);
    clock.mockRestore();
    // Keep elapsed-time guards advancing while the step settles past its deadline.
    vi.spyOn(Date, 'now').mockImplementation(() => now() + STEP_TIMEOUT_MS);
    deadlines[0]!();
  };
}

export const describeWorkflowAsk = workflowAsk((backend, row) => async () => {
  let clock: ReturnType<typeof autoEndObservationClock> | undefined;
  const semaphore = new WorkspaceSemaphore({ home: testHome() });
  let repoRoot = '';
  let idleClock: ReturnType<typeof observationClock> | undefined;
  let expireDeadline: (() => void) | undefined;
  const workflowDef = workflowDefSchema.parse({ name: 'question-chain', source: 'file', steps: [
    { id: 'implement', prompt: '{{task}}', ...(row.id === 'Q8' ? { timeoutMs: STEP_TIMEOUT_MS } : {}) },
    { id: 'verify', command: 'test -f a.txt' },
  ] });
  await driveRun(backend, row.scenario,
    run => run?.status === 'waiting' || ['done', 'review', 'failed'].includes(run?.status ?? ''),
    15_000, async (fixture) => {
      let { manager, store } = fixture;
      const { runId } = fixture;
      const events = () => store.eventLog.readEvents(runId);
      const run = () => store.getRun(runId)!;
      const checks = () => events().filter(e => e.type === 'check-output');
      // hearsay-tools/squawk#5226: the question is an open question card; its answer submits it.
      const askSeqs = () => openQuestionCards(run()).map(card => questionCardAskSeq(card));
      const answer = (text: string) => manager.answerPendingQuestion(runId, { text, source: 'user', askSeq: askSeqs()[0]! });
      const complete = async () => {
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(run().status).toBe('done');
        expect(run().steps.find(s => s.id === 'implement')?.status).toBe('done');
        expect(checks()).toMatchObject([{ stepId: 'verify', exitCode: 0 }]);
      };
      expect(run().status).toBe('waiting');
      expect(run().steps.map(s => s.status)).toEqual(['waiting', 'pending']);
      expect(events().filter(e => e.type === 'ask.requested')).toMatchObject([
        { stepId: 'implement', questions: [{ question: SQUAWK_ASK_QUESTION }] },
      ]);
      expect(checks()).toEqual([]);
      const session = [...fixtureWork(manager).liveSessions][0]!;
      // The ask is durable before the native turn ends. Reach that boundary first.
      await waitForProduct(manager, store, () => events().some(event => event.type === 'turn-end'));
      await Promise.all([...fixtureWork(manager).pending].filter(([, label]) => label === 'recordTurnEnd').map(([work]) => work));
      expect(clock!.captured).toBe(0);
      await clock!.advance(AUTO_END_DELAY_MS + 100);
      expect(clock!.captured).toBe(0);
      if (row.id !== 'Q8') expect(session.open).toBe(true);
      expect(semaphore.busy()).toBe(0);

      if (row.id === 'Q5') {
        store.persistence.flush();
        const dataDir = join(repoRoot, '.ai/squawk');
        const checkpoint = readPersistedRuns(dataDir);
        // Preserve the exact disk boundary while stopping test-owned processes.
        await drainFixtureManagers(repoRoot);
        store.close();
        seedRuns(dataDir, checkpoint);
        store = RunStore.open(join(repoRoot, '.ai/squawk'), { keepLive: true });
        manager = createFixtureManager(store, repoRoot);
        await manager.recover();
        expect(run().status).toBe('waiting');
        expect(run().steps.map(s => s.status)).toEqual(['waiting', 'pending']);
        expect(manager.isActive(runId)).toBe(false);
        const asked = events().find(e => e.type === 'ask.requested')!.seq;
        expect(askSeqs()).toEqual([asked]);
        expect(answer('Vitest. mock:cezar-done')).toMatchObject({ ok: true, askSeq: asked });
        await complete();
        return;
      }
      if (row.id === 'Q6') {
        manager.cancel(runId);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(run().status).toBe('cancelled');
      } else if (row.id === 'Q8') {
        expireDeadline!();
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(run().status).toBe('failed');
        expect(run().error).toContain('timed out');
        expect(run().steps[0]?.status).toBe('failed');
      } else {
        // Q4: idle close, then a Continue that asks the same question again: the exact repeat returns
        // the open card (spec R1), so no second ask. That Continue closes cleanly before its answer
        // and keeps the question; the card's answer then runs the tail.
        await idleClock!.advance(IDLE_TIMEOUT_MS);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(run().status).toBe('waiting');
        expect(run().steps.map(s => s.status)).toEqual(['waiting', 'pending']);
        const asked = events().find(e => e.type === 'ask.requested')!.seq;
        const before = events().at(-1)!.seq;
        expect(manager.continueRun(runId, { text: promptFor(backend, 'cezar-ask') }).ok).toBe(true);
        await waitForProduct(manager, store, () => run().status === 'waiting' && events().some(e => e.type === 'turn-end' && e.seq > before));
        expect(events().filter(e => e.type === 'ask.requested')).toHaveLength(1);
        expect(askSeqs()).toEqual([asked]);
        [...fixtureWork(manager).liveSessions][0]!.end();
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(run().status).toBe('waiting');
        expect(run().steps.map(s => s.status)).toEqual(['waiting', 'pending', 'waiting']);
        expect(askSeqs()).toEqual([asked]);
        expect(checks()).toEqual([]);
        expect(answer('Vitest. mock:cezar-done')).toMatchObject({ ok: true, askSeq: asked });
        await complete();
        return;
      }
      expect(run().steps.find(s => s.id === 'verify')?.status).toBe('pending');
      expect(checks()).toEqual([]);
      expect(semaphore.busy()).toBe(0);
    }, { workflowDef, semaphore, beforeCleanup: () => { idleClock?.restore(); clock?.restore(); vi.restoreAllMocks(); }, beforeStart: context => {
      repoRoot = context.repoRoot;
      idleClock = observationClock(delay => delay === IDLE_TIMEOUT_MS && /armIdleTimer/.test(new Error().stack ?? ''));
      clock = autoEndObservationClock();
      if (row.id === 'Q8') expireDeadline = holdStepDeadline();
    } });
});
