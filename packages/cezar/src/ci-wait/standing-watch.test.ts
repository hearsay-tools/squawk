import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CiPrIdentity, PrWaitEntry, PrWatchTrigger } from '@open-mercato/cezar-contract';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { PrWaitRefusal, type ForgeCheck, type ForgePrFeedbackObservation, type ForgePrLifecycle, type ForgeWorkflowRuns } from '../core/forge-pr-wait.ts';
import { clearRecordedBranchPushes, recordBranchPushed } from '../features/pull-requests/head-adoption.ts';
import { prWaitPortOf, type PrWaitPort } from '../features/pull-requests/pr-wait-port.ts';
import { CiProgressRegistry } from './progress.ts';
import { PR_WAIT_ROW } from '../features/pull-requests/pr-wait-kind.ts';
import {
  buildBaselineCursor,
  decodeWatchCursor,
  diffFeedbackAgainstCursor,
  encodeWatchCursor,
  isCursorBaselineInitialized,
  mergeCursors,
  mergeSeenAck,
} from '../features/pull-requests/standing-cursor.ts';
import {
  BLOCKED_DEBOUNCE_MS,
  buildStandingSuccessor,
  evaluateMergeBlocked,
  failedChecksDiagnostic,
  FEEDBACK_COALESCE_MAX_MS,
  FEEDBACK_COALESCE_QUIET_MS,
  STANDING_POLL_FAST_MS,
  STANDING_POLL_FEEDBACK_MS,
  STANDING_WATCH_LIMIT,
  STANDING_WATCH_MAX_LIFETIME_MS,
  STANDING_WATCH_MAX_WAKES,
  standingChargesWake,
} from '../features/pull-requests/standing-triggers.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { buildBoundedCiWaitResult, CI_RESULT_LIMIT } from '../features/pull-requests/watch-helpers.ts';

// Vitest does not virtualize node:timers/promises; keep AbortSignal semantics on the fake clock.
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value: unknown, options: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    const signal = options.signal;
    if (signal.aborted) { reject(signal.reason); return; }
    const done = () => { signal.removeEventListener('abort', abort); resolve(value); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  }),
}));

const BASE_TIME = Date.parse('2026-12-09T10:00:00.000Z');
const HEAD_1 = 'a'.repeat(40);
const HEAD_2 = 'b'.repeat(40);
const PR_URL = 'https://github.com/org/repo/pull/42';
const IDENTITY: CiPrIdentity = { prUrl: PR_URL, repository: 'org/repo', prNumber: 42, headSha: HEAD_1 };

function makeLifecycle(patch: Partial<ForgePrLifecycle> = {}): ForgePrLifecycle {
  return {
    headSha: HEAD_1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    state: 'OPEN',
    mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false },
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feat/watch',
    isCrossRepository: false,
    reviewDecision: 'NONE',
    ...patch,
  };
}

function makeFeedback(
  lifecycle: ForgePrLifecycle,
  patch: Partial<ForgePrFeedbackObservation['fingerprint']> = {},
  delta?: ForgePrFeedbackObservation['delta'],
): ForgePrFeedbackObservation {
  const reviewThreads = patch.reviewThreads ?? [];
  const reviews = patch.reviews ?? [];
  const commentIds = patch.commentIds ?? [];
  const fingerprint = {
    digest: patch.digest ?? JSON.stringify({ d: lifecycle.reviewDecision, r: reviews, t: reviewThreads, c: commentIds }),
    reviewDecision: lifecycle.reviewDecision,
    reviewThreadsTotal: reviewThreads.length,
    unresolvedThreads: reviewThreads.filter(t => !t.isResolved).length,
    outdatedThreads: reviewThreads.filter(t => t.isOutdated).length,
    reviewThreads,
    reviews,
    commentsTotal: commentIds.length,
    commentIds,
    ...patch,
  };
  return { lifecycle, fingerprint, changed: true, ...(delta ? { delta } : {}) };
}

function makeStandingWait(wakeOn: PrWatchTrigger[], over: Partial<PrWaitEntry> = {}): PrWaitEntry {
  const now = Date.now();
  return {
    ...IDENTITY,
    id: crypto.randomUUID(),
    kind: WAIT_KIND.pr,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    generation: 'gen-1',
    turnId: 'turn-1',
    timeoutSeconds: 1800,
    until: wakeOn.includes('checks_settled') ? 'checks' : 'merge',
    wakeOnConflict: wakeOn.includes('conflict') || wakeOn.includes('merge_blocked'),
    checks: 'required',
    registeredAt: new Date(now).toISOString(),
    deadline: new Date(now + 1_800_000).toISOString(),
    phase: WAIT_PHASE.open,
    watchId: crypto.randomUUID(),
    wakeOn,
    watchWakeCount: 0,
    watchExpiresAt: new Date(now + STANDING_WATCH_MAX_LIFETIME_MS).toISOString(),
    ...over,
  };
}

interface FakePortControls {
  port: PrWaitPort;
  lifecycleReads: number;
  feedbackReads: number;
  checksReads: number;
  watchChecksCalls: number;
  setLifecycle: (fn: () => Promise<ForgePrLifecycle> | ForgePrLifecycle) => void;
  setFeedback: (fn: () => Promise<ForgePrFeedbackObservation> | ForgePrFeedbackObservation) => void;
  setChecks: (fn: () => Promise<ForgeCheck[]> | ForgeCheck[]) => void;
  setWorkflowRuns: (fn: () => Promise<ForgeWorkflowRuns> | ForgeWorkflowRuns) => void;
}

