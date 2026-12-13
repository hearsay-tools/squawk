import '../features/pull-requests/merge-pr-card.testkit.ts';
import { prCardSweep } from '../features/pull-requests/card-sweep.ts';
import '../features/pull-requests/boot.testkit.ts';
// real-clock: exercises SQLite store commits, retention, archive, and synchronous completion obligations without calendar-dependent assertions.
import '../built-in-launch-parts.testkit.ts';
import '../built-in-run-slots.testkit.ts';
import '../core-registries.testkit.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { buildActivityProject } from '../features/activity/read-model.ts';
import { mergedPullRequestObservations } from '../features/github/merge-observations.ts';
import { githubUnwatchedPrObligation } from '../features/github/unwatched-pr-obligation.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RUN_DATABASE_SCHEMA_VERSION } from '../runs/run-database-version.ts';
import { RunWriteRefusedError } from '../runs/run-claims-topic.ts';
import { isReclaimable, selectReclaimableWorktrees } from '../runs/retention.ts';
import { readPersistedRuns, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { applyAutoClearToRun, CardAutoClearCoordinator } from '../server/card-auto-clear.ts';
import { cardAutoClearNoticeId, cardOutcomeNoticeId } from './run/card-helpers.ts';
import { retryDeliveryCheckpoint } from './outcome-batches.ts';
import { AUTO_MERGE_PR_GUIDANCE } from '../features/pull-requests/guidance.ts';
import { launchParts } from './run/launch-context.ts';
import { prWatchActiveCompletionObligation } from '../features/pull-requests/pr-watch-obligation.ts';

const PR_URL = 'https://github.com/acme/repo/pull/42';
const PR_KEY = 'acme/repo#42';
const OTHER_PR_URL = 'https://github.com/acme/repo/pull/99';
const OTHER_PR_KEY = 'acme/repo#99';
const HEAD_SHA = 'a'.repeat(40);
const NOW = '2026-12-10T12:00:00.000Z';

const cleanups: Array<() => void> = [];
afterEach(() => {
  mergedPullRequestObservations.clear();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'cez-pf-sc4-'));
  const store = RunStore.open(dir, { keepLive: true });
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}

function makeStandingWatch(overrides: Partial<PrWaitEntry> = {}): PrWaitEntry {
  const watchId = overrides.watchId ?? randomUUID();
  return {
    id: overrides.id ?? randomUUID(),
    kind: WAIT_KIND.pr,
    phase: WAIT_PHASE.open,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: NOW,
    deadline: '2026-12-10T12:30:00.000Z',
    generation: 'gen-1',
    timeoutSeconds: 1800,
    turnId: 'turn-1',
    prUrl: PR_URL,
    repository: 'acme/repo',
    prNumber: 42,
    headSha: HEAD_SHA,
    until: 'merge',
    checks: 'required',
    wakeOnConflict: true,
    watchId,
    wakeOn: ['merge_blocked', 'feedback'],
    watchWakeCount: 0,
    watchExpiresAt: '2026-12-17T12:00:00.000Z',
    ...overrides,
  };
}

function makeCard(overrides: Partial<SupervisorCard> & { kind: string; title: string }): SupervisorCard {
  return supervisorCardSchema.parse({
    id: randomUUID(),
    authority: 'operator',
    blocking: false,
    notify: 'while-open',
    // oxlint-disable-next-line cez/test-enum-literal -- SupervisorCard phase, not WaitPhase
    phase: 'open',
    payload: {},
    createdByRunId: 'run-test',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  });
}

function activityRunOf(store: RunStore, runId: string) {
  const { project } = buildActivityProject(
    { projectId: 'proj-1', name: 'Project', loaded: { store, isActive: () => false } },
    { now: () => Date.parse(NOW) },
    { now: Date.parse(NOW) },
  );
  return project.tasks.find((task) => task.runId === runId);
}

