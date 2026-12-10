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
import type { StandingWatchOutcome } from '../ci-wait/standing-watcher.ts';
import { IDLE_TIMEOUT_MS } from './run.ts';
import {
  controlledWire, manager, restart, root, semaphore, store, until,
  useWorkerWaitFixture, toolGenerationOf, reopenRuntime,
} from './worker-wait-claude.testkit.ts';
import { heldParent } from './worker-waits-shared.testkit.ts';

sealTestRunners();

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
    result: {
      outcome,
      headSha: wait.headSha,
      observedAt,
      checks: [],
      totalChecks: 0,
      truncated: false,
      ...(outcome === 'error' ? { error: 'fatal forge error' } : {}),
    },
    nextState: { headSha: wait.headSha, lastObservedAt: observedAt, terminal: true },
  };
}

function makeCard(runId: string, overrides: Partial<SupervisorCard> & { kind: string; title: string }): SupervisorCard {
  const now = isoOffset();
  return supervisorCardSchema.parse({
    id: randomUUID(),
    authority: 'operator',
    blocking: false,
    notify: 'while-open',
    // oxlint-disable-next-line cez/test-enum-literal -- SupervisorCard phase, not WaitPhase
    phase: 'open',
    payload: {},
    createdByRunId: runId,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

const OUTCOME_BY_TRIGGER = {
  merge_blocked: 'blocked',
  check_failed: 'failed',
  feedback: 'feedback',
  conflict: 'conflicting',
  head_changed: 'head_changed',
} as const;

function makeNonTerminalOutcome(
  wait: PrWaitEntry,
  trigger: keyof typeof OUTCOME_BY_TRIGGER,
  opts: { isDraft?: boolean; baseRefName?: string } = {},
): StandingWatchOutcome {
  const observedAt = isoOffset();
  const summary = {
    state: 'OPEN' as const,
    isDraft: opts.isDraft ?? false,
    headSha: trigger === 'head_changed' ? 'b'.repeat(40) : wait.headSha,
    baseRefName: opts.baseRefName ?? 'main',
    reviewDecision: 'REVIEW_REQUIRED' as const,
    unresolvedThreads: 0,
    outdatedThreads: 0,
    answeredThreads: 0,
    isInMergeQueue: false,
    autoMergeEnabled: false,
    observedAt,
  };
  return {
    result: {
      outcome: OUTCOME_BY_TRIGGER[trigger],
      watchTrigger: trigger,
      headSha: summary.headSha,
      observedAt,
      checks: [],
      totalChecks: 0,
      truncated: false,
    },
    nextState: {
      headSha: summary.headSha,
      lastObservedAt: observedAt,
      lastObservationSummary: summary,
      terminal: false,
    },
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
    store.updateRun(run.id, { cards: [mergeCard] });
    const accepted = manager.acceptDone(run.id, gen, { summary: 'Queued for merge' });
    expect(accepted).toMatchObject({ ok: true, finishes: 'on_merge', completes: 'task', watch_id: armed.watchId, pr_key: 'acme/repo#12' });
    release();

    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && store.getRun(run.id)?.pendingFinish?.watchId === armed.watchId);
    expect(semaphore.busy()).toBe(0); // slotless park-release
    expect(store.getRun(run.id)?.waits?.some((w) => w.id === armed.id && w.phase === WAIT_PHASE.open)).toBe(true);

    // MERGED arrives -> transitions waiting -> done with ZERO extra LLM turns, clears merge_pr card silently, and archives.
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
});