function makeFakePort(): FakePortControls {
  let lifecycleFn: () => Promise<ForgePrLifecycle> | ForgePrLifecycle = () => makeLifecycle();
  let feedbackFn: () => Promise<ForgePrFeedbackObservation> | ForgePrFeedbackObservation = () => makeFeedback(makeLifecycle());
  let checksFn: () => Promise<ForgeCheck[]> | ForgeCheck[] = () => [];
  let runsFn: () => Promise<ForgeWorkflowRuns> | ForgeWorkflowRuns = () => ({ active: false, failures: [] });
  const ctrl: FakePortControls = {
    lifecycleReads: 0,
    feedbackReads: 0,
    checksReads: 0,
    watchChecksCalls: 0,
    setLifecycle: fn => { lifecycleFn = fn; },
    setFeedback: fn => { feedbackFn = fn; },
    setChecks: fn => { checksFn = fn; },
    setWorkflowRuns: fn => { runsFn = fn; },
    port: {
      forge: 'github',
      label: 'GitHub',
      resolve: async () => IDENTITY,
      readPullRequest: async () => makeLifecycle(),
      readLifecycle: async () => { ctrl.lifecycleReads++; return await lifecycleFn(); },
      readFeedback: async (_pr, _signal, options) => {
        ctrl.feedbackReads++;
        const obs = await feedbackFn();
        if (options?.previous?.digest === obs.fingerprint.digest) {
          const { delta: _omitted, ...noDelta } = obs;
          return { ...noDelta, changed: false };
        }
        return obs;
      },
      readChecks: async pr => {
        ctrl.checksReads++;
        const checks = await checksFn();
        return { headSha: pr.headSha, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', checks };
      },
      watchChecks: async () => { ctrl.watchChecksCalls++; },
      workflowRuns: async () => await runsFn(),
      requiredContexts: async () => [],
    },
  };
  return ctrl;
}

const supervisors: CiWatcherSupervisor[] = [];
const controllers: AbortController[] = [];
function track<T extends CiWatcherSupervisor>(s: T): T { supervisors.push(s); return s; }
function signal(): AbortSignal { const c = new AbortController(); controllers.push(c); return c.signal; }
/** Advances fake time by `ms` and returns the outcome, or undefined when the watch is still silent. */
async function settleWithin<T>(promise: Promise<T>, ms = 10 * 60_000): Promise<T | undefined> {
  let value: T | undefined;
  void promise.then(v => { value = v; }, () => undefined);
  await vi.advanceTimersByTimeAsync(ms);
  return value;
}

afterEach(() => {
  for (const s of supervisors.splice(0)) s.close();
  for (const c of controllers.splice(0)) c.abort();
  clearRecordedBranchPushes();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Standing PR Watch cursor, seen ack, and answered-thread check (D7)', () => {
  it('round-trips compact raw and compressed cursor tokens and rejects invalid tokens', () => {
    const small = { reviews: [{ id: 'R1', state: 'COMMENTED' }], threads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }], commentIds: ['IC1'] };
    const smallToken = encodeWatchCursor(small);
    expect(smallToken.startsWith('v1:')).toBe(true);
    expect(decodeWatchCursor(smallToken)).toEqual({ reviewDecision: 'NONE', ...small });
    expect(isCursorBaselineInitialized(decodeWatchCursor(encodeWatchCursor({ reviews: [], threads: [], commentIds: [] })))).toBe(true);
    expect(isCursorBaselineInitialized(mergeSeenAck(undefined, 'IC_self'))).toBe(false);
    // B2: monotonic mergeCursors never regresses newer base reviewDecision, review state, or equal-count thread state.
    const newerBase = {
      digest: 'd2', reviewDecision: 'APPROVED' as const,
      reviews: [{ id: 'R1', state: 'APPROVED' }],
      threads: [{ id: 'T1', isResolved: true, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }],
      commentIds: ['IC1'],
    };
    const merged = mergeCursors(newerBase, { ...small, reviewDecision: 'CHANGES_REQUESTED' });
    expect(merged.reviewDecision).toBe('APPROVED');
    expect(merged.reviews[0]?.state).toBe('APPROVED');
    expect(merged.threads[0]?.isResolved).toBe(true);

    const large = {
      reviews: [],
      threads: Array.from({ length: 40 }, (_, i) => ({ id: `PRRT_${i}`, isResolved: false, isOutdated: false, commentCount: 2, latestCommentId: `PRRC_${i}` })),
      commentIds: [],
    };
    const compressed = encodeWatchCursor(large);
    expect(compressed.startsWith('v1z:')).toBe(true);
    expect(decodeWatchCursor(compressed).threads).toHaveLength(40);
    expect(() => decodeWatchCursor('v1:!!!not-json!!!')).toThrow(PrWaitRefusal);
    expect(() => mergeSeenAck(undefined, '   ')).toThrow(PrWaitRefusal);

    // Cluster 2: >500 unchanged historical threads (zero wakes), monotonic mergeCursors on comment deletion,
    // inflated & encoded token bounds (compressible >128 KiB and 256-char IDs), and lossless delivery of thread 101.
    const histThreads = Array.from({ length: 501 }, (_, i) => ({ id: `TH_${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `CM_${i}` }));
    const histFp = makeFeedback(makeLifecycle(), { reviewThreads: histThreads });
    const histBase = buildBaselineCursor(undefined, histFp.fingerprint);
    expect(diffFeedbackAgainstCursor(histBase, histFp.fingerprint).hasUnseen).toBe(false);

    const d2Base = { reviews: [], threads: [{ id: 'T_del', isResolved: false, isOutdated: false, commentCount: 2, latestCommentId: 'C2' }], commentIds: [], reviewDecision: 'NONE' as const };
    const d1Late = { reviews: [], threads: [{ id: 'T_del', isResolved: false, isOutdated: false, commentCount: 3, latestCommentId: 'C3' }], commentIds: [], reviewDecision: 'NONE' as const };
    const afterLate = mergeCursors(d2Base, d1Late);
    expect(afterLate.threads[0]?.commentCount).toBe(2);
    expect(diffFeedbackAgainstCursor(afterLate, makeFeedback(makeLifecycle(), { reviewThreads: d2Base.threads }).fingerprint).hasUnseen).toBe(false);

    const hugeCompressible = {
      reviews: [],
      threads: Array.from({ length: 1100 }, (_, i) => ({ id: `${'A'.repeat(180)}_${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `${'B'.repeat(180)}_${i}` })),
      commentIds: [],
    };
    const tok1 = encodeWatchCursor(hugeCompressible);
    expect(tok1.length).toBeLessThanOrEqual(12_288);
    expect(decodeWatchCursor(tok1).threads.length).toBeGreaterThan(0);
    const longUnique = {
      reviews: [],
      threads: Array.from({ length: 160 }, (_, i) => {
        const s = `${i.toString(36).padStart(4, '0')}${'abcdef0123456789'.repeat(15)}`.slice(0, 240);
        return { id: `T${s}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `C${s}` };
      }),
      commentIds: [],
    };
    const tok2 = encodeWatchCursor(longUnique);
    expect(tok2.length).toBeLessThanOrEqual(12_288);
    expect(() => decodeWatchCursor(tok2)).not.toThrow();

    const batch101 = Array.from({ length: 101 }, (_, i) => ({ id: `B_${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `BC_${i}` }));
    const fp101 = makeFeedback(makeLifecycle(), { reviewThreads: batch101 });
    const d100 = diffFeedbackAgainstCursor({ reviews: [], threads: [], commentIds: [], reviewDecision: 'NONE' }, fp101.fingerprint);
    expect(d100.newFeedback.reviewThreads).toHaveLength(100);
    expect(d100.advancedCursor.digest).toBeUndefined();
    const dRem = diffFeedbackAgainstCursor(d100.advancedCursor, fp101.fingerprint);
    expect(dRem.hasUnseen).toBe(true);
    expect(dRem.newFeedback.reviewThreads.map(t => t.id)).toEqual(['B_100']);
  });

  it('keeps mid-turn C2 pending after seen(C1), ignores comment edits, catches delete+add, and advances silently on answered threads', () => {
    const fp1 = makeFeedback(makeLifecycle(), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }],
    }, { reviews: [], reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1', latestCommentAuthor: 'alice' }], comments: [] });
    const diff1 = diffFeedbackAgainstCursor(undefined, fp1.fingerprint, fp1.delta);
    expect(diff1.hasUnseen).toBe(true);
    expect(diff1.newFeedback.reviewThreads[0]).toMatchObject({ id: 'T1', latestCommentId: 'C1', latestCommentAuthor: 'alice' });
    const cursor1 = encodeWatchCursor(diff1.advancedCursor);

    // Comment edit or pure isOutdated flip (after own push) keeps no unseen feedback -> zero wake.
    const editDiff = diffFeedbackAgainstCursor(diff1.advancedCursor, fp1.fingerprint);
    expect(editDiff.hasUnseen).toBe(false);
    const outdatedFp = makeFeedback(makeLifecycle(), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: true, commentCount: 1, latestCommentId: 'C1' }],
    });
    expect(diffFeedbackAgainstCursor(diff1.advancedCursor, outdatedFp.fingerprint).hasUnseen).toBe(false);

    // External/owner resolution wakes; self-resolution via seen(T1) advances silently; post-resolve reply or reopen still wakes (B1).
    const resolvedFp = makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: true, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }] });
    const externalResolved = diffFeedbackAgainstCursor(diff1.advancedCursor, resolvedFp.fingerprint);
    expect(externalResolved.hasUnseen).toBe(true);
    expect(externalResolved.newFeedback.reviewThreads[0]).toMatchObject({ id: 'T1', isResolved: true });
    const selfResolvedCursor = mergeSeenAck(diff1.advancedCursor, `${cursor1},T1`);
    const selfResolvedDiff = diffFeedbackAgainstCursor(selfResolvedCursor, resolvedFp.fingerprint);
    expect(selfResolvedDiff.hasUnseen).toBe(false);
    const postResolveReply = makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: true, isOutdated: false, commentCount: 2, latestCommentId: 'C_after' }] });
    expect(diffFeedbackAgainstCursor(selfResolvedDiff.advancedCursor, postResolveReply.fingerprint).hasUnseen).toBe(true);
    const reopenedFp = makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }] });
    expect(diffFeedbackAgainstCursor(externalResolved.advancedCursor, reopenedFp.fingerprint).hasUnseen).toBe(true);
    const afterSelfReopen = diffFeedbackAgainstCursor(selfResolvedDiff.advancedCursor, reopenedFp.fingerprint);
    expect(afterSelfReopen.hasUnseen).toBe(true);
    // One-shot resolution ack: external re-resolution after reopen (with no new comment) must wake!
    expect(diffFeedbackAgainstCursor(afterSelfReopen.advancedCursor, resolvedFp.fingerprint).hasUnseen).toBe(true);
    const selfReplyResolve = diffFeedbackAgainstCursor(mergeSeenAck(diff1.advancedCursor, `${cursor1},R_self,T1`), makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: true, isOutdated: false, commentCount: 2, latestCommentId: 'R_self' }] }).fingerprint);
    expect(selfReplyResolve.hasUnseen).toBe(false);
    expect(diffFeedbackAgainstCursor(selfReplyResolve.advancedCursor, makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 2, latestCommentId: 'R_self' }] }).fingerprint).hasUnseen).toBe(true);

    // Delete+add preserves commentCount=1 but changes latestCommentId -> wakes.
    const replaceFp = makeFeedback(makeLifecycle(), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1_new' }],
    });
    expect(diffFeedbackAgainstCursor(diff1.advancedCursor, replaceFp.fingerprint).hasUnseen).toBe(true);

    // Mid-turn C2 arrives while agent acknowledges only cursor1 -> C2 stays unseen!
    const ackedC1 = mergeSeenAck(diff1.advancedCursor, cursor1);
    const fpC2 = makeFeedback(makeLifecycle(), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 2, latestCommentId: 'C2' }],
    });
    const diffC2 = diffFeedbackAgainstCursor(ackedC1, fpC2.fingerprint);
    expect(diffC2.hasUnseen).toBe(true);
    expect(diffC2.newFeedback.reviewThreads[0]?.latestCommentId).toBe('C2');

    // Agent replies with R_self AFTER C2 and acknowledges R_self -> answered-thread check advances silently!
    const ackedReply = mergeSeenAck(ackedC1, `${cursor1},R_self,IC_self`);
    const fpAnswered = makeFeedback(makeLifecycle(), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 3, latestCommentId: 'R_self' }],
      commentIds: ['IC_self'],
    });
    const diffAnswered = diffFeedbackAgainstCursor(ackedReply, fpAnswered.fingerprint);
    expect(diffAnswered.hasUnseen).toBe(false);
    expect(diffAnswered.answeredThreads).toBe(1);
  });
});