function seedPendingFinishRun(store: RunStore, dir: string, opts: {
  archiveWhenDone?: boolean;
  cards?: SupervisorCard[];
  withWorktree?: boolean;
  summary?: string;
} = {}) {
  const worktreePath = opts.withWorktree ? join(dir, `wt-${randomUUID().slice(0, 8)}`) : undefined;
  if (worktreePath) mkdirSync(worktreePath, { recursive: true });
  const created = store.createRun({
    title: 'PR task',
    task: 'ship PR',
    workflow: 'quick-task',
    archiveWhenDone: opts.archiveWhenDone,
    steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
  });
  const watch = makeStandingWatch({
    lastObservationSummary: {
      state: 'OPEN', isDraft: false, headSha: HEAD_SHA, baseRefName: 'main',
      reviewDecision: 'APPROVED', unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
      isInMergeQueue: true, autoMergeEnabled: false, observedAt: NOW,
    },
  });
  store.commitWait(created.id, watch);
  setRunStatus(store, created.id, RUN_STATUS.waiting, {
    currentStepId: 'task',
    ...(worktreePath ? { worktreePath } : {}),
    pullRequests: [{ number: 42, url: PR_URL, source: 'created' }],
    ...(opts.cards ? { cards: opts.cards } : {}),
    pendingFinish: {
      watchId: watch.watchId!,
      prKey: PR_KEY,
      ...(opts.summary ? { summary: opts.summary } : {}),
      acceptedAt: NOW,
      stepId: 'task',
    },
  });
  store.updateStep(created.id, 'task', { status: STEP_STATUS.waiting });
  store.persistence.flush();
  return { runId: created.id, watch, worktreePath };
}

describe('SC2: schema version stability, zero extra keys on untouched runs, and projections', () => {
  it('keeps RUN_DATABASE_SCHEMA_VERSION at 17 and serializes zero extra keys on untouched runs', () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(17);
    const { dir, store } = makeStore();
    const run = store.createRun({
      title: 'Untouched',
      task: 'plain work',
      workflow: 'quick-task',
      steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }],
    });
    store.persistence.flush();
    const persisted = readPersistedRuns(dir).find((row) => row.id === run.id)!;
    expect(Object.hasOwn(persisted, 'pendingFinish')).toBe(false);
    const summary = toRunSummary(store.getRun(run.id)!);
    expect(Object.hasOwn(summary, 'pendingFinish')).toBe(false);
    const activity = activityRunOf(store, run.id)!;
    expect(activity).toBeDefined();
    expect(Object.hasOwn(activity, 'pendingFinish')).toBe(false);
  });

  it('projects pendingFinish: true on RunSummary & ActivityRun and selects waiting-for-feedback vs waiting-for-merge', () => {
    const { dir, store } = makeStore();
    const { runId } = seedPendingFinishRun(store, dir, { summary: 'Queued in merge queue' });
    const run = store.getRun(runId)!;
    expect(toRunSummary(run).pendingFinish).toBe(true);
    const activity = activityRunOf(store, runId)!;
    expect(activity.pendingFinish).toBe(true);
    expect(activity.rung).toBe('waiting-for-merge');

    // Feedback-only standing watch without pendingFinish maps to waiting-for-feedback.
    const fbRun = store.createRun({ title: 'FB', task: 'fb', workflow: 'quick-task', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
    store.commitWait(fbRun.id, makeStandingWatch({ wakeOn: ['feedback'] }));
    setRunStatus(store, fbRun.id, RUN_STATUS.waiting);
    const fbActivity = activityRunOf(store, fbRun.id)!;
    expect(fbActivity.rung).toBe('waiting-for-feedback');
    expect(deriveAttention({ status: RUN_STATUS.waiting, waitingOn: toRunSummary(store.getRun(fbRun.id)!).waitingOn }).rung).toBe('waiting-for-feedback');
  });
});

