import { describeHarnessPart, type HarnessPartScope, type HarnessRegistration } from './harness-parity-registrar.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { crashStore, readPersistedRuns, seedRuns } from '../runs/run-store.testkit.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { createFixtureManager, drainFixtureManagers, fixtureWork, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { promptFor } from './harness-parity-core.testkit.ts';
import { ownershipGroups, type OwnershipCells } from './harness-parity-ownership.rows.testkit.ts';
import { driveObservedRun, TERMINAL } from './harness-parity-run-tier.testkit.ts';
import { driveRun } from './workflow-parity-core.testkit.ts';
// Its stores reach worker executions: the shipped ones (hearsay-tools/squawk#4039).

/**
 * Whether `runId` leaves the store's memory: flushed and checked now, then after each pin release,
 * record write and run event, since a run leaves only once nothing pins it and its rows are written.
 * False if it never does.
 */
function leavesMemory(store: RunStore, runId: string): Promise<boolean> {
  return new Promise(resolve => {
    const pins = store.runPins;
    const unpin = pins.unpin.bind(pins);
    let done = false, queued = false;
    const finish = (left: boolean) => {
      if (done) return;
      done = true;
      delete (pins as Partial<typeof pins>).unpin;
      stopWrites(); stopEvents(); clearTimeout(guard);
      resolve(left);
    };
    const check = () => {
      queued = false;
      if (done) return;
      store.persistence.flush();
      if (!store.queries.heldIds().includes(runId)) finish(true);
    };
    const wake = () => { if (queued || done) return; queued = true; queueMicrotask(check); };
    pins.unpin = (id, holder) => { unpin(id, holder); wake(); };
    const stopWrites = onRunWrite(store.lifecycle, wake);
    const stopEvents = store.lifecycle.subscribe({ 'run.event': wake });
    // bound: a hang guard only: a pin release or a write decides it first, and a run that stays
    // held fails the cell's assertion instead of its timeout.
    const guard = setTimeout(() => finish(false), 10_000);
    check();
  });
}

const OWNERSHIP_CELLS: OwnershipCells = {
  R48: backend => ({
    assert: ({ pins, left, heldWhileContinuing, leftAgain, obs }) => {
      expect(left).toBe(true);
      expect(heldWhileContinuing).toBe(true);
      expect(leftAgain).toBe(true);
      // `execute` pins the first execution, then Continue's admission and `runContinuation`.
      expect(pins).toEqual(['active', 'continue', 'active']);
      expect(TERMINAL).toContain(obs.record?.status);
      expect(obs.record?.steps.map((step) => step.id)).toContain('continue-1');
    },
    observe: async () => {
      const pins: string[] = [];
      let left = false, heldWhileContinuing = false, leftAgain = false;
      const obs = await driveRun(backend, 'cezar-done', record => TERMINAL.includes(record?.status ?? ''), 30_000,
        async ({ store, manager, runId }) => {
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          left = await leavesMemory(store, runId);
          expect(manager.continueRun(runId, { text: promptFor(backend, 'cezar-done') }).ok).toBe(true);
          heldWhileContinuing = store.queries.heldIds().includes(runId);
          await waitForProduct(manager, store, () => TERMINAL.includes(store.getRun(runId)?.status ?? '') && !manager.isActive(runId), 30_000);
          leftAgain = await leavesMemory(store, runId);
        },
        { beforeStart: ({ store }) => {
          const pin = store.runPins.pin.bind(store.runPins);
          store.runPins.pin = (id, holder) => { pins.push(holder); return pin(id, holder); };
        } });
      return { pins, left, heldWhileContinuing, leftAgain, obs };
    },
  }),
  R49: backend => ({
    assert: ({ repaired, left, continued, final }) => {
      expect(continued).toEqual({ ok: true });
      expect(repaired).toBe(true);
      expect(left).toBe(true);
      expect(TERMINAL).toContain(final?.status);
      expect(final?.steps.map((step) => step.id)).toContain('continue-1');
    },
    observe: async () => {
      let repaired = false, left = false;
      let continued: { ok: boolean; error?: string } = { ok: false };
      let final: RunRecord | undefined;
      await driveObservedRun(backend, 'cezar-done', record => TERMINAL.includes(record?.status ?? ''), 30_000,
        async ({ store, manager, runId, repoRoot }) => {
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          const dataDir = join(repoRoot, '.ai/squawk');
          store.persistence.flush();
          const records = readPersistedRuns(dataDir);
          await drainFixtureManagers(repoRoot);
          store.close();
          // The snapshot an older controller left: cancelled, intent still on it, no conversation.
          seedRuns(dataDir, records.map((record) => record.id !== runId ? record : { ...record, status: RUN_STATUS.cancelled,
            delegation: { role: 'root', permissions: [], receipts: [], finishRequestedAt: new Date().toISOString() } }));
          const rebooted = RunStore.open(dataDir, { keepLive: true });
          const recovered = createFixtureManager(rebooted, repoRoot);
          try {
            await recovered.recover();
            const root = rebooted.getRun(runId)?.delegation;
            repaired = root?.role === 'root' && root.finishRequestedAt === undefined;
            left = await leavesMemory(rebooted, runId);
            continued = recovered.continueRun(runId, { text: promptFor(backend, 'cezar-done') });
            if (continued.ok) await waitForProduct(recovered, rebooted, () => TERMINAL.includes(rebooted.getRun(runId)?.status ?? '') && !recovered.isActive(runId), 30_000);
            final = structuredClone(rebooted.getRun(runId));
          } finally {
            await drainFixtureManagers(repoRoot);
            rebooted.close();
          }
        });
      return { repaired, left, continued, final };
    },
  }),
  R51: backend => ({
    assert: ({ adopted, startedByAdoption, settled, continued, startedByContinue, resumed }) => {
      expect(adopted).toBe(true);
      expect(startedByAdoption).toEqual([]);
      expect(settled).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining('interrupted') });
      expect(continued).toEqual({ ok: true });
      // Continue resumes the session the dead owner opened, through the one continuation path.
      expect(startedByContinue).toEqual(['runContinuation']);
      expect(resumed?.steps.map((step) => step.id)).toContain('continue-1');
    },
    observe: async () => {
      let adopted = false;
      const startedByAdoption: string[] = [], startedByContinue: string[] = [];
      let settled: RunRecord | undefined, resumed: RunRecord | undefined;
      let continued: { ok: boolean; error?: string } = { ok: false };
      // Mid-turn, with the session the owner opened recorded: what a restart would resume.
      await driveObservedRun(backend, 'hold', record => record?.status === 'running' && record.steps.some((step) => step.sessionId !== undefined), 30_000,
        async ({ store, manager, runId, repoRoot }) => {
          // The tracked session's first frames write the store: its native session id and its events.
          await waitForProduct(manager, store, () => [...fixtureWork(manager).liveSessions].some(session => session.open));
          const dataDir = join(repoRoot, '.ai/squawk');
          store.persistence.flush();
          // This cockpit was already running beside the owner, which then crashed mid-session.
          const cockpit = RunStore.open(dataDir, { keepLive: true });
          try {
            manager.dispose();
            crashStore(store);
            await drainFixtureManagers(repoRoot);
            const recovered = createFixtureManager(cockpit, repoRoot);
            let adopting = true;
            const work = fixtureWork(recovered);
            const realTrack = work.track.bind(work);
            let continueStarted!: () => void;
            const continueStart = new Promise<void>(resolve => { continueStarted = resolve; });
            vi.spyOn(work, 'track').mockImplementation((label, promise) => {
              if (label === 'execute' || label === 'runContinuation') {
                (adopting ? startedByAdoption : startedByContinue).push(label);
                if (!adopting) continueStarted();
              }
              return realTrack(label, promise);
            });
            // Recovery dispatches transcript work with setImmediate; keep that signal real.
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            adopted = await recovered.adoptOrphanedRun(runId);
            await vi.advanceTimersByTimeAsync(300);
            vi.useRealTimers();
            adopting = false;
            settled = structuredClone(cockpit.getRun(runId));
            continued = recovered.continueRun(runId, { text: promptFor(backend, 'cezar-done') });
            // The track call that records the continuation is the signal; the cell's timeout bounds it.
            if (continued.ok) await continueStart;
            resumed = structuredClone(cockpit.getRun(runId));
          } finally {
            vi.useRealTimers();
            await drainFixtureManagers(repoRoot);
            cockpit.close();
          }
        });
      return { adopted, startedByAdoption, settled, continued, startedByContinue, resumed };
    },
  }),
  R52: backend => ({
    assert: ({ adopted, started, stopped }) => {
      expect(adopted).toBe(true);
      expect(started).toEqual([]);
      expect(stopped).toMatchObject({ status: RUN_STATUS.cancelled });
      expect(stopped?.error).toBeUndefined();
      expect(stopped?.stopping).toBeUndefined();
      expect(stopped?.steps.some((step) => step.status === 'running' || step.status === 'waiting')).toBe(false);
    },
    observe: async () => {
      let adopted = false;
      const started: string[] = [];
      let stopped: RunRecord | undefined;
      await driveObservedRun(backend, 'hold', record => record?.status === 'running' && record.steps.some((step) => step.sessionId !== undefined), 30_000,
        async ({ store, manager, runId, repoRoot }) => {
          // The tracked session's first frames write the store: its native session id and its events.
          await waitForProduct(manager, store, () => [...fixtureWork(manager).liveSessions].some(session => session.open));
          const dataDir = join(repoRoot, '.ai/squawk');
          store.persistence.flush();
          const cockpit = RunStore.open(dataDir, { keepLive: true });
          try {
            manager.dispose();
            crashStore(store);
            await drainFixtureManagers(repoRoot);
            const recovered = createFixtureManager(cockpit, repoRoot);
            const work = fixtureWork(recovered);
            const realTrack = work.track.bind(work);
            vi.spyOn(work, 'track').mockImplementation((label, promise) => {
              if (label === 'execute' || label === 'runContinuation') started.push(label);
              return realTrack(label, promise);
            });
            // Recovery dispatches transcript work with setImmediate; keep that signal real.
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            adopted = await recovered.adoptOrphanedRun(runId, { stop: true });
            await vi.advanceTimersByTimeAsync(300);
            vi.useRealTimers();
            stopped = structuredClone(cockpit.getRun(runId));
          } finally {
            vi.useRealTimers();
            await drainFixtureManagers(repoRoot);
            cockpit.close();
          }
        });
      return { adopted, started, stopped };
    },
  }),
};

export const OWNERSHIP_GROUPS = ownershipGroups(OWNERSHIP_CELLS);

/** Register the ownership part's cells for one runner: `harness-<runner>-ownership-parity.test.ts`. */
export function describeHarnessParity(scope: HarnessPartScope, registration?: HarnessRegistration): void {
  describeHarnessPart('ownership', OWNERSHIP_GROUPS, scope, registration);
}
