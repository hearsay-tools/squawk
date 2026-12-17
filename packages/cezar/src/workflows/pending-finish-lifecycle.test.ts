import { sealCardKinds } from '../core/card-kind-registry.ts';
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../features/pull-requests/boot.testkit.ts';
// real-clock: drives real RunManager sessions with selective observationClock for IDLE_TIMEOUT_MS; fixture timestamps are not calendar-dependent.
import '../features/conversations/boot.testkit.ts';
import '../features/github/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import { externalResource, pr, identity, acquireExternalCiResources } from './ci-wait-fixture.testkit.ts';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { STANDING_POLL_FAST_MS } from '../features/pull-requests/standing-triggers.ts';
import type { PrWaitPort } from '../features/pull-requests/pr-wait-port.ts';
import type { StandingWatchOutcome } from '../ci-wait/watch-port.ts';
import type { ContentBlock } from '../core/agent-runner.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { PENDING_FINISH_REQUIRED_TRIGGERS } from '../features/pull-requests/pr-watch-obligation.ts';
import { RunSkills } from './run/run-skills.ts';
import { IDLE_TIMEOUT_MS } from './run.ts';
import {
  controlledWire, manager, restart, root, semaphore, store, until,
  useWorkerWaitFixture, toolGenerationOf, reopenRuntime,
} from './worker-wait-claude.testkit.ts';
import { heldParent } from './worker-waits-shared.testkit.ts';

sealCardKinds();
sealTestRunners();

vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const signal = options?.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    const done = () => { signal?.removeEventListener('abort', abort); resolve(value); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    signal?.addEventListener('abort', abort, { once: true });
  }),
}));

interface StandingScript {
  watched: PrWaitEntry[];
  settleNext: (outcome: StandingWatchOutcome) => void;
}

