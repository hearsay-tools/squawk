// real-clock: fixed ISO timestamps and direct coordinator ticks only.
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MergedPullRequest, SupervisorCard } from '@open-mercato/cezar-contract';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { CardForgeServices } from '../core/card-kind-registry.ts';
import { ForgeRateLimitedError, type ForgeDefinition, type ForgePrMergeState, type ForgePrMergeStateResult } from '../core/forge-registry.ts';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import { closeClaimSession, openClaimSession } from '../runs/run-claims.ts';
import { RunDatabase } from '../runs/run-database.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { CardController } from '../workflows/run/card-controller.ts';
import { cardAutoClearNoticeId } from '../workflows/run/card-helpers.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import { WAIT_KINDS } from '../workflows/run/wait-kinds.ts';
import { applyBlockedClearToRun, CardAutoClearCoordinator } from './card-auto-clear.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const PR_URL = (n: number) => `https://github.com/hearsay-tools/squawk/pull/${n}`;
const MERGED_AT = '2026-12-07T12:00:00.000Z';

function makeCard(n: number, extra: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id: UUID(n),
    kind: 'merge_pr',
    authority: 'operator',
    blocking: false,
    notify: 'while-open',
    phase: CARD_OPEN,
    title: `Card ${n}`,
    payload: { prUrl: PR_URL(n) },
    pr: { owner: 'hearsay-tools', repo: 'squawk', number: n },
    createdAt: '2026-12-07T10:00:00.000Z',
    updatedAt: '2026-12-07T10:00:00.000Z',
    createdByRunId: UUID(1),
    ...extra,
  };
}

function mergeState(number: number, overrides: Partial<ForgePrMergeState> = {}): ForgePrMergeState {
  return {
    number, url: PR_URL(number), title: 'Fix', state: 'open', isDraft: false,
    headRef: 'feature', headSha: 'a'.repeat(40), baseRef: 'main', mergeable: 'mergeable',
    reviewDecision: 'approved', eligibility: 'ready', canMerge: true, canOverride: false, blockers: [],
    checks: [{ name: 'ci', state: 'passing', required: true }], methods: ['squash'], defaultMethod: 'squash',
    ...overrides,
  };
}

/** Forge services whose `prMergeState` answers from `read(number)`; a thrown error stands for a failed GitHub read. */
function scriptedForge(read: (number: number) => ForgePrMergeStateResult): { services: CardForgeServices; calls: number[] } {
  const calls: number[] = [];
  const client = {
    detect: async () => ({ available: true as const }),
    webUrl: () => null,
    prMergeState: async (number: number) => { calls.push(number); return read(number); },
    mergePR: async () => ({ merged: false as const, status: 409 as const, error: 'unused' }),
  };
  return {
    calls,
    services: {
      resolveProjectForge: async () => ({
        forge: { id: 'github', label: 'GitHub' } as unknown as ForgeDefinition,
        remote: { host: 'github.com', owner: 'hearsay-tools', repo: 'squawk' },
        login: undefined,
        client: client as never,
      }),
      getBranchHead: async () => undefined,
      lookupMergedPullRequests: async () => [],
    },
  };
}

