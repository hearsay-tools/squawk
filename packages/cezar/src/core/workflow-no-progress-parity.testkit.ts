import { runnerDefinition } from './runner-registry.ts';
import { assertPromptResponseCompletion } from './owned-input-delivery.testkit.ts';
import { WAIT_SOURCE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { workflowNoProgressParity } from './workflow-no-progress-rows.testkit.ts';
import { randomUUID } from 'node:crypto';
import { readPid, requirePid } from '../pid-file.testkit.ts';
import { watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import * as sessionProcess from './session-process.ts';
import { driveSeam } from './harness-parity-core.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { cellSignal, waitForCell, type OnSignal } from './workflow-cell-waits.testkit.ts';
import { workflowDefSchema } from '../workflows/types.ts';
import type { RunStore } from '../runs/store.ts';


// Keep native startup, IPC, polling and process exit on real time. Only the
// inactivity deadline (and N5's kill escalation) uses the controlled clock.
// Advancing it after watchdog.pid exists cannot spend the fixture's startup
// budget before the mock has reached the stalled turn (hearsay-tools/cezarion#1319).
function controlDeadlines(killEscalation: boolean, onDeadlineArmed?: () => void) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fakeSetTimeout = globalThis.setTimeout;
  const fakeClearTimeout = globalThis.clearTimeout;
  const controlled = new Set<ReturnType<typeof setTimeout>>();
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...params: Parameters<typeof setTimeout>) => {
    const [callback, ms, ...args] = params;
    // OpenCode keeps its own 4 s kill grace; the other runners
    // use the injected 150 ms grace below, including native cancellation/EOF phases.
    if (ms !== 800 && !(killEscalation && (ms === 150 || ms === 4_000))) {
      return realSetTimeout(callback, ms, ...args);
    }
    const timer = fakeSetTimeout(callback, ms, ...args);
    controlled.add(timer);
    if (ms === 800) onDeadlineArmed?.();
    return timer;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(timer => {
    if (controlled.delete(timer as ReturnType<typeof setTimeout>)) fakeClearTimeout(timer);
    else realClearTimeout(timer);
  });
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

/** Wakes on each entry change in the run's worktree, watched from the first session-leader spawn
 *  on: the worktree exists once a leader spawns in it. */
function worktreeChanges(store: RunStore, runId: string, onSpawn: OnSignal, spawnedAlready: () => boolean): OnSignal {
  return wake => {
    let watcher: FSWatcher | undefined;
    const open = () => {
      const cwd = store.getRun(runId)?.worktreePath;
      if (watcher || cwd === undefined) return;
      watcher = watch(cwd, wake);
      wake();
    };
    const stop = onSpawn(open);
    if (spawnedAlready()) open();
    return () => { stop(); watcher?.close(); };
  };
}

export const describeWorkflowNoProgressParity = workflowNoProgressParity({
  exemption: backend => async () => {
    if (runnerDefinition(backend).mock.promptResponseEndsTurn) {
      await assertPromptResponseCompletion(backend); return;
    }
    const observed = await driveSeam(backend, 'no-progress', { timeoutMs: 2_500, spec: { timings: { noProgressTimeoutMs: 800, killGraceMs: 150 } } });
    expect(observed.v2.some(event => event.type === 'turn.started')).toBe(true);
    expect(observed.v1.some(event => event.type === 'error' && /no progress/i.test(event.message))).toBe(true);
  },
  row: (backend, row) => async () => {
    const exits = new Map<number, NodeJS.Signals | null>();
    const exited = cellSignal();
    // The run's worktree exists once a session leader spawns in it.
    const spawned = cellSignal();
    let leaders = 0;
    const spawn = sessionProcess.spawnSessionLeader;
    vi.spyOn(sessionProcess, 'spawnSessionLeader').mockImplementation((...args) => {
      const child = spawn(...args);
      leaders += 1;
      spawned.fire();
      child.once('exit', (_code, signal) => { if (child.pid) exits.set(child.pid, signal); exited.fire(); });
      return child;
    });
    // N2: each native progress event re-arms the deadline, and only a re-arm moves the
    // controlled clock, 300 ms at a time. The turn outlives several deadlines through its
    // progress alone, while the silent squawk_done call that ends it (an MCP server start,
    // no native frame) spends no controlled time. The other rows exercise expiry only after
    // their native readiness signal.
    let advancing = false;
    let advanced = 0;
    const advanceAfterRearm = () => {
      if (advancing) return;
      advancing = true;
      setImmediate(() => void vi.advanceTimersByTimeAsync(300).then(() => { advanced += 300; advancing = false; }));
    };
    controlDeadlines(row.id === 'N5', row.id === 'N2' ? advanceAfterRearm : undefined);
    const workflowDef = row.id === 'N1' || row.id === 'N2' || row.id === 'N5' || row.id === 'N7'
      ? workflowDefSchema.parse({ name: 'inactivity', source: 'file', steps: [
        { id: 'work', prompt: '{{task}}' }, { id: 'check', command: 'true' },
      ] }) : undefined;
    await withOwnedInputRun(backend, row.scenario, async ({ store, manager, runId, parentRunId, answer }) => {
      manager.enqueueOwnedRun(runId);
      if (row.id === 'N3' || row.id === 'N4' || row.id === 'N6' || row.id === 'N8') {
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        await vi.advanceTimersByTimeAsync(1_600);
        expect(store.getRun(runId)?.status).toBe('waiting');
        expect(manager.isActive(runId)).toBe(true);
        if (row.id === 'N6') {
          expect(store.eventLog.readEvents(runId).some(e => e.type === 'ask.requested')).toBe(true);
          const turns = store.eventLog.readEvents(runId).filter(e => e.type === 'turn.completed').length;
          // The worker's own question is its parent's to answer (hearsay-tools/cezarion#2410).
          await answer('Vitest');
          await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).filter(e => e.type === 'turn.completed').length > turns && store.getRun(runId)?.status === 'waiting');
          manager.finish(runId);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          expect(store.getRun(runId)?.error).toBeUndefined();
          return;
        }
        if (row.id === 'N8') {
          expect(manager.steerWorker(runId, { id: randomUUID(), source: WAIT_SOURCE.agent, parentRunId, text: 'mock:no-progress-ack-only', createdAt: new Date().toISOString() })).toBe('queued');
          await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.[0]?.deliveredAt !== undefined);
        } else if (row.id === 'N4') {
          manager.finish(runId);
          await waitForProduct(manager, store, () => !manager.isActive(runId));
          expect(manager.continueRun(runId, { text: 'mock:no-progress' }).ok).toBe(true);
        } else {
          expect(manager.sendMessage(runId, [{ type: 'text', text: 'mock:no-progress' }])).toBe(true);
        }
      }
      if (row.id !== 'N2') {
        // bound: native mock startup includes Node imports and runner IPC;
        // give PID publication its own guard, independent of inactivity.
        const pidFile = () => {
          const cwd = store.getRun(runId)?.worktreePath;
          return cwd === undefined ? undefined : readPid(join(cwd, 'watchdog.pid'));
        };
        // The mock publishes its pid by a rename in the worktree. A launch that fails before it
        // spawns fails the run, and that write ends the wait.
        const changes = worktreeChanges(store, runId, spawned.on, () => leaders > 0);
        await waitForCell(manager, store, () => pidFile() !== undefined || store.getRun(runId)?.status === 'failed', { on: [changes] }, 15_000);
        expect(pidFile(), `no watchdog pid; run ${store.getRun(runId)?.status}: ${store.getRun(runId)?.error}`).toBeDefined();
        await vi.advanceTimersByTimeAsync(800);
      }
      // Let the real native wire and process exit settle; no synthetic turn events.
      if (row.id === 'N5' || row.id === 'N7') {
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'error' && typeof e.message === 'string' && e.message.includes('no progress')));
        const pid = requirePid(join(store.getRun(runId)!.worktreePath!, 'watchdog.pid'));
        if (row.id === 'N5') {
          expect(() => process.kill(pid, 0)).not.toThrow();
          expect(manager.isActive(runId)).toBe(true);
        }
        if (row.id === 'N5') await vi.advanceTimersByTimeAsync(4_000);
        // bound: native exit follows TERM/KILL delivery, independent of
        // output drain and store settlement. N5 must exit from SIGKILL;
        // its mock's 12 s natural-exit backstop cannot make this pass.
        await waitForCell(manager, store, () => exits.has(pid), { on: [exited.on] }, 15_000);
        if (row.id === 'N5') expect(exits.get(pid)).toBe('SIGKILL');
        // bound: after confirmed process exit, allow the bounded output
        // drain (up to 2 s) and the manager's durable capacity release.
        await waitForProduct(manager, store, () => !manager.isActive(runId), 15_000);
        expect(() => process.kill(pid, 0)).toThrow();
      } else {
        // bound: N4 starts a new native session and N8 admits another input;
        // expiry above starts this separate exit/drain/settlement phase.
        await waitForProduct(manager, store, () => !manager.isActive(runId), 15_000);
      }
      expect(manager.isActive(runId)).toBe(false);
      const run = store.getRun(runId)!;
      if (row.id === 'N2') {
        expect(run.error).toBeUndefined();
        expect(advanced).toBeGreaterThan(3 * 800);
        expect(run.steps.map(s => s.status)).toEqual(['done', 'done']);
      } else {
        expect(run.status).toBe('failed');
        expect(run.error).toContain('no progress');
        expect(store.eventLog.readEvents(runId).some(e => e.type === 'check-output')).toBe(false);
      }
    }, { workflowDef, timings: { noProgressTimeoutMs: 800, killGraceMs: 150,
      ...(row.id === 'N5' ? { eofTermGraceMs: 150, eofKillGraceMs: 150 } : {}),
    } });
  },
});