function isoOffset(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function installStandingSupervisor(): StandingScript {
  const watched: PrWaitEntry[] = [];
  const resolvers: Array<(outcome: StandingWatchOutcome) => void> = [];
  const inFlight = new Map<string, { signal: AbortSignal; promise: Promise<StandingWatchOutcome> }>();
  externalResource.supervisor = {
    resolve: async () => identity,
    resolveStanding: async () => identity,
    canRegisterStandingWatch: () => true,
    watch: () => new Promise(() => undefined),
    watchStanding: (wait: PrWaitEntry, signal: AbortSignal) => {
      const existing = inFlight.get(wait.id);
      if (existing && !existing.signal.aborted && existing.signal === signal) return existing.promise;
      watched.push(wait);
      const promise = new Promise<StandingWatchOutcome>((done) => {
        const resolveOutcome = (outcome: StandingWatchOutcome) => { signal.removeEventListener('abort', onAbort); done(outcome); };
        const onAbort = () => {
          const index = resolvers.indexOf(resolveOutcome);
          if (index >= 0) resolvers.splice(index, 1);
          done({
            result: { outcome: 'cancelled', headSha: wait.headSha, observedAt: isoOffset(), checks: [], totalChecks: 0, truncated: false },
            nextState: { headSha: wait.headSha, lastObservedAt: isoOffset(), terminal: true },
          });
        };
        signal.addEventListener('abort', onAbort, { once: true });
        resolvers.push(resolveOutcome);
      }).finally(() => { if (inFlight.get(wait.id)?.promise === promise) inFlight.delete(wait.id); });
      inFlight.set(wait.id, { signal, promise });
      return promise;
    },
    close() {},
  };
  manager.dispose();
  reopenRuntime();
  return {
    watched,
    settleNext: (outcome) => {
      const next = resolvers.shift();
      if (!next) throw new Error('no active standing watch waiting to settle');
      next(outcome);
    },
  };
}

function markMergeInFlight(runId: string, entry: PrWaitEntry, opts: { isInMergeQueue?: boolean; autoMergeEnabled?: boolean } = {}): PrWaitEntry {
  const observedAt = isoOffset();
  const updated: PrWaitEntry = {
    ...entry,
    lastObservedAt: observedAt,
    lastObservationSummary: {
      state: 'OPEN', isDraft: false, headSha: entry.headSha, baseRefName: 'main',
      reviewDecision: 'APPROVED', unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
      isInMergeQueue: opts.isInMergeQueue ?? true,
      autoMergeEnabled: opts.autoMergeEnabled ?? false,
      observedAt,
    },
  };
  store.commitWait(runId, updated);
  return updated;
}

function makeTerminalOutcome(wait: PrWaitEntry, outcome: 'merged' | 'closed' | 'error' | 'deadline' | 'wake_cap'): StandingWatchOutcome {
  const observedAt = isoOffset();
  return {
    result: { outcome, headSha: wait.headSha, observedAt, checks: [], totalChecks: 0, truncated: false, ...(outcome === 'error' ? { error: 'fatal forge error' } : {}) },
    nextState: { headSha: wait.headSha, lastObservedAt: observedAt, terminal: true },
  };
}

function makeCard(runId: string, overrides: Partial<SupervisorCard> & { kind: string; title: string }): SupervisorCard {
  const now = isoOffset();
  return supervisorCardSchema.parse({
    // oxlint-disable-next-line cez/test-enum-literal -- SupervisorCard phase, not WaitPhase
    id: randomUUID(), authority: 'operator', blocking: false, notify: 'while-open', phase: 'open', payload: {},
    createdByRunId: runId, createdAt: now, updatedAt: now, ...overrides,
  });
}

const OUTCOME_BY_TRIGGER = { merge_blocked: 'blocked', check_failed: 'failed', feedback: 'feedback', conflict: 'conflicting', head_changed: 'head_changed' } as const;

function makeNonTerminalOutcome(wait: PrWaitEntry, trigger: keyof typeof OUTCOME_BY_TRIGGER, opts: { isDraft?: boolean; baseRefName?: string } = {}): StandingWatchOutcome {
  const observedAt = isoOffset();
  const summary = {
    state: 'OPEN' as const, isDraft: opts.isDraft ?? false, headSha: trigger === 'head_changed' ? 'b'.repeat(40) : wait.headSha,
    baseRefName: opts.baseRefName ?? 'main', reviewDecision: 'REVIEW_REQUIRED' as const, unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
    isInMergeQueue: false, autoMergeEnabled: false, observedAt,
  };
  return {
    result: { outcome: OUTCOME_BY_TRIGGER[trigger], watchTrigger: trigger, headSha: summary.headSha, observedAt, checks: [], totalChecks: 0, truncated: false },
    nextState: { headSha: summary.headSha, lastObservedAt: observedAt, lastObservationSummary: summary, terminal: false },
  };
}

async function enterPendingFinish(script: StandingScript, opts: { archiveWhenDone?: boolean; withMergeCard?: boolean } = {}) {
  const { run, release } = await heldParent();
  if (opts.archiveWhenDone) store.updateRun(run.id, { archiveWhenDone: true });
  const gen = toolGenerationOf(run.id);
  const entry = await manager.registerWait(run.id, {
    kind: WAIT_KIND.pr, pr, watch: { wake_on: ['merge_blocked', 'check_failed', 'feedback', 'conflict', 'head_changed'] }, timeout_seconds: 1800,
  }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
  if (opts.withMergeCard) {
    store.updateRun(run.id, {
      cards: [makeCard(run.id, { kind: 'merge_pr', title: 'Merge PR', pr: { owner: 'acme', repo: 'repo', number: 12 } })],
    });
  }
  const armed = markMergeInFlight(run.id, entry);
  const answer = manager.acceptDone(run.id, gen, { summary: 'PR in merge queue' });
  expect(answer).toMatchObject({ ok: true, finishes: 'on_merge', completes: 'task', watch_id: armed.watchId, pr_key: 'acme/repo#12' });
  release();
  await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && store.getRun(run.id)?.pendingFinish?.watchId === armed.watchId);
  return { runId: run.id, watch: armed, script };
}

describe('Pending Finish end-to-end lifecycle, blocking cards, non-merge wakes, and restart recovery', { timeout: 60_000 }, () => {
  useWorkerWaitFixture({ acquireCiResources: acquireExternalCiResources });
  afterEach(() => vi.restoreAllMocks());

  const idleClock = () => observationClock((delay) => delay === IDLE_TIMEOUT_MS
    && /\bat (?:[^ (\n]+\.)?armIdleTimer \(/.test(new Error().stack ?? ''));

  it('refuses squawk_done before merge-in-flight and on blocking cards, enters Pending Finish, and completes on MERGED with zero extra LLM turns', async () => {
    const script = installStandingSupervisor();
    const { run, release } = await heldParent();
    store.updateRun(run.id, { archiveWhenDone: true });
    const gen = toolGenerationOf(run.id);

    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['merge_blocked', 'feedback'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;

    // Before first poll: refused synchronously with pr_watch_active.
    expect(manager.acceptDone(run.id, gen, {})).toMatchObject({ ok: false, code: 'pr_watch_active' });

    // Merge in flight observed, but a blocking Supervisor Card still refuses with blocking_card_pending.
    const armed = markMergeInFlight(run.id, entry);
    const blockingCard = makeCard(run.id, { kind: 'manual', title: 'Approve deploy', blocking: true });
    const mergeCard = makeCard(run.id, { kind: 'merge_pr', title: 'Merge #12', pr: { owner: 'acme', repo: 'repo', number: 12 } });
    store.updateRun(run.id, { cards: [blockingCard, mergeCard] });
    expect(manager.acceptDone(run.id, gen, {})).toMatchObject({ ok: false, code: 'blocking_card_pending' });

    // Clear blocking card -> squawk_done accepts into Pending Finish (non-blocking merge_pr card stays open).
    // Even with an earlier-deadline slot-keeping timer wait open, Pending Finish parks slotless (park-release).
    await manager.registerWait(run.id, { kind: WAIT_KIND.timer, seconds: 60, note: 'unrelated timer' }, WAIT_VIA.squawk_wait, gen);
    store.updateRun(run.id, { cards: [mergeCard] });
    const accepted = manager.acceptDone(run.id, gen, { summary: 'Queued for merge' });
    expect(accepted).toMatchObject({ ok: true, finishes: 'on_merge', completes: 'task', watch_id: armed.watchId, pr_key: 'acme/repo#12' });
    release();

    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && store.getRun(run.id)?.pendingFinish?.watchId === armed.watchId);
    expect(semaphore.busy()).toBe(0); // slotless park-release
    expect(store.getRun(run.id)?.waits?.some((w) => w.id === armed.id && w.phase === WAIT_PHASE.open)).toBe(true);

    // MERGED arrives -> transitions waiting -> done with ZERO extra LLM turns, clears merge_pr card silently, and archives.
    // An audit-log error during merge event recording must NOT skip onPendingFinishMerged cleanup.
    const origAppend = store.eventLog.appendEvent.bind(store.eventLog);
    vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((id, event) => {
      if (id === run.id && event.type === 'lifecycle' && typeof event.message === 'string' && event.message.includes('merged — run completed')) throw new Error('simulated audit log failure');
      return origAppend(id, event);
    });
    const continueSpy = vi.spyOn(manager, 'continueRun');
    script.settleNext(makeTerminalOutcome(armed, 'merged'));
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done && !manager.isActive(run.id));

    expect(continueSpy).not.toHaveBeenCalled();
    const doneRun = store.getRun(run.id)!;
    expect(doneRun.pendingFinish).toBeUndefined();
    expect(doneRun.waits).toBeUndefined();
    expect(doneRun.archived).toBe(true);
    expect(doneRun.cards?.find((c) => c.id === mergeCard.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(doneRun.cards?.find((c) => c.id === mergeCard.id)?.deliveryPending).toBeUndefined();
  });

  it('restricts Pending Finish to the final workflow step (SC2): non-final step completes immediately', async () => {
    installStandingSupervisor();
    const twoStep = {
      name: 'two-step',
      source: 'built-in' as const,
      steps: [
        { id: 'step-1', name: 'Step 1', prompt: '{{task}}' },
        { id: 'step-2', name: 'Step 2', prompt: 'finish {{task}}' },
      ],
    };
    const gate = join(root, `release-2step-${randomUUID()}`);
    const wire = controlledWire({ firstResultGate: gate });
    const run = manager.startRun(twoStep, { task: 'two-step task', worktree: false, runner: 'claude' });
    await until(wire.initialReceived);
    const gen = toolGenerationOf(run.id);
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['merge_blocked'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
    markMergeInFlight(run.id, entry);

    const answer = manager.acceptDone(run.id, gen, { summary: 'step 1 complete' });
    expect(answer).toMatchObject({ ok: true, finishes: 'at_turn_end', completes: 'step' });
    writeFileSync(gate, 'release');
    await until(() => store.getRun(run.id)?.steps[0]?.status === STEP_STATUS.done);
    // bound: step-1 is already durably settled to done above; reading the same committed record.
    expect(store.getRun(run.id)?.pendingFinish).toBeUndefined();
  });

  it.each([
    ['closed', (w: PrWaitEntry) => makeTerminalOutcome(w, 'closed')],
    ['merge_blocked (draft)', (w: PrWaitEntry) => makeNonTerminalOutcome(w, 'merge_blocked', { isDraft: true })],
    ['check_failed', (w: PrWaitEntry) => makeNonTerminalOutcome(w, 'check_failed')],
    ['feedback', (w: PrWaitEntry) => makeNonTerminalOutcome(w, 'feedback')],
    ['conflict', (w: PrWaitEntry) => makeNonTerminalOutcome(w, 'conflict')],
    ['head_changed (base change)', (w: PrWaitEntry) => makeNonTerminalOutcome(w, 'head_changed', { baseRefName: 'release' })],
    ['error', (w: PrWaitEntry) => makeTerminalOutcome(w, 'error')],
    ['deadline', (w: PrWaitEntry) => makeTerminalOutcome(w, 'deadline')],
    ['wake_cap', (w: PrWaitEntry) => makeTerminalOutcome(w, 'wake_cap')],
  ] as const)('non-merge event %s clears pendingFinish and wakes the agent', async (_label, buildOutcome) => {
    const script = installStandingSupervisor();
    const { runId, watch } = await enterPendingFinish(script);
    script.settleNext(buildOutcome(watch));
    await until(() => store.getRun(runId)?.pendingFinish === undefined
      && store.getRun(runId)?.lastWaits?.some((w) => w.id === watch.id && w.phase === WAIT_PHASE.delivered) === true);
    expect(store.getRun(runId)?.status).not.toBe(RUN_STATUS.done);
  });

  it('human message into a live Pending Finish session clears pendingFinish and wakes the agent', async () => {
    const script = installStandingSupervisor();
    const live = await enterPendingFinish(script);
    expect(manager.sendMessage(live.runId, [{ type: 'text', text: 'Wait, add one more test' }])).toBe(true);
    await until(() => store.getRun(live.runId)?.pendingFinish === undefined);
  });

  it('human Continue on an idle-closed Pending Finish session clears pendingFinish and wakes the agent', async () => {
    const script = installStandingSupervisor();
    const clock = idleClock();
    const closed = await enterPendingFinish(script);
    await clock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(closed.runId));
    expect(store.getRun(closed.runId)?.pendingFinish?.watchId).toBe(closed.watch.watchId);
    expect(manager.continueRun(closed.runId, { text: 'Let us revisit' })).toEqual({ ok: true });
    await until(() => store.getRun(closed.runId)?.pendingFinish === undefined);
  });

  it('Table 3: restart recovery preserves pendingFinish and re-arms standing watch so subsequent MERGED finishes via succeed-merged', async () => {
    const script = installStandingSupervisor();
    const clock = idleClock();
    const { runId, watch } = await enterPendingFinish(script, { archiveWhenDone: true, withMergeCard: true });

    // Idle-close then restart cockpit.
    await clock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(runId));
    await restart();

    // Pending Finish survives restart and re-arms watch without waking an LLM turn.
    expect(store.getRun(runId)?.status).toBe(RUN_STATUS.waiting);
    expect(store.getRun(runId)?.pendingFinish?.watchId).toBe(watch.watchId);
    expect(script.watched.at(-1)?.id).toBe(watch.id);

    // MERGED arrives after restart -> transitions waiting -> done with zero extra LLM turns.
    const continueSpy = vi.spyOn(manager, 'continueRun');
    script.settleNext(makeTerminalOutcome(watch, 'merged'));
    await until(() => store.getRun(runId)?.status === RUN_STATUS.done);
    expect(continueSpy).not.toHaveBeenCalled();
    expect(store.getRun(runId)?.pendingFinish).toBeUndefined();
    expect(store.getRun(runId)?.archived).toBe(true);
  });

  it('refuses squawk_done once via github:unwatched-pr for an unwatched created GitHub PR, then accepts on retry', async () => {
    installStandingSupervisor();
    const { run, release } = await heldParent();
    store.updateRun(run.id, {
      pullRequestUrl: pr,
      pullRequests: [{ number: 12, url: pr, source: 'created' }],
    });
    const gen = toolGenerationOf(run.id);
    expect(manager.acceptDone(run.id, gen, { summary: 'opened PR' })).toMatchObject({
      ok: false, code: 'pr_unwatched_open',
    });
    expect(manager.acceptDone(run.id, gen, { summary: 'opened PR' })).toMatchObject({
      ok: true, finishes: 'at_turn_end', completes: 'task',
    });
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done);
  });

  it('upgrades feedback-only watch wakeOn on Pending Finish entry and re-arms real watcher to wake on queue eviction', async () => {
    let evicted = false;
    const makeLifecycle = () => ({
      headSha: identity.headSha, state: 'OPEN' as const, isDraft: false, baseRefName: 'main', reviewDecision: 'APPROVED' as const,
      mergeable: 'MERGEABLE' as const, mergeStateStatus: evicted ? 'BLOCKED' as const : 'CLEAN' as const,
      mergeRequest: evicted
        ? { isInMergeQueue: false, autoMergeEnabled: false, event: { kind: 'queue_removal' as const, createdAt: isoOffset(0), reason: 'CI failed' } }
        : { isInMergeQueue: true, autoMergeEnabled: false },
    });
    const port: PrWaitPort = {
      forge: 'github', label: 'GitHub',
      resolve: async () => identity,
      readPullRequest: async () => ({ headSha: identity.headSha, state: 'OPEN' }),
      readChecks: async () => ({ headSha: identity.headSha, checks: [] }),
      readLifecycle: async () => makeLifecycle(),
      readFeedback: async () => ({
        lifecycle: makeLifecycle(),
        fingerprint: { digest: 'd1', reviewDecision: 'APPROVED', reviewThreadsTotal: 0, unresolvedThreads: 0, outdatedThreads: 0, reviewThreads: [], reviews: [], commentsTotal: 0, commentIds: [] },
        changed: false,
      }),
    };
    externalResource.supervisor = new CiWatcherSupervisor({ port });
    manager.dispose();
    reopenRuntime();

    const { run, release } = await heldParent();
    const gen = toolGenerationOf(run.id);
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['feedback'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
    await until(() => (store.getRun(run.id)?.waits?.[0] as PrWaitEntry | undefined)?.lastObservationSummary?.isInMergeQueue === true);
    expect(manager.acceptDone(run.id, gen, { summary: 'Queued for merge' })).toMatchObject({ ok: true, finishes: 'on_merge' });
    evicted = true;
    release();

    await until(() => store.getRun(run.id)?.lastWaits?.some((w) => w.id === entry.id && w.kind === WAIT_KIND.pr && w.result?.watchTrigger === 'merge_blocked') === true);
    const settled = store.getRun(run.id)!.lastWaits!.find((w) => w.id === entry.id) as PrWaitEntry;
    expect(settled.wakeOn).toEqual(expect.arrayContaining(['feedback', 'merge_blocked', 'check_failed', 'conflict', 'head_changed']));
    expect(store.getRun(run.id)?.doneAccepted).toBeUndefined();
    expect(store.getRun(run.id)?.pendingFinish).toBeUndefined();
    expect(store.getRun(run.id)?.status).not.toBe(RUN_STATUS.done);

    // Lifecycle-only forge without readFeedback/readChecks only receives supported triggers (D2).
    const lifecycleOnly = new CiWatcherSupervisor({ port: { forge: 'custom', label: 'Custom', resolve: port.resolve, readPullRequest: port.readPullRequest, readLifecycle: port.readLifecycle! } });
    expect(lifecycleOnly.supportedStandingTriggers(pr, PENDING_FINISH_REQUIRED_TRIGGERS)).toEqual(['merge_blocked', 'conflict', 'head_changed']);
  });

  it('preserves Pending Finish when watched checks pass under auto-merge and finishes on MERGED with zero extra turns', async () => {
    const pollClock = observationClock((delay) => delay === STANDING_POLL_FAST_MS);
    let stage: 'pending' | 'passed' | 'merged' = 'pending';
    const makeLifecycle = () => ({
      headSha: identity.headSha, state: stage === 'merged' ? 'MERGED' as const : 'OPEN' as const, isDraft: false, baseRefName: 'main',
      reviewDecision: 'APPROVED' as const, mergeable: 'MERGEABLE' as const, mergeStateStatus: 'CLEAN' as const,
      mergeRequest: { isInMergeQueue: false, autoMergeEnabled: stage !== 'merged' },
      ...(stage === 'merged' ? { mergedAt: isoOffset(0) } : {}),
    });
    const port: PrWaitPort = {
      forge: 'github', label: 'GitHub', resolve: async () => identity,
      readPullRequest: async () => ({ headSha: identity.headSha, state: stage === 'merged' ? 'MERGED' : 'OPEN' }),
      readChecks: async () => ({
        headSha: identity.headSha,
        checks: [{ name: 'ci', state: stage === 'pending' ? 'IN_PROGRESS' : 'SUCCESS', link: 'https://example.test/ci', bucket: stage === 'pending' ? 'pending' : 'pass', required: true }],
      }),
      readLifecycle: async () => makeLifecycle(),
      readFeedback: async () => ({
        lifecycle: makeLifecycle(),
        fingerprint: { digest: 'd1', reviewDecision: 'APPROVED', reviewThreadsTotal: 0, unresolvedThreads: 0, outdatedThreads: 0, reviewThreads: [], reviews: [], commentsTotal: 0, commentIds: [] },
        changed: false,
      }),
    };
    externalResource.supervisor = new CiWatcherSupervisor({ port });
    manager.dispose();
    reopenRuntime();

    const { run, release } = await heldParent();
    const gen = toolGenerationOf(run.id);
    const entry = await manager.registerWait(run.id, { kind: WAIT_KIND.pr, pr, watch: { wake_on: ['checks_settled', 'feedback'] }, timeout_seconds: 1800 }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
    await until(() => (store.getRun(run.id)?.waits?.[0] as PrWaitEntry | undefined)?.lastObservationSummary?.autoMergeEnabled === true);
    expect(manager.acceptDone(run.id, gen, { summary: 'Auto-merge armed' })).toMatchObject({ ok: true, finishes: 'on_merge' });
    const continueSpy = vi.spyOn(manager, 'continueRun');
    stage = 'passed';
    release();

    await until(() => (store.getRun(run.id)?.waits?.[0] as PrWaitEntry | undefined)?.lastObservationSummary?.checks?.passed === 1);
    const passingRun = store.getRun(run.id)!;
    const upgraded = passingRun.waits?.[0] as PrWaitEntry;
    expect(passingRun.status).toBe(RUN_STATUS.waiting);
    expect(passingRun.pendingFinish?.watchId).toBe(entry.watchId);
    expect(upgraded.wakeOn).not.toContain('checks_settled');
    expect(upgraded.wakeOn).toEqual(expect.arrayContaining(['feedback', 'merge_blocked', 'check_failed', 'conflict', 'head_changed']));
    expect(upgraded.until).toBe('merge');
    expect(passingRun.agentInputs ?? []).toEqual([]);

    stage = 'merged';
    await pollClock.advance(STANDING_POLL_FAST_MS);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.done && !manager.isActive(run.id));
    expect(continueSpy).not.toHaveBeenCalled();
    expect(store.getRun(run.id)?.pendingFinish).toBeUndefined();
    expect(store.getRun(run.id)?.agentInputs ?? []).toEqual([]);
  });

  it('preserves accepted slash-command human input when PR merges while nativeInput resolution is pending', async () => {
    const script = installStandingSupervisor();
    const { runId, watch } = await enterPendingFinish(script);
    let resolveNative!: (blocks: ContentBlock[]) => void;
    vi.spyOn(RunSkills.prototype, 'nativeInput').mockImplementation(() => new Promise<ContentBlock[]>((r) => { resolveNative = r; }));

    expect(manager.sendMessage(runId, [{ type: 'text', text: '/demo follow-up' }])).toBe(true);
    expect(store.getRun(runId)?.pendingFinish).toBeUndefined();
    expect(store.getRun(runId)?.queuedMessages?.some((m) => m.text === '/demo follow-up')).toBe(true);

    // Defense-in-depth store guard also refuses succeed-merged while queuedMessages is non-empty.
    store.updateRun(runId, { pendingFinish: { watchId: watch.watchId!, prKey: 'acme/repo#12', acceptedAt: isoOffset(-1_000), stepId: 'task' } });
    expect(store.commitOutcome(runId, { kind: 'pending-finish-merged', exit: 'succeed-merged', watchId: watch.watchId!, prKey: 'acme/repo#12', waitId: watch.id, at: isoOffset(0) }).committed).toBe(false);
    store.updateRun(runId, { pendingFinish: undefined });

    // MERGED arrives while nativeInput is still pending -> must NOT mark done or drop the message.
    script.settleNext(makeTerminalOutcome(watch, 'merged'));
    await until(() => {
      const r = store.getRun(runId);
      return [...(r?.waits ?? []), ...(r?.lastWaits ?? [])].some((w) => w.id === watch.id && w.kind === WAIT_KIND.pr && w.result?.outcome === 'merged');
    });
    expect(store.getRun(runId)?.status).not.toBe(RUN_STATUS.done);
    expect(store.getRun(runId)?.queuedMessages?.some((m) => m.text === '/demo follow-up')).toBe(true);

    resolveNative([{ type: 'text', text: '/demo follow-up' }]);
    await until(() => !(store.getRun(runId)?.queuedMessages?.length));
    expect(store.getRun(runId)?.status).not.toBe(RUN_STATUS.done);
  });

  it('keeps doneAccepted durable when the atomic pending-finish-parked checkpoint fails', async () => {
    installStandingSupervisor();
    const { run, release } = await heldParent();
    const gen = toolGenerationOf(run.id);
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['merge_blocked'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
    // Stale seenCursor feedback baseline is cleared when newly adding 'feedback' (B1).
    store.updateRun(run.id, {});
    const withStaleCursor: PrWaitEntry = { ...entry, seenCursor: { digest: 'stale', reviewDecision: 'APPROVED', reviews: [], threads: [], commentIds: ['c1'], baseRefName: 'main' } };
    store.commitWait(run.id, withStaleCursor);
    markMergeInFlight(run.id, withStaleCursor);
    expect(manager.acceptDone(run.id, gen, { summary: 'Queued for merge' })).toMatchObject({ ok: true, finishes: 'on_merge' });
    expect(store.getRun(run.id)?.doneAccepted?.summary).toBe('Queued for merge');

    let failedPark = false;
    let stagedCursor: PrWaitEntry['seenCursor'];
    const origIndex = store.persistence.commitIndex.bind(store.persistence);
    const spy = vi.spyOn(store.persistence, 'commitIndex').mockImplementation((rows, ...rest) => {
      const staged = rows.get(run.id);
      if (staged?.pendingFinish) {
        stagedCursor = (staged.waits?.[0] as PrWaitEntry | undefined)?.seenCursor;
        failedPark = true;
        throw new Error('simulated park-release checkpoint failure');
      }
      return origIndex(rows, ...rest);
    });
    release();
    await until(() => failedPark);
    spy.mockRestore();

    expect(stagedCursor?.digest).toBeUndefined();
    expect(stagedCursor?.commentIds).toEqual([]);
    expect(stagedCursor?.baseRefName).toBe('main');
    const persisted = readPersistedRuns(join(root, '.ai/squawk')).find((r) => r.id === run.id);
    expect(persisted?.doneAccepted?.summary).toBe('Queued for merge');
    expect(persisted?.pendingFinish).toBeUndefined();
    // Bounded retry recovers once the transient checkpoint failure clears, without throwing into the runner callback.
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && store.getRun(run.id)?.pendingFinish?.watchId === entry.watchId);
    expect(semaphore.busy()).toBe(0);
  });
});
