// real-clock: deterministic integer clocks and fixed ISO timestamps only.
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../core-registries.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePrWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ForgePrMergeState, ForgeProjectClient } from '../core/forge-registry.ts';
import { CiProgressRegistry } from '../ci-wait/progress.ts';
import { GithubPoller, type GithubCandidate } from '../features/automations/github-poller.ts';
import type { GithubAutomationDefinition } from '../features/automations/types.ts';
import { prWaitPortOf } from '../features/pull-requests/pr-wait-port.ts';
import { runStandingWatch } from '../features/pull-requests/standing-watcher.ts';
import { Home } from '../home/home.ts';
import { seedRuns, setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { CardController } from '../workflows/run/card-controller.ts';
import { createCoreCardForgeServices } from '../workflows/run/card-forge.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import type { RunManager } from '../workflows/run.ts';
import { CompletionActionCoordinator } from './completion-actions.ts';
import { CoreSessionController } from '../core/session-controller.ts';
import { partialServe } from '../serve-stop.ts';
import { createSessionRunsRouter } from './session-runs-mount.ts';
import { ForgeCacheCoordinator, createWriteThroughLiveProjectForgeResolver, resolveForgeCacheContext, wrapCachedProjectForge } from './forge-cache-client.ts';
import { ForgeCacheStore } from './forge-cache-store.ts';
import { FAKE_FORGE_REMOTE, fakeForge, openedForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';
import { shownUpdatedAt } from '../workflows/run/submit-card.testkit.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';

const SHA_STALE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_LIVE = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const PR_URL = (n: number) => `https://git.example.com/o/r/pulls/${n}`;
const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
// oxlint-disable-next-line cez/test-enum-literal -- GitHub item kind literal, not a wait kind
const prItem = (number: number, title: string, labels: string[] = []) => ({ available: true as const, item: { kind: 'pr' as const, number, title, author: 'a', createdAt: '2026-12-18T00:00:00.000Z', labels, url: PR_URL(number), comments: 0 } });

function makeMergeState(overrides: Partial<ForgePrMergeState> = {}): ForgePrMergeState {
  return {
    number: 42, url: PR_URL(42), title: 'Safety PR', state: 'open', isDraft: false,
    headRef: 'cez/safety', headSha: SHA_LIVE, baseRef: 'main', mergeable: 'mergeable',
    reviewDecision: 'approved', eligibility: 'ready', canMerge: true, canOverride: false,
    blockers: [], checks: [{ name: 'ci', state: 'passing', required: true }],
    methods: ['squash'], defaultMethod: 'squash', ...overrides,
  };
}

function seedContradictoryCache(store: ForgeCacheStore, contextKey: string, forgeId: string, prNumber: number, now: number): void {
  const staleMerge = makeMergeState({ number: prNumber, url: PR_URL(prNumber), headSha: SHA_STALE, canMerge: true, eligibility: 'ready' });
  store.set({ contextKey, forgeId, method: 'prMergeState', argsKey: String(prNumber) }, { payloadJson: JSON.stringify({ available: true, mergeState: staleMerge }), syncedAt: now });
  // oxlint-disable-next-line cez/test-enum-literal -- GitHub PR reference status, not a run status
  store.set({ contextKey, forgeId, method: 'refStatus', argsKey: String(prNumber) }, { payloadJson: JSON.stringify({ number: prNumber, refType: 'pr', status: 'ready', conflicting: false, recheckAfterMs: 60_000 }), syncedAt: now });
  store.set({ contextKey, forgeId, method: 'item', argsKey: `pr:${prNumber}` }, { payloadJson: JSON.stringify(prItem(prNumber, 'Stale PR', ['ready'])), syncedAt: now });
  store.set({ contextKey, forgeId, method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: null, prsCursor: null, issuesDone: false, prsDone: false }) }, { payloadJson: JSON.stringify({ available: true, issues: [], prs: [] }), syncedAt: now });
  store.set({ contextKey, forgeId, method: 'checks', argsKey: JSON.stringify([prNumber]) }, { payloadJson: JSON.stringify({ available: true, checks: { [prNumber]: 'passing' } }), syncedAt: now });
}

