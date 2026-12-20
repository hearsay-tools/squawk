import '../built-in-run-slots.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { taskWaitHttpResponseSchema } from '@open-mercato/cezar-contract/task-wait';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeHumanWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { publishRunWrite, RunLifecycle, snapshotRun } from '../runs/lifecycle.ts';
import type { RunOwnership } from '../runs/run-claims-topic.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { FOREIGN_RECHECK_MS, holdTaskWait, type TaskWaitStore } from './task-wait.ts';

sealTestRunners(claudeRunner);

const NOW = '2026-12-03T12:00:00.000Z';

function makeFakeStore(opts: {
  runs?: Record<string, RunRecord>;
  unreadable?: string[];
  ownership?: Record<string, RunOwnership>;
  completedWorkers?: string[];
  lifecycle?: RunLifecycle;
} = {}) {
  const runs = new Map<string, RunRecord>(Object.entries(opts.runs ?? {}));
  const unreadable = new Set(opts.unreadable ?? []);
  const completedWorkers = new Set(opts.completedWorkers ?? []);
  const ownership = new Map<string, RunOwnership>(Object.entries(opts.ownership ?? {}));
  const lifecycle = opts.lifecycle ?? new RunLifecycle();
  let subscriptions = 0;
  let unsubscriptions = 0;

  const store: TaskWaitStore = {
    getRun: (id) => runs.get(id),
    isUnreadable: (id) => unreadable.has(id) && !runs.has(id),
    taskExecutions: {
      readTaskExecutionState: (id) => completedWorkers.has(id) ? { generation: 'g1', phase: 'complete' } : 'absent',
    },
    claims: {
      runOwnership: (id) => ownership.get(id) ?? 'held',
    },
    lifecycle: {
      subscribe(handlers) {
        subscriptions += 1;
        const inner = lifecycle.subscribe(handlers);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          unsubscriptions += 1;
          inner();
        };
      },
    },
  };

  return {
    store,
    runs,
    unreadable,
    ownership,
    lifecycle,
    counts: () => ({ subscriptions, unsubscriptions, active: subscriptions - unsubscriptions }),
  };
}

