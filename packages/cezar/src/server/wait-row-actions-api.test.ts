import '../features/pull-requests/boot.testkit.ts';
// real-clock: future wait deadlines for live supervisor recovery; no calendar-date assertions.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePrWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { CiProgressRegistry } from '../ci-wait/progress.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import type { PrWaitPort } from '../features/pull-requests/pr-wait-port.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { createApp } from './server.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';

sealTestRunners(claudeRunner);

function silentStandingPort(): PrWaitPort {
  return {
    forge: 'github',
    label: 'GitHub',
    resolve: async () => ({ prUrl: 'https://github.com/acme/repo/pull/42', repository: 'acme/repo', prNumber: 42, headSha: 'a'.repeat(40) }),
    readPullRequest: async () => ({
      state: 'OPEN', headSha: 'a'.repeat(40), isDraft: false,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN',
    }),
    readLifecycle: (_id, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
    readFeedback: (_id, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };
}

function stopWatching(app: Hono, path: string, waitId: string, body: unknown = { rowId: waitId, actionId: 'stop-watching' }): Promise<Response> {
  return apiRequest(app, `${path}/waits/${waitId}/actions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('POST /api/v1/runs/:id/waits/:waitId/actions (stop-watching)', () => {
  let repoRoot: string;
  let store: RunStore;
  let progress: CiProgressRegistry;
  let supervisor: CiWatcherSupervisor;
  let manager: RunManager;
  let app: Hono;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-wait-row-actions-api-'));
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    progress = new CiProgressRegistry();
    supervisor = new CiWatcherSupervisor({ port: silentStandingPort(), progress });
    const home = testHome();
    manager = new RunManager(store, repoRoot, {
      home,
      createRunner: () => { throw new Error('runner should not start in wait row action API tests'); },
      acquireCiResources: () => ({ supervisor, progress, controller: () => Promise.reject(new Error('unused')), release: () => {} }),
    });
    app = createApp({ home, repoRoot, store, manager, version: '0.0.0-test' });
  });

  afterEach(async () => {
    await manager.dispose();
    supervisor.close();
    store.close();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('cancels a parked Pending Finish standing watch chain, clears pendingFinish, releases the slot/progress, and transitions to Needs you', async () => {
    const watchId = randomUUID();
    const now = Date.now();
    const wait = makePrWait({
      prUrl: 'https://github.com/acme/repo/pull/42',
      repository: 'acme/repo',
      prNumber: 42,
      until: 'merge',
      watchId,
      wakeOn: ['merge_blocked', 'feedback'],
      registeredAt: new Date(now - 10_000).toISOString(),
      deadline: new Date(now + 1_800_000).toISOString(),
      watchExpiresAt: new Date(now + 86_400_000).toISOString(),
    });
    const run = store.createRun({ title: 'Ship PR #42', workflow: 'quick-task', task: 'Ship PR #42', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.waiting, {
      pendingFinish: { watchId, prKey: 'acme/repo#42', acceptedAt: new Date(0).toISOString(), stepId: 'task' },
    });
    store.commitWait(run.id, wait);
    // Simulate active armed watch + live progress entry.
    await manager.recover();
    progress.publish(watchId, [{ name: 'ci', state: 'PENDING', link: '', bucket: 'pending' }]);
    expect(supervisor.activeStandingWatchCount()).toBe(1);
    expect(progress.read(watchId)).toBeDefined();

    const res = await stopWatching(app, `/api/v1/p/default/runs/${run.id}`, wait.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ performed: true });

    const updated = store.getRun(run.id)!;
    expect(updated.status).toBe(RUN_STATUS.waiting);
    expect(updated.pendingFinish).toBeUndefined();
    expect(updated.waits ?? []).toEqual([]);
    expect(updated.lastWaits?.some((entry) => entry.id === wait.id && entry.phase === WAIT_PHASE.cancelled)).toBe(true);
    expect(deriveAttention(updated).rung).toBe('needs-you');
    expect(supervisor.activeStandingWatchCount()).toBe(0);
    expect(progress.read(watchId)).toBeUndefined();
  });

  it('cancels a standing watch on a running task cleanly while keeping the run running', async () => {
    const watchId = randomUUID();
    const wait = makePrWait({
      prUrl: 'https://github.com/acme/repo/pull/88',
      repository: 'acme/repo',
      prNumber: 88,
      until: 'merge',
      watchId,
      wakeOn: ['feedback'],
    });
    const run = store.createRun({ title: 'Work on PR #88', workflow: 'quick-task', task: 'Work on PR #88', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.commitWait(run.id, wait);
    progress.publish(watchId, [{ name: 'lint', state: 'SUCCESS', link: '', bucket: 'pass' }]);

    const res = await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ performed: true });

    const updated = store.getRun(run.id)!;
    expect(updated.status).toBe(RUN_STATUS.running);
    expect(updated.waits ?? []).toEqual([]);
    expect(progress.read(watchId)).toBeUndefined();

    // A second request names a wait that ended: 409, and the watch stays ended.
    const repeat = await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id);
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({ code: 'wait_already_ended' });
  });

  it('refuses an unknown run, an unknown wait, an action nobody offered and a body that is not a row action', async () => {
    const watchId = randomUUID();
    const missing = await stopWatching(app, '/api/v1/runs/missing', randomUUID());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'not found' });

    const run = store.createRun({ title: 'Owned elsewhere', workflow: 'quick-task', task: 'Owned elsewhere', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    const unknownWait = await stopWatching(app, `/api/v1/runs/${run.id}`, randomUUID());
    expect(unknownWait.status).toBe(404);
    expect(await unknownWait.json()).toMatchObject({ code: 'wait_not_found' });

    const wait = makePrWait({ watchId, wakeOn: ['feedback'] });
    store.commitWait(run.id, wait);
    const unoffered = await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id, { rowId: wait.id, actionId: 'delete-everything' });
    expect(unoffered.status).toBe(409);
    expect(await unoffered.json()).toMatchObject({ code: 'action_not_available' });
    const otherRow = await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id, { rowId: `${wait.id}:elsewhere`, actionId: 'stop-watching' });
    expect(otherRow.status).toBe(409);
    expect((await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id, { rowId: wait.id, actionId: 'stop-watching', extra: true })).status).toBe(400);
    expect((await stopWatching(app, `/api/v1/runs/${run.id}`, 'not-a-uuid')).status).toBe(400);
    expect(store.getRun(run.id)?.waits?.some((entry) => entry.id === wait.id && entry.phase === WAIT_PHASE.open)).toBe(true);
  });

  it('answers 409 when another process holds the task, and keeps the watch', async () => {
    const watchId = randomUUID();
    const run = store.createRun({ title: 'Owned elsewhere', workflow: 'quick-task', task: 'Owned elsewhere', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    const wait = makePrWait({ watchId, wakeOn: ['feedback'] });
    store.commitWait(run.id, wait);
    vi.spyOn(store.claims, 'claimFamilies').mockReturnValueOnce(new Set());
    const refused = await stopWatching(app, `/api/v1/runs/${run.id}`, wait.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'run_owned_by_other_process' });
    expect(store.getRun(run.id)?.waits?.some((entry) => entry.id === wait.id && entry.phase === WAIT_PHASE.open)).toBe(true);
  });

  it('offers the action on the row of run.waitDisplay and no other route withdraws a watch', async () => {
    const watchId = randomUUID();
    const run = store.createRun({ title: 'Watching', workflow: 'quick-task', task: 'Watching', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    const wait = makePrWait({ watchId, wakeOn: ['feedback'] });
    store.commitWait(run.id, wait);
    const read = await apiRequest(app, `/api/v1/runs/${run.id}`);
    const body = await read.json() as { waitDisplay?: { open: Array<{ id: string; actions?: unknown }> } };
    expect(body.waitDisplay?.open[0]).toMatchObject({ id: wait.id, actions: [{ id: 'stop-watching', label: 'Stop watching PR' }] });
    const old = await apiRequest(app, `/api/v1/runs/${run.id}/watches/${watchId}/withdraw`, { method: 'POST' });
    expect(old.status).toBe(404);
    expect(store.getRun(run.id)?.waits?.some((entry) => entry.id === wait.id && entry.phase === WAIT_PHASE.open)).toBe(true);
  });
});