describe('Phase 1 Structural check 1 — Safety-bypass guard (hearsay-tools/squawk#5557)', () => {
  let tempDir: string;
  let home: Home;
  let repoRoot: string;
  let cacheStore: ForgeCacheStore;
  const runStores: RunStore[] = [];
  const now = 1_700_000_000_000;

  beforeEach(() => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    tempDir = mkdtempSync(join(tmpdir(), 'hsq-forge-safety-'));
    home = Home.sandbox(join(tempDir, 'home'));
    repoRoot = join(tempDir, 'repo');
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    cacheStore = new ForgeCacheStore({ home, now: () => now });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cacheStore.close();
    while (runStores.length > 0) runStores.pop()!.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('merge_pr card readiness bypasses contradictory stale ForgeCacheStore and writes fresh observations through', async () => {
    const runStore = RunStore.open(join(repoRoot, '.ai/squawk'));
    runStores.push(runStore);
    const run = runStore.createRun({ title: 'PR task', task: 'merge', workflow: 'quick-task', steps: [] });
    setRunStatus(runStore, run.id, RUN_STATUS.running, { branch: 'cez/safety', pullRequestUrl: PR_URL(42) });

    // Live forge reports checks failing (`canMerge: false`), contradicting the stale cache (`canMerge: true`).
    const liveMergeState = makeMergeState({
      number: 42, headSha: SHA_LIVE, canMerge: false, eligibility: 'blocked',
      blockers: [{ code: 'checks-failing', message: 'CI check failed' }],
      checks: [{ name: 'ci', state: 'failing', required: true }],
    });
    const prMergeState = vi.fn(async () => ({ available: true as const, mergeState: liveMergeState }));
    const mergePR = vi.fn();
    const forgeDef = fakeForge({ client: { prMergeState, mergePR } });
    const pf = openedForge(forgeDef, repoRoot, FAKE_FORGE_REMOTE);
    const ctx = resolveForgeCacheContext(pf, repoRoot);
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);

    const coord = new ForgeCacheCoordinator(cacheStore);
    const liveResolver = createWriteThroughLiveProjectForgeResolver(projectForgeOf(forgeDef, FAKE_FORGE_REMOTE), coord, () => now);
    const active = new Map<string, never>();
    active.set(run.id, { liveSession: { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen-1' } } as never);
    const controller = new CardController(
      { store: runStore, disposed: () => false } as never,
      new RunMemory(),
      { active, forge: createCoreCardForgeServices(repoRoot, () => undefined, liveResolver), questionSettlement: unsupervisedSettlement(runStore, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(() => ({ ok: true })) as never },
    );

    // Attaching merge_pr card must call live prMergeState and refuse stale cached canMerge:true.
    const outcome = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: { prNumber: 42, expectedHeadSha: SHA_LIVE, brief: { summary: 'Fix', verified: [{ how: 'Tests' }] } } }, 'gen-1');
    expect(outcome.ok).toBe(false);
    expect(prMergeState).toHaveBeenCalledWith(42, { refresh: true });

    // Fresh live observation was written through to ForgeCacheStore, replacing stale canMerge:true.
    const updated = cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'prMergeState', argsKey: '42' });
    expect(JSON.parse(updated!.payloadJson).mergeState.canMerge).toBe(false);
  });

  it('POST /github/prs/:number/merge, git/push, and draft-PR creation execute live and invalidate ForgeCacheStore', async () => {
    const bare = join(tempDir, 'remote.git');
    const worktree = join(tempDir, 'worktree');
    execFileSync('git', ['init', '--bare', '-q', bare], { cwd: tempDir });
    mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'cez/safety'], { cwd: worktree });
    writeFileSync(join(worktree, 'file.txt'), 'v1\n');
    execFileSync('git', ['add', '-A'], { cwd: worktree });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'init'], { cwd: worktree });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: worktree });

    const runStore = RunStore.open(join(repoRoot, '.ai/squawk'));
    runStores.push(runStore);
    const run = runStore.createRun({ title: 'Push task', task: 'push', workflow: 'quick-task', steps: [] });
    setRunStatus(runStore, run.id, RUN_STATUS.review, { worktreePath: worktree, branch: 'cez/safety', pullRequestUrl: PR_URL(42) });

    const mergePR = vi.fn<NonNullable<ForgeProjectClient['mergePR']>>(async (number, input) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method, mergeCommitSha: SHA_LIVE,
    }));
    const branchPushed = vi.fn();
    const forgeDef = fakeForge({ client: { mergePR, branchPushed }, createPullRequest: () => ({ ok: true, url: PR_URL(42) }) });
    const pf = openedForge(forgeDef, repoRoot, FAKE_FORGE_REMOTE);
    const ctx = resolveForgeCacheContext(pf, repoRoot);

    const app = createApp({
      home, repoRoot, store: runStore,
      manager: { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager,
      version: '0.0.0-test',
      projectForge: projectForgeOf(forgeDef, FAKE_FORGE_REMOTE),
      forgeCacheStore: cacheStore,
      forgeCacheNow: () => now,
    });

    // 1. POST /github/prs/42/merge executes live and invalidates cached entries.
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);
    const mergeRes = await apiRequest(app, '/api/v1/github/prs/42/merge', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:4321' },
      body: JSON.stringify({ method: 'squash', expectedHeadSha: SHA_LIVE }),
    });
    expect(mergeRes.status).toBe(200);
    expect(mergePR).toHaveBeenCalledTimes(1);
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'refStatus', argsKey: '42' })).toBeUndefined();
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'prMergeState', argsKey: '42' })).toBeUndefined();
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'item', argsKey: 'pr:42' })).toBeUndefined();

    // 2. POST /runs/:id/git/push invalidates affected cached rows via branchPushed.
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);
    const pushRes = await apiRequest(app, `/api/v1/runs/${run.id}/git/push`, { method: 'POST', headers: { origin: 'http://127.0.0.1:4321' } });
    expect(pushRes.status).toBe(200);
    expect(branchPushed).toHaveBeenCalledWith([42]);
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'refStatus', argsKey: '42' })).toBeUndefined();
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'checks', argsKey: '[42]' })).toBeUndefined();

    // 3. POST /runs/:id/pr (createDraftPr) invalidates list and refStatus cache entries.
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);
    const prRes = await apiRequest(app, `/api/v1/runs/${run.id}/pr`, { method: 'POST', headers: { origin: 'http://127.0.0.1:4321' } });
    expect(prRes.status).toBe(201);
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'refStatus', argsKey: '42' })).toBeUndefined();
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: null, prsCursor: null, issuesDone: false, prsDone: false }) })).toBeUndefined();
  });

  it('leaves cached ForgeCacheStore refStatus and item rows intact when POST /github/prs/:number/merge is refused (409 stale head)', async () => {
    const runStore = RunStore.open(join(repoRoot, '.ai/squawk'));
    runStores.push(runStore);

    const mergePR = vi.fn<NonNullable<ForgeProjectClient['mergePR']>>(async () => ({
      merged: false as const,
      status: 409,
      code: 'stale-head',
      error: 'The pull request head changed. Review the new commits before merging.',
      current: makeMergeState({ number: 42, headSha: SHA_LIVE }),
    }));
    const forgeDef = fakeForge({ client: { mergePR } });
    const pf = openedForge(forgeDef, repoRoot, FAKE_FORGE_REMOTE);
    const ctx = resolveForgeCacheContext(pf, repoRoot);
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);

    const app = createApp({
      home, repoRoot, store: runStore,
      manager: { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager,
      version: '0.0.0-test',
      projectForge: projectForgeOf(forgeDef, FAKE_FORGE_REMOTE),
      forgeCacheStore: cacheStore,
      forgeCacheNow: () => now,
    });

    const refused = await apiRequest(app, '/api/v1/github/prs/42/merge', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:4321' },
      body: JSON.stringify({ method: 'squash', expectedHeadSha: SHA_STALE }),
    });
    expect(refused.status).toBe(409);
    expect(mergePR).toHaveBeenCalledTimes(1);
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'refStatus', argsKey: '42' })).toBeDefined();
    expect(cacheStore.get({ contextKey: ctx.key, forgeId: forgeDef.id, method: 'item', argsKey: 'pr:42' })).toBeDefined();
  });

  it('CompletionActionCoordinator bypasses contradictory stale cache and invalidates on live merge', async () => {
    const dir = join(repoRoot, '.ai/squawk');
    const id = randomUUID();
    const record: Partial<RunRecord> = {
      id, title: 'auto-merge', task: 't', workflow: 'quick-task', steps: [], status: RUN_STATUS.done,
      tokensUsed: 0, createdAt: '2026-12-18T00:00:00.000Z', archived: false, archiveWhenDone: true, autoMergePr: true,
      completionAction: { id: randomUUID(), phase: 'pending' }, branch: 'cez/safety', worktreePath: join(repoRoot, 'wt'),
      pullRequests: [{ number: 42, url: PR_URL(42), source: 'created' }],
    };
    seedRuns(dir, [record]);
    const runStore = RunStore.open(dir, { keepLive: true, maintenance: true });
    runStores.push(runStore);

    // Stale cache says open & mergeable; live client says closed!
    const prMergeState = vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ state: 'closed', canMerge: false }) }));
    const mergePR = vi.fn();
    const forgeDef = fakeForge({ client: { prMergeState, mergePR } });
    const pf = openedForge(forgeDef, repoRoot, FAKE_FORGE_REMOTE);
    const ctx = resolveForgeCacheContext(pf, repoRoot);
    seedContradictoryCache(cacheStore, ctx.key, forgeDef.id, 42, now);

    const coord = new ForgeCacheCoordinator(cacheStore);
    const liveResolver = createWriteThroughLiveProjectForgeResolver(projectForgeOf(forgeDef, FAKE_FORGE_REMOTE), coord, () => now);
    const completion = new CompletionActionCoordinator({
      projects: async () => [{ id: 'p', root: repoRoot }],
      withStore: async (_project, work) => work(runStore, () => true),
      forge: (project) => liveResolver(project.root),
      head: async () => SHA_LIVE,
    }, 0);

    await completion.tick();
    expect(prMergeState).toHaveBeenCalledWith(42, { refresh: true });
    expect(mergePR).not.toHaveBeenCalled();
    expect(runStore.getRun(id)?.completionAction?.phase).toBe('blocked');
  });

  it('StandingPrWatcher evaluates live PrWaitPort state regardless of contradictory ForgeCacheStore entries', async () => {
    const readLifecycle = vi.fn(async () => ({
      headSha: SHA_LIVE, state: 'MERGED' as const, baseRefName: 'main', isDraft: false, isCrossRepository: false,
      reviewDecision: 'APPROVED' as const, mergedAt: '2026-12-18T12:05:00.000Z', mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false },
    }));
    const prMergeState = vi.fn<NonNullable<ForgeProjectClient['prMergeState']>>();
    const forge = { ...fakeForge({ client: { prMergeState } }), readLifecycle };
    const project = openedForge(forge, repoRoot, FAKE_FORGE_REMOTE);
    const ctx = resolveForgeCacheContext(project, repoRoot);
    seedContradictoryCache(cacheStore, ctx.key, forge.id, 42, now);
    const cached = wrapCachedProjectForge(project, repoRoot, new ForgeCacheCoordinator(cacheStore), { now: () => now });
    const previous = await cached.client.prMergeState!(42);
    if (!previous.available) throw new Error(previous.reason);
    expect(previous.mergeState).toMatchObject({ state: 'open', headSha: SHA_STALE });
    expect(prMergeState).not.toHaveBeenCalled();

    // Resume with the old open observation. Only the live lifecycle can confirm the merge.
    const controller = new AbortController();
    const watchNow = Date.parse('2026-12-18T12:06:00.000Z');
    const outcome = await runStandingWatch({
      wait: makePrWait({
        prUrl: previous.mergeState.url, repository: 'o/r', prNumber: 42, headSha: previous.mergeState.headSha,
        until: 'merge', checks: 'required', wakeOnConflict: true,
        timeoutSeconds: 600, registeredAt: '2026-12-18T12:00:00.000Z', deadline: '2026-12-18T12:10:00.000Z',
        watchId: randomUUID(), wakeOn: ['checks_settled'], watchExpiresAt: '2026-12-25T12:00:00.000Z',
        lastObservationSummary: {
          state: 'OPEN', headSha: previous.mergeState.headSha, baseRefName: 'main', isDraft: false,
          reviewDecision: 'APPROVED', unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0,
          isInMergeQueue: false, autoMergeEnabled: false, observedAt: '2026-12-18T12:01:00.000Z',
        },
      }),
      port: prWaitPortOf(cached.forge, cached.login),
      callerSignal: controller.signal, lifetimeSignal: controller.signal, progress: new CiProgressRegistry(), now: () => watchNow,
    });

    expect(outcome.result).toMatchObject({ outcome: 'merged', mergedAt: '2026-12-18T12:05:00.000Z' });
    expect(outcome.nextState).toMatchObject({ terminal: true, headSha: SHA_LIVE, lastObservationSummary: { state: 'MERGED' } });
    expect(readLifecycle).toHaveBeenCalledTimes(1);
  });

  it('automation requireCurrentLabels checks the open issue and its current labels on each read', async () => {
    const ready = [{ name: 'ready' }];
    const run = vi.fn<() => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify({ state: 'open', labels: [] }))
      .mockResolvedValueOnce(JSON.stringify({ state: 'open', labels: ready }))
      .mockResolvedValueOnce(JSON.stringify({ state: 'closed', labels: ready }));
    const poller = new GithubPoller({ login: undefined, run });
    const definition: GithubAutomationDefinition = {
      id: 'auto-1', revision: 1, name: 'Label rule', kind: 'github', enabled: true, events: ['issue.labeled'], intervalSeconds: 60,
      filters: { allLabels: ['ready'], anyLabels: [], excludeLabels: [], changedLabels: [], authors: [], assignees: [], includeExisting: false, lookbackDays: 7, maxRecords: 10, requireCurrentLabels: true },
      task: { prompt: 'do work' }, createdAt: '2026-12-18T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
    };
    const candidate: GithubCandidate = {
      eventId: 'ev-1', event: 'issue.labeled', timestamp: '2026-12-18T12:00:00.000Z', tieBreaker: 'I_1',
      repo: 'o/r', nodeId: 'I_1', number: 42, title: 'Labelled issue', url: 'https://github.com/o/r/issues/42',
      author: 'alice', assignees: [], labels: ['ready'], changedLabel: 'ready',
    };

    expect(await poller.matchesCurrentLabels(candidate, definition)).toBe(false);
    expect(await poller.matchesCurrentLabels(candidate, definition)).toBe(true);
    expect(await poller.matchesCurrentLabels(candidate, definition)).toBe(false);
    expect(run.mock.calls).toEqual(Array(3).fill([['api', 'repos/o/r/issues/42']]));
  });

  it('task-session card submission via createSessionRunsRouter invalidates shared cockpit ForgeCacheStore', async () => {
    const runStore = RunStore.open(join(repoRoot, '.ai/squawk'), { keepLive: true });
    runStores.push(runStore);
    const parent = runStore.createRun({ title: 'parent', task: 'p', workflow: 'quick-task', steps: [] });
    setRunStatus(runStore, parent.id, RUN_STATUS.running);
    runStore.updateRun(parent.id, { delegation: { role: 'root', permissions: [], receipts: [] } });
    const worker = runStore.createRun({ title: 'worker', task: 'w', workflow: 'quick-task', steps: [] });
    const cardId = randomUUID();
    runStore.updateRun(worker.id, {
      supervisorRunId: parent.id,
      delegation: { role: 'worker', parentRunId: parent.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: randomUUID(), kind: 'owned-isolated', path: repoRoot, branch: 'cez/safety', baselineSha: SHA_LIVE } },
      cards: [{ id: cardId, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'never', phase: CARD_OPEN, title: 'Merge PR #42', payload: {}, createdAt: '2026-12-18T12:00:00.000Z', updatedAt: '2026-12-18T12:00:00.000Z', createdByRunId: worker.id }],
    });
    setRunStatus(runStore, worker.id, RUN_STATUS.done, { branch: 'cez/safety', pullRequestUrl: PR_URL(42) });

    const item = vi.fn<NonNullable<ForgeProjectClient['item']>>()
      .mockResolvedValueOnce(prItem(42, 'Before Merge'))
      .mockResolvedValueOnce(prItem(42, 'After Merge'));
    const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
      .mockResolvedValueOnce({ available: true, prs: { 42: 'ready' }, issues: {}, conflicts: [], recheckAfterMs: 60_000 })
      .mockResolvedValueOnce({ available: true, prs: { 42: 'merged' }, issues: {}, conflicts: [], recheckAfterMs: null });
    const mergePR = vi.fn<NonNullable<ForgeProjectClient['mergePR']>>(async (number, input) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method, mergeCommitSha: SHA_LIVE,
    }));
    const baseResolver = projectForgeOf(fakeForge({ client: { item, refStatus, mergePR } }), FAKE_FORGE_REMOTE);
    const coord = new ForgeCacheCoordinator(cacheStore);
    const sessionResolver = createWriteThroughLiveProjectForgeResolver(baseResolver, coord, () => now);
    const cardCtrl = new CardController(
      { store: runStore, disposed: () => false } as never,
      new RunMemory(),
      { active: new Map(), questionSettlement: unsupervisedSettlement(runStore, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(() => ({ ok: true })) as never },
    );
    const manager = {
      submitCard: async (id: string, targetCardId: string, submission: Parameters<CardController['submitCard']>[2], actor: Parameters<CardController['submitCard']>[3], opts: Parameters<CardController['submitCard']>[4]) => {
        const pf = await opts?.forge?.resolveProjectForge();
        await pf?.client.mergePR?.(42, { method: 'squash', expectedHeadSha: SHA_LIVE });
        return cardCtrl.submitCard(id, targetCardId, submission, actor, opts);
      },
      setLaunchSession: () => () => {},
      isActive: () => false,
      claimForPublish: () => () => {},
    } as unknown as RunManager;
    const app = createApp({ home, repoRoot, store: runStore, manager, version: '0.0.0-test', projectForge: baseResolver, forgeCache: coord, forgeCacheNow: () => now });

    expect(((await (await apiRequest(app, '/api/v1/github/items/pr/42')).json()) as { item: { title: string } }).item.title).toBe('Before Merge');
    expect(await (await apiRequest(app, '/api/v1/github/ref-status?prs=42')).json()).toMatchObject({ available: true, prs: { 42: 'ready' } });
    expect(item).toHaveBeenCalledTimes(1);
    expect(refStatus).toHaveBeenCalledTimes(1);

    const sessionController = await CoreSessionController.start({
      buildTaskRoutes: createSessionRunsRouter({
        home, projectForge: sessionResolver,
        modelCatalog: { get: async () => ({ runner: 'claude', status: 'unavailable', source: 'cache', stale: false, models: [], updatedAt: '2026-12-18T12:00:00.000Z' }) },
        providerStatus: async () => ({ providers: [] }),
      }),
    });
    try {
      sessionController.attachProject({ home, id: 'p1', root: repoRoot, dataDir: join(repoRoot, '.ai/squawk'), store: runStore, manager });
      const token = sessionController.credentials.issue('p1', parent.id, randomUUID());
      const sub = await fetch(`${sessionController.url}/runs/${worker.id}/cards/${cardId}/submit`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ updatedAt: shownUpdatedAt(runStore, worker.id, cardId) }),
      });
      expect(sub.status, await sub.text()).toBe(200);
      expect(mergePR).toHaveBeenCalledTimes(1);
    } finally {
      await sessionController.close();
    }

    expect(((await (await apiRequest(app, '/api/v1/github/items/pr/42')).json()) as { item: { title: string } }).item.title).toBe('After Merge');
    expect(await (await apiRequest(app, '/api/v1/github/ref-status?prs=42')).json()).toMatchObject({ available: true, prs: { 42: 'merged' } });
    expect(item).toHaveBeenCalledTimes(2);
    expect(refStatus).toHaveBeenCalledTimes(2);
    await partialServe({ forgeCacheCoordinator: coord }).shutdownForRestart();
    expect(coord.isClosed()).toBe(true);
  });
});