describe('Synchronous squawk_done obligations (pr_watch_active & pr_unwatched_open)', () => {
  it('pr_watch_active refuses before first poll, without merge in flight, or with >1 watches; bypasses human Finish and non-final steps', () => {
    const { store } = makeStore();
    const created = store.createRun({ title: 'W', task: 'w', workflow: 'quick-task', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
    const ctx = (run: RunRecord, opts: { humanFinish?: boolean; stepScoped?: boolean } = {}) => ({
      runId: run.id, run, store,
      humanFinish: opts.humanFinish ?? false,
      stepScoped: opts.stepScoped ?? false,
      incomingRefused: false, sentRefused: false,
    });

    // Before first poll (lastObservationSummary absent) -> refuse pr_watch_active.
    const prePoll = makeStandingWatch({ lastObservationSummary: undefined });
    store.commitWait(created.id, prePoll);
    expect(prWatchActiveCompletionObligation.bypassOnHumanFinish).toBe(true);
    expect(prWatchActiveCompletionObligation.evaluate(ctx(store.getRun(created.id)!))?.code).toBe('pr_watch_active');
    expect(prWatchActiveCompletionObligation.evaluate(ctx(store.getRun(created.id)!, { stepScoped: true }))).toBeUndefined();

    // Observed OPEN without merge queue or auto-merge -> refuse.
    const notQueued = {
      ...prePoll,
      lastObservationSummary: {
        state: 'OPEN' as const, isDraft: false, headSha: HEAD_SHA, baseRefName: 'main',
        reviewDecision: 'APPROVED' as const, unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
        isInMergeQueue: false, autoMergeEnabled: false, observedAt: NOW,
      },
    };
    store.commitWait(created.id, notQueued);
    expect(prWatchActiveCompletionObligation.evaluate(ctx(store.getRun(created.id)!))?.code).toBe('pr_watch_active');

    // Observed OPEN with autoMergeEnabled -> passes into Pending Finish.
    store.commitWait(created.id, { ...notQueued, lastObservationSummary: { ...notQueued.lastObservationSummary, autoMergeEnabled: true } });
    expect(prWatchActiveCompletionObligation.evaluate(ctx(store.getRun(created.id)!))).toBeUndefined();

    // Two unmerged open standing watches -> refuse even when one is merge-in-flight.
    store.commitWait(created.id, makeStandingWatch({ prUrl: OTHER_PR_URL, prNumber: 99 }));
    const multiRefusal = prWatchActiveCompletionObligation.evaluate(ctx(store.getRun(created.id)!));
    expect(multiRefusal?.code).toBe('pr_watch_active');
    expect(multiRefusal?.message).toContain('more than one');
    expect(multiRefusal?.message).toContain('squawk_cancel_wait');
  });

  it('pr_unwatched_open refuses once synchronously (zero network calls), passes when cached merged, and refuses again after restart cache clear', () => {
    const { store } = makeStore();
    const created = store.createRun({ title: 'PR', task: 'pr', workflow: 'quick-task', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
    store.updateRun(created.id, { pullRequests: [{ number: 42, url: PR_URL, source: 'created' }] });
    const run = () => store.getRun(created.id)!;
    const base = { runId: created.id, store, humanFinish: false, incomingRefused: false, sentRefused: false };

    // First call refuses with oncePerCycle: true.
    expect(githubUnwatchedPrObligation.bypassOnHumanFinish).toBe(true);
    const first = githubUnwatchedPrObligation.evaluate({ ...base, run: run() });
    expect(first).toMatchObject({ code: 'pr_unwatched_open', oncePerCycle: true });

    // Second call in same cycle passes.
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run(), refusedOnceCodes: new Set(['pr_unwatched_open']) })).toBeUndefined();

    // Non-final workflow step skips.
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run(), stepScoped: true })).toBeUndefined();

    // Cached merge observation satisfies synchronously; clearing cache (restart) causes one refusal again.
    mergedPullRequestObservations.observe({ owner: 'acme', repo: 'repo', number: 42 }, {
      number: 42, url: PR_URL, state: 'MERGED', mergedAt: '2026-12-10T11:00:00.000Z',
    }, Date.parse(NOW));
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run() })).toBeUndefined();
    mergedPullRequestObservations.clear();
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run() })?.code).toBe('pr_unwatched_open');

    // An open PR wait on a different PR (99) does NOT suppress pr_unwatched_open for created PR 42.
    store.commitWait(created.id, makeStandingWatch({ prUrl: OTHER_PR_URL, prNumber: 99 }));
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run() })?.code).toBe('pr_unwatched_open');
    // Watching created PR 42 itself satisfies the obligation.
    store.commitWait(created.id, makeStandingWatch({ prUrl: PR_URL, prNumber: 42 }));
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run() })).toBeUndefined();

    // Declared-only PR does not trigger refusal.
    store.updateRun(created.id, { pullRequests: [{ number: 42, url: PR_URL, source: 'declared' }] });
    expect(githubUnwatchedPrObligation.evaluate({ ...base, run: run() })).toBeUndefined();
  });

  it('retryDeliveryCheckpoint preserves deps on full-batch retries and drops deps on accounting-only retries', () => {
    const { dir, store } = makeStore();
    const { runId } = seedPendingFinishRun(store, dir);
    const full = retryDeliveryCheckpoint(store, runId, [{ kind: 'counted', waitDeliveryFailures: undefined }], { patch: { pendingFinish: undefined } });
    expect(full.committed).toBe(true);
    expect(store.getRun(runId)?.pendingFinish).toBeUndefined();

    const { runId: deferredId } = seedPendingFinishRun(store, dir);
    retryDeliveryCheckpoint(store, deferredId, [{ kind: 'message-delivered', messageId: 'm1' }, { kind: 'counted', waitDeliveryFailures: undefined }], { patch: { pendingFinish: undefined } });
    expect(store.getRun(deferredId)?.pendingFinish).toBeDefined();
  });
});