describe('Standing PR Watch triggers, coalescing, head adoption, and safety bounds (SC3, D5–D7)', () => {
  it('seeds baseline without waking on pre-existing history and coalesces new feedback bursts across 60–120 s', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let comments = ['C_old'];
    fake.setFeedback(() => makeFeedback(makeLifecycle(), { commentIds: [...comments] }, {
      reviews: [], reviewThreads: [], comments: comments.map(id => ({ id, author: 'reviewer' })),
    }));
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port }));
    let settled = false;
    const promise = supervisor.watchStanding(makeStandingWait(['feedback']), signal());
    void promise.then(() => { settled = true; });

    // Initial poll seeds C_old as baseline without waking; idle poll waits 180 s.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    comments = ['C_old', 'C1'];
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS);
    expect(settled).toBe(false); // held during 60 s quiet window
    // Second comment arrives 30 s later -> resets 60 s quiet timer (due at +90 s, under 120 s cap).
    comments = ['C_old', 'C1', 'C2'];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await promise;
    expect(out.result.outcome).toBe('feedback');
    expect(out.result.watchTrigger).toBe('feedback');
    expect(out.result.watchSnapshot?.newFeedback?.comments).toEqual([{ id: 'C1', author: 'reviewer' }, { id: 'C2', author: 'reviewer' }]);
    expect(out.result.watchSnapshot?.cursor).toMatch(/^v1z?:/);
    expect(FEEDBACK_COALESCE_QUIET_MS).toBe(60_000);
    expect(FEEDBACK_COALESCE_MAX_MS).toBe(120_000);
  });

  it.each(['pending', 'fail'] as const)('reports an optional %s to the stage without changing a required-only watch', async bucket => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setChecks(() => [
      { name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', required: true },
      { name: 'lint', state: bucket === 'pending' ? 'IN_PROGRESS' : 'FAILURE', bucket, link: '' },
    ]);
    const progress = new CiProgressRegistry();
    const wait = makeStandingWait(['checks_settled']);
    const stage = vi.fn();
    progress.onRead(wait.watchId!, stage);
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port, progress }));
    const out = await settleWithin(supervisor.watchStanding(wait, signal()));
    expect(out?.result.outcome).toBe('passed');
    expect(out?.nextState.lastObservationSummary?.checks).toMatchObject({ total: 1, passed: 1 });
    expect(stage).toHaveBeenCalledWith(expect.objectContaining({ checks: bucket === 'pending' ? 'pending' : 'failing' }));
  });

  it('suppresses check_failed while isInMergeQueue is true and fires with startup_failure URL when not queued', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let queued = true;
    fake.setLifecycle(() => makeLifecycle({ mergeRequest: { isInMergeQueue: queued, autoMergeEnabled: false } }));
    fake.setChecks(() => [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/1', required: true }]);
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port }));
    let settled = false;
    const promise = supervisor.watchStanding(makeStandingWait(['check_failed']), signal());
    void promise.then(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false); // suppressed while in merge queue!
    queued = false;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    const failed = await promise;
    expect(failed.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });

    // B2: checks:'all' with check_failed fires on failing optional check; re-running after pending/green clears failedChecksFingerprint.
    const fakeOpt = makeFakePort();
    fakeOpt.setLifecycle(() => makeLifecycle());
    let optState: 'fail' | 'pending' = 'fail';
    fakeOpt.setChecks(() => [
      { name: 'req', state: 'SUCCESS', bucket: 'pass', link: '', required: true },
      { name: 'opt', state: optState === 'fail' ? 'FAILURE' : 'IN_PROGRESS', bucket: optState, link: '', required: false },
    ]);
    const supOpt = track(new CiWatcherSupervisor({ port: fakeOpt.port }));
    const wOpt = makeStandingWait(['check_failed'], { checks: 'all' });
    const optOut = await supOpt.watchStanding(wOpt, signal());
    expect(optOut.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    const wOpt2 = buildStandingSuccessor(wOpt, optOut.result, optOut.nextState, Date.now())!;
    optState = 'pending';
    const optRerun = supOpt.watchStanding(wOpt2, signal());
    await vi.advanceTimersByTimeAsync(1);
    optState = 'fail';
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect((await optRerun).result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });

    // Preserves ForgeRunFailure.url on startup_failure.
    const fake2 = makeFakePort();
    fake2.setLifecycle(() => makeLifecycle());
    fake2.setChecks(() => []);
    fake2.setWorkflowRuns(() => ({ active: false, failures: [{ id: 99, workflow: 'CI', conclusion: 'startup_failure', url: 'https://github.com/org/repo/actions/runs/99' }] }));
    const sup2 = track(new CiWatcherSupervisor({ port: fake2.port }));
    const startup = await sup2.watchStanding(makeStandingWait(['check_failed']), signal());
    expect(startup.result.outcome).toBe('startup_failure');
    expect(startup.result.diagnostic).toContain('https://github.com/org/repo/actions/runs/99');
  });

  it('debounces persistent BLOCKED merge_blocked across 2 consecutive reads >= 30 s apart even with auto-merge armed (D5)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setFeedback(() => makeFeedback(makeLifecycle({
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'REVIEW_REQUIRED',
      mergeRequest: { isInMergeQueue: false, autoMergeEnabled: true },
    }), {
      reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: true, commentCount: 1, latestCommentId: 'C1' }],
    }));
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port }));
    let settled = false;
    const promise = supervisor.watchStanding(makeStandingWait(['merge_blocked']), signal());
    void promise.then(() => { settled = true; });

    // Read 1 at t=0: records blockerFirstSeenAt, does NOT fire yet.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    // Read 2 at t=30s (>= BLOCKED_DEBOUNCE_MS): fires merge_blocked with structured counts!
    await vi.advanceTimersByTimeAsync(BLOCKED_DEBOUNCE_MS);
    const out = await promise;
    expect(out.result).toMatchObject({
      outcome: 'blocked',
      watchTrigger: 'merge_blocked',
      mergeBlock: { reason: 'merge_state_blocked', autoMergeEnabled: true },
      watchSnapshot: { reviewDecision: 'REVIEW_REQUIRED', unresolvedThreads: 1, outdatedThreads: 1, answeredThreads: 0 },
    });
  });

  it('holds merge_blocked while a required check runs under armed auto-merge, then names the failed check (hearsay-tools/squawk#5274)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setFeedback(() => makeFeedback(makeLifecycle({
      mergeStateStatus: 'BLOCKED',
      mergeRequest: { isInMergeQueue: false, autoMergeEnabled: true },
    })));
    let ci: ForgeCheck = { name: 'ci', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://github.com/org/repo/runs/1', required: true };
    fake.setChecks(() => [ci, { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/org/repo/runs/2', required: true }]);
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port }));
    const promise = supervisor.watchStanding(makeStandingWait(['merge_blocked', 'feedback', 'conflict']), signal());

    // Many BLOCKED reads >= 30 s apart: the running check explains them, so the watch stays silent.
    expect(await settleWithin(promise, 5 * BLOCKED_DEBOUNCE_MS)).toBeUndefined();

    ci = { ...ci, state: 'FAILURE', bucket: 'fail' };
    const out = await settleWithin(promise, STANDING_POLL_FAST_MS);
    expect(out?.result).toMatchObject({
      outcome: 'blocked',
      watchTrigger: 'merge_blocked',
      mergeBlock: { reason: 'checks_failed', autoMergeEnabled: true, isInMergeQueue: false },
      checks: expect.arrayContaining([expect.objectContaining({ name: 'ci', state: 'FAILURE' })]),
    });
    expect(out?.result.diagnostic).toContain('ci');
    expect(out?.result.diagnostic).not.toContain('lint');
  });

  it('counts a missing required check as running only while CI can report it, and wakes merge_blocked on startup_failure', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const blocked = () => makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: true } }));
    const startWatch = (runs: ForgeWorkflowRuns) => {
      const fake = makeFakePort();
      fake.setFeedback(blocked);
      fake.port.requiredContexts = async () => ['ci'];
      fake.setWorkflowRuns(() => runs);
      return track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['merge_blocked']), signal());
    };
    // An active workflow run: the missing required check is still coming, so the watch stays silent.
    expect(await settleWithin(startWatch({ active: true, failures: [] }), 5 * BLOCKED_DEBOUNCE_MS)).toBeUndefined();
    // startup_failure: the check never appears, so merge_blocked wakes with the workflow diagnostic.
    const startup = await settleWithin(startWatch({ active: false, failures: [{ id: 99, workflow: 'CI', conclusion: 'startup_failure', url: 'https://github.com/org/repo/actions/runs/99' }] }));
    expect(startup?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'checks_failed' } });
    expect(startup?.result.diagnostic).toContain('startup_failure');
    // No run and no check after the discovery window: the BLOCKED debounce applies as before.
    const idle = await settleWithin(startWatch({ active: false, failures: [] }));
    expect(idle?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'merge_state_blocked' } });
  });

  it('lets only deciding checks hold merge_blocked, and reports a startup_failure while a sibling check runs', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const startWatch = (checks: ForgeCheck[], runs: ForgeWorkflowRuns, requiredNames: string[] = []) => {
      const fake = makeFakePort();
      fake.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' })));
      fake.setChecks(() => checks);
      fake.setWorkflowRuns(() => runs);
      fake.port.requiredContexts = async () => requiredNames;
      return track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['merge_blocked'], { checks: 'all' }), signal());
    };
    // Required ci passed and optional lint runs: lint decides nothing, so the BLOCKED debounce fires.
    const optional = await settleWithin(startWatch([
      { name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', required: true },
      { name: 'lint', state: 'IN_PROGRESS', bucket: 'pending', link: '', required: false },
    ], { active: true, failures: [] }), 2 * BLOCKED_DEBOUNCE_MS);
    expect(optional?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'merge_state_blocked' } });
    // Required build is missing after startup_failure while required ci still runs: wake at once.
    const startup = await settleWithin(startWatch(
      [{ name: 'ci', state: 'IN_PROGRESS', bucket: 'pending', link: '', required: true }],
      { active: true, failures: [{ id: 7, workflow: 'Build', conclusion: 'startup_failure' }] },
      ['ci', 'build'],
    ), 1);
    expect(startup?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'checks_failed' } });
  });

  it('releases the merge_blocked hold once a required check stays queued past the stuck bound', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: true } })));
    fake.setChecks(() => [{ name: 'ci', state: 'QUEUED', bucket: 'pending', link: 'https://github.com/org/repo/runs/3', required: true }]);
    const promise = track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['merge_blocked', 'feedback', 'conflict']), signal());
    expect(await settleWithin(promise, 14 * 60_000)).toBeUndefined();
    const out = await settleWithin(promise, 3 * 60_000);
    expect(out?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'merge_state_blocked' } });
  });

  it('holds merge_blocked for a running required check next to a stuck optional one, and fails over a refused runs read', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const watchWith = (checks: ForgeCheck[], requiredNames: string[] = []) => {
      const fake = makeFakePort();
      fake.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED' })));
      fake.setChecks(() => checks);
      fake.port.requiredContexts = async () => requiredNames;
      fake.setWorkflowRuns(() => { throw new PrWaitRefusal('command_failed', 'HTTP 403: Resource not accessible by integration'); });
      return track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['merge_blocked'], { checks: 'all' }), signal());
    };
    const mixed = watchWith([
      { name: 'ci', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://github.com/org/repo/runs/5', required: true },
      { name: 'docs', state: 'QUEUED', bucket: 'pending', link: 'https://github.com/org/repo/runs/6', required: false },
    ]);
    expect(await settleWithin(mixed, 20 * 60_000)).toBeUndefined();
    // A failed required check and a missing one: checks_failed, with no runs read to refuse it.
    const failed = await settleWithin(watchWith([{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: '', required: true }], ['ci', 'build']), 1);
    expect(failed?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'checks_failed' } });
    // Only a missing required check, and the runs read is refused: the debounce applies after discovery.
    const missing = await settleWithin(watchWith([], ['build']));
    expect(missing?.result).toMatchObject({ outcome: 'blocked', mergeBlock: { reason: 'merge_state_blocked' } });
  });

  it('lets only a required name decide a cancellation, also before its check appears (hearsay-tools/squawk#5425)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const optionalCancel: ForgeCheck = { name: 'signal', state: 'CANCELLED', bucket: 'cancel', link: 'https://github.com/org/repo/runs/8', required: false };
    const watchWith = (checks: ForgeCheck[], read: () => Promise<string[]>) => {
      const fake = makeFakePort();
      fake.setLifecycle(() => makeLifecycle());
      fake.setChecks(() => checks);
      fake.port.requiredContexts = read;
      return track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['check_failed'], { checks: 'all' }), signal());
    };
    // The base requires ci, which has not appeared: an optional cancellation decides nothing.
    expect(await settleWithin(watchWith([optionalCancel], async () => ['ci']), 3 * STANDING_POLL_FAST_MS)).toBeUndefined();
    // No required name is known yet, or none exists: today's rule counts every check.
    const unread = await settleWithin(watchWith([optionalCancel], async () => { throw new PrWaitRefusal('command_failed', 'unreachable'); }), 1);
    expect(unread?.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    const none = await settleWithin(watchWith([optionalCancel], async () => []), 1);
    expect(none?.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    // A required cancellation still fires, by the row flag or by a required name.
    const required = await settleWithin(watchWith([{ ...optionalCancel, name: 'ci', required: true }], async () => ['ci']), 1);
    expect(required?.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    const named = await settleWithin(watchWith([{ ...optionalCancel, name: 'ci' }], async () => ['ci']), 1);
    expect(named?.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    // A failure keeps today's rule, with or without a known required name.
    const failed = await settleWithin(watchWith([{ ...optionalCancel, state: 'FAILURE', bucket: 'fail' }], async () => ['ci']), 1);
    expect(failed?.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
  });

  it('delivers a fired check_failed without reading workflow runs for merge_blocked', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED' })));
    fake.setChecks(() => [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/4', required: true }]);
    fake.port.requiredContexts = async () => ['ci', 'build'];
    fake.setWorkflowRuns(() => { throw new PrWaitRefusal('command_failed', 'HTTP 403: Resource not accessible by integration'); });
    const promise = track(new CiWatcherSupervisor({ port: fake.port })).watchStanding(makeStandingWait(['check_failed', 'merge_blocked']), signal());
    const out = await settleWithin(promise, 1);
    expect(out?.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
  });

  it('keeps the failed-check diagnostic within the 4096-byte result limit for long multibyte names', () => {
    const failing: ForgeCheck[] = Array.from({ length: 30 }, (_, i) => ({ name: `${i}${'検'.repeat(300)}`, state: 'FAILURE', bucket: 'fail', link: '', required: true }));
    const diagnostic = failedChecksDiagnostic(failing);
    expect(Buffer.byteLength(diagnostic)).toBeLessThanOrEqual(4096);
    expect(diagnostic).toMatch(/and \d+ more\.$/);
  });

  it('leaves a failed check to check_failed and keeps the debounce for BLOCKED reads that checks do not explain', () => {
    const failing: ForgeCheck[] = [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: '', required: true }];
    const lifecycle = makeLifecycle({ mergeStateStatus: 'BLOCKED', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: true } });
    const base = { lifecycle, headSha: HEAD_1, unresolvedThreads: 0, outdatedThreads: 0, nowMs: BASE_TIME };
    const owned = evaluateMergeBlocked({ ...base, checks: { pending: false, failing, failingFp: 'fp', checkFailedArmed: true } });
    expect(owned).toEqual({ nextBlockerFirstSeenAt: undefined, clearedFingerprint: false, debouncing: false });
    const fired = evaluateMergeBlocked({ ...base, checks: { pending: true, failing, failingFp: 'fp', checkFailedArmed: false } });
    expect(fired.fired?.mergeBlock.reason).toBe('checks_failed');
    expect(evaluateMergeBlocked({ ...base, previousFingerprint: fired.fired?.fingerprint, checks: { pending: false, failing, failingFp: 'fp', checkFailedArmed: false } }).fired).toBeUndefined();
    // All checks passed: BLOCKED has another cause, so the 30 s debounce starts as before.
    expect(evaluateMergeBlocked({ ...base, checks: { pending: false, failing: [], checkFailedArmed: false } }).debouncing).toBe(true);
    // In the merge queue the PR-head checks do not explain BLOCKED.
    const queued = makeLifecycle({ mergeStateStatus: 'BLOCKED', mergeRequest: { isInMergeQueue: true, autoMergeEnabled: false } });
    expect(evaluateMergeBlocked({ ...base, lifecycle: queued, checks: { pending: true, failing: [], checkFailedArmed: false } }).debouncing).toBe(true);
  });

  it('silently adopts ancestor head changes and refuses adoption for non-ancestor heads or forks (F14, D7)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let step = 0;
    fake.setLifecycle(() => step++ === 0
      ? makeLifecycle({ headSha: HEAD_2, headRefName: 'feat/watch', isCrossRepository: false })
      : makeLifecycle({ headSha: HEAD_2, state: 'MERGED', headRefName: 'feat/watch' }));
    const adoptedUpdates: string[] = [];
    const sup = track(new CiWatcherSupervisor({ port: fake.port, isAncestor: async (_dir, sha) => sha === HEAD_2 }));
    const out = await (async () => {
      const p = sup.watchStanding(makeStandingWait(['head_changed']), signal(), {
        worktreeDir: '/tmp/wt',
        onPersistProgress: u => { if (u.headSha) adoptedUpdates.push(u.headSha); },
      });
      await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS);
      return p;
    })();
    expect(adoptedUpdates).toEqual([HEAD_2]);
    expect(out.result.outcome).toBe('merged');

    // A head that is not an ancestor of the worktree MUST NOT adopt, fires head_changed, and clears stale head-bound checks!
    const fakeForeign = makeFakePort();
    fakeForeign.setLifecycle(() => makeLifecycle({ headSha: HEAD_2, headRefName: 'other/branch', isCrossRepository: false }));
    const progress = new CiProgressRegistry();
    const foreignWait = makeStandingWait(['head_changed']);
    progress.publish(foreignWait.watchId!, [{ name: 'old-head-check', state: 'SUCCESS', bucket: 'pass', link: '' }]);
    const supForeign = track(new CiWatcherSupervisor({ port: fakeForeign.port, progress, isAncestor: async () => false }));
    const foreignOut = await supForeign.watchStanding(foreignWait, signal(), { worktreeDir: '/tmp/wt' });
    expect(foreignOut.result).toMatchObject({ outcome: 'head_changed', observedHeadSha: HEAD_2, watchTrigger: 'head_changed' });
    expect(progress.read(foreignWait.watchId!)?.checks ?? []).toEqual([]);

    // Cross-repo fork PR MUST NOT adopt even if branch name matches!
    recordBranchPushed('org/repo', [42], Date.now());
    const fakeFork = makeFakePort();
    fakeFork.setLifecycle(() => makeLifecycle({ headSha: HEAD_2, headRefName: 'feat/watch', isCrossRepository: true }));
    const supFork = track(new CiWatcherSupervisor({ port: fakeFork.port, isAncestor: async () => true }));
    const forkOut = await supFork.watchStanding(makeStandingWait(['head_changed']), signal(), { worktreeDir: '/tmp/wt' });
    expect(forkOut.result).toMatchObject({ outcome: 'head_changed', observedHeadSha: HEAD_2 });
  });

  it('adopts an ancestor head when the agent renamed its branch and fires check_failed on it', async () => {
    // The task branch is `cez/<id>`, but the agent pushed its work to a branch it named itself.
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setLifecycle(() => makeLifecycle({ headSha: HEAD_2, headRefName: 'feat/named' }));
    fake.setChecks(() => [{ name: 'review', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/7', required: false }]);
    const sup = track(new CiWatcherSupervisor({ port: fake.port, isAncestor: async (_dir, sha) => sha === HEAD_2 }));
    const out = await settleWithin(sup.watchStanding(makeStandingWait(['check_failed'], { checks: 'all' }), signal(), { worktreeDir: '/tmp/wt' }));
    expect(out?.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed', headSha: HEAD_2 });
    expect(out?.nextState.headSha).toBe(HEAD_2);
  });

  it('wakes once on a head it cannot adopt even when head_changed is not armed, then watches checks on that head', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    fake.setLifecycle(() => makeLifecycle({ headSha: HEAD_2, headRefName: 'other/branch' }));
    fake.setChecks(() => [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/8', required: true }]);
    const sup = track(new CiWatcherSupervisor({ port: fake.port, isAncestor: async () => false }));
    const wait = makeStandingWait(['check_failed']);
    const first = await settleWithin(sup.watchStanding(wait, signal(), { worktreeDir: '/tmp/wt' }));
    expect(first?.result).toMatchObject({ outcome: 'head_changed', watchTrigger: 'head_changed', observedHeadSha: HEAD_2 });
    const successor = buildStandingSuccessor(wait, first!.result, first!.nextState, Date.now())!;
    expect(successor.headSha).toBe(HEAD_2);
    const second = await settleWithin(sup.watchStanding(successor, signal(), { worktreeDir: '/tmp/wt' }));
    expect(second?.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed', headSha: HEAD_2 });
  });

  it('names the 7-day expiry, not the rolling entry deadline, in the agent footer of a standing watch', () => {
    const wait = makeStandingWait(['check_failed']);
    const footerItem = PR_WAIT_ROW.footerItem as (wait: PrWaitEntry) => string;
    expect(footerItem(wait)).toContain(`deadline ${wait.watchExpiresAt}`);
    expect(footerItem(wait)).not.toContain(wait.deadline);
  });

  it('never takes a CI_WATCHER_LIMIT permit, never spawns watchChecks, adapts cadence, backs off on rate limit, and enforces the 16-watch cap (SC3)', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let rateLimitedOnce = true;
    fake.setChecks(() => [{ name: 'build', state: 'SUCCESS', bucket: 'pass', link: '', required: true }]);
    const supervisor = track(new CiWatcherSupervisor({ port: fake.port }));

    // Open 16 standing watches simultaneously (4x CI_WATCHER_LIMIT = 4); slot 15 arms conflict so we can verify D1 handoff at cap.
    let conflictOn15 = false;
    fake.setFeedback(() => {
      if (rateLimitedOnce) { rateLimitedOnce = false; throw new ForgeRateLimitedError('rate limit', Date.now() + 90_000); }
      return makeFeedback(makeLifecycle({ mergeable: conflictOn15 ? 'CONFLICTING' : 'MERGEABLE' }));
    });
    const activeWaits = Array.from({ length: STANDING_WATCH_LIMIT }, (_, i) =>
      makeStandingWait(i === STANDING_WATCH_LIMIT - 1 ? ['feedback', 'conflict'] : ['feedback'], { prNumber: 100 + i, prUrl: `https://github.com/org/repo/pull/${100 + i}` }));
    const promises = activeWaits.map(w => supervisor.watchStanding(w, signal()));
    await vi.advanceTimersByTimeAsync(1);
    expect(supervisor.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    expect(fake.watchChecksCalls).toBe(0);

    // One-shot checks wait STILL runs immediately because standing watches hold zero watcher permits.
    const oneShot = await supervisor.watch({ ...IDENTITY, id: crypto.randomUUID(), generation: 'g', turnId: 't', timeoutSeconds: 1800, until: 'checks', wakeOnConflict: true, checks: 'required', registeredAt: new Date(BASE_TIME).toISOString(), deadline: new Date(BASE_TIME + 1_800_000).toISOString(), phase: 'parked' }, signal());
    expect(oneShot.outcome).toBe('passed');

    // 17th standing watch refuses with capacity; updating an existing watchId is permitted; D1 handoff holds slot across successor arm.
    await expect(supervisor.resolveStanding('https://github.com/org/repo/pull/999', ['feedback'], signal())).rejects.toMatchObject({ code: 'capacity' });
    expect(supervisor.canRegisterStandingWatch(activeWaits[0]!.watchId)).toBe(true);
    expect(supervisor.canRegisterStandingWatch()).toBe(false);
    const before = fake.feedbackReads;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS - 1_000);
    expect(fake.feedbackReads).toBeLessThanOrEqual(before + 1);
    let handoffSlotHeld = false;
    let successorPromise: Promise<unknown> | undefined;
    const w15 = activeWaits[STANDING_WATCH_LIMIT - 1]!;
    void promises[STANDING_WATCH_LIMIT - 1]!.then(out => {
      handoffSlotHeld = !supervisor.canRegisterStandingWatch();
      const succ = buildStandingSuccessor(w15, out.result, out.nextState, Date.now());
      if (succ) successorPromise = supervisor.watchStanding(succ, signal());
    });
    conflictOn15 = true;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS);
    expect(handoffSlotHeld).toBe(true);
    expect(supervisor.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    for (const c of controllers.splice(0)) c.abort();
    await Promise.all([...promises, ...(successorPromise ? [successorPromise] : [])]);
    expect(supervisor.activeStandingWatchCount()).toBe(0);
  });

  it('charges 0 wakes for first trigger per headSha and terminals, 1 for repeat on same head, and stops at 20 deliveries or 7-day expiry (D6)', async () => {
    const base = makeStandingWait(['feedback', 'conflict']);
    // First feedback on HEAD_1 -> 0 wakes.
    const first = { ...base, phase: WAIT_PHASE.resolved, result: { outcome: 'feedback' as const, watchTrigger: 'feedback' as const, headSha: HEAD_1, observedAt: new Date(BASE_TIME).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    expect(standingChargesWake(first)).toBe(false);
    const succ1 = buildStandingSuccessor(first, first.result, { headSha: HEAD_1, seenCursor: base.seenCursor, lastObservedAt: new Date(BASE_TIME).toISOString(), terminal: false }, BASE_TIME)!;
    expect(succ1).toMatchObject({ watchId: base.watchId, watchWakeCount: 1, phase: WAIT_PHASE.open });

    // Repeat feedback on same HEAD_1 -> 1 wake!
    const second = { ...succ1, phase: WAIT_PHASE.resolved, result: { outcome: 'feedback' as const, watchTrigger: 'feedback' as const, headSha: HEAD_1, observedAt: new Date(BASE_TIME + 1000).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    expect(standingChargesWake(second)).toBe(true);

    // Different trigger (conflict) on same HEAD_1 -> 0 wakes (first of that trigger on HEAD_1)!
    const firstConflict = { ...succ1, phase: WAIT_PHASE.resolved, result: { outcome: 'conflicting' as const, watchTrigger: 'conflict' as const, headSha: HEAD_1, observedAt: new Date(BASE_TIME + 1000).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    expect(standingChargesWake(firstConflict)).toBe(false);

    // First feedback on new HEAD_2 -> 0 wakes!
    const newHead = { ...succ1, phase: WAIT_PHASE.resolved, result: { outcome: 'feedback' as const, watchTrigger: 'feedback' as const, headSha: HEAD_2, observedAt: new Date(BASE_TIME + 1000).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    expect(standingChargesWake(newHead)).toBe(false);

    // B1: cancelled CI check continues watch chain and charges repeat wakes on the same head.
    const cancelRes = { ...base, phase: WAIT_PHASE.resolved, result: { outcome: 'cancelled' as const, watchTrigger: 'check_failed' as const, headSha: HEAD_1, observedAt: new Date(BASE_TIME).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    const cancelSucc = buildStandingSuccessor(cancelRes, cancelRes.result, { headSha: HEAD_1, seenCursor: base.seenCursor, lastObservedAt: new Date(BASE_TIME).toISOString(), terminal: false }, BASE_TIME);
    expect(cancelSucc).toMatchObject({ watchId: base.watchId, watchWakeCount: 1, phase: WAIT_PHASE.open });
    expect(standingChargesWake({ ...cancelSucc!, phase: WAIT_PHASE.resolved, result: cancelRes.result })).toBe(true);

    // Terminal merged/closed -> 0 wakes and NO successor!
    const mergedRes = { ...succ1, phase: WAIT_PHASE.resolved, result: { outcome: 'merged' as const, headSha: HEAD_1, observedAt: new Date(BASE_TIME + 1000).toISOString(), checks: [], totalChecks: 0, truncated: false } };
    expect(standingChargesWake(mergedRes)).toBe(false);
    expect(buildStandingSuccessor(mergedRes, mergedRes.result, { headSha: HEAD_1, lastObservedAt: new Date(BASE_TIME + 1000).toISOString(), terminal: true }, BASE_TIME + 1000)).toBeUndefined();

    // 20-delivery cap -> resolves wake_cap with diagnostic and NO successor!
    const fakeCap = makeFakePort();
    fakeCap.setLifecycle(() => makeLifecycle({ mergeable: 'CONFLICTING' }));
    const supCap = track(new CiWatcherSupervisor({ port: fakeCap.port }));
    const capOut = await supCap.watchStanding(makeStandingWait(['conflict'], { watchWakeCount: STANDING_WATCH_MAX_WAKES - 1 }), signal());
    expect(capOut.result.outcome).toBe('wake_cap');
    expect(capOut.result.diagnostic).toContain('20-delivery safety cap');
    expect(capOut.nextState.terminal).toBe(true);

    // 7-day absolute watchExpiresAt -> resolves deadline with NO successor!
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fakeExp = makeFakePort();
    const supExp = track(new CiWatcherSupervisor({ port: fakeExp.port }));
    const expOut = await supExp.watchStanding(makeStandingWait(['conflict'], { watchExpiresAt: new Date(BASE_TIME).toISOString() }), signal());
    expect(expOut.result.outcome).toBe('deadline');
    expect(expOut.result.diagnostic).toContain('7-day lifetime limit');
    expect(expOut.nextState.terminal).toBe(true);
  });

  it('prevents upsert-while-armed abort reuse, duplicate conflict/check wakes, stale pre-watch events, idle churn, and oversized snapshots', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    // B1: upsert-while-armed on the same wait.id aborts the old signal and starts a fresh watcher instead of reusing the aborted promise.
    const fakeUpsert = makeFakePort();
    let merged = false;
    let progressCalls = 0;
    fakeUpsert.setFeedback(() => makeFeedback(makeLifecycle({ state: merged ? 'MERGED' : 'OPEN' })));
    fakeUpsert.setChecks(() => [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', link: '', required: true }]);
    const supUpsert = track(new CiWatcherSupervisor({ port: fakeUpsert.port }));
    const baseWait = makeStandingWait(['checks_settled', 'merge_blocked'], {
      seenCursor: { reviews: [], threads: [], commentIds: [], checksHeadSha: HEAD_1, checksSettledOutcome: 'passed' },
    });
    const ctrl1 = new AbortController();
    const p1 = supUpsert.watchStanding(baseWait, ctrl1.signal, { onPersistProgress: () => { progressCalls++; } });
    await vi.advanceTimersByTimeAsync(1);
    expect(progressCalls).toBe(1);
    // E1+E2: idle PR with checks_settled/merge_blocked polls at 180 s (not 30 s) and skips unchanged progress writes.
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect(fakeUpsert.feedbackReads).toBe(1);
    expect(progressCalls).toBe(1);
    // Synchronously abort signal 1 and re-arm the exact same wait.id with signal 2 (as WaitEngine.refresh does).
    ctrl1.abort();
    const p2 = supUpsert.watchStanding({ ...baseWait, wakeOn: ['merge_blocked'] }, signal());
    expect(p2).not.toBe(p1);
    expect((await p1).result.outcome).toBe('cancelled');
    merged = true;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS);
    expect((await p2).result.outcome).toBe('merged');

    // B2 + B4: conflict+merge_blocked and check_failed+checks_settled do not double-wake on the next poll.
    const fakeDup = makeFakePort();
    fakeDup.setFeedback(() => makeFeedback(makeLifecycle({ mergeable: 'CONFLICTING' })));
    const supDup = track(new CiWatcherSupervisor({ port: fakeDup.port }));
    const wConflict = makeStandingWait(['merge_blocked', 'conflict']);
    const firstConflict = await supDup.watchStanding(wConflict, signal());
    expect(firstConflict.result.watchTrigger).toBe('merge_blocked');
    expect(firstConflict.nextState.seenCursor?.conflictHeadSha).toBe(HEAD_1);
    const succConflict = buildStandingSuccessor(wConflict, firstConflict.result, firstConflict.nextState, BASE_TIME)!;
    let secondFired = false;
    const pConflict2 = supDup.watchStanding(succConflict, signal());
    void pConflict2.then(() => { secondFired = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(secondFired).toBe(false);

    const fakeCheck = makeFakePort();
    fakeCheck.setLifecycle(() => makeLifecycle());
    fakeCheck.setChecks(() => [{ name: 'ci', state: 'FAILURE', bucket: 'fail', link: '', required: true }]);
    const supCheck = track(new CiWatcherSupervisor({ port: fakeCheck.port }));
    const wCheck = makeStandingWait(['check_failed', 'checks_settled']);
    const fail1 = await supCheck.watchStanding(wCheck, signal());
    expect(fail1.result.watchTrigger).toBe('check_failed');
    expect(fail1.nextState.seenCursor?.checksSettledOutcome).toBe('failed');
    const succCheck = buildStandingSuccessor(wCheck, fail1.result, fail1.nextState, BASE_TIME)!;
    let secondCheck = false;
    const pCheck2 = supCheck.watchStanding(succCheck, signal());
    void pCheck2.then(() => { secondCheck = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(secondCheck).toBe(false);

    // B6 + B7: historical queue_removal predating watch start is ignored; BLOCKED resets first-seen after firing.
    const fakeOld = makeFakePort();
    let threads = 1;
    fakeOld.setFeedback(() => makeFeedback(makeLifecycle({
      mergeStateStatus: 'BLOCKED',
      mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false, event: { kind: 'queue_removal', createdAt: new Date(BASE_TIME - 60_000).toISOString(), reason: 'old' } },
    }), { reviewThreads: Array.from({ length: threads }, (_, i) => ({ id: `T${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `C${i}` })) }));
    const supOld = track(new CiWatcherSupervisor({ port: fakeOld.port }));
    const wOld = makeStandingWait(['merge_blocked']);
    let blockedFired = false;
    const pOld = supOld.watchStanding(wOld, signal());
    void pOld.then(() => { blockedFired = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(blockedFired).toBe(false); // stale queue_removal ignored; BLOCKED read 1 debouncing
    await vi.advanceTimersByTimeAsync(BLOCKED_DEBOUNCE_MS);
    const outOld = await pOld;
    expect(outOld.result.mergeBlock?.reason).toBe('merge_state_blocked');
    expect(outOld.nextState.blockerFirstSeenAt).toBeUndefined(); // B7 reset!
    threads = 2;
    const succOld = buildStandingSuccessor(wOld, outOld.result, outOld.nextState, BASE_TIME + BLOCKED_DEBOUNCE_MS)!;
    let rebounced = false;
    const pOld2 = supOld.watchStanding(succOld, signal());
    void pOld2.then(() => { rebounced = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(rebounced).toBe(false); // requires fresh 2-read >= 30 s debounce

    // D2: oversized watchSnapshot.newFeedback is trimmed to stay within CI_RESULT_LIMIT.
    const bigSnapshot = {
      state: 'OPEN' as const, isDraft: false, headSha: HEAD_1, baseRefName: 'main', reviewDecision: 'NONE' as const,
      unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false,
      observedAt: new Date(BASE_TIME).toISOString(), watchId: crypto.randomUUID(), wakeCount: 1, trigger: 'feedback' as const,
      newFeedback: {
        reviews: [],
        reviewThreads: Array.from({ length: 100 }, (_, i) => ({ id: `PRRT_${'x'.repeat(220)}_${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `PRRC_${'y'.repeat(220)}_${i}` })),
        comments: [],
      },
    };
    const bounded = buildBoundedCiWaitResult(HEAD_1, 'feedback', [], new Date(BASE_TIME).toISOString(), { watchSnapshot: bigSnapshot });
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(CI_RESULT_LIMIT);
    expect(bounded.truncated).toBe(true);

    // Cluster 3: an unadopted fork head never adopts silently; with head_changed unarmed it still wakes once; grace ignores stale conflict.
    const fakeGrace = makeFakePort();
    let conflict = true;
    const persistedHeads: string[] = [];
    fakeGrace.setFeedback(() => makeFeedback(makeLifecycle({ headSha: HEAD_1, isCrossRepository: true, mergeable: conflict ? 'CONFLICTING' : 'MERGEABLE' })));
    fakeGrace.setChecks(() => [{ name: 'fork-check', state: 'FAILURE', bucket: 'fail', link: '', required: true }]);
    const supGrace = track(new CiWatcherSupervisor({ port: fakeGrace.port }));
    let graceFired = false;
    const pGrace = supGrace.watchStanding(
      makeStandingWait(['merge_blocked', 'conflict', 'checks_settled'], { headSha: HEAD_2, callerHead: true }),
      signal(),
      { onPersistProgress: u => { if (u.headSha) persistedHeads.push(u.headSha); } },
    );
    void pGrace.then(() => { graceFired = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(graceFired).toBe(false); // stale pre-push conflict skipped while awaitingHead
    conflict = false;
    await vi.advanceTimersByTimeAsync(61_000); // grace expires -> fork head is NOT adopted silently and fork checks are NOT reported
    expect(persistedHeads).not.toContain(HEAD_1);
    expect(graceFired).toBe(true);
    expect((await pGrace).result).toMatchObject({ outcome: 'head_changed', watchTrigger: 'head_changed', observedHeadSha: HEAD_1, checks: [] });

    for (const c of controllers.splice(0)) c.abort();
    await Promise.all([pConflict2, pCheck2, pOld2, pGrace]);

    // Cluster 1: standing watches are consistently slotless (keepsSlot === false even with checks_settled + pending checks).
    const pendingSummary = { state: 'OPEN' as const, isDraft: false, headSha: HEAD_1, baseRefName: 'main', reviewDecision: 'NONE' as const, unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false, observedAt: new Date(BASE_TIME).toISOString(), checks: { passed: 1, failed: 0, pending: 1, skipped: 0, cancelled: 0, total: 2 } };
    const keepsSlot = PR_WAIT_ROW.keepsSlot as (wait: PrWaitEntry) => boolean;
    expect(keepsSlot(makeStandingWait(['checks_settled'], { lastObservationSummary: pendingSummary }))).toBe(false);
    expect(keepsSlot(makeStandingWait(['checks_settled'], { lastObservationSummary: pendingSummary, seenCursor: { reviews: [], threads: [], commentIds: [], checksHeadSha: HEAD_1, checksSettledOutcome: 'passed' } }))).toBe(false);
    expect(keepsSlot({ ...makeStandingWait(['checks_settled']), watchId: undefined })).toBe(true);
    let wrappedCalls = 0;
    const wrappedPort = prWaitPortOf({
      id: 'fake', label: 'Fake', matchRemote: () => false, parsePullRequestUrl: () => null, pullRequestUrl: () => '',
      mergedPullRequests: async () => [], open: () => { throw new Error('unused'); },
      readPullRequest: async () => { throw new Error('unused'); },
      readFeedback: async () => {
        if (++wrappedCalls === 1) throw new ForgeRateLimitedError('rate limited', Date.now() + 90_000);
        return makeFeedback(makeLifecycle({ state: 'MERGED' }));
      },
    });
    const wrappedPromise = track(new CiWatcherSupervisor({ port: wrappedPort })).watchStanding(makeStandingWait(['feedback']), signal());
    await vi.advanceTimersByTimeAsync(89_000);
    expect(wrappedCalls).toBe(1); // backed off across forgeFailure for full 90 s until
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await wrappedPromise).result.outcome).toBe('merged');
    expect(wrappedCalls).toBe(2);
  });

  it('handles checks_settled wait-for-pending, check_failed early cancel & attempt reruns, base retargets, merge_blocked dedup, retry backoff, and expiry abort', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);

    // Cluster 3 (checks_settled waits for pending; check_failed early cancel while pending; attempt identity rerun).
    const fakeC = makeFakePort();
    let cRows: ForgeCheck[] = [
      { name: 'build', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/1', required: true },
      { name: 'test', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://github.com/org/repo/runs/2', required: true },
    ];
    fakeC.setLifecycle(() => makeLifecycle());
    fakeC.setChecks(() => cRows);
    const supC = track(new CiWatcherSupervisor({ port: fakeC.port }));
    let settledOnlyFired = false;
    const pSettledOnly = supC.watchStanding(makeStandingWait(['checks_settled']), signal());
    void pSettledOnly.then(() => { settledOnlyFired = true; });
    await vi.advanceTimersByTimeAsync(1);
    expect(settledOnlyFired).toBe(false); // checks_settled-only waits for pending test check
    cRows = [cRows[0]!, { name: 'test', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/org/repo/runs/2', required: true }];
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect((await pSettledOnly).result).toMatchObject({ outcome: 'failed', watchTrigger: 'checks_settled' });

    // Early deciding cancel fires check_failed while another check is pending; rerun with new attempt link fires again.
    cRows = [
      { name: 'build', state: 'CANCELLED', bucket: 'cancel', link: 'https://github.com/org/repo/runs/3', required: true },
      { name: 'test', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://github.com/org/repo/runs/4', required: true },
    ];
    const cancelOut = await supC.watchStanding(makeStandingWait(['check_failed']), signal());
    expect(cancelOut.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    cRows = [{ name: 'build', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/10', required: true }];
    const wAtt1 = makeStandingWait(['check_failed']);
    const att1 = await supC.watchStanding(wAtt1, signal());
    expect(att1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    cRows = [{ name: 'build', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/11', startedAt: '2026-12-09T10:01:00Z', required: true }];
    const att2 = await supC.watchStanding(buildStandingSuccessor(wAtt1, att1.result, att1.nextState, Date.now())!, signal());
    expect(att2.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    cRows = [{ name: 'build', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/11', startedAt: '2026-12-09T10:02:00Z', required: true }];
    const att3 = await supC.watchStanding(buildStandingSuccessor(wAtt1, att2.result, att2.nextState, Date.now())!, signal());
    expect(att3.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });

    // Same-head base retarget resets required checks in-place within one live watchStanding call (G2);
    // simultaneous adoptable head + base retarget fires head_changed.
    let base = 'main';
    let reqCalls = 0;
    const fakeBase = makeFakePort();
    fakeBase.port.requiredContexts = async () => { reqCalls++; return base === 'main' ? ['req-main'] : ['req-rel']; };
    fakeBase.setLifecycle(() => makeLifecycle({ baseRefName: base }));
    fakeBase.setChecks(() => base === 'main'
      ? [{ name: 'req-main', state: 'IN_PROGRESS', bucket: 'pending', link: '', required: true }]
      : [{ name: 'req-rel', state: 'SUCCESS', bucket: 'pass', link: '', required: true }]);
    const supBase = track(new CiWatcherSupervisor({ port: fakeBase.port }));
    const pBaseLive = supBase.watchStanding(makeStandingWait(['checks_settled']), signal());
    await vi.advanceTimersByTimeAsync(1);
    expect(reqCalls).toBe(1);
    base = 'release';
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect((await pBaseLive).result).toMatchObject({ outcome: 'passed', watchTrigger: 'checks_settled' });
    expect(reqCalls).toBe(2);

    const fakeSim = makeFakePort();
    fakeSim.setLifecycle(() => makeLifecycle({ headSha: HEAD_2, headRefName: 'feat/watch', baseRefName: 'release' }));
    const supSim = track(new CiWatcherSupervisor({ port: fakeSim.port, isAncestor: async () => true }));
    const simOut = await supSim.watchStanding(makeStandingWait(['head_changed'], { seenCursor: { reviews: [], threads: [], commentIds: [], baseRefName: 'main' } }), signal(), { worktreeDir: '/tmp/wt' });
    expect(simOut.result).toMatchObject({ outcome: 'head_changed' });
    expect(simOut.result.diagnostic).toContain('main to release');

    // Cluster 4: delivered queue_removal E stays suppressed without blocking subsequent BLOCKED debounce.
    const fakeMb = makeFakePort();
    let mergeState = 'CLEAN';
    const queueEvt = { kind: 'queue_removal' as const, createdAt: new Date(Date.now() + 5_000).toISOString(), reason: 'r'.repeat(250), reasonCode: 'c'.repeat(250) };
    fakeMb.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: mergeState, mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false, event: queueEvt } })));
    const supMb = track(new CiWatcherSupervisor({ port: fakeMb.port }));
    const wMb1 = makeStandingWait(['merge_blocked']);
    const mb1 = await supMb.watchStanding(wMb1, signal());
    expect(mb1.result.mergeBlock?.reason).toBe('no_pending_merge');
    mergeState = 'BLOCKED';
    const pMb2 = supMb.watchStanding(buildStandingSuccessor(wMb1, mb1.result, mb1.nextState, Date.now())!, signal());
    await vi.advanceTimersByTimeAsync(BLOCKED_DEBOUNCE_MS);
    expect((await pMb2).result.mergeBlock?.reason).toBe('merge_state_blocked');

    // Cluster 5: checks-read transient failures progress backoff (not reset to 1 s); expiry aborts in-flight read as deadline.
    const fakeBackoff = makeFakePort();
    const checkTimes: number[] = [];
    fakeBackoff.setLifecycle(() => makeLifecycle());
    fakeBackoff.port.readChecks = async () => { checkTimes.push(Date.now()); throw new PrWaitRefusal('command_failed', 'transient', true); };
    const supBackoff = track(new CiWatcherSupervisor({ port: fakeBackoff.port }));
    const backoffCtl = new AbortController();
    const pBackoff = supBackoff.watchStanding(makeStandingWait(['checks_settled']), backoffCtl.signal);
    await vi.advanceTimersByTimeAsync(7_000);
    backoffCtl.abort();
    await pBackoff;
    expect(checkTimes.length).toBe(3); // t=0, t=1s, t=6s (1s then 5s backoff, not 1s+1s+1s)
    expect(checkTimes[2]! - checkTimes[1]!).toBeGreaterThanOrEqual(5_000);

    const fakeExp = makeFakePort();
    let expAborted = false;
    fakeExp.port.readFeedback = async (_id, sig) => new Promise((resolve) => {
      sig.addEventListener('abort', () => { expAborted = true; resolve(makeFeedback(makeLifecycle({ state: 'MERGED' }))); }, { once: true });
    });
    const supExp = track(new CiWatcherSupervisor({ port: fakeExp.port }));
    const pExp = supExp.watchStanding(makeStandingWait(['feedback'], { watchExpiresAt: new Date(Date.now() + 2_000).toISOString() }), signal());
    await vi.advanceTimersByTimeAsync(2_100);
    const expOut = await pExp;
    expect(expAborted).toBe(true);
    expect(expOut.result.outcome).toBe('deadline');

    // G1: end-to-end watchStanding trim via reconcileTrimmedFeedbackCursor keeps dropped items pending in seenCursor and cursor token.
    const fakeTrim = makeFakePort();
    const bigThreads = Array.from({ length: 85 }, (_, i) => ({
      id: `PRRT_${'x'.repeat(210)}_${i}`, isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: `PRRC_${'y'.repeat(210)}_${i}`,
    }));
    fakeTrim.setFeedback(() => makeFeedback(makeLifecycle(), { reviewThreads: bigThreads }));
    const pTrim = track(new CiWatcherSupervisor({ port: fakeTrim.port })).watchStanding(
      makeStandingWait(['feedback'], { seenCursor: { reviews: [], threads: [], commentIds: [], reviewDecision: 'NONE', baseRefName: 'main' } }),
      signal(),
    );
    await vi.advanceTimersByTimeAsync(FEEDBACK_COALESCE_QUIET_MS);
    const trimOut = await pTrim;
    const deliveredCount = trimOut.result.watchSnapshot?.newFeedback?.reviewThreads.length ?? 0;
    expect(trimOut.result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(trimOut.result))).toBeLessThanOrEqual(CI_RESULT_LIMIT);
    expect(deliveredCount).toBeGreaterThan(0);
    expect(deliveredCount).toBeLessThan(85);
    expect(trimOut.nextState.seenCursor?.threads).toHaveLength(deliveredCount);
    expect(trimOut.nextState.seenCursor?.digest).toBeUndefined();
    expect(decodeWatchCursor(trimOut.result.watchSnapshot!.cursor!).threads).toHaveLength(deliveredCount);
  });

  it('tracks fail/cancel/stuck fingerprints independently, wakes checks_settled on passed->failed, preserves saved baseRefName, omits pending acks in tokens, and dates BLOCKED debounce on read completion', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);

    // 1. Fail + cancel masking & B3 settled outcome alignment: fail already reported, test newly cancelled on settled tick -> wakes cancel, records settledOutcome='failed', no extra checks_settled wake.
    const fakeFc = makeFakePort();
    let fcRows: ForgeCheck[] = [
      { name: 'build', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/f1', required: true },
      { name: 'lint', state: 'IN_PROGRESS', bucket: 'pending', link: 'https://github.com/org/repo/runs/l1', required: true },
    ];
    fakeFc.setLifecycle(() => makeLifecycle());
    fakeFc.setChecks(() => fcRows);
    const supFc = track(new CiWatcherSupervisor({ port: fakeFc.port }));
    const wFc1 = makeStandingWait(['check_failed', 'checks_settled']);
    const fc1 = await supFc.watchStanding(wFc1, signal());
    expect(fc1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    fcRows = [
      fcRows[0]!,
      { name: 'test', state: 'CANCELLED', bucket: 'cancel', link: 'https://github.com/org/repo/runs/c1', required: true },
      { name: 'lint', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/org/repo/runs/l1', required: true },
    ];
    const wFc2 = buildStandingSuccessor(wFc1, fc1.result, fc1.nextState, Date.now())!;
    const fc2 = await supFc.watchStanding(wFc2, signal());
    expect(fc2.result).toMatchObject({ outcome: 'cancelled', watchTrigger: 'check_failed' });
    expect(fc2.nextState.seenCursor?.checksSettledOutcome).toBe('failed');
    // Next polls with unchanged fail+cancel+pass must NOT repeat fail, cancel, or checks_settled.
    let fc3Fired = false;
    const pFc3 = supFc.watchStanding(buildStandingSuccessor(wFc2, fc2.result, fc2.nextState, Date.now())!, signal());
    void pFc3.then(() => { fc3Fired = true; });
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS * 2 + 1);
    expect(fc3Fired).toBe(false);
    // Same-tick fail-fast matrix + coexisting failed workflow run: 1 wake total, zero oscillation.
    const fakeFf = makeFakePort();
    fakeFf.setLifecycle(() => makeLifecycle());
    fakeFf.setChecks(() => [
      { name: 'm1', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/m1', required: true },
      { name: 'm2', state: 'CANCELLED', bucket: 'cancel', link: 'https://github.com/org/repo/runs/m2', required: true },
    ]);
    fakeFf.port.workflowRuns = async () => ({ active: false, failures: [{ workflow: 'CI', conclusion: 'failure', id: 88, url: 'https://github.com/org/repo/actions/runs/88' }] });
    const supFf = track(new CiWatcherSupervisor({ port: fakeFf.port }));
    const wFf1 = makeStandingWait(['check_failed', 'checks_settled']);
    const ff1 = await supFf.watchStanding(wFf1, signal());
    expect(ff1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    expect(ff1.nextState.seenCursor?.cancelledChecksFingerprint).toBeDefined();
    let ff2Fired = false;
    const pFf2 = supFf.watchStanding(buildStandingSuccessor(wFf1, ff1.result, ff1.nextState, Date.now())!, signal());
    void pFf2.then(() => { ff2Fired = true; });
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS * 3 + 1);
    expect(ff2Fired).toBe(false);

    // B1: coexisting fail check row + startup_failure workflow run wakes once each (disjoint fingerprints), then stays silent.
    const fakeSf = makeFakePort(); let sfRunReads = 0;
    fakeSf.setLifecycle(() => makeLifecycle());
    fakeSf.setChecks(() => [{ name: 'unit', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/u1', required: true }]);
    fakeSf.port.workflowRuns = async () => { sfRunReads++; return { active: false, failures: [{ workflow: 'Deploy', conclusion: 'startup_failure', id: 77, url: 'https://github.com/org/repo/actions/runs/77' }] }; };
    const supSf = track(new CiWatcherSupervisor({ port: fakeSf.port }));
    const wSf1 = makeStandingWait(['check_failed', 'checks_settled']);
    const sf1 = await supSf.watchStanding(wSf1, signal());
    expect(sf1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    const wSf2 = buildStandingSuccessor(wSf1, sf1.result, sf1.nextState, Date.now())!;
    const sf2 = await supSf.watchStanding(wSf2, signal());
    expect(sf2.result).toMatchObject({ outcome: 'startup_failure', watchTrigger: 'check_failed' });
    let sf3Fired = false;
    const pSf3 = supSf.watchStanding(buildStandingSuccessor(wSf2, sf2.result, sf2.nextState, Date.now())!, signal());
    void pSf3.then(() => { sf3Fired = true; });
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FEEDBACK_MS * 4);
    expect(sfRunReads).toBeGreaterThanOrEqual(4); expect(sf3Fired).toBe(false);

    // 2. checks_settled-only: passed -> rerun finishes failed between polls (no pending observed) -> fires checks_settled.
    const fakePf = makeFakePort(); let pfBucket: 'pass' | 'fail' = 'pass';
    fakePf.setLifecycle(() => makeLifecycle());
    fakePf.setChecks(() => [{ name: 'build', state: pfBucket === 'pass' ? 'SUCCESS' : 'FAILURE', bucket: pfBucket, link: '', required: true }]);
    const supPf = track(new CiWatcherSupervisor({ port: fakePf.port }));
    const wPf1 = makeStandingWait(['checks_settled']);
    const pf1 = await supPf.watchStanding(wPf1, signal());
    expect(pf1.result).toMatchObject({ outcome: 'passed', watchTrigger: 'checks_settled' });
    pfBucket = 'fail';
    expect((await supPf.watchStanding(buildStandingSuccessor(wPf1, pf1.result, pf1.nextState, Date.now())!, signal())).result).toMatchObject({ outcome: 'failed', watchTrigger: 'checks_settled' });

    // 3 & B2: Stuck attempt stays deduplicated on checks_settled-only watches across sibling QUEUED/IN_PROGRESS changes, and wakes on new stuck attempt.
    const fakeStuck = makeFakePort(); let stuckRun = 's1'; let siblingState: 'QUEUED' | 'IN_PROGRESS' | 'SUCCESS' = 'IN_PROGRESS';
    fakeStuck.setLifecycle(() => makeLifecycle());
    fakeStuck.setChecks(() => [
      { name: 'build', state: 'QUEUED', bucket: 'pending', link: `https://github.com/org/repo/runs/${stuckRun}`, required: true },
      { name: 'lint', state: siblingState, bucket: siblingState === 'SUCCESS' ? 'pass' : 'pending', link: 'https://github.com/org/repo/runs/l2', required: true },
    ]);
    const supStuck = track(new CiWatcherSupervisor({ port: fakeStuck.port }));
    const wSt1 = makeStandingWait(['checks_settled']);
    const pSt1 = supStuck.watchStanding(wSt1, signal());
    await vi.advanceTimersByTimeAsync(15 * 60_000 + STANDING_POLL_FAST_MS);
    const st1 = await pSt1;
    expect(st1.result).toMatchObject({ outcome: 'stuck', watchTrigger: 'checks_settled' });
    let st2Fired = false;
    const wSt2 = buildStandingSuccessor(wSt1, st1.result, st1.nextState, Date.now())!;
    const pSt2 = supStuck.watchStanding(wSt2, signal());
    void pSt2.then(() => { st2Fired = true; });
    siblingState = 'QUEUED'; await vi.advanceTimersByTimeAsync(5 * 60_000);
    siblingState = 'SUCCESS'; await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(st2Fired).toBe(false);
    stuckRun = 's2';
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect((await pSt2).result).toMatchObject({ outcome: 'stuck', watchTrigger: 'checks_settled' });

    // 4 & B1: Seeding feedback baseline preserves saved baseRefName and fireHeadChanged strips prior-head check state.
    const fakeSeed = makeFakePort();
    fakeSeed.setFeedback(() => makeFeedback(makeLifecycle({ baseRefName: 'release' }), { commentIds: ['IC_old'] }));
    const seedOut = await track(new CiWatcherSupervisor({ port: fakeSeed.port })).watchStanding(
      makeStandingWait(['head_changed', 'feedback'], {
        seenCursor: { reviews: [], threads: [], commentIds: [], baseRefName: 'main', checksHeadSha: HEAD_1, checksSettledOutcome: 'passed', failedChecksFingerprint: 'old' },
      }), signal(),
    );
    expect(seedOut.result).toMatchObject({ outcome: 'head_changed', watchTrigger: 'head_changed' });
    expect(seedOut.result.diagnostic).toContain('main to release');
    expect(seedOut.result.watchSnapshot?.newFeedback).toBeUndefined();
    const sc = seedOut.nextState.seenCursor;
    expect([sc?.checksHeadSha, sc?.checksSettledOutcome, sc?.failedChecksFingerprint]).toEqual([undefined, undefined, undefined]);

    // 6. Delivery token never exports/restores pending acknowledgedIds: older token resubmitted after reopen cannot suppress external re-resolve.
    const tOpen = makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }] }).fingerprint;
    const tResolved = makeFeedback(makeLifecycle(), { reviewThreads: [{ id: 'T1', isResolved: true, isOutdated: false, commentCount: 1, latestCommentId: 'C1' }] }).fingerprint;
    const baseWithPendingAck = mergeSeenAck(buildBaselineCursor(undefined, tOpen), 'T1');
    const oldTokenFromCheckWake = encodeWatchCursor(baseWithPendingAck);
    expect(decodeWatchCursor(oldTokenFromCheckWake).acknowledgedIds).toBeUndefined();
    const afterSelfRes = diffFeedbackAgainstCursor(baseWithPendingAck, tResolved);
    expect(afterSelfRes.hasUnseen).toBe(false);
    const afterExtReopen = diffFeedbackAgainstCursor(afterSelfRes.advancedCursor, tOpen);
    expect(afterExtReopen.hasUnseen).toBe(true);
    const afterOldTokenUpsert = mergeSeenAck(afterExtReopen.advancedCursor, oldTokenFromCheckWake);
    expect(diffFeedbackAgainstCursor(afterOldTokenUpsert, tResolved).hasUnseen).toBe(true);

    // 7. BLOCKED debounce measures from completed forge read, not tick start before a slow 40 s read.
    const fakeSlow = makeFakePort();
    let slowReads = 0;
    fakeSlow.port.readFeedback = async () => {
      slowReads++;
      // bound: simulated slow forge read on fake timers
      if (slowReads === 1) await new Promise(r => setTimeout(r, 40_000));
      return makeFeedback(makeLifecycle({ mergeStateStatus: 'BLOCKED' }));
    };
    const supSlow = track(new CiWatcherSupervisor({ port: fakeSlow.port }));
    const persistedFirstSeen: string[] = [];
    const wSlow1 = makeStandingWait(['merge_blocked']);
    const tSlowStart = Date.now();
    const pSlow1 = supSlow.watchStanding(wSlow1, signal(), { onPersistProgress: u => { if (u.blockerFirstSeenAt) persistedFirstSeen.push(u.blockerFirstSeenAt); } });
    await vi.advanceTimersByTimeAsync(40_500);
    expect(persistedFirstSeen[0]).toBe(new Date(tSlowStart + 40_000).toISOString());
    // Successor read 2 just 1 s after read 1 completed must stay debouncing, then fire at >= 30 s after read 1 completed.
    let slow2Fired = false;
    const pSlow2 = supSlow.watchStanding(makeStandingWait(['merge_blocked'], { blockerFirstSeenAt: persistedFirstSeen[0] }), signal());
    void pSlow2.then(() => { slow2Fired = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(slow2Fired).toBe(false);
    await vi.advanceTimersByTimeAsync(BLOCKED_DEBOUNCE_MS);
    expect((await pSlow2).result.mergeBlock?.reason).toBe('merge_state_blocked');

    for (const c of controllers.splice(0)) c.abort();
    await Promise.all([pFc3, pFf2, pSf3, pSlow1]);
  });

  it('deduplicates stuck check attempts individually when a sibling finishes and re-wakes if recovered attempt re-queues', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let bState: 'QUEUED' | 'SUCCESS' = 'QUEUED';
    fake.setLifecycle(() => makeLifecycle());
    fake.setChecks(() => [
      { name: 'build', state: 'QUEUED', bucket: 'pending', link: 'https://github.com/org/repo/runs/a1', required: true },
      { name: 'lint', state: bState, bucket: bState === 'QUEUED' ? 'pending' : 'pass', link: 'https://github.com/org/repo/runs/b1', required: true },
    ]);
    const sup = track(new CiWatcherSupervisor({ port: fake.port }));
    const w1 = makeStandingWait(['check_failed', 'checks_settled']);
    const p1 = sup.watchStanding(w1, signal());
    await vi.advanceTimersByTimeAsync(15 * 60_000 + STANDING_POLL_FAST_MS);
    const out1 = await p1;
    expect(out1.result).toMatchObject({ outcome: 'stuck', watchTrigger: 'check_failed' });

    // B finishes while unchanged A stays QUEUED past 15 min: must NOT re-wake.
    bState = 'SUCCESS';
    let fired2 = false;
    const w2 = buildStandingSuccessor(w1, out1.result, out1.nextState, Date.now())!;
    const p2 = sup.watchStanding(w2, signal());
    void p2.then(() => { fired2 = true; });
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(fired2).toBe(false);

    // B re-queues and gets stuck again: wakes cleanly because B was pruned when it left QUEUED.
    bState = 'QUEUED';
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect((await p2).result).toMatchObject({ outcome: 'stuck', watchTrigger: 'check_failed' });

    // >200 unchanged stuck attempts preserve bounded overflow deduplication across successor watches.
    const fakeOver = makeFakePort();
    const rows201: ForgeCheck[] = Array.from({ length: 201 }, (_, i) => ({
      name: `job-${i}`, state: 'QUEUED', bucket: 'pending', link: `https://github.com/org/repo/runs/o${i}`, required: true,
    }));
    fakeOver.setLifecycle(() => makeLifecycle());
    fakeOver.setChecks(() => rows201);
    const supOver = track(new CiWatcherSupervisor({ port: fakeOver.port }));
    const wOver1 = makeStandingWait(['check_failed', 'checks_settled']);
    const pOver1 = supOver.watchStanding(wOver1, signal());
    await vi.advanceTimersByTimeAsync(15 * 60_000 + STANDING_POLL_FAST_MS);
    const over1 = await pOver1;
    expect(over1.result).toMatchObject({ outcome: 'stuck', watchTrigger: 'check_failed' });
    let over2Fired = false;
    const pOver2 = supOver.watchStanding(buildStandingSuccessor(wOver1, over1.result, over1.nextState, Date.now())!, signal());
    void pOver2.then(() => { over2Fired = true; });
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    expect(over2Fired).toBe(false);
    expect(over1.nextState.seenCursor?.stuckCheckKeys).toHaveLength(200);
    expect(over1.nextState.seenCursor?.stuckChecksFingerprint).toBeDefined();
    for (const c of controllers.splice(0)) c.abort();
    await pOver2;
  });

  it('holds checks_settled on early check_failed while a required context is still missing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let includeReqB = false;
    fake.setLifecycle(() => makeLifecycle());
    fake.port.requiredContexts = async () => ['req-a', 'req-b'];
    fake.setChecks(() => [
      { name: 'req-a', state: 'FAILURE', bucket: 'fail', link: 'https://github.com/org/repo/runs/ra', required: true },
      ...(includeReqB ? [{ name: 'req-b', state: 'SUCCESS', bucket: 'pass' as const, link: 'https://github.com/org/repo/runs/rb', required: true }] : []),
    ]);
    const sup = track(new CiWatcherSupervisor({ port: fake.port }));
    const w1 = makeStandingWait(['check_failed', 'checks_settled']);
    const out1 = await sup.watchStanding(w1, signal());
    expect(out1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    expect(out1.nextState.seenCursor?.checksSettledOutcome).toBeUndefined();

    // While req-b is still missing, checks_settled stays pending; once req-b finishes, checks_settled fires.
    let settledFired = false;
    const p2 = sup.watchStanding(buildStandingSuccessor(w1, out1.result, out1.nextState, Date.now())!, signal());
    void p2.then(() => { settledFired = true; });
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect(settledFired).toBe(false);
    includeReqB = true;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect((await p2).result).toMatchObject({ outcome: 'failed', watchTrigger: 'checks_settled' });
  });

  it('fires check_failed on workflow startup_failure while sibling checks stay IN_PROGRESS, suppresses in merge queue, and settles once checks finish', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let inQueue = true;
    let siblingDone = false;
    fake.setLifecycle(() => makeLifecycle({ mergeRequest: { isInMergeQueue: inQueue, autoMergeEnabled: false } }));
    fake.setChecks(() => [{ name: 'test', state: siblingDone ? 'SUCCESS' : 'IN_PROGRESS', bucket: siblingDone ? 'pass' : 'pending', link: '', required: true }]);
    fake.setWorkflowRuns(() => ({ active: false, failures: [{ id: 77, workflow: 'Deploy', conclusion: 'startup_failure', url: 'https://github.com/org/repo/actions/runs/77' }] }));
    const sup = track(new CiWatcherSupervisor({ port: fake.port }));
    const w1 = makeStandingWait(['check_failed', 'checks_settled']);
    let fired1 = false;
    const p1 = sup.watchStanding(w1, signal());
    void p1.then(() => { fired1 = true; });

    await vi.advanceTimersByTimeAsync(1);
    expect(fired1).toBe(false); // suppressed while in merge queue
    inQueue = false;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect(fired1).toBe(true);
    const out1 = await p1;
    expect(out1.result).toMatchObject({ outcome: 'startup_failure', watchTrigger: 'check_failed' });
    expect(out1.nextState.seenCursor?.checksSettledOutcome).toBeUndefined();

    // Successor keeps startup_failure deduplicated and checks_settled pending while sibling runs; settles when sibling finishes.
    let fired2 = false;
    const p2 = sup.watchStanding(buildStandingSuccessor(w1, out1.result, out1.nextState, Date.now())!, signal());
    void p2.then(() => { fired2 = true; });
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS * 2);
    expect(fired2).toBe(false);
    siblingDone = true;
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    expect(fired2).toBe(true);
    expect((await p2).result).toMatchObject({ outcome: 'startup_failure', watchTrigger: 'checks_settled' });
  });

  it('resets BLOCKED debounce state on non-BLOCKED check-wake ticks so non-consecutive BLOCKED reads do not fire merge_blocked', async () => {
    vi.useFakeTimers(); vi.setSystemTime(BASE_TIME);
    const fake = makeFakePort();
    let mergeState: 'BLOCKED' | 'CLEAN' = 'BLOCKED';
    let checkBucket: 'pending' | 'fail' | 'pass' = 'pending';
    const checkState = { pending: 'IN_PROGRESS', fail: 'FAILURE', pass: 'SUCCESS' } as const;
    fake.setFeedback(() => makeFeedback(makeLifecycle({ mergeStateStatus: mergeState })));
    fake.setChecks(() => [{ name: 'ci', state: checkState[checkBucket], bucket: checkBucket, link: '', required: true }]);
    const sup = track(new CiWatcherSupervisor({ port: fake.port }));
    const w1 = makeStandingWait(['check_failed', 'merge_blocked']);
    const p1 = sup.watchStanding(w1, signal());
    // Tick 1 at t=0: BLOCKED + pending check records blockerFirstSeenAt without firing.
    await vi.advanceTimersByTimeAsync(1);
    // Tick 2 at t=30s: CLEAN + check_failed wakes on check_failed and MUST clear blockerFirstSeenAt.
    mergeState = 'CLEAN';
    checkBucket = 'fail';
    await vi.advanceTimersByTimeAsync(STANDING_POLL_FAST_MS);
    const out1 = await p1;
    expect(out1.result).toMatchObject({ outcome: 'failed', watchTrigger: 'check_failed' });
    expect(out1.nextState.blockerFirstSeenAt).toBeUndefined();

    // BLOCKED by the failed check that check_failed already delivered: no second wake (hearsay-tools/squawk#5274).
    mergeState = 'BLOCKED';
    let blockedFired = false;
    const p2 = sup.watchStanding(buildStandingSuccessor(w1, out1.result, out1.nextState, Date.now())!, signal());
    void p2.then(() => { blockedFired = true; });
    await vi.advanceTimersByTimeAsync(3 * BLOCKED_DEBOUNCE_MS);
    expect(blockedFired).toBe(false);
    // The check passes and BLOCKED stays: the debounce rule applies again.
    // Nothing runs while the failed check holds the PR, so the next read comes at the slow cadence.
    checkBucket = 'pass';
    const out2 = await settleWithin(p2, STANDING_POLL_FEEDBACK_MS + BLOCKED_DEBOUNCE_MS);
    expect(out2?.result).toMatchObject({ outcome: 'blocked', watchTrigger: 'merge_blocked', mergeBlock: { reason: 'merge_state_blocked' } });
  });

  it('keeps explicit watch.seen node IDs in acknowledgedIds without evicting commentIds while treating acknowledged comments as seen', () => {
    const existingComments = Array.from({ length: 10 }, (_, i) => `IC_${i}`);
    const base = buildBaselineCursor(undefined, makeFeedback(makeLifecycle(), { commentIds: existingComments }).fingerprint);
    const manyReplies = Array.from({ length: 205 }, (_, i) => `PRRC_${i}`);
    const acked = mergeSeenAck(base, [...manyReplies, 'IC_self'].join(','));
    expect(acked.commentIds).toEqual(existingComments);
    expect(acked.acknowledgedIds).toContain('IC_self');
    const fp = makeFeedback(makeLifecycle(), { commentIds: [...existingComments, 'IC_self'] }).fingerprint;
    const diff = diffFeedbackAgainstCursor(acked, fp);
    expect(diff.hasUnseen).toBe(false);
    expect(diff.advancedCursor.commentIds).toEqual([...existingComments, 'IC_self']);
  });
});
