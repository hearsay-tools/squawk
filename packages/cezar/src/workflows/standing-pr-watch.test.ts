import '../features/pull-requests/boot.testkit.ts';
// real-clock: drives real RunManager sessions with selective observationClock for IDLE_TIMEOUT_MS; fixture timestamps are not calendar-dependent.
import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { observationClock } from '../core/observation-clock.testkit.ts';
import { externalResource, pr, identity, acquireExternalCiResources } from './ci-wait-fixture.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { waitingOnSchema } from '@open-mercato/cezar-contract/waits';
import { computeWaitingOn } from '@open-mercato/cezar-contract/waiting-on';
import type { PrWaitEntry, Wait } from '@open-mercato/cezar-contract';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_DATABASE_SCHEMA_VERSION } from '../runs/run-database-version.ts';
import { upgradeLegacyWaits } from '../runs/legacy-waits.ts';
import { parseRunRecords } from '../runs/run-decode.ts';
import { RunWriteRefusedError } from '../runs/run-claims-topic.ts';
import { RunStore } from '../runs/store.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { onRunWrite } from '../runs/lifecycle-listeners.testkit.ts';
import type { StandingWatchOutcome } from '../ci-wait/watch-port.ts';
import type { StandingWatchHostContext } from '../ci-wait/watch-port.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { STANDING_WATCH_LIMIT } from '../features/pull-requests/standing-triggers.ts';
import type { PrWaitPort } from '../features/pull-requests/pr-wait-port.ts';
import { encodeWatchCursor } from '../features/pull-requests/standing-cursor.ts';
import { squawkWaitRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { registrationToolHandler } from './run/wait-registration-tool.ts';
import { IDLE_TIMEOUT_MS } from './run.ts';
import { hasPrWait } from './waits.ts';
import {
  manager, parent, root, restart, semaphore, store, until,
  useWorkerWaitFixture, toolGenerationOf, reopenRuntime,
} from './worker-wait-claude.testkit.ts';
import { heldParent } from './worker-waits-shared.testkit.ts';

sealTestRunners();

interface StandingScript {
  watched: PrWaitEntry[];
  hosts: Array<StandingWatchHostContext | undefined>;
  settleNext: (outcome: StandingWatchOutcome) => void;
}

function installStandingSupervisor(): StandingScript {
  const watched: PrWaitEntry[] = [];
  const hosts: Array<StandingWatchHostContext | undefined> = [];
  const resolvers: Array<(outcome: StandingWatchOutcome) => void> = [];
  const inFlight = new Map<string, { signal: AbortSignal; promise: Promise<StandingWatchOutcome> }>();
  externalResource.supervisor = {
    resolve: async () => identity,
    resolveStanding: async () => identity,
    canRegisterStandingWatch: () => true,
    watch: () => new Promise(() => undefined),
    watchStanding: (wait: PrWaitEntry, signal: AbortSignal, host?: StandingWatchHostContext) => {
      const existing = inFlight.get(wait.id);
      if (existing && !existing.signal.aborted && existing.signal === signal) return existing.promise;
      watched.push(wait);
      hosts.push(host);
      const promise = new Promise<StandingWatchOutcome>(done => {
        const onAbort = () => done({
          result: { outcome: 'cancelled', headSha: wait.headSha, observedAt: isoOffset(0), checks: [], totalChecks: 0, truncated: false },
          nextState: { headSha: wait.headSha, lastObservedAt: isoOffset(0), terminal: true },
        });
        signal.addEventListener('abort', onAbort, { once: true });
        resolvers.push(outcome => { signal.removeEventListener('abort', onAbort); done(outcome); });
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
    hosts,
    settleNext: outcome => {
      const next = resolvers.shift();
      if (!next) throw new Error('no active standing watch waiting to settle');
      next(outcome);
    },
  };
}

function prEntries(runId: string): PrWaitEntry[] {
  return (store.getRun(runId)?.waits ?? []).filter((w): w is PrWaitEntry => w.kind === WAIT_KIND.pr);
}

function isoOffset(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function makeFeedbackOutcome(wait: PrWaitEntry, commentId: string, observedAt = isoOffset(0)): StandingWatchOutcome {
  const cursor = { reviews: [], threads: [], commentIds: [commentId], baseRefName: 'main' };
  const summary = {
    state: 'OPEN' as const, isDraft: false, headSha: wait.headSha, baseRefName: 'main',
    reviewDecision: 'NONE' as const, unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
    isInMergeQueue: false, autoMergeEnabled: false, observedAt,
  };
  return {
    result: {
      outcome: 'feedback',
      watchTrigger: 'feedback',
      headSha: wait.headSha,
      observedAt,
      checks: [],
      totalChecks: 0,
      truncated: false,
      watchSnapshot: {
        ...summary,
        watchId: wait.watchId!,
        wakeCount: (wait.watchWakeCount ?? 0) + 1,
        trigger: 'feedback',
        cursor: encodeWatchCursor(cursor),
        newFeedback: { reviews: [], reviewThreads: [], comments: [{ id: commentId, author: 'reviewer' }] },
      },
    },
    nextState: {
      headSha: wait.headSha,
      seenCursor: cursor,
      blockerFingerprint: wait.blockerFingerprint,
      lastObservedAt: observedAt,
      lastObservationSummary: summary,
      terminal: false,
    },
  };
}

describe('Standing PR Watch integration, SC2/SC3, and idle-close resume', { timeout: 45_000 }, () => {
  useWorkerWaitFixture({ acquireCiResources: acquireExternalCiResources });
  afterEach(() => vi.restoreAllMocks());

  const idleClock = () => observationClock(delay => delay === IDLE_TIMEOUT_MS &&
    /\bat (?:[^ (\n]+\.)?armIdleTimer \(/.test(new Error().stack ?? ''));

  it('upserts one standing watch per (run, PR), updates wake_on/checks/seen in place, and withdraws via cancelWait', async () => {
    installStandingSupervisor();
    const { run, release } = await heldParent();
    const gen = toolGenerationOf(run.id);

    // A1+D1+G1: IPC 2-parse round-trip through registrationToolHandler + overlapping upserts succeed cleanly.
    const ipcHandler = registrationToolHandler(run.id, gen, {
      store,
      registerWait: (...args: Parameters<typeof manager.registerWait>) => manager.registerWait(...args),
    } as never);
    const parsed1 = squawkWaitRequestSchema.parse({ kind: WAIT_KIND.pr, pr, watch: { wake_on: ['checks_settled', 'feedback'], checks: 'required' }, timeout_seconds: 1800 });
    const ipc1 = await ipcHandler(parsed1, WAIT_VIA.squawk_wait, new AbortController().signal);
    expect(ipc1.answer).toMatchObject({ ok: true, kind: WAIT_KIND.pr });
    const created = ('wait' in ipc1 ? ipc1.wait : undefined) as PrWaitEntry;
    expect(created.watchId).toBeDefined();
    expect(created.watchWakeCount).toBe(0);
    expect(created.watchExpiresAt).toBeDefined();
    // The rolling entry deadline never wakes the agent, so every reported deadline is the 7-day expiry.
    expect(created.deadline).not.toBe(created.watchExpiresAt);
    expect(ipc1.answer).toMatchObject({ deadline: created.watchExpiresAt, open_waits: [{ wait_id: created.id, deadline: created.watchExpiresAt }] });
    expect(computeWaitingOn(store.getRun(run.id)!)).toMatchObject({ kind: WAIT_KIND.pr, deadline: created.watchExpiresAt });
    expect(hasPrWait(store.getRun(run.id)!)).toBe(false); // SC3: holdsConversationInput === false

    // Seed settled check state on the stored watch cursor so B3 verifies scope change (`required` -> `all`) clears it.
    store.commitWait(run.id, { ...created, seenCursor: { reviews: [], threads: [], commentIds: [], checksHeadSha: created.headSha, checksSettledOutcome: 'passed' } });
    expect(prEntries(run.id)[0]?.seenCursor?.checksSettledOutcome).toBe('passed');

    // Overlapping concurrent upserts with distinct wake_on/seen/timeout serialize cleanly through the IPC path (A1+B1+D1+G1).
    const token = encodeWatchCursor({ reviews: [], threads: [], commentIds: ['IC_1'] });
    const parsed2a = squawkWaitRequestSchema.parse({
      kind: WAIT_KIND.pr, pr: pr.replace('acme/repo', 'ACME/REPO'),
      watch: { wake_on: ['feedback'], checks: 'required', seen: token }, timeout_seconds: 2400,
    });
    const parsed2b = squawkWaitRequestSchema.parse({
      kind: WAIT_KIND.pr, pr: pr.replace('acme/repo', 'ACME/REPO'),
      watch: { wake_on: ['feedback', 'merge_blocked'], checks: 'all', seen: `${token},IC_self` }, timeout_seconds: 3600,
    });
    const [ipc2a, ipc2b] = await Promise.all([
      ipcHandler(parsed2a, WAIT_VIA.squawk_wait, new AbortController().signal),
      ipcHandler(parsed2b, WAIT_VIA.squawk_wait, new AbortController().signal),
    ]);
    expect(ipc2a.answer).toMatchObject({ ok: true, wait_id: created.id });
    expect(ipc2b.answer).toMatchObject({ ok: true, wait_id: created.id });
    const updated = ('wait' in ipc2b ? ipc2b.wait : undefined) as PrWaitEntry;
    await Promise.resolve();
    expect(updated.id).toBe(created.id);
    expect(updated.watchId).toBe(created.watchId);
    expect(updated.seenCursor?.checksSettledOutcome).toBeUndefined(); // B3: checks scope change clears check settlement
    expect(updated.wakeOn).toEqual(['feedback', 'merge_blocked']);
    expect(updated.checks).toBe('all');
    expect(updated.seenCursor?.commentIds).toEqual(['IC_1']);
    expect(updated.seenCursor?.acknowledgedIds).toEqual(expect.arrayContaining(['IC_self']));
    expect(prEntries(run.id)).toMatchObject([{ id: created.id, watchId: created.watchId, phase: WAIT_PHASE.open }]);

    // Withdraw the chain via squawk_cancel_wait.
    const cancelled = manager.cancelWait(run.id, created.id, gen);
    expect(cancelled).toEqual({ cancelled: true });
    expect(prEntries(run.id)).toHaveLength(0);
    release();
  });

  it('SC3 acceptance: parks slotless (park-release), idle-closes after IDLE_TIMEOUT_MS, atomically chains successor, and resumes via parked-wake', async () => {
    const script = installStandingSupervisor();
    const { run, release } = await heldParent();
    const clock = idleClock();
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['feedback', 'merge_blocked'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    release();

    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && manager.isActive(run.id));
    expect(semaphore.busy()).toBe(0); // slotless park-release!

    // Verify non-blocking conversation input: an incoming message admits while the standing watch stays open unchanged.
    const msgId = '44444444-4444-4444-8444-444444444444';
    store.commitAgentInputs(run.id, [...(store.getRun(run.id)?.agentInputs ?? []), {
      id: msgId, text: 'peer update while watching', parentRunId: run.id,
      createdAt: isoOffset(0), source: WAIT_SOURCE.agent,
      conversation: { senderRunId: '55555555-5555-4555-8555-555555555555', recipientRunId: run.id, kind: 'progress' },
    }]);
    manager.deliverConversationInput(run.id);
    await until(() => Boolean(store.getRun(run.id)?.agentInputs?.find(i => i.id === msgId)?.deliveredAt));
    expect(prEntries(run.id)).toMatchObject([{ id: entry.id, watchId: entry.watchId, phase: WAIT_PHASE.open }]);
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && manager.isActive(run.id));

    // Idle-close after IDLE_TIMEOUT_MS (15 min) while standing watch stays open.
    await clock.advance(IDLE_TIMEOUT_MS);
    await until(() => !manager.isActive(run.id));
    expect(store.getRun(run.id)).toMatchObject({ status: RUN_STATUS.waiting });
    expect(store.getRun(run.id)?.error).toBeUndefined();
    expect(prEntries(run.id)).toMatchObject([{ id: entry.id, watchId: entry.watchId, phase: WAIT_PHASE.open }]);

    // Trigger fires while session is closed: atomic resolve + successor open entry + parked-wake resume!
    const resumed = vi.spyOn(manager, 'continueRun');
    let committedWaits: Wait[] | undefined;
    const stopObserve = onRunWrite(store.lifecycle, row => {
      if (row.id === run.id && row.waits?.some(w => w.id === entry.id && w.phase === WAIT_PHASE.resolved)) {
        committedWaits = [...row.waits];
      }
    });
    script.settleNext(makeFeedbackOutcome(entry, 'IC_wake_1'));

    await until(() => store.getRun(run.id)?.lastWaits?.some(w => w.id === entry.id && w.phase === WAIT_PHASE.delivered) === true);
    stopObserve();

    // Verify atomic commit wrote BOTH resolved entry and open successor with the same watchId!
    expect(committedWaits?.find(w => w.id === entry.id)?.phase).toBe(WAIT_PHASE.resolved);
    const successor = committedWaits?.find((w): w is PrWaitEntry => w.kind === WAIT_KIND.pr && w.phase === WAIT_PHASE.open);
    expect(successor).toMatchObject({ watchId: entry.watchId, watchWakeCount: 1, phase: WAIT_PHASE.open });
    expect(successor?.id).not.toBe(entry.id);
    expect(resumed).toHaveBeenCalledWith(run.id, { waitWake: true }, true);
    expect(script.watched.at(-1)?.id).toBe(successor?.id);
  });

  // hearsay-tools/squawk#5866
  it('gives a standing watch note back at every wake, across an update, a successor and a restart', async () => {
    const script = installStandingSupervisor();
    const { run, release } = await heldParent();
    const register = async (extra: { note?: string; wake_on: Array<'feedback' | 'merge_blocked'> }) => {
      const { wake_on, ...note } = extra;
      return await manager.registerWait(run.id, { kind: WAIT_KIND.pr, pr, watch: { wake_on }, ...note }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    };
    const noteOfWake = (id: string) => store.getRun(run.id)?.agentInputs?.find(input => input.id === id)?.text.match(/\nYour note: (.*)$/)?.[1];
    const openWatch = () => prEntries(run.id).find(wait => wait.phase === WAIT_PHASE.open)!;
    const wake = async (commentId: string) => {
      const wait = openWatch();
      script.settleNext(makeFeedbackOutcome(wait, commentId));
      await until(() => store.getRun(run.id)?.lastWaits?.some(entry => entry.id === wait.id && entry.phase === WAIT_PHASE.delivered) === true);
      return noteOfWake(wait.id);
    };
    const first = await register({ note: 'answer the review', wake_on: ['feedback'] });
    expect(await register({ wake_on: ['feedback', 'merge_blocked'] })).toMatchObject({ id: first.id, note: 'answer the review' });
    expect(await register({ note: 'answer the review, then report', wake_on: ['feedback'] })).toMatchObject({ id: first.id });
    // Each update started a new watch: these settle the watches that ended with it.
    for (const replaced of script.watched.slice(0, -1)) script.settleNext(makeFeedbackOutcome(replaced, 'IC_replaced'));
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    expect(await wake('IC_note_1')).toBe('answer the review, then report');
    expect(await wake('IC_note_2')).toBe('answer the review, then report');
    store.persistence.flush();
    await restart(false, readPersistedRuns(join(root, '.ai/squawk')));
    expect(openWatch()).toMatchObject({ watchId: first.watchId, watchWakeCount: 2, note: 'answer the review, then report' });
  });

  it('recovers persisted chained successor across restart with zero duplicate deliveries and refuses foreign-owner writes (Table 3)', async () => {
    const script = installStandingSupervisor();
    const { run, release } = await heldParent();
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['feedback', 'merge_blocked'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);

    // Trigger commits resolved + open successor; then restart from disk.
    script.settleNext(makeFeedbackOutcome(entry, 'IC_restart_1'));
    await until(() => store.getRun(run.id)?.lastWaits?.some(w => w.id === entry.id && w.phase === WAIT_PHASE.delivered) === true);
    const openBefore = prEntries(run.id).find(w => w.phase === WAIT_PHASE.open)!;
    expect(openBefore).toMatchObject({ watchId: entry.watchId, watchWakeCount: 1 });
    store.persistence.flush();

    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    await restart(false, disk);
    expect(manager.isActive(run.id)).toBe(false);
    const reloaded = prEntries(run.id).find(w => w.phase === WAIT_PHASE.open);
    expect(reloaded).toMatchObject({ id: openBefore.id, watchId: entry.watchId, watchWakeCount: 1 });
    expect(reloaded?.seenCursor?.commentIds).toContain('IC_restart_1');
    expect(store.getRun(run.id)?.agentInputs?.filter(i => i.id === entry.id)).toHaveLength(1);

    // Foreign RunStore cannot mutate a family owned by this process (RunWriteRefusedError).
    const foreign = RunStore.open(join(root, '.ai/squawk'), { keepLive: true });
    try {
      expect(foreign.claims.runOwnership(run.id)).toBe('foreign');
      expect(() => foreign.commitOutcome(run.id, { kind: 'cancelled', waitIds: [openBefore.id] })).toThrow(RunWriteRefusedError);
    } finally {
      foreign.close();
    }
  });

  it('preserves SC2 (schema 18, zero extra keys on one-shot waits) and migrates saved legacy until: merge_or_blocked runs on read', async () => {
    expect(RUN_DATABASE_SCHEMA_VERSION).toBe(18);
    const t0 = isoOffset(-3_600_000);
    const t1 = isoOffset(-1_800_000);
    const t2 = isoOffset(-1_500_000);
    const t3 = isoOffset(0);
    const t4 = isoOffset(1_800_000);
    const legacyWaitEntry = {
      id: '22222222-2222-4222-8222-222222222222', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      registeredAt: t3, deadline: t4, phase: WAIT_PHASE.open,
      turnId: 't1', prUrl: pr, repository: identity.repository, prNumber: identity.prNumber, headSha: identity.headSha,
      generation: 'g1', timeoutSeconds: 1800, until: 'merge_or_blocked', wakeOnConflict: true,
    };
    const legacyRow: Record<string, unknown> = {
      id: '11111111-1111-4111-8111-111111111111', title: 'legacy', workflow: 'quick-task', task: 't',
      status: RUN_STATUS.waiting, createdAt: t0, tokensUsed: 0, archived: false, steps: [],
      waits: [{ ...legacyWaitEntry }],
      lastWaits: [{ ...legacyWaitEntry, id: '33333333-3333-4333-8333-333333333333', registeredAt: t0, deadline: t1, phase: WAIT_PHASE.delivered, deliveredAt: t2, turnId: 't0', generation: 'g0' }],
      waitRegistrations: [{
        operationId: '66666666-6666-4666-8666-666666666666', requestHash: 'a'.repeat(64),
        deduplicated: false, wait: { ...legacyWaitEntry },
      }],
    };
    const parsedRuns = parseRunRecords([structuredClone(legacyRow)]);
    expect(parsedRuns.success).toBe(true);
    const parsedRun = parsedRuns.success ? parsedRuns.data[0] : undefined;
    expect((parsedRun?.waits?.[0] as PrWaitEntry | undefined)?.until).toBe('merge');
    expect((parsedRun?.lastWaits?.[0] as PrWaitEntry | undefined)?.until).toBe('merge');
    expect((parsedRun?.waitRegistrations?.[0]?.wait as PrWaitEntry | undefined)?.until).toBe('merge');
    upgradeLegacyWaits(legacyRow);
    expect((legacyRow.waits as PrWaitEntry[])[0]?.until).toBe('merge');
    expect(waitingOnSchema.parse({
      kind: WAIT_KIND.pr, until: 'merge_or_blocked', waitId: '22222222-2222-4222-8222-222222222222',
      prUrl: pr, repository: identity.repository, prNumber: identity.prNumber, deadline: t4,
    })).toMatchObject({ kind: WAIT_KIND.pr, until: 'merge' });

    // One-shot PR wait carries zero standing-watch keys.
    installStandingSupervisor();
    const run = await parent();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting);
    const oneShot = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, until: 'merge', timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    expect(oneShot).not.toHaveProperty('watchId');
    expect(oneShot).not.toHaveProperty('wakeOn');
    expect(oneShot).not.toHaveProperty('seenCursor');
    expect(hasPrWait(store.getRun(run.id)!)).toBe(true); // one-shot still holds conversation input!
  });

  it('keeps standing watches slotless with checks_settled pending and retains 16-watch slot across checkpoint retry', async () => {
    let releaseConflict15: (() => void) | undefined;
    let conflictTriggered = false;
    const port: PrWaitPort = {
      forge: 'github', label: 'GitHub',
      resolve: async url => {
        const num = Number(url.split('/').pop());
        return { prUrl: url, repository: identity.repository, prNumber: num, headSha: identity.headSha };
      },
      readPullRequest: async () => ({ headSha: identity.headSha, state: 'OPEN' }),
      readChecks: async () => ({
        headSha: identity.headSha,
        checks: [{ name: 'ci', state: 'IN_PROGRESS', bucket: 'pending', link: '', required: true }],
      }),
      readLifecycle: async () => ({
        headSha: identity.headSha, state: 'OPEN', isDraft: false, baseRefName: 'main', reviewDecision: 'NONE',
        mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false },
      }),
      readFeedback: async (id, sig) => {
        if (id.prNumber === 100 + STANDING_WATCH_LIMIT - 1 && !conflictTriggered) {
          await new Promise<void>(resolve => {
            sig.addEventListener('abort', () => resolve(), { once: true });
            releaseConflict15 = () => { conflictTriggered = true; resolve(); };
          });
        }
        const mergeable = id.prNumber === 100 + STANDING_WATCH_LIMIT - 1 && conflictTriggered ? 'CONFLICTING' as const : 'MERGEABLE' as const;
        return {
          lifecycle: {
            headSha: identity.headSha, state: 'OPEN', isDraft: false, baseRefName: 'main', reviewDecision: 'NONE',
            mergeable, mergeStateStatus: 'CLEAN', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false },
          },
          fingerprint: { digest: `d_${id.prNumber}`, reviewDecision: 'NONE', reviewThreadsTotal: 0, unresolvedThreads: 0, outdatedThreads: 0, reviewThreads: [], reviews: [], commentsTotal: 0, commentIds: [] },
          changed: false,
        };
      },
    };
    const realSup = new CiWatcherSupervisor({ port });
    externalResource.supervisor = realSup;
    manager.dispose();
    reopenRuntime();

    const { run, release } = await heldParent();
    const gen = toolGenerationOf(run.id);
    const entries: PrWaitEntry[] = [];
    for (let i = 0; i < STANDING_WATCH_LIMIT; i++) {
      const wakeOn = i === 0 ? ['checks_settled', 'feedback'] as const
        : i === STANDING_WATCH_LIMIT - 1 ? ['feedback', 'conflict'] as const
          : ['feedback'] as const;
      entries.push(await manager.registerWait(run.id, {
        kind: WAIT_KIND.pr, pr: `https://github.com/acme/repo/pull/${100 + i}`,
        watch: { wake_on: [...wakeOn] }, timeout_seconds: 1800,
      }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry);
    }
    // Plural /pulls/N spelling at the 16-watch cap refreshes the existing watch instead of failing with capacity.
    const refreshedPlural = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr: 'https://github.com/acme/repo/pulls/100',
      watch: { wake_on: ['checks_settled', 'feedback'] }, timeout_seconds: 2400,
    }, WAIT_VIA.squawk_wait, gen) as PrWaitEntry;
    expect(refreshedPlural.id).toBe(entries[0]!.id);
    expect(refreshedPlural.watchId).toBe(entries[0]!.watchId);
    expect(refreshedPlural.timeoutSeconds).toBe(2400);
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    release();
    await until(() => store.getRun(run.id)?.status === RUN_STATUS.waiting && manager.isActive(run.id));
    // Cluster 1: consistently slotless even when checks_settled is armed with pending checks.
    expect(semaphore.busy()).toBe(0);
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    expect(realSup.canRegisterStandingWatch()).toBe(false);

    // Fail the nonterminal successor checkpoint once so WaitEngine schedules its 1 s retry; slot MUST stay reserved!
    let failedOnce = false;
    const origCommit = store.commitOutcome.bind(store);
    const commitSpy = vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcome, opts) => {
      if (!failedOnce && 'kind' in outcome && outcome.kind === 'wait-resolved') {
        failedOnce = true;
        throw new Error('simulated transient checkpoint failure');
      }
      return origCommit(id, outcome, opts);
    });
    const w15 = entries[STANDING_WATCH_LIMIT - 1]!;
    releaseConflict15!();
    await until(() => failedOnce);
    await Promise.resolve();
    // During the 1 s retry window, 17th watch is still refused capacity!
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    expect(realSup.canRegisterStandingWatch()).toBe(false);
    await expect(realSup.resolveStanding('https://github.com/acme/repo/pull/999', ['feedback'])).rejects.toMatchObject({ code: 'capacity' });

    // 1 s retry commits and arms the successor onto the retained slot!
    await until(() => prEntries(run.id).some(w => w.watchId === w15.watchId && w.id !== w15.id && w.phase === WAIT_PHASE.open));
    commitSpy.mockRestore();
    const succ = prEntries(run.id).find(w => w.watchId === w15.watchId && w.phase === WAIT_PHASE.open)!;
    expect(succ.watchWakeCount).toBe(1);
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);

    // Cancelling the chain releases the slot cleanly.
    expect(manager.cancelWait(run.id, succ.id, toolGenerationOf(run.id))).toEqual({ cancelled: true });
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT - 1);
    expect(realSup.canRegisterStandingWatch()).toBe(true);

    // 5a: Disposing WaitEngine/RunManager during a pending checkpoint retry frees all 16-watch slots while preserving saved waits.
    const w14 = entries[STANDING_WATCH_LIMIT - 2]!;
    let retryFailDisposed = false;
    const retrySpy = vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcome, opts) => {
      if ('kind' in outcome && outcome.kind === 'wait-resolved') {
        retryFailDisposed = true;
        throw new Error('transient failure before dispose');
      }
      return origCommit(id, outcome, opts);
    });
    const wNew = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr: `https://github.com/acme/repo/pull/${100 + STANDING_WATCH_LIMIT - 1}`,
      watch: { wake_on: ['feedback', 'conflict'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    await until(() => retryFailDisposed);
    expect(realSup.activeStandingWatchCount()).toBe(STANDING_WATCH_LIMIT);
    const savedOpenBeforeDispose = prEntries(run.id).length;
    manager.dispose();
    retrySpy.mockRestore();
    expect(realSup.activeStandingWatchCount()).toBe(0);
    expect(realSup.canRegisterStandingWatch()).toBe(true);
    expect(prEntries(run.id).length).toBe(savedOpenBeforeDispose);

    // 5b: cancelAll (Stop) frees the 16-watch slot even when cancellation persistence fails and stored waits remain open.
    const realSup2 = new CiWatcherSupervisor({ port });
    externalResource.supervisor = realSup2;
    reopenRuntime();
    await manager.recover();
    await until(() => realSup2.activeStandingWatchCount() > 0);
    const origCommit2 = store.commitOutcome.bind(store);
    const failCancelSpy = vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcome, opts) => {
      if ('kind' in outcome && outcome.kind === 'cancelled') throw new Error('store unavailable on stop');
      return origCommit2(id, outcome, opts);
    });
    manager.cancel(run.id);
    failCancelSpy.mockRestore();
    expect(realSup2.activeStandingWatchCount()).toBe(0);
    expect(realSup2.canRegisterStandingWatch()).toBe(true);
    expect(prEntries(run.id).some(w => w.phase === WAIT_PHASE.open)).toBe(true);
    expect(w14.watchId).toBeDefined();
    expect(wNew.watchId).toBeDefined();
  });

  it('writes a run note when the watch follows a new head, and none for progress on the same head', async () => {
    const script = installStandingSupervisor();
    const { run, release } = await heldParent();
    const entry = await manager.registerWait(run.id, {
      kind: WAIT_KIND.pr, pr, watch: { wake_on: ['check_failed'] }, timeout_seconds: 1800,
    }, WAIT_VIA.squawk_wait, toolGenerationOf(run.id)) as PrWaitEntry;
    release();
    await until(() => script.hosts.length > 0);
    const persist = script.hosts.at(-1)!.onPersistProgress!;
    const summary = {
      state: 'OPEN' as const, isDraft: false, headSha: entry.headSha, baseRefName: 'main',
      reviewDecision: 'NONE' as const, unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
      isInMergeQueue: false, autoMergeEnabled: false, observedAt: isoOffset(0),
    };
    const notes = () => store.eventLog.readEvents(run.id).map(event => String(event.message ?? '')).filter(m => m.startsWith('PR watch '));
    persist({ lastObservedAt: isoOffset(0), lastObservationSummary: summary });
    expect(notes()).toEqual([]);
    const next = 'c'.repeat(40);
    persist({ headSha: next, lastObservedAt: isoOffset(0), lastObservationSummary: { ...summary, headSha: next } });
    expect(prEntries(run.id).find(w => w.id === entry.id)?.headSha).toBe(next);
    expect(notes()).toEqual([`PR watch acme/repo#12 now follows head ccccccc (was aaaaaaa): the new head is a commit of this task's worktree`]);
  });
});