describe('PR-merge auto-clear sweep and archiveOnMerge card-PR matching', () => {
  let rootDir: string;
  let dataDir: string;
  let store: RunStore;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'hsq-card-autoclear-'));
    dataDir = join(rootDir, '.ai', 'squawk');
    store = RunStore.open(dataDir, { keepLive: true });
  });

  afterEach(() => {
    store.close();
    rmSync(rootDir, { recursive: true, force: true });
  });

  function attachWorker(root: RunRecord, cards: SupervisorCard[], status: RunRecord['status'] = RUN_STATUS.done): RunRecord {
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, {
      supervisorRunId: root.id,
      delegation: {
        role: 'worker', parentRunId: root.id, permissions: [],
        workspace: { ownerRunId: worker.id, resourceId: UUID(90), kind: 'owned-isolated', path: rootDir, branch: 'b', baselineSha: 'a'.repeat(40) },
      },
      cards,
    });
    setRunStatus(store, worker.id, status);
    return store.getRun(worker.id)!;
  }

  it('auto-clears open merge_pr and PR-linked manual cards on live & done roots/workers independently of archiveOnMerge, notifying only live while-open tasks and never continuing settled runs', async () => {
    // 1. Live running root with merge_pr (while-open), manual PR (never), and submitting merge_pr (must not be clobbered)
    const liveRoot = store.createRun({ title: 'live-root', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, liveRoot.id, RUN_STATUS.running);
    store.updateRun(liveRoot.id, {
      cards: [
        makeCard(101, { kind: 'merge_pr', notify: 'while-open' }),
        makeCard(102, { kind: 'manual', authority: 'supervisor', notify: 'never', payload: { prUrl: '', url: PR_URL(102) }, pr: undefined }),
        makeCard(103, { kind: 'merge_pr', phase: 'submitting', submitToken: UUID(500) }),
      ],
    });

    // 2. Cold done root with notify: 'always' (must clear silently, NEVER Continue)
    const doneRoot = store.createRun({ title: 'done-root', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(doneRoot.id, { cards: [makeCard(104, { notify: 'always' })] });
    setRunStatus(store, doneRoot.id, RUN_STATUS.done);

    // 3. Live waiting root with blocking merge_pr card + open card barrier wait
    const waitingRoot = store.createRun({ title: 'waiting-root', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, waitingRoot.id, RUN_STATUS.waiting);
    const waitEntry = WAIT_KINDS.card.entry('turn-1', [UUID(105)]);
    const blkCard = makeCard(105, { blocking: true, notify: 'while-open', waitId: waitEntry.id });
    store.updateRun(waitingRoot.id, { cards: [blkCard] });
    store.commitWait(waitingRoot.id, waitEntry);

    // 4. Worker under doneRoot with PR-linked manual card
    const worker = attachWorker(doneRoot, [makeCard(106, { kind: 'manual', authority: 'supervisor', notify: 'always', payload: { url: PR_URL(106) }, pr: undefined })]);

    store.persistence.flush();
    expect(store.queries.listOpenCardAutoClearCandidates(0, 64).items.map((c) => c.id)).toEqual(
      expect.arrayContaining([liveRoot.id, doneRoot.id, waitingRoot.id, worker.id]),
    );

    const delivered: string[] = [];
    const reconciledBlocking: Array<{ runId: string; ids: readonly string[] }> = [];
    const lookup = vi.fn(async (): Promise<MergedPullRequest[]> => [
      { owner: 'hearsay-tools', repo: 'squawk', number: 101, mergedAt: MERGED_AT },
      { owner: 'hearsay-tools', repo: 'squawk', number: 102, mergedAt: MERGED_AT },
      { owner: 'hearsay-tools', repo: 'squawk', number: 103, mergedAt: MERGED_AT },
      { owner: 'hearsay-tools', repo: 'squawk', number: 104, mergedAt: MERGED_AT },
      { owner: 'hearsay-tools', repo: 'squawk', number: 105, mergedAt: MERGED_AT },
      { owner: 'hearsay-tools', repo: 'squawk', number: 106, mergedAt: MERGED_AT },
    ]);

    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup,
      activeManager: () => ({
        deliverConversationInput: (id) => delivered.push(id),
        reconcileAutoClearedCards: (runId, ids) => reconciledBlocking.push({ runId, ids }),
      }),
    });

    await coordinator.tick();

    // Live root: 101 & 102 cleared, 103 still submitting; only 101 (while-open) produced a lifecycle notice
    const liveAfter = store.getRun(liveRoot.id)!;
    expect(liveAfter.cards?.find((c) => c.id === UUID(101))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(liveAfter.cards?.find((c) => c.id === UUID(102))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(liveAfter.cards?.find((c) => c.id === UUID(103))).toMatchObject({ phase: 'submitting', submitToken: UUID(500) });
    expect(liveAfter.agentInputs?.map((i) => i.id)).toEqual([cardAutoClearNoticeId(liveRoot.id, UUID(101))]);
    expect(liveAfter.agentInputs?.[0]?.source).toBe('lifecycle');
    expect(delivered).toContain(liveRoot.id);

    // Done root & worker: cleared silently, stay done, zero notices, zero continuation
    const doneAfter = store.getRun(doneRoot.id)!;
    expect(doneAfter.status).toBe(RUN_STATUS.done);
    expect(doneAfter.cards?.find((c) => c.id === UUID(104))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(doneAfter.agentInputs ?? []).toHaveLength(0);
    expect(doneAfter.continuationMessage).toBeUndefined();
    const workerAfter = store.getRun(worker.id)!;
    expect(workerAfter.cards?.find((c) => c.id === UUID(106))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(workerAfter.agentInputs ?? []).toHaveLength(0);

    // Waiting root with blocking card: cleared, barrier detached, lifecycle notice delivered
    expect(store.getRun(waitingRoot.id)?.cards?.find((c) => c.id === blkCard.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(reconciledBlocking).toEqual([{ runId: waitingRoot.id, ids: [blkCard.id] }]);
    expect(store.getRun(waitingRoot.id)?.agentInputs?.map((i) => i.id)).toEqual([cardAutoClearNoticeId(waitingRoot.id, blkCard.id)]);
  });

  it('clears an open merge card after two blocked re-checks in a row, never on a flap, an error or a submitting card', async () => {
    const run = store.createRun({ title: 'recheck', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, {
      cards: [
        makeCard(401),
        makeCard(402, { phase: 'submitting', submitToken: UUID(510) }),
        makeCard(403),
        makeCard(404, { key: 'updated' }),
        makeCard(405),
      ],
    });
    const failing = mergeState(0, { checks: [{ name: 'ci', state: 'failing', required: true }] });
    // Per tick, per PR: 'blocked', 'ok' or 'error'.
    const script: Record<number, Array<'blocked' | 'ok' | 'error'>> = {
      401: ['blocked', 'blocked'],
      402: ['blocked', 'blocked', 'blocked'],
      403: ['blocked', 'ok', 'blocked'],
      404: ['blocked', 'blocked', 'blocked'],
      405: ['blocked', 'blocked', 'ok'],
    };
    let round = 0;
    const forge = scriptedForge((number) => {
      const step = script[number]?.[round] ?? 'ok';
      if (step === 'error') throw new Error('GitHub 502');
      return { available: true, mergeState: step === 'blocked' ? { ...failing, number, url: PR_URL(number) } : mergeState(number) };
    });
    const delivered: string[] = [];
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup: vi.fn(async (): Promise<MergedPullRequest[]> => []),
      activeManager: () => ({ deliverConversationInput: (id) => delivered.push(id) }),
      forge: () => forge.services,
    });
    const card = (n: number) => store.getRun(run.id)?.cards?.find((c) => c.id === UUID(n));

    await coordinator.tick();
    expect(card(401)?.phase).toBe('open');
    // The agent updates card 404 between rounds, and a submit of card 405 ends open: their streaks restart.
    const written: Record<string, Partial<SupervisorCard>> = { [UUID(404)]: { updatedAt: '2026-12-07T11:00:00.000Z' }, [UUID(405)]: { touchedAt: '2026-12-07T11:00:00.000Z' } };
    store.updateRun(run.id, { cards: store.getRun(run.id)!.cards!.map((c) => ({ ...c, ...written[c.id] })) });

    round = 1;
    await coordinator.tick();
    expect(card(401)).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear', outcomeSummary: 'Waiting for all CI checks on the current PR head to pass.' });
    expect(card(403)?.phase).toBe('open');
    expect(card(404)?.phase).toBe('open');
    expect(card(405)?.phase).toBe('open');
    const notices = store.getRun(run.id)?.agentInputs ?? [];
    expect(notices.map((input) => input.id)).toEqual([cardAutoClearNoticeId(run.id, UUID(401))]);
    expect(notices[0]?.text).toBe('Pull request hearsay-tools/squawk#401 can no longer merge: Waiting for all CI checks on the current PR head to pass. Its supervisor card "Card 401" (merge_pr, id: 00000000-0000-4000-8000-000000000401) was auto-cleared.');
    expect(delivered).toEqual([run.id]);

    // Round 3: 403 is blocked once after a flap; 404 reaches two reads since its update. Then a GitHub error resets a streak.
    round = 2;
    await coordinator.tick();
    expect(card(403)?.phase).toBe('open');
    expect(card(404)).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    script[403] = ['blocked', 'ok', 'blocked', 'error', 'blocked'];
    round = 3;
    await coordinator.tick();
    round = 4;
    await coordinator.tick();
    expect(card(403)?.phase).toBe('open');

    // A submitting card is never read and never cleared.
    expect(forge.calls).not.toContain(402);
    expect(card(402)).toMatchObject({ phase: 'submitting', submitToken: UUID(510) });
    expect(store.getRun(run.id)?.agentInputs?.map((input) => input.id)).toEqual([
      cardAutoClearNoticeId(run.id, UUID(401)),
      cardAutoClearNoticeId(run.id, UUID(404)),
    ]);
  });

  it('writes a clear before a later failed read, breaks streaks on any failed round, and caps reads per tick', async () => {
    const run = store.createRun({ title: 'recheck-rounds', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, { cards: [makeCard(601), makeCard(602)] });
    const failing = mergeState(0, { checks: [{ name: 'ci', state: 'failing', required: true }] });
    const script: Record<number, Array<'blocked' | 'error'>> = {
      601: ['blocked', 'blocked'],
      602: ['blocked', 'error', 'blocked', 'blocked', 'blocked', 'blocked'],
    };
    let round = 0;
    const forge = scriptedForge((number) => {
      if ((script[number]?.[round] ?? 'blocked') === 'error') throw new Error('GitHub 502');
      return { available: true, mergeState: { ...failing, number, url: PR_URL(number) } };
    });
    const lookup = vi.fn(async (): Promise<MergedPullRequest[]> => []);
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup,
      forge: () => forge.services,
    });
    const card = (n: number) => store.getRun(run.id)?.cards?.find((c) => c.id === UUID(n));

    await coordinator.tick();
    round = 1;
    await coordinator.tick();
    // 601 (read first: both hold a streak, 601 was read first) clears before 602's read fails.
    expect(card(601)?.phase).toBe('cleared');
    expect(card(602)?.phase).toBe('open');
    round = 2;
    await coordinator.tick();
    expect(card(602)?.phase).toBe('open');
    // A failed merged-PR lookup breaks the streak too (a rate limit, so no time-based back-off skips the next ticks).
    lookup.mockRejectedValueOnce(new ForgeRateLimitedError('rate limited'));
    round = 3;
    await coordinator.tick();
    round = 4;
    await coordinator.tick();
    expect(card(602)?.phase).toBe('open');
    round = 5;
    await coordinator.tick();
    expect(card(602)?.phase).toBe('cleared');

    // Ten open merge cards: one round reads eight.
    const many = store.createRun({ title: 'many', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, many.id, RUN_STATUS.running);
    store.updateRun(many.id, { cards: Array.from({ length: 4 }, (_, i) => makeCard(610 + i)) });
    const more = store.createRun({ title: 'more', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, more.id, RUN_STATUS.running);
    store.updateRun(more.id, { cards: Array.from({ length: 4 }, (_, i) => makeCard(620 + i)) });
    const third = store.createRun({ title: 'third', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, third.id, RUN_STATUS.running);
    store.updateRun(third.id, { cards: [makeCard(630), makeCard(631)] });
    const tenIds = [610, 611, 612, 613, 620, 621, 622, 623, 630, 631];
    const clearedCount = () => [many, more, third].flatMap((r) => store.getRun(r.id)?.cards ?? [])
      .filter((c) => tenIds.includes(Number(c.id.slice(-3))) && c.phase === 'cleared').length;
    forge.calls.length = 0;
    await coordinator.tick();
    expect(forge.calls).toHaveLength(8);
    // Streak holders are read first, so the same eight clear on the next tick.
    const firstRound = [...forge.calls];
    forge.calls.length = 0;
    await coordinator.tick();
    expect(forge.calls.sort()).toEqual(firstRound.sort());
    expect(clearedCount()).toBe(8);
    // Then the two never-read cards get their reads.
    forge.calls.length = 0;
    await coordinator.tick();
    expect(forge.calls.sort()).toEqual(tenIds.filter((id) => !firstRound.includes(id)));
    await coordinator.tick();
    expect(clearedCount()).toBe(10);
  });

  it('keeps the streak when the clear write is refused, so the next blocked read clears', async () => {
    const run = store.createRun({ title: 'refused-write', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, { cards: [makeCard(801)] });
    const forge = scriptedForge((number) => ({
      available: true,
      mergeState: mergeState(number, { checks: [{ name: 'ci', state: 'failing', required: true }] }),
    }));
    let storeEntries = 0;
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      // Store entries per tick: collect, read targets, then the clear. The first clear (entry 5) is refused.
      withStore: async (_project, work) => {
        const refused = ++storeEntries === 5;
        return work(store, () => !refused);
      },
      lookup: vi.fn(async (): Promise<MergedPullRequest[]> => []),
      forge: () => forge.services,
    });
    await coordinator.tick();
    await coordinator.tick();
    expect(forge.calls).toEqual([801, 801]);
    expect(store.getRun(run.id)?.cards?.[0]?.phase).toBe('open');
    await coordinator.tick();
    expect(forge.calls).toEqual([801, 801, 801]);
    expect(store.getRun(run.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
  });

  it('goes on with the round after a failed read, so a card that always fails does not stop others', async () => {
    const run = store.createRun({ title: 'failing-first', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    // 851 always fails. Round 1 reads in store order; in round 2 852 holds a count of 1 and goes first.
    store.updateRun(run.id, { cards: [makeCard(851), makeCard(852)] });
    const forge = scriptedForge((number) => {
      if (number === 851) throw new Error('GitHub 502');
      return { available: true, mergeState: mergeState(number, { checks: [{ name: 'ci', state: 'failing', required: true }] }) };
    });
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup: vi.fn(async (): Promise<MergedPullRequest[]> => []),
      forge: () => forge.services,
    });
    await coordinator.tick();
    await coordinator.tick();
    expect(forge.calls).toEqual([851, 852, 852, 851]);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(852))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(851))?.phase).toBe('open');
  });

  it('resets a card whose read outlasts the tick, so it cannot keep the cards behind it from being read', async () => {
    const run = store.createRun({ title: 'slow-read', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, { cards: [makeCard(861), makeCard(862)] });
    let round = 0;
    let coordinator: CardAutoClearCoordinator | undefined;
    const forge = scriptedForge((number) => {
      // From round 2 on, 861's read outlasts the tick (the tick goes stale while it runs).
      if (number === 861 && round >= 1) coordinator!.invalidate();
      const blocked = number === 861 || round >= 2;
      return { available: true, mergeState: blocked ? mergeState(number, { checks: [{ name: 'ci', state: 'failing', required: true }] }) : mergeState(number) };
    });
    coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup: vi.fn(async (): Promise<MergedPullRequest[]> => []),
      forge: () => forge.services,
    });
    // Round 1: 861 blocked (count 1), 862 mergeable. Round 2: 861 is first and its read goes stale.
    await coordinator.tick();
    round = 1;
    await coordinator.tick();
    expect(forge.calls).toEqual([861, 862, 861]);
    // 861 lost its priority, so 862 (read least recently) goes first in round 3, and clears in round 4.
    round = 2;
    await coordinator.tick();
    expect(forge.calls[3]).toBe(862);
    round = 3;
    await coordinator.tick();
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(862))).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(861))?.phase).toBe('open');
  });

  it('does not clear a card that left open or changed after its read', () => {
    const run = store.createRun({ title: 'guard', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    const read = makeCard(701);
    store.updateRun(run.id, { cards: [{ ...read, updatedAt: '2026-12-07T11:00:00.000Z' }, makeCard(702, { phase: 'submitting', submitToken: UUID(720) })] });
    const blocked = (card: SupervisorCard) => ({ runId: run.id, card, prKey: `hearsay-tools/squawk#${card.pr!.number}`, reason: 'Checks failed.' });
    expect(applyBlockedClearToRun(store, run.id, [blocked(read), blocked(makeCard(702))])).toBe(0);
    expect(store.getRun(run.id)?.cards?.map((c) => c.phase)).toEqual(['open', 'submitting']);

    // A submit that ended open keeps the content version, and still outdates a read that began before it.
    store.updateRun(run.id, { cards: [{ ...read, touchedAt: '2026-12-07T11:00:00.000Z' }] });
    expect(applyBlockedClearToRun(store, run.id, [blocked(read)])).toBe(0);
    expect(applyBlockedClearToRun(store, run.id, [blocked(store.getRun(run.id)!.cards![0]!)])).toBe(1);
  });

  it('retains deliveryPending on full inbox, delivers when drained, and clears silently on done without Continue', async () => {
    const fullRun = store.createRun({ title: 'full-inbox', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, fullRun.id, RUN_STATUS.running);
    const fullCard = makeCard(107, { notify: 'while-open' });
    store.updateRun(fullRun.id, { cards: [fullCard] });
    const fullInputs = Array.from({ length: INBOX_LIMIT }, (_, i) => ({
      id: UUID(700 + i), source: 'lifecycle' as const, parentRunId: fullRun.id, text: `msg ${i}`, createdAt: '2026-12-07T10:00:00.000Z',
    }));
    store.commitAgentInputs(fullRun.id, fullInputs);
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
      withStore: async (_project, work) => work(store, () => true),
      lookup: vi.fn(async (): Promise<MergedPullRequest[]> => [{ owner: 'hearsay-tools', repo: 'squawk', number: 107, mergedAt: MERGED_AT }]),
    });
    await coordinator.tick();
    expect(store.getRun(fullRun.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear', deliveryPending: 'notify' });
    expect(store.queries.listCardReconcileIds()).toContain(fullRun.id);

    const continueSpy = vi.fn(() => ({ ok: true }));
    const controller = new CardController(
      { store, disposed: () => false } as never,
      new RunMemory(),
      { active: new Map(), questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: continueSpy as never },
    );
    store.updateRun(fullRun.id, { agentInputs: fullInputs.slice(1) });
    await controller.reconcileAll();
    expect(store.getRun(fullRun.id)?.cards?.[0]?.deliveryPending).toBeUndefined();
    expect(store.getRun(fullRun.id)?.agentInputs?.some((i) => i.id === cardAutoClearNoticeId(fullRun.id, fullCard.id))).toBe(true);

    // Settling to done before retry survives store reopen via summary.hasPendingCardDelivery and clears silently without Continue
    store.updateRun(fullRun.id, { cards: [{ ...fullCard, phase: 'cleared', resolvedAt: MERGED_AT, resolvedBy: 'auto-clear', deliveryPending: 'notify' }] });
    setRunStatus(store, fullRun.id, RUN_STATUS.done);
    store.persistence.flush();
    store.close();
    store = RunStore.open(dataDir, { keepLive: true });
    expect(store.queries.listCardReconcileIds()).toContain(fullRun.id);
    const reopenedController = new CardController(
      { store, disposed: () => false } as never,
      new RunMemory(),
      { active: new Map(), questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: continueSpy as never },
    );
    await reopenedController.reconcileAll();
    expect(store.getRun(fullRun.id)?.cards?.[0]?.deliveryPending).toBeUndefined();
    expect(store.queries.listCardReconcileIds()).not.toContain(fullRun.id);
    expect(continueSpy).not.toHaveBeenCalled();
  });

  it('skips foreign-claimed runs with zero writes, cancels cold barrier waits without a RunManager, and pauses on rate limits', async () => {
    const foreignRun = store.createRun({ title: 'foreign', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(foreignRun.id, { cards: [makeCard(201)] });
    setRunStatus(store, foreignRun.id, RUN_STATUS.done);
    const coldBlk = store.createRun({ title: 'cold-blk', workflow: 'quick-task', task: 't', steps: [] });
    const coldWait = WAIT_KINDS.card.entry('turn-cold', [UUID(202)]);
    const blkCard = makeCard(202, { blocking: true, notify: 'while-open', waitId: coldWait.id });
    store.updateRun(coldBlk.id, { cards: [blkCard] });
    store.commitWait(coldBlk.id, coldWait);
    store.persistence.flush();

    // Claim foreignRun from another live session directly in SQLite
    const otherOwner = openClaimSession();
    const rawDb = RunDatabase.open(join(dataDir, 'runs.db'));
    try {
      rawDb.releaseClaims(store.claims.runOwnership(foreignRun.id) ? '' : '');
      // Reopen store without holding foreignRun claim so foreign owner holds it
      store.close();
      rawDb.takeClaims(otherOwner, [{ family: foreignRun.id, expect: null }]);
      store = RunStore.open(dataDir, { keepLive: true });

      const lookup = vi.fn()
        .mockRejectedValueOnce(new ForgeRateLimitedError('rate limited'))
        .mockResolvedValueOnce([
          { owner: 'hearsay-tools', repo: 'squawk', number: 201, mergedAt: MERGED_AT },
          { owner: 'hearsay-tools', repo: 'squawk', number: 202, mergedAt: MERGED_AT },
        ]);
      const coordinator = new CardAutoClearCoordinator({
        projects: async () => [{ id: 'p1', root: rootDir, status: 'ok' }],
        withStore: async (_project, work) => work(store, () => true),
        lookup,
      });

      // First tick hits rate limit -> pauses without failure backoff so immediate second tick succeeds
      await coordinator.tick();
      await coordinator.tick();
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(store.getRun(foreignRun.id)?.cards?.[0]?.phase).toBe('open');
      expect(store.getRun(coldBlk.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'auto-clear' });
      expect(store.getRun(coldBlk.id)?.waits ?? []).toHaveLength(0);
    } finally {
      rawDb.close();
      closeClaimSession(otherOwner.session);
    }
  });

  it('allows archiveOnMerge when all family open cards match the merged PR and blocks on unrelated, submitting, or deliveryPending cards', async () => {
    const root = store.createRun({ title: 'family-merge', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(root.id, {
      delegation: { role: 'root', permissions: ['spawn'], receipts: [] },
      pullRequestUrl: PR_URL(300),
      cards: [makeCard(300, { payload: { prUrl: PR_URL(300) }, pr: undefined })],
    });
    const worker = store.createOwnedRun(
      { title: 'worker', task: 'w', workflow: 'quick-task', runner: 'claude', steps: [] },
      root.id,
      UUID(901),
      {
        role: 'worker',
        permissions: [],
        parentRunId: root.id,
        workspace: { ownerRunId: UUID(902), resourceId: UUID(903), kind: 'owned-isolated', path: rootDir, branch: 'b', baselineSha: 'a'.repeat(40) },
      },
      'a'.repeat(64),
      () => undefined,
    );
    store.updateRun(worker.id, { cards: [makeCard(300, { id: UUID(310), kind: 'manual', authority: 'supervisor', payload: { url: PR_URL(300) }, pr: undefined })] });
    setRunStatus(store, root.id, RUN_STATUS.done);
    store.move(worker.id, 'stop-worker');
    const proof = store.taskExecutions.readTaskExecution(worker.id)!;
    expect(store.taskExecutions.commitTaskExecutionComplete(worker.id, proof.generation)).toBe(true);
    await store.archive.prepareArchiveOnMerge(root.id);
    const repoBase = 'https://github.com/hearsay-tools/squawk';

    // Worker holding unrelated open card blocks archiveOnMerge
    store.updateRun(worker.id, { cards: [makeCard(999, { id: UUID(311) })] });
    expect(store.archive.archiveOnMergeSnapshot(root.id, repoBase)).toBeUndefined();

    // Worker holding deliveryPending blocks archiveOnMerge
    store.updateRun(worker.id, { cards: [makeCard(300, { id: UUID(311), phase: 'submitted', deliveryPending: 'continue' })] });
    expect(store.archive.archiveOnMergeSnapshot(root.id, repoBase)).toBeUndefined();

    // Root holding submitting card blocks archiveOnMerge
    store.updateRun(worker.id, { cards: [makeCard(300, { id: UUID(310), kind: 'manual', authority: 'supervisor', payload: { url: PR_URL(300) }, pr: undefined })] });
    store.updateRun(root.id, { cards: [makeCard(300, { phase: 'submitting', submitToken: UUID(312) })] });
    expect(store.archive.archiveOnMergeSnapshot(root.id, repoBase)).toBeUndefined();

    // All family open cards match PR 300 -> archiveOnMerge succeeds and clears cards across root and worker
    store.updateRun(root.id, { cards: [makeCard(300, { payload: { prUrl: PR_URL(300) }, pr: undefined })] });
    const snap = store.archive.archiveOnMergeSnapshot(root.id, repoBase);
    expect(snap).toBeDefined();
    expect(store.archive.archiveAfterMerge(snap!, [{ owner: 'hearsay-tools', repo: 'squawk', number: 300, mergedAt: MERGED_AT }], repoBase)).toBe(true);
    expect(store.getRun(root.id)?.archived).toBe(true);
    expect(store.getRun(root.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'archive' });
    expect(store.getRun(worker.id)?.archived).toBe(true);
    expect(store.getRun(worker.id)?.cards?.[0]).toMatchObject({ phase: 'cleared', resolvedBy: 'archive' });
  });
});