describe('holdTaskWait (unit)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('returns immediately with per-entry matched and reason for a done task still in execution alongside a settled failed task under any', async () => {
    const inExecutionDone = makeRunRecord({ id: 'done-live', status: RUN_STATUS.done });
    const settledFailed = makeRunRecord({
      id: 'failed-settled',
      status: RUN_STATUS.failed,
      executionEnded: { revision: 0, at: NOW },
    });
    const fake = makeFakeStore({
      runs: { 'done-live': inExecutionDone, 'failed-settled': settledFailed },
    });

    const result = await holdTaskWait(
      fake.store,
      (id) => id === 'done-live',
      { ids: ['done-live', 'failed-settled'], mode: 'any', for: ['settled'], timeoutSeconds: 30, holdSeconds: 25 },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(taskWaitHttpResponseSchema.parse(result.response)).toEqual({
      done: true,
      timedOut: false,
      for: ['settled'],
      mode: 'any',
      runs: [
        {
          id: 'done-live',
          status: RUN_STATUS.done,
          attention: 'none',
          attentionLabel: 'done',
          matched: false,
        },
        {
          id: 'failed-settled',
          status: RUN_STATUS.failed,
          attention: 'error',
          attentionLabel: 'failed',
          matched: true,
          reason: 'settled',
        },
      ],
    });
    expect(fake.counts().subscriptions).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('wakes immediately on live run.attention-changed when for includes attention', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });

    const pending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'one', for: ['attention'], timeoutSeconds: 60, holdSeconds: 25 },
    );
    expect(fake.counts().active).toBe(1);

    const before = snapshotRun(running);
    const waitingHuman = makeRunRecord({ id: 'r1', status: RUN_STATUS.waiting, waits: [makeHumanWait()] });
    fake.runs.set('r1', waitingHuman);
    publishRunWrite(fake.lifecycle, waitingHuman, before);

    const result = await pending;
    expect(result).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['attention'],
        mode: 'one',
        runs: [{
          id: 'r1',
          status: RUN_STATUS.waiting,
          attention: 'waiting',
          attentionLabel: 'needs you',
          matched: true,
          reason: 'attention',
        }],
      },
    });
    expect(fake.counts().active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces a synchronous multi-write park transition so run.attention-changed reports waiting instead of running', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });
    const pending = holdTaskWait(fake.store, () => true, { ids: ['r1'], mode: 'any', for: ['attention'], timeoutSeconds: 60, holdSeconds: 25 });

    // Mirrors TurnSettler.openTurnEndHumanWait: showSquawkHumanWait commits askSeq while status is
    // still running (emitting run.attention-changed), and parkForUser moves status to waiting in
    // the same synchronous turn.
    const shownWhileRunning = makeRunRecord({ id: 'r1', status: RUN_STATUS.running, waits: [makeHumanWait({ askSeq: 7 })] });
    fake.runs.set('r1', shownWhileRunning);
    publishRunWrite(fake.lifecycle, shownWhileRunning, snapshotRun(running));

    const parkedWaiting = makeRunRecord({ id: 'r1', status: RUN_STATUS.waiting, waits: [makeHumanWait({ askSeq: 7 })] });
    fake.runs.set('r1', parkedWaiting);
    publishRunWrite(fake.lifecycle, parkedWaiting, snapshotRun(shownWhileRunning));

    expect(await pending).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['attention'],
        mode: 'any',
        runs: [{ id: 'r1', status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', matched: true, reason: 'attention' }],
      },
    });
    expect(fake.counts().active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('contains cold-read errors in microtask, foreign-interval, and hold-timer evaluations', async () => {
    for (const trigger of ['microtask', 'foreign', 'timer'] as const) {
      const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
      const fake = makeFakeStore({ runs: { r1: running }, ownership: trigger === 'foreign' ? { r1: 'foreign' } : {} });
      let failReads = false;
      const baseGetRun = fake.store.getRun;
      fake.store.getRun = (id) => { if (failReads) throw new Error('db read boom'); return baseGetRun(id); };
      const pending = holdTaskWait(fake.store, () => true, { ids: ['r1'], mode: 'one', for: ['attention'], timeoutSeconds: 10, holdSeconds: 10 });
      failReads = true;
      if (trigger === 'microtask') publishRunWrite(fake.lifecycle, makeRunRecord({ id: 'r1', status: RUN_STATUS.waiting, waits: [makeHumanWait()] }), snapshotRun(running));
      else await vi.advanceTimersByTimeAsync(trigger === 'foreign' ? FOREIGN_RECHECK_MS : 10_000);
      expect(await pending).toEqual({ ok: false, error: 'db read boom' });
      expect(fake.counts().active).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('includes usage-limit and provider-error resume timestamps in timeout attentionLabel', async () => {
    const resumeAt = '2026-12-03T13:00:00.000Z';
    const fake = makeFakeStore({
      runs: {
        u1: makeRunRecord({ id: 'u1', status: RUN_STATUS.waiting, autoResumeAt: resumeAt }),
        p1: makeRunRecord({ id: 'p1', status: RUN_STATUS.waiting, autoResumeAt: resumeAt, autoResumeReason: 'provider-error' }),
      },
    });
    const pending = holdTaskWait(fake.store, () => false, { ids: ['u1', 'p1'], mode: 'any', for: ['attention'], timeoutSeconds: 5, holdSeconds: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toMatchObject({
      ok: true,
      response: {
        timedOut: true,
        runs: [
          { id: 'u1', attention: 'none', attentionLabel: `usage limit, resumes ${resumeAt}`, matched: false },
          { id: 'p1', attention: 'none', attentionLabel: `provider error, resumes ${resumeAt}`, matched: false },
        ],
      },
    });
  });

  it('waits for run.execution-ended under for: [settled] even after status becomes done', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });
    let active = true;

    const pending = holdTaskWait(
      fake.store,
      () => active,
      { ids: ['r1'], mode: 'one', for: ['settled'], timeoutSeconds: 60, holdSeconds: 25 },
    );

    let resolved = false;
    void pending.then(() => { resolved = true; });

    // Status moves to done, but execution has not ended yet (final autosave still running).
    const doneEarly = makeRunRecord({ id: 'r1', status: RUN_STATUS.done });
    fake.runs.set('r1', doneEarly);
    publishRunWrite(fake.lifecycle, doneEarly, snapshotRun(running));
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Execution finishes and publishes run.execution-ended.
    active = false;
    const doneFinal = makeRunRecord({ id: 'r1', status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } });
    fake.runs.set('r1', doneFinal);
    fake.lifecycle.publish('run.execution-ended', {
      runId: 'r1',
      run: doneFinal,
      revision: 0,
      status: RUN_STATUS.done,
      settled: true,
    });

    const result = await pending;
    expect(result).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['settled'],
        mode: 'one',
        runs: [{
          id: 'r1',
          status: RUN_STATUS.done,
          attention: 'none',
          attentionLabel: 'done',
          matched: true,
          reason: 'settled',
        }],
      },
    });
    expect(fake.counts().active).toBe(0);
  });

  it('wakes on run.deleted as missing (reason: deleted)', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });

    const pending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'any', for: ['settled'], timeoutSeconds: 60, holdSeconds: 25 },
    );

    fake.runs.delete('r1');
    fake.lifecycle.publish('run.deleted', { runId: 'r1' });

    const result = await pending;
    expect(result).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['settled'],
        mode: 'any',
        runs: [{ id: 'r1', status: 'missing', matched: true, reason: 'deleted' }],
      },
    });
  });

  it('keeps an unreadable row pending as status unreadable rather than missing', async () => {
    const fake = makeFakeStore({ unreadable: ['corrupt-1'] });

    const pending = holdTaskWait(
      fake.store,
      () => false,
      { ids: ['corrupt-1'], mode: 'one', for: ['attention', 'settled'], timeoutSeconds: 5, holdSeconds: 5 },
    );

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      response: {
        done: false,
        timedOut: true,
        for: ['attention', 'settled'],
        mode: 'one',
        runs: [{ id: 'corrupt-1', status: 'unreadable', matched: false }],
      },
    });
  });

  it('enforces all, any, and one modes accurately', async () => {
    const r1 = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const r2 = makeRunRecord({ id: 'r2', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1, r2 } });
    const active = new Set(['r1', 'r2']);

    const allPending = holdTaskWait(
      fake.store,
      (id) => active.has(id),
      { ids: ['r1', 'r2'], mode: 'all', for: ['settled'], timeoutSeconds: 60, holdSeconds: 25 },
    );
    let allResolved = false;
    void allPending.then(() => { allResolved = true; });

    // Settle only r1 -> mode 'all' stays open.
    active.delete('r1');
    const r1Done = makeRunRecord({ id: 'r1', status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } });
    fake.runs.set('r1', r1Done);
    fake.lifecycle.publish('run.execution-ended', { runId: 'r1', run: r1Done, revision: 0, status: RUN_STATUS.done, settled: true });
    await Promise.resolve();
    expect(allResolved).toBe(false);

    // Settle r2 -> mode 'all' resolves with both matched.
    active.delete('r2');
    const r2Done = makeRunRecord({ id: 'r2', status: RUN_STATUS.done, executionEnded: { revision: 0, at: NOW } });
    fake.runs.set('r2', r2Done);
    fake.lifecycle.publish('run.execution-ended', { runId: 'r2', run: r2Done, revision: 0, status: RUN_STATUS.done, settled: true });

    const allResult = await allPending;
    expect(allResult.ok && allResult.response.done).toBe(true);
    expect(allResult.ok && allResult.response.runs.every((entry) => entry.matched)).toBe(true);
  });

  it('returns intermediate chunk { done: false, timedOut: false } and final timeout { done: false, timedOut: true }', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });

    const chunkPending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'any', for: ['attention'], timeoutSeconds: 60, holdSeconds: 25 },
    );
    await vi.advanceTimersByTimeAsync(25_000);
    const chunk = await chunkPending;
    expect(chunk).toEqual({
      ok: true,
      response: {
        done: false,
        timedOut: false,
        for: ['attention'],
        mode: 'any',
        runs: [{
          id: 'r1',
          status: RUN_STATUS.running,
          attention: 'running',
          attentionLabel: 'running',
          matched: false,
        }],
      },
    });
    expect(fake.counts().active).toBe(0);

    const finalPending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'any', for: ['attention'], timeoutSeconds: 10, holdSeconds: 25 },
    );
    await vi.advanceTimersByTimeAsync(10_000);
    const finalResult = await finalPending;
    expect(finalResult.ok && finalResult.response.done).toBe(false);
    expect(finalResult.ok && finalResult.response.timedOut).toBe(true);
    expect(fake.counts().active).toBe(0);
  });

  it('unsubscribes and clears timers immediately on AbortSignal abort', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });
    const controller = new AbortController();

    const pending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'any', for: ['attention'], timeoutSeconds: 60, holdSeconds: 25 },
      controller.signal,
    );
    expect(fake.counts().active).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    controller.abort();
    expect(fake.counts().active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const result = await pending;
    expect(result.ok && result.response.done).toBe(false);
    expect(result.ok && result.response.timedOut).toBe(false);
  });

  it('answers 503 error and unsubscribes on store.closed', async () => {
    const running = makeRunRecord({ id: 'r1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { r1: running } });

    const pending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['r1'], mode: 'any', for: ['attention'], timeoutSeconds: 60, holdSeconds: 25 },
    );
    fake.lifecycle.publish('store.closed', {});

    expect(await pending).toEqual({ ok: false, error: 'project store closed' });
    expect(fake.counts().active).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('arms no poll timer for local targets and arms one 5 s cold recheck only for foreign-owned targets', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const localRun = makeRunRecord({ id: 'local-1', status: RUN_STATUS.running });
    const localFake = makeFakeStore({ runs: { 'local-1': localRun }, ownership: { 'local-1': 'held' } });

    const localController = new AbortController();
    const localPending = holdTaskWait(
      localFake.store,
      () => true,
      { ids: ['local-1'], mode: 'one', for: ['settled'], timeoutSeconds: 60, holdSeconds: 25 },
      localController.signal,
    );
    // Only the single bounded hold timer is armed; zero poll intervals for local tasks.
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    localController.abort();
    await localPending;

    // Foreign-owned target arms one 5 s cold-recheck timer and wakes when disk state settles.
    const foreignRun = makeRunRecord({ id: 'foreign-1', status: RUN_STATUS.running });
    const foreignFake = makeFakeStore({
      runs: { 'foreign-1': foreignRun },
      ownership: { 'foreign-1': 'foreign' },
    });

    const foreignPending = holdTaskWait(
      foreignFake.store,
      () => false,
      { ids: ['foreign-1'], mode: 'one', for: ['settled'], timeoutSeconds: 60, holdSeconds: 25 },
    );
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), FOREIGN_RECHECK_MS);
    expect(vi.getTimerCount()).toBe(2);

    // Simulate another process settling the run without emitting on local lifecycle.
    foreignFake.runs.set('foreign-1', makeRunRecord({
      id: 'foreign-1',
      status: RUN_STATUS.done,
      executionEnded: { revision: 0, at: NOW },
    }));
    foreignFake.ownership.set('foreign-1', 'free');

    await vi.advanceTimersByTimeAsync(FOREIGN_RECHECK_MS);
    const foreignResult = await foreignPending;
    expect(foreignResult).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['settled'],
        mode: 'one',
        runs: [{
          id: 'foreign-1',
          status: RUN_STATUS.done,
          attention: 'none',
          attentionLabel: 'done',
          matched: true,
          reason: 'settled',
        }],
      },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores provider-owned peer messages at hold start while resolving on newly arrived mid-turn steered messages', async () => {
    const openingMsgId = '40000000-0000-4000-8000-000000000021';
    const steeredMsgId = '40000000-0000-4000-8000-000000000022';
    const actor = makeRunRecord({
      id: 'actor-1',
      status: RUN_STATUS.running,
      agentInputs: [{
        id: openingMsgId,
        parentRunId: 'actor-1',
        // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
        source: 'agent',
        text: 'opening wake peer update',
        createdAt: NOW,
        conversation: { senderRunId: 'peer-1', recipientRunId: 'actor-1', kind: 'progress', relationship: 'peer' },
      }],
    });
    const peer = makeRunRecord({ id: 'peer-1', status: RUN_STATUS.running });
    const fake = makeFakeStore({ runs: { 'actor-1': actor, 'peer-1': peer } });
    const owned = new Set([openingMsgId]);

    const pending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['peer-1'], mode: 'one', for: ['message', 'settled'], timeoutSeconds: 60, holdSeconds: 25 },
      undefined,
      { actorRunId: 'actor-1', isInputOwned: (id) => owned.has(id) },
    );
    // The provider-owned opening message must not match immediately; the hold subscribes and stays open.
    expect(fake.counts().active).toBe(1);

    // A brand-new peer message arrives during the hold and is steered mid-turn (deliveredAt set immediately).
    const before = snapshotRun(actor);
    const updatedActor = makeRunRecord({
      ...actor,
      agentInputs: [
        ...actor.agentInputs!,
        {
          id: steeredMsgId,
          parentRunId: 'actor-1',
          // oxlint-disable-next-line cez/test-enum-literal -- AgentInput source, not WaitSource
          source: 'agent',
          text: 'new mid-turn steered message',
          createdAt: NOW,
          deliveredAt: NOW,
          conversation: { senderRunId: 'peer-1', recipientRunId: 'actor-1', kind: 'progress', relationship: 'peer' },
        },
      ],
    });
    fake.runs.set('actor-1', updatedActor);
    publishRunWrite(fake.lifecycle, updatedActor, before);

    const result = await pending;
    expect(result).toEqual({
      ok: true,
      response: {
        done: true,
        timedOut: false,
        for: ['message', 'settled'],
        mode: 'one',
        runs: [{
          id: 'peer-1',
          status: RUN_STATUS.running,
          attention: 'running',
          attentionLabel: 'running',
          matched: true,
          reason: 'message',
        }],
      },
    });

    // A subsequent hold started after steeredMsgId was delivered must not re-match either message.
    const secondPending = holdTaskWait(
      fake.store,
      () => true,
      { ids: ['peer-1'], mode: 'one', for: ['message', 'settled'], timeoutSeconds: 5, holdSeconds: 5 },
      undefined,
      { actorRunId: 'actor-1', isInputOwned: (id) => owned.has(id) },
    );
    expect(fake.counts().active).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    const secondResult = await secondPending;
    expect(secondResult).toMatchObject({ ok: true, response: { done: false, timedOut: true } });
  });
});

