import { randomUUID } from 'node:crypto';
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import { delegationErrorResponseSchema } from '@open-mercato/cezar-contract/delegation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RUNS_DB_FILE } from '../runs/run-database.ts';
import { setRunStatus, crashStore, readPersistedRuns } from '../runs/run-store.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { RUN_IN_USE_ELSEWHERE } from '../runs/run-claims-topic.ts';
import '../core/created-runners.testkit.ts';
import { createFixtureManager, fixtureWork, fixtureWorkSettled, drainFixtureManagers } from '../workflows/fixture-manager.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { QUICK_TASK_WORKFLOW } from '../workflows/types.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { createApp, projectRouteManifest } from './server.ts';
import { createRunner } from '../core/runner-registry.ts';

sealTestRunners(claudeRunner);

/**
 * Run controls when two Squawk processes share a project (#779, plan step 3). The other process is
 * a second store in this one: its claims carry another session. A real manager with no slots, so
 * nothing spawns.
 */
describe('controls on a run another Squawk process owns', () => {
  let repoRoot: string;
  let dataDir: string;
  let owner: RunStore;
  let store: RunStore;
  let manager: RunManager;
  let app: Hono;
  let runId: string;
  const savedDryRun = process.env.HSQ_DRY_RUN;

  beforeEach(() => {
    process.env.HSQ_DRY_RUN = '1';
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-run-ownership-'));
    dataDir = join(repoRoot, '.ai/squawk');
    mkdirSync(dataDir, { recursive: true });
    owner = RunStore.open(dataDir, { keepLive: true });
    runId = owner.createRun({ title: 'theirs', workflow: 'quick-task', task: 'theirs', steps: [] }).id;
    owner.persistence.flush();
    store = RunStore.open(dataDir, { keepLive: true });
    manager = new RunManager(store, repoRoot, { acquireCiResources: acquireInertCiResources, createRunner, home: testHome(), semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }) });
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
  });

  afterEach(() => {
    manager.dispose();
    store.close();
    owner.close();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  /** Every route that is not a read of one run, from the app's own registrations, so a route
   *  added later is walked too. */
  const controls = () => projectRouteManifest(app).filter((route) =>
    route.method !== 'GET' && (route.path === '/runs/:id' || route.path.startsWith('/runs/:id/')));

  it('answers 409 { error } on every control route, changes nothing, and still answers reads', async () => {
    const routes = controls();
    // The family as it stands: cancel, continue, finish, messages, queued messages, archive, pin,
    // notify, read, unread, PATCH, DELETE, auto-resume, remove-worktree, pr, git, open-in, …
    expect(routes.length).toBeGreaterThanOrEqual(20);
    const before = readPersistedRuns(dataDir);
    const answers: Array<{ route: string; status: number; body: Record<string, unknown> }> = [];
    for (const route of routes) {
      const path = `/api/v1${route.path.replace(':id', runId).replace(/:[A-Za-z]+/g, 'x')}`;
      const response = await apiRequest(app, path, { method: route.method, headers: { 'content-type': 'application/json' }, body: '{}' });
      answers.push({ route: `${route.method} ${route.path}`, status: response.status, body: await response.json() as Record<string, unknown> });
    }
    expect(answers.filter((answer) => answer.status !== 409 || answer.body.error !== RUN_IN_USE_ELSEWHERE)).toEqual([]);
    // Each in the error shape its route already answers with: the delegation route keeps its code.
    const destroy = answers.find((answer) => answer.route === 'POST /runs/:id/worker-destroy')!;
    expect(delegationErrorResponseSchema.parse(destroy.body)).toEqual({ code: 'incompatible_state', error: RUN_IN_USE_ELSEWHERE });
    expect(answers.filter((answer) => answer !== destroy).every((answer) => Object.keys(answer.body).join() === 'error')).toBe(true);
    expect(readPersistedRuns(dataDir)).toEqual(before);
    expect(store.queries.heldIds()).toEqual([]);

    const detail = await apiRequest(app, `/api/v1/runs/${runId}`);
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { title: string }).title).toBe('theirs');
    const list = await apiRequest(app, '/api/v1/run-summaries');
    expect(((await list.json()) as Array<{ id: string }>).map((run) => run.id)).toEqual([runId]);
  });

  function orphanFamily() {
    owner.updateRun(runId, { delegation: { role: 'root', permissions: [], receipts: [] } });
    setRunStatus(owner, runId, RUN_STATUS.running, { startedAt: new Date().toISOString() });
    const workerId = randomUUID();
    owner.createOwnedRun({
      title: 'worker', workflow: 'quick-task', task: 'work', workflowDef: QUICK_TASK_WORKFLOW,
      steps: [{ id: 'task', name: 'Work', kind: STEP_KIND.agent }],
    }, runId, randomUUID(), {
      role: 'worker', parentRunId: runId, permissions: [], workspace: {
        ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated',
        path: join(repoRoot, 'worker'), branch: 'cez/worker', baselineSha: 'a'.repeat(40),
      },
    }, 'a'.repeat(64), spawnCapacityRefusal);
    owner.persistence.flush();
    // The owner crashed: its claim is still there, under a session no live process has open.
    const raw = new DatabaseSync(join(dataDir, RUNS_DB_FILE));
    raw.prepare("UPDATE run_claims SET session = 'crashed-owner'").run();
    raw.close();
    expect(store.claims.runOwnership(runId)).toBe('orphaned');
    expect(store.claims.runOwnership(workerId)).toBe('orphaned');
    return workerId;
  }

  // The unscoped alias skips project resolution on unknown routes. Exercise the scoped prefix.
  const origin = 'http://127.0.0.1:4321';
  const otherOrigin = 'http://127.0.0.1:4322';
  it.each([
    ['OPTIONS', '/cancel', otherOrigin],
    ['HEAD', '', origin],
    ['GET', '', origin],
    ['POST', '/unknown', origin],
    ['PATCH', '/cancel', origin],
    ['POST', '/cancel', otherOrigin],
  ] as const)('%s /runs/:id%s from %s leaves the orphaned family unchanged', async (method, suffix, requestOrigin) => {
    const workerId = orphanFamily();
    const before = readPersistedRuns(dataDir);
    const response = await apiRequest(app, `/api/v1/p/default/runs/${runId}${suffix}`, { method, headers: { origin: requestOrigin } });
    if (method === 'POST' && requestOrigin === otherOrigin) expect(response.status).toBe(403);
    store.persistence.flush();
    expect(store.claims.runOwnership(runId)).toBe('orphaned');
    expect(store.claims.runOwnership(workerId)).toBe('orphaned');
    expect(readPersistedRuns(dataDir)).toEqual(before);
  });

  it('Stop on a run whose owner died adopts it: it ends settled, not left running for nobody', async () => {
    const workerId = orphanFamily();
    const response = await apiRequest(app, `/api/v1/p/default/runs/${runId}/cancel`, { method: 'POST', headers: { origin } });
    // The adoption carried the Stop out: the run ends cancelled, and Stop says it stopped it.
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
    expect(store.getRun(runId)).toMatchObject({ status: RUN_STATUS.cancelled });
    store.persistence.flush();
    expect(readPersistedRuns(dataDir).find((run) => run.id === runId)).toMatchObject({ status: RUN_STATUS.cancelled });
    expect(store.getRun(workerId)?.status).toBe(RUN_STATUS.cancelled);
    // Settled and let go: nobody claims it now.
    expect(store.claims.runOwnership(runId)).toBe('free');
  });

  it('a control on its own runs is not refused', async () => {
    const mine = store.createRun({ title: 'mine', workflow: 'quick-task', task: 'mine', steps: [] });
    const response = await apiRequest(app, `/api/v1/runs/${mine.id}/pin`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { pinned?: boolean }).pinned).toBe(true);
  });
});