describe('SC4: atomic succeed-merged, cards composition, racing Stop, card-auto-clear skip, and all 4 archive/retention paths', () => {
  it('atomically clears PR cards silently, consumes moot PR-card notices, retires pendingFinish, and triggers archiveWhenDone', () => {
    const { dir, store } = makeStore();
    const mergeCard = makeCard({ kind: 'merge_pr', title: 'Merge #42', pr: { owner: 'acme', repo: 'repo', number: 42 } });
    const linkedManual = makeCard({ kind: 'manual', title: 'Check #42', pr: { owner: 'acme', repo: 'repo', number: 42 } });
    const { runId, watch } = seedPendingFinishRun(store, dir, {
      archiveWhenDone: true,
      cards: [mergeCard, linkedManual],
      summary: 'Merged cleanly',
    });
    // Seed an undelivered moot PR-card lifecycle notice.
    const mootId = cardAutoClearNoticeId(runId, mergeCard.id);
    const outcomeNoticeId = cardOutcomeNoticeId(runId, linkedManual.id);
    store.commitAgentInputs(runId, [
      { id: mootId, source: 'lifecycle', parentRunId: runId, text: 'moot auto-clear', createdAt: NOW },
      { id: outcomeNoticeId, source: 'lifecycle', parentRunId: runId, text: 'moot outcome', createdAt: NOW },
    ]);

    const receipt = store.commitOutcome(runId, {
      kind: 'pending-finish-merged',
      exit: 'succeed-merged',
      watchId: watch.watchId!,
      prKey: PR_KEY,
      waitId: watch.id,
      result: { outcome: 'merged', headSha: HEAD_SHA, observedAt: NOW, checks: [], totalChecks: 0, truncated: false },
      at: NOW,
    });
    expect(receipt.committed).toBe(true);
    expect(receipt.clearedCards?.map((c) => c.id).sort()).toEqual([mergeCard.id, linkedManual.id].sort());

    const after = store.getRun(runId)!;
    expect(after.status).toBe(RUN_STATUS.done);
    expect(after.pendingFinish).toBeUndefined();
    expect(after.waits).toBeUndefined();
    expect(after.archived).toBe(true);
    expect(after.steps[0]?.status).toBe(STEP_STATUS.done);
    for (const card of after.cards ?? []) {
      expect(card.phase).toBe('cleared');
      expect(card.resolvedBy).toBe('auto-clear');
      expect(card.deliveryPending).toBeUndefined();
    }
    expect(after.agentInputs?.find((i) => i.id === mootId)?.consumedAt).toBe(NOW);
    expect(after.agentInputs?.find((i) => i.id === outcomeNoticeId)?.consumedAt).toBe(NOW);
  });

  it('preserves non-PR non-blocking cards on MERGED so hasCardArchiveBlocker keeps the run unarchived', () => {
    const { dir, store } = makeStore();
    const mergeCard = makeCard({ kind: 'merge_pr', title: 'Merge #42', pr: { owner: 'acme', repo: 'repo', number: 42 } });
    const startTaskCard = makeCard({ kind: 'start_task', title: 'Follow-up task' });
    const unlinkedManual = makeCard({ kind: 'manual', title: 'Verify metrics' });
    const { runId, watch } = seedPendingFinishRun(store, dir, {
      archiveWhenDone: true,
      cards: [mergeCard, startTaskCard, unlinkedManual],
    });

    const receipt = store.commitOutcome(runId, {
      kind: 'pending-finish-merged',
      exit: 'succeed-merged',
      watchId: watch.watchId!,
      prKey: PR_KEY,
      waitId: watch.id,
      at: NOW,
    });
    expect(receipt.committed).toBe(true);
    const after = store.getRun(runId)!;
    expect(after.status).toBe(RUN_STATUS.done);
    expect(after.archived).toBeFalsy();
    expect(after.cards?.find((c) => c.id === mergeCard.id)?.phase).toBe('cleared');
    expect(after.cards?.find((c) => c.id === startTaskCard.id)?.phase).toBe('open');
    expect(after.cards?.find((c) => c.id === unlinkedManual.id)?.phase).toBe('open');
  });

  it('racing Stop (cancelled) and foreign process claim always win over succeed-merged', () => {
    const { dir, store } = makeStore();
    const { runId, watch } = seedPendingFinishRun(store, dir);

    // Racing Stop wins: status becomes cancelled, pendingFinish cleared, succeed-merged writes nothing.
    store.move(runId, 'cancel');
    expect(store.getRun(runId)?.status).toBe(RUN_STATUS.cancelled);
    expect(store.getRun(runId)?.pendingFinish).toBeUndefined();
    const late = store.commitOutcome(runId, {
      kind: 'pending-finish-merged',
      exit: 'succeed-merged',
      watchId: watch.watchId!,
      prKey: PR_KEY,
      waitId: watch.id,
      at: NOW,
    });
    expect(late.committed).toBe(false);
    expect(store.getRun(runId)?.status).toBe(RUN_STATUS.cancelled);

    // Foreign process claim refusal: second store cannot write succeed-merged while first store owns family.
    const { runId: foreignId, watch: foreignWatch } = seedPendingFinishRun(store, dir);
    const rival = RunStore.open(dir, { keepLive: true });
    cleanups.push(() => rival.close());
    expect(() => rival.commitOutcome(foreignId, {
      kind: 'pending-finish-merged',
      exit: 'succeed-merged',
      watchId: foreignWatch.watchId!,
      prKey: PR_KEY,
      waitId: foreignWatch.id,
      at: NOW,
    })).toThrow(RunWriteRefusedError);
    expect(store.getRun(foreignId)?.status).toBe(RUN_STATUS.waiting);
    expect(store.getRun(foreignId)?.pendingFinish?.watchId).toBe(foreignWatch.watchId);
  });

  it('card-auto-clear sweep skips matching Pending Finish PR cards while still clearing cards for other PRs', async () => {
    const { dir, store } = makeStore();
    const ownedCard = makeCard({ kind: 'merge_pr', title: 'Merge #42', pr: { owner: 'acme', repo: 'repo', number: 42 } });
    const otherCard = makeCard({ kind: 'manual', title: 'Other PR #99', pr: { owner: 'acme', repo: 'repo', number: 99 } });
    const { runId } = seedPendingFinishRun(store, dir, { cards: [ownedCard, otherCard] });

    const mergedMap = new Map([
      [PR_KEY, { owner: 'acme', repo: 'repo', number: 42, mergedAt: NOW }],
      [OTHER_PR_KEY, { owner: 'acme', repo: 'repo', number: 99, mergedAt: NOW }],
    ]);
    const clearedCount = applyAutoClearToRun(store, runId, prCardSweep, new Set(mergedMap.keys()));
    expect(clearedCount).toBe(1);
    const afterDirect = store.getRun(runId)!;
    expect(afterDirect.cards?.find((c) => c.id === ownedCard.id)?.phase).toBe('open');
    expect(afterDirect.cards?.find((c) => c.id === otherCard.id)?.phase).toBe('cleared');

    // Coordinator sweep skips candidate PR acme/repo#42 completely (zero lookup calls).
    let lookupCalls = 0;
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: dir }],
      withStore: async (_project, work) => work(store, () => true),
      lookup: async () => { lookupCalls++; return []; },
    });
    await coordinator.tick();
    expect(lookupCalls).toBe(0);
    expect(store.getRun(runId)?.cards?.find((c) => c.id === ownedCard.id)?.phase).toBe('open');
  });

  it('all 4 archive and retention paths preserve an active Pending Finish (waiting) run and worktree', () => {
    const { dir, store } = makeStore();
    const { runId, worktreePath } = seedPendingFinishRun(store, dir, {
      archiveWhenDone: true,
      withWorktree: true,
    });
    const run = store.getRun(runId)!;

    // 1. archiveWhenDone does not fire while waiting in Pending Finish.
    expect(run.status).toBe(RUN_STATUS.waiting);
    expect(run.archived).toBeFalsy();

    // 2. archiveFinished skips waiting Pending Finish runs.
    expect(store.archive.archiveFinished().archived).toBe(0);
    expect(store.getRun(runId)?.archived).toBeFalsy();

    // 3. archiveOnMerge refuses waiting Pending Finish runs even when their PR merged.
    expect(store.archive.archiveOnMergeSnapshot(runId, 'https://github.com/acme/repo', () => false)).toBeUndefined();
    const archiveMergeResult = store.archive.archiveAfterMerge(
      { rootId: runId, fingerprint: 'fp', token: 'stale-token', pullRequests: [{ owner: 'acme', repo: 'repo', number: 42 }] },
      [{ owner: 'acme', repo: 'repo', number: 42, mergedAt: NOW }],
      'https://github.com/acme/repo',
      () => false,
    );
    expect(archiveMergeResult).toBe(false);
    expect(store.getRun(runId)?.archived).toBeFalsy();

    // 4. run-retention never reclaims or prunes a waiting Pending Finish worktree.
    expect(isReclaimable(run)).toBe(false);
    expect(selectReclaimableWorktrees([run], 0)).toEqual([]);
    store.retention.pruneOldRuns();
    expect(store.getRun(runId)?.status).toBe(RUN_STATUS.waiting);
    expect(existsSync(worktreePath!)).toBe(true);
  });

  it('launchParts appends AUTO_MERGE_PR_GUIDANCE only when autoMergePr is true', async () => {
    const { dir, store } = makeStore();
    const plain = store.createRun({ title: 'Plain', task: 'plain', workflow: 'quick-task', steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
    const autoMerge = store.createRun({ title: 'Auto', task: 'auto', workflow: 'quick-task', autoMergePr: true, steps: [{ id: 'task', name: 'Task', kind: STEP_KIND.agent }] });
    const ctx = { store, repoRoot: dir, dataDir: dir, home: testHome() };
    const host = { launchSession: () => undefined, historyDeletionPending: () => false };

    const plainParts = await launchParts(ctx, host, undefined, plain.id, {});
    const autoParts = await launchParts(ctx, host, undefined, autoMerge.id, {});
    expect(plainParts.prompts).not.toContain(AUTO_MERGE_PR_GUIDANCE);
    expect(autoParts.prompts).toContain(AUTO_MERGE_PR_GUIDANCE);
  });
});