describe('POST /api/v1/p/:projectId/runs/wait (HTTP route)', () => {
  const savedHome = process.env.HSQ_HOME;
  let homeDir: string;
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;
  let activeIds: Set<string>;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'cez-wait-home-'));
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-wait-repo-'));
    useTestHome(Home.sandbox(homeDir));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    store = RunStore.open(join(repoRoot, '.ai/squawk'), { keepLive: true });
    activeIds = new Set<string>();
    app = createApp({
      home: testHome(),
      repoRoot,
      store,
      manager: { isActive: (id: string) => activeIds.has(id) } as unknown as RunManager,
      version: '0.0.0-test',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
    useTestHome(savedHome ? Home.sandbox(savedHome) : undefined);
  });

  it('refuses for: [message] and invalid mode: one requests with 400', async () => {
    const msgRes = await apiRequest(app, '/api/v1/p/default/runs/wait', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['r1'], for: ['message'] }),
    });
    expect(msgRes.status).toBe(400);
    expect(await msgRes.json()).toMatchObject({ error: expect.stringContaining('for') });

    const oneRes = await apiRequest(app, '/api/v1/runs/wait', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: ['r1', 'r2'], mode: 'one' }),
    });
    expect(oneRes.status).toBe(400);
    expect(await oneRes.json()).toMatchObject({ error: expect.stringContaining('one mode requires exactly one id') });
  });

  it('rejects cross-origin and non-loopback Host requests with 403', async () => {
    const crossOrigin = await app.request('/api/v1/p/default/runs/wait', {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4312',
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids: ['r1'] }),
    });
    expect(crossOrigin.status).toBe(403);

    const badHost = await app.request('/api/v1/p/default/runs/wait', {
      method: 'POST',
      headers: {
        host: 'evil.example:4312',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids: ['r1'] }),
    });
    expect(badHost.status).toBe(403);
  });

  it('serves live event wake and store.closed 503 over both project-scoped and unscoped routes', async () => {
    const waitForSubscribe = () => new Promise<void>((resolve) => {
      const original = store.lifecycle.subscribe.bind(store.lifecycle);
      const spy = vi.spyOn(store.lifecycle, 'subscribe').mockImplementation((handlers) => {
        spy.mockRestore();
        const unsub = original(handlers);
        resolve();
        return unsub;
      });
    });

    const run = store.createRun({ title: 'wait target', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    activeIds.add(run.id);

    const firstSubscribed = waitForSubscribe();
    const pending = apiRequest(app, '/api/v1/p/default/runs/wait', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [run.id], mode: 'one', for: ['settled'], timeoutSeconds: 30, holdSeconds: 25 }),
    });
    await firstSubscribed;

    activeIds.delete(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done, { executionEnded: { revision: 0, at: NOW } });
    store.publishExecutionEnded(run.id);

    const res = await pending;
    expect(res.status).toBe(200);
    const body = taskWaitHttpResponseSchema.parse(await res.json());
    expect(body).toEqual({
      done: true,
      timedOut: false,
      for: ['settled'],
      mode: 'one',
      runs: [{
        id: run.id,
        status: RUN_STATUS.done,
        attention: 'none',
        attentionLabel: 'done',
        matched: true,
        reason: 'settled',
      }],
    });

    // Open a second wait on a running task and close the store -> 503.
    const second = store.createRun({ title: 'close target', workflow: 'quick-task', task: 'work', steps: [] });
    setRunStatus(store, second.id, RUN_STATUS.running);
    activeIds.add(second.id);

    const secondSubscribed = waitForSubscribe();
    const closing = apiRequest(app, '/api/v1/runs/wait', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [second.id], mode: 'one', for: ['settled'], timeoutSeconds: 30, holdSeconds: 25 }),
    });
    await secondSubscribed;

    store.close();
    const closedRes = await closing;
    expect(closedRes.status).toBe(503);
    expect(await closedRes.json()).toEqual({ error: 'project store closed' });
  });
});