/**
 * A control on a run whose owner died adopts it first (#779, plan step 3). Adopting never starts
 * or resumes agent work: Continue is the one control that may, and it does so with the user's own
 * input. A manager with a free slot and the mock runner, so anything recovery queued would run.
 */
describe('adopting a dead owner\'s run for a control', () => {
  let repoRoot: string;
  let dataDir: string;
  let store: RunStore;
  let manager: RunManager;
  let app: Hono;
  let started: string[];
  const savedDryRun = process.env.HSQ_DRY_RUN;
  const savedAutoName = process.env.HSQ_AUTONAME;

  beforeEach(() => {
    process.env.HSQ_DRY_RUN = '1';
    process.env.HSQ_AUTONAME = '0';
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-run-adoption-'));
    dataDir = join(repoRoot, '.ai/squawk');
    mkdirSync(dataDir, { recursive: true });
    store = RunStore.open(dataDir, { keepLive: true });
    manager = createFixtureManager(store, repoRoot, { home: testHome(), semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } }) });
    started = [];
    const work = fixtureWork(repoRoot);
    const realTrack = work.track.bind(work);
    vi.spyOn(work, 'track').mockImplementation((label, promise) => {
      if (label === 'execute' || label === 'runContinuation') started.push(label);
      return realTrack(label, promise);
    });
    app = createApp({ home: testHome(), repoRoot, store, manager, version: '0.0.0-test', providerAuth: connectedProviderAuth() });
  });

  afterEach(async () => {
    await drainFixtureManagers(repoRoot);
    store.close();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
    if (savedAutoName === undefined) delete process.env.HSQ_AUTONAME;
    else process.env.HSQ_AUTONAME = savedAutoName;
  });

  /** A run a `cez run` process left behind when it crashed: never started, or mid-turn. */
  const crashed = (shape: 'unstarted' | 'running'): string => {
    const owner = RunStore.open(dataDir, { keepLive: true });
    const run = owner.createRun({ title: shape, workflow: 'quick-task', task: 'mock:cezar-done', runner: 'claude', workflowDef: QUICK_TASK_WORKFLOW,
      steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent }] });
    if (shape === 'running') {
      const at = new Date().toISOString();
      owner.updateStep(run.id, 'task', { status: STEP_STATUS.running, startedAt: at, sessionId: 'previous-session', backend: 'claude' });
      setRunStatus(owner, run.id, RUN_STATUS.running, { startedAt: at, currentStepId: 'task' });
    }
    owner.persistence.flush();
    crashStore(owner);
    expect(store.claims.runOwnership(run.id)).toBe('orphaned');
    return run.id;
  };
  /** Everything the control set going has settled: a queued run would have reached the runner. */
  const settle = () => fixtureWorkSettled(repoRoot);

  it.each([
    ['archive', 'unstarted', 'POST', '/archive'], ['archive', 'running', 'POST', '/archive'],
    ['pin', 'running', 'POST', '/pin'], ['read', 'running', 'POST', '/read'],
    ['delete', 'unstarted', 'DELETE', ''], ['delete', 'running', 'DELETE', ''],
  ] as const)('%s on an adopted %s run starts no agent and applies', async (_name, shape, method, suffix) => {
    const id = crashed(shape);
    const response = await apiRequest(app, `/api/v1/runs/${id}${suffix}`, { method });
    expect(response.status).toBe(200);
    await settle();
    expect(started).toEqual([]);
    expect(manager.isActive(id)).toBe(false);
    if (method === 'DELETE') {
      expect(store.getRun(id)).toBeUndefined();
      return;
    }
    // Settled, never resumed: interrupted mid-turn, or cancelled before it ever began.
    expect(store.getRun(id)).toMatchObject(shape === 'running'
      ? { status: RUN_STATUS.failed, error: expect.stringContaining('interrupted') } : { status: RUN_STATUS.cancelled });
  });

  it.each(['unstarted', 'running'] as const)('Stop on an adopted %s run ends it cancelled, says so, and starts no agent', async (shape) => {
    const id = crashed(shape);
    const response = await apiRequest(app, `/api/v1/runs/${id}/cancel`, { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: true });
    await settle();
    expect(started).toEqual([]);
    expect(manager.isActive(id)).toBe(false);
    const run = store.getRun(id);
    expect(run).toMatchObject({ status: RUN_STATUS.cancelled });
    expect(run?.error).toBeUndefined();
    expect(run?.steps.every((step) => step.status !== 'running')).toBe(true);
  });

  it.each(['unstarted', 'running'] as const)('Continue on an adopted %s run resumes it with the user\'s input', async (shape) => {
    const id = crashed(shape);
    const response = await apiRequest(app, `/api/v1/runs/${id}/continue`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'carry on from here' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ continued: true });
    // Restarted as the untouched workflow it was, or its last session resumed with the user's message.
    // bound: the resumed run reaches the runner through the pump; the bound only ends a hang.
    await vi.waitFor(() => expect(started).toEqual([shape === 'running' ? 'runContinuation' : 'execute']), { timeout: 10_000 });
    // bound: the continuation records the user's message as it starts; the bound only ends a hang.
    if (shape === 'running') await vi.waitFor(() => expect(store.eventLog.readEvents(id).some((event) => JSON.stringify(event).includes('carry on from here'))).toBe(true), { timeout: 10_000 });
    else expect(store.getRun(id)?.status).not.toBe('cancelled');
  });
});
