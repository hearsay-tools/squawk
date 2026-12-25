// real-clock: fixed ISO timestamps and deterministic mock forge clients only.
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { ForgeDefinition, ForgePrMergeState, ForgeProjectClient } from '../core/forge-registry.ts';
import type { TaskActorRouteEnv } from '../core/session-controller.ts';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { OPERATOR_ACTOR, taskActorFromCaller } from '../core/task-actor-policy.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { PullRequestBrief, SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { toSupervisorCardSummary } from '@open-mercato/cezar-contract/cards';
import type { CardForgeServices, CardProjectForge } from '../core/card-kind-registry.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { CardActionError, CardController } from '../workflows/run/card-controller.ts';
import { clearBlockingCardsOnStop } from '../workflows/run/card-exit-apply.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import { normalizeMergeState } from '../features/github/github-merge-state.ts';
import { mergePrCardInputSchema, mergePrCardKind } from '../features/pull-requests/merge-pr-card.ts';
import { createTaskActorCardRoutes } from './task-actor-routes.ts';
import { submitAsShown } from '../workflows/run/submit-card.testkit.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const REMOTE = { host: 'github.com', owner: 'hearsay-tools', repo: 'squawk' } as const;
const PR_URL = (n: number) => `https://github.com/hearsay-tools/squawk/pull/${n}`;
const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const BRIEF: PullRequestBrief = { summary: 'Fixes the widget on small screens.', verified: [{ how: 'Checked in a browser at 360 px' }] };
/** What every new card needs besides its target. */
const briefed = (payload: Record<string, unknown>) => ({ brief: BRIEF, expectedHeadSha: SHA_A, ...payload });

function makeMergeState(overrides: Partial<ForgePrMergeState> = {}): ForgePrMergeState {
  return {
    number: 42,
    url: PR_URL(42),
    title: 'Fix widget',
    state: 'open',
    isDraft: false,
    headRef: 'cez/abc12345',
    headSha: SHA_A,
    baseRef: 'main',
    mergeable: 'mergeable',
    reviewDecision: 'approved',
    eligibility: 'ready',
    canMerge: true,
    canOverride: false,
    blockers: [],
    checks: [{ name: 'ci', state: 'passing', required: true }],
    methods: ['squash', 'merge'],
    defaultMethod: 'squash',
    ...overrides,
  };
}

/** A draft that only its draft state blocks. */
const DRAFT = {
  isDraft: true,
  canMerge: false,
  eligibility: 'blocked',
  blockers: [{ code: 'draft', message: 'Mark the pull request ready for review before merging.' }],
  whenReady: { canMerge: true, eligibility: 'ready', blockers: [] },
} satisfies Partial<ForgePrMergeState>;

type ForgeClientOverrides = {
  prMergeState?: ForgeProjectClient['prMergeState'] | undefined;
  readyPR?: ForgeProjectClient['readyPR'] | undefined;
  mergePR?: ForgeProjectClient['mergePR'] | undefined;
  enqueuePR?: ForgeProjectClient['enqueuePR'] | undefined;
  enableAutoMerge?: ForgeProjectClient['enableAutoMerge'] | undefined;
};

function makeForge(clientOverrides: ForgeClientOverrides = {}, id = 'github'): CardProjectForge {
  const defaultMergeState: NonNullable<ForgeProjectClient['prMergeState']> = vi.fn(async (number: number) => ({ available: true as const, mergeState: makeMergeState({ number, url: PR_URL(number) }) }));
  const defaultReadyPr: NonNullable<ForgeProjectClient['readyPR']> = vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ isDraft: false }) }));
  const defaultMergePr: NonNullable<ForgeProjectClient['mergePR']> = vi.fn(async (number, input) => ({
    merged: true as const,
    number,
    url: PR_URL(number),
    method: input.method,
    mergeCommitSha: SHA_B,
  }));
  const prMergeState = 'prMergeState' in clientOverrides ? clientOverrides.prMergeState : defaultMergeState;
  const readyPR = 'readyPR' in clientOverrides ? clientOverrides.readyPR : defaultReadyPr;
  const mergePR = 'mergePR' in clientOverrides ? clientOverrides.mergePR : defaultMergePr;
  const enqueuePR = clientOverrides.enqueuePR;
  const enableAutoMerge = clientOverrides.enableAutoMerge;
  const client: ForgeProjectClient = {
    detect: async () => ({ available: true }),
    webUrl: () => null,
    createPullRequest: async () => ({ ok: true, url: PR_URL(42) }),
    pullRequestComments: async () => ({ available: true, comments: [] }),
    ...(prMergeState ? { prMergeState } : {}),
    ...(readyPR ? { readyPR } : {}),
    ...(mergePR ? { mergePR } : {}),
    ...(enqueuePR ? { enqueuePR } : {}),
    ...(enableAutoMerge ? { enableAutoMerge } : {}),
  };
  const forge = { id, label: id } as unknown as ForgeDefinition;
  return { forge, remote: REMOTE, login: undefined, client };
}

describe('merge_pr operator card kind', () => {
  let dir: string;
  let store: RunStore;
  let memory: RunMemory;
  let active: Map<string, never>;
  let currentForge: CardProjectForge | null;
  let lookupMergedMock: ReturnType<typeof vi.fn<CardForgeServices['lookupMergedPullRequests']>>;
  let continueMock: ReturnType<typeof vi.fn>;
  let controller: CardController;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-merge-pr-card-'));
    store = RunStore.open(dir, { keepLive: true });
    memory = new RunMemory();
    active = new Map<string, never>();
    currentForge = makeForge();
    lookupMergedMock = vi.fn<CardForgeServices['lookupMergedPullRequests']>(async () => []);
    continueMock = vi.fn(() => ({ ok: true }));
    const forgeServices: CardForgeServices = {
      resolveProjectForge: async () => currentForge,
      getBranchHead: async () => SHA_A,
      lookupMergedPullRequests: (ids, sig) => lookupMergedMock(ids, sig),
    };
    controller = new CardController(
      { store, disposed: () => false } as never,
      memory,
      {
        active,
        forge: forgeServices,
        questionSettlement: unsupervisedSettlement(store, new Map()),
        deliverConversationInput: vi.fn(),
        continueRun: continueMock as never,
      },
    );
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function activateRun(run: RunRecord, generation = 'gen-1'): string {
    setRunStatus(store, run.id, RUN_STATUS.running);
    active.set(run.id, { liveSession: { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: generation } } as never);
    return generation;
  }

  it('refuses creation and submit with unsupported_forge when forge lacks merge capability, and enforces 403 denied_scope for task actors', async () => {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);

    // No forge -> unsupported_forge on create
    currentForge = null;
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen))
      .toMatchObject({ ok: false, code: 'unsupported_forge' });
    expect(store.getRun(run.id)?.cards).toBeUndefined();

    // Forge without mergePR -> unsupported_forge on create
    currentForge = makeForge({ mergePR: undefined });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen))
      .toMatchObject({ ok: false, code: 'unsupported_forge' });

    // Supported forge -> creation succeeds and populates card.pr + summary.pr from prNumber; manual PR URL also populates card.pr
    currentForge = makeForge();
    const created = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen);
    if (!created.ok) throw new Error(created.message);
    expect(created.card.pr).toEqual({ owner: 'hearsay-tools', repo: 'squawk', number: 42 });
    expect(toSupervisorCardSummary(created.card).pr).toEqual({ owner: 'hearsay-tools', repo: 'squawk', number: 42 });

    const manualPr = await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Review PR', payload: { url: 'https://github.com/Hearsay-Tools/Squawk/pull/55' } }, gen);
    if (!manualPr.ok) throw new Error(manualPr.message);
    expect(manualPr.card.pr).toEqual({ owner: 'hearsay-tools', repo: 'squawk', number: 55 });

    // describeUi yields Merge on running and Merge & continue on done with notify: 'always'
    const uiRunning = mergePrCardKind.describeUi({ prNumber: 42 }, { run: { id: run.id, status: RUN_STATUS.running, archived: false }, card: created.card });
    expect(uiRunning.tabLabel).toBe('Merge PR');
    expect(uiRunning.submitLabel).toBe('Merge');
    expect(uiRunning.fields.map((f) => f.id)).toEqual(['method', 'requirePassingChecks', 'markReady', 'prUrl', 'expectedHeadRef', 'expectedHeadSha']);
    expect(uiRunning.fields.filter((f) => 'advanced' in f && f.advanced).map((f) => f.id)).toEqual(['prUrl', 'expectedHeadRef', 'expectedHeadSha']);
    expect(uiRunning.advancedLabel).toBe('Merge target');
    expect(uiRunning.fields.find((f) => f.id === 'method')).not.toHaveProperty('header');
    expect(uiRunning.fields.find((f) => f.id === 'requirePassingChecks')).toMatchObject({ description: 'Merge only when CI checks are present and pass' });
    expect(uiRunning.fields.find((f) => f.id === 'markReady')).toMatchObject({ description: 'Promote a draft before the merge' });
    const uiProposedOff = mergePrCardKind.describeUi({ prNumber: 42, requirePassingChecks: false }, { run: { id: run.id, status: RUN_STATUS.running, archived: false }, card: created.card });
    expect(uiProposedOff.fields.find((f) => f.id === 'requirePassingChecks')).toMatchObject({
      defaultValue: false,
      description: 'The agent proposed off. Branch rules still apply.',
    });
    const uiContinue = mergePrCardKind.describeUi({ prNumber: 42 }, {
      run: { id: run.id, status: RUN_STATUS.done, archived: false },
      card: { ...created.card, notify: 'always' },
    });
    expect(uiContinue.submitLabel).toBe('Merge & continue');

    // Forge loses merge capability between create and submit -> 409 unsupported_forge, card cleanly reverted to open
    currentForge = makeForge({ mergePR: undefined });
    await expect(submitAsShown(controller, store, run.id, created.card.id, {}, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'unsupported_forge' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === created.card.id)?.phase).toBe('open');

    // Task actor attempting submit or dismiss on merge_pr receives 403 denied_scope
    const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'p', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running);
    store.updateRun(run.id, {
      supervisorRunId: parent.id,
      delegation: { role: 'worker', parentRunId: parent.id, permissions: [], workspace: { ownerRunId: run.id, resourceId: UUID(8), kind: 'owned-isolated', path: dir, branch: 'b', baselineSha: SHA_A } },
    });
    const credentials = new CredentialRegistry();
    const token = credentials.issue('p1', parent.id, 'g');
    const caller = credentials.authenticate(token)!;
    const actor = taskActorFromCaller(caller);
    const app = new Hono<TaskActorRouteEnv>();
    app.use('*', async (c, next) => {
      c.set('sessionProject', { id: 'p1', root: dir, dataDir: dir, home: {} as never, store, manager: controller as never });
      c.set('actor', actor);
      c.set('caller', caller);
      await next();
    });
    app.route('/', createTaskActorCardRoutes(testHome(), async () => null));
    try {
      const subRes = await app.request(`/runs/${run.id}/cards/${created.card.id}/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ updatedAt: created.card.updatedAt }) });
      expect(subRes.status).toBe(403);
      expect(await subRes.json()).toMatchObject({ code: 'denied_scope' });
      const disRes = await app.request(`/runs/${run.id}/cards/${created.card.id}/dismiss`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(disRes.status).toBe(403);
      expect(await disRes.json()).toMatchObject({ code: 'denied_scope' });
    } finally {
      credentials.close();
    }
  });

  it('refuses a new card without a brief or a head, and names a malformed brief field', async () => {
    const run = store.createRun({ title: 'brief', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const prMergeState = vi.fn(async () => ({ available: true as const, mergeState: makeMergeState() }));
    currentForge = makeForge({ prMergeState });
    const set = (payload: Record<string, unknown>) =>
      controller.handleAction(run.id, { action: 'set' as const, kind: 'merge_pr', title: 'Merge #42', payload: { prNumber: 42, ...payload } }, gen);

    expect(await set({ expectedHeadSha: SHA_A })).toMatchObject({ ok: false, code: 'brief_required', message: expect.stringContaining('`brief`') });
    expect(await set({ brief: BRIEF })).toMatchObject({ ok: false, code: 'brief_required', message: expect.stringContaining('`expectedHeadSha`') });
    expect(await set({ expectedHeadSha: SHA_A, brief: { verified: BRIEF.verified } }))
      .toMatchObject({ ok: false, code: 'invalid_request', message: expect.stringContaining('brief.summary') });
    expect(await set({ expectedHeadSha: SHA_A, brief: { ...BRIEF, verified: [] } }))
      .toMatchObject({ ok: false, code: 'invalid_request', message: expect.stringContaining('brief.verified') });
    expect(prMergeState).not.toHaveBeenCalled();
    expect(store.getRun(run.id)?.cards).toBeUndefined();

    const created = await set({ expectedHeadSha: SHA_A, brief: BRIEF });
    if (!created.ok) throw new Error(created.message);
    const { view } = mergePrCardKind.describeUi(mergePrCardInputSchema.parse(created.card.payload), { run: { id: run.id, status: RUN_STATUS.running, archived: false }, card: created.card });
    expect(view).toEqual({
      id: 'pull-request',
      props: { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 }, expectedHeadSha: SHA_A, brief: BRIEF },
    });
  });

  it('opens, checks and merges a saved card that has no brief', async () => {
    const run = store.createRun({ title: 'saved', workflow: 'quick-task', task: 't', steps: [] });
    const saved: SupervisorCard = {
      id: UUID(910), kind: 'merge_pr', authority: 'operator', blocking: false, notify: 'while-open', phase: CARD_OPEN,
      title: 'Merge #42', payload: { prNumber: 42 }, pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z', createdByRunId: run.id,
    };
    store.updateRun(run.id, { cards: [saved] });
    const forge: CardForgeServices = { resolveProjectForge: async () => currentForge, getBranchHead: async () => SHA_A, lookupMergedPullRequests: async () => [] };
    expect(await mergePrCardKind.checkOpen!(saved, { forge })).toEqual({ state: 'ok' });
    expect(mergePrCardKind.describeUi({ prNumber: 42 }, { run: { id: run.id, status: RUN_STATUS.running, archived: false }, card: saved }).view)
      .toEqual({ id: 'pull-request', props: { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 } } });
    expect((await submitAsShown(controller, store, run.id, saved.id, {}, OPERATOR_ACTOR)).card.phase).toBe('submitted');
  });

  it('refuses a card for a PR that cannot merge now and names the blocker', async () => {
    const run = store.createRun({ title: 'create-check', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { branch: 'cez/abc12345' });
    const gen = activateRun(run);
    const cases: Array<[string, Partial<ForgePrMergeState>, string]> = [
      ['pending check', { checks: [{ name: 'ci', state: 'pending', required: true }] }, 'Waiting for all CI checks'],
      ['failing check', { checks: [{ name: 'ci', state: 'failing', required: true }] }, 'Waiting for all CI checks'],
      ['conflict', { mergeable: 'conflicting', canMerge: false, eligibility: 'blocked', blockers: [{ code: 'conflicts', message: 'The PR has merge conflicts.' }] }, 'merge conflicts'],
      ['draft without a ready verdict', { isDraft: true }, 'draft'],
      ['draft with a conflict', { ...DRAFT, whenReady: { canMerge: false, eligibility: 'blocked', blockers: [{ code: 'conflicts', message: 'The PR has merge conflicts.' }] } }, 'merge conflicts'],
      ['draft with a pending check', { ...DRAFT, checks: [{ name: 'ci', state: 'pending', required: true }] }, 'Waiting for all CI checks'],
      ['other head', { headSha: SHA_B }, 'differs from'],
      ['closed', { state: 'closed' }, 'is closed'],
      ['already queued', { isInMergeQueue: true }, 'merge queue'],
    ];
    for (const [, overrides, reason] of cases) {
      currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState(overrides) })) });
      const answer = await controller.handleAction(run.id, {
        action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42, expectedHeadSha: SHA_A }),
      }, gen);
      expect(answer).toMatchObject({ ok: false, code: 'pr_not_mergeable', message: expect.stringContaining(reason) });
    }
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ state: 'merged' }) })) });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen))
      .toMatchObject({ ok: false, code: 'pr_not_mergeable', message: 'PR #42 is already merged.' });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: false as const, reason: 'GitHub is unreachable' })) });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen))
      .toMatchObject({ ok: false, code: 'unavailable', message: expect.stringContaining('GitHub is unreachable') });
    currentForge = makeForge({ prMergeState: vi.fn(async () => { throw new Error('socket hang up'); }) });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen))
      .toMatchObject({ ok: false, code: 'unavailable', message: expect.stringContaining('socket hang up') });
    expect(store.getRun(run.id)?.cards).toBeUndefined();
  });

  it('opens a card for a draft that is otherwise ready, keeps it on re-check, and refuses it with markReady off', async () => {
    const run = store.createRun({ title: 'draft-card', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { branch: 'cez/abc12345' });
    const gen = activateRun(run);
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState(DRAFT) })) });
    const set = (payload: Record<string, unknown>) => controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42, ...payload }),
    }, gen);

    expect(await set({ markReady: false })).toMatchObject({ ok: false, code: 'pr_not_mergeable', message: expect.stringContaining('draft') });
    expect(await set({})).toMatchObject({ ok: true });
    const card = store.getRun(run.id)!.cards![0]!;
    const forge: CardForgeServices = { resolveProjectForge: async () => currentForge, getBranchHead: async () => SHA_A, lookupMergedPullRequests: async () => [] };
    expect(await mergePrCardKind.checkOpen!(card, { forge })).toEqual({ state: 'ok' });
  });

  it('opens a card without branch for a PR on another branch and merges with the PR branch', async () => {
    const run = store.createRun({ title: 'other-branch', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { branch: 'cez/abc12345' });
    const gen = activateRun(run);
    const mergePR = vi.fn(async (number: number, input: { method: 'squash' | 'merge' | 'rebase' }) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method,
    }));
    currentForge = makeForge({
      prMergeState: vi.fn(async (number: number) => ({ available: true as const, mergeState: makeMergeState({ number, url: PR_URL(number), headRef: 'feature/other', headSha: SHA_B }) })),
      mergePR,
    });
    const created = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42, expectedHeadSha: SHA_B }) }, gen);
    if (!created.ok) throw new Error(created.message);
    const ui = mergePrCardKind.describeUi({ prNumber: 42 }, { run: { id: run.id, status: RUN_STATUS.running, archived: false, branch: 'cez/abc12345' }, card: created.card });
    expect(ui.fields.find((field) => field.id === 'expectedHeadRef')).toMatchObject({ defaultValue: '', placeholder: 'PR branch' });
    const submitted = await submitAsShown(controller, store, run.id, created.card.id, { expectedHeadRef: '' }, OPERATOR_ACTOR);
    expect(submitted.card.phase).toBe('submitted');
    expect(mergePR).toHaveBeenCalledWith(42, expect.objectContaining({ expectedHeadRef: 'feature/other', expectedHeadSha: SHA_B }));

    // The branch read at submit fails, the live read then shows the task's branch with a head the
    // local branch does not have: Merge refuses instead of merging without the local-head pin.
    currentForge = makeForge();
    const own = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #43', payload: briefed({ prNumber: 43 }) }, gen);
    if (!own.ok) throw new Error(own.message);
    const ownMerge = vi.fn();
    currentForge = makeForge({
      prMergeState: vi.fn()
        .mockResolvedValueOnce({ available: false as const, reason: 'GitHub 502' })
        .mockResolvedValue({ available: true as const, mergeState: makeMergeState({ number: 43, url: PR_URL(43), headSha: SHA_B }) }),
      mergePR: ownMerge,
    });
    await expect(submitAsShown(controller, store, run.id, own.card.id, {}, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'merge_unavailable' });
    expect(ownMerge).not.toHaveBeenCalled();

    // The operator switches the card to PR 44 on the task's own branch: Merge pins the local head.
    const switchedMerge = vi.fn(async (number: number, input: { method: 'squash' | 'merge' | 'rebase' }) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method,
    }));
    currentForge = makeForge({ mergePR: switchedMerge });
    const switched = await submitAsShown(controller, store, run.id, own.card.id, { prNumber: 44 }, OPERATOR_ACTOR);
    expect(switched.card.phase).toBe('submitted');
    expect(switchedMerge).toHaveBeenCalledWith(44, expect.objectContaining({ expectedHeadRef: 'cez/abc12345', expectedHeadSha: SHA_A }));
  });

  it('reads a state GitHub has not confirmed as unknown, not as a blocker', async () => {
    const unconfirmed: Array<Partial<ForgePrMergeState>> = [
      { canMerge: false, eligibility: 'unknown', blockers: [{ code: 'rules-unknown', message: 'GitHub could not confirm review and branch-protection requirements.' }] },
      { mergeable: 'unknown', canMerge: false, eligibility: 'unknown', blockers: [{ code: 'unknown', message: 'GitHub is still computing mergeability.' }] },
    ];
    // A BLOCKED status GitHub reports with no modeled blocker is a real blocker, not an unconfirmed state.
    const blockedByRules: Partial<ForgePrMergeState> = { canMerge: false, eligibility: 'unknown', blockers: [{ code: 'unknown', message: 'GitHub could not confirm every merge requirement.' }] };
    let current = unconfirmed[0]!;
    const forge: CardForgeServices = {
      resolveProjectForge: async () => makeForge({
        prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState(current) })),
      }),
      getBranchHead: async () => SHA_A,
      lookupMergedPullRequests: async () => [],
    };
    const card: SupervisorCard = {
      id: UUID(900), kind: 'merge_pr', authority: 'operator', blocking: false, notify: 'while-open', phase: CARD_OPEN,
      title: 'Merge #42', payload: { prNumber: 42 }, pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z', createdByRunId: UUID(901),
    };
    for (const state of unconfirmed) {
      current = state;
      expect(await mergePrCardKind.checkOpen!(card, { forge })).toEqual({ state: 'unknown' });
    }
    current = blockedByRules;
    expect(await mergePrCardKind.checkOpen!(card, { forge })).toEqual({ state: 'blocked', reason: 'GitHub could not confirm every merge requirement.' });
    current = unconfirmed[1]!;
    // At create the agent is told to try again, not that the PR cannot merge.
    const run = store.createRun({ title: 'unconfirmed', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    currentForge = await forge.resolveProjectForge();
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prNumber: 42 }) }, gen))
      .toMatchObject({ ok: false, code: 'unavailable', message: expect.stringContaining('still computing mergeability') });
  });

  it('reuses CompletionActionCoordinator safety checks: ownership, CI checks, draft promotion, methods, and already-merged', async () => {
    const run = store.createRun({ title: 'merge-safety', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { branch: 'cez/abc12345' });
    const gen = activateRun(run);
    const created = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Merge PR #42',
      payload: briefed({ prUrl: PR_URL(42), branch: 'cez/abc12345', expectedHeadSha: SHA_A, method: 'squash' }),
    }, gen);
    if (!created.ok) throw new Error(created.message);

    // 1. Foreign repository refused at create, and at submit when the operator edits the URL to it
    const foreign = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Foreign PR',
      payload: briefed({ prUrl: 'https://github.com/other/repo/pull/7' }),
    }, gen);
    expect(foreign).toMatchObject({ ok: false, code: 'pr_not_mergeable', message: expect.stringContaining("does not belong to this project's repository") });
    await expect(submitAsShown(controller, store, run.id, created.card.id, { prUrl: 'https://github.com/other/repo/pull/7' }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'repository_mismatch' });
    expect(currentForge!.client.mergePR).not.toHaveBeenCalled();

    // 2. Branch/head SHA mismatch refused; abbreviated SHA and conflicting selectors rejected; blank SHA defaults to local branch head; uppercase full SHA normalized
    const shortSha = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Short SHA', payload: briefed({ prUrl: PR_URL(42), expectedHeadSha: SHA_A.slice(0, 7) }),
    }, gen);
    expect(shortSha).toMatchObject({ ok: false, code: 'invalid_request' });
    const conflict = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Conflict', payload: briefed({ pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 }, prUrl: PR_URL(43) }),
    }, gen);
    expect(conflict).toMatchObject({ ok: false, code: 'invalid_request' });
    await expect(submitAsShown(controller, store, run.id, created.card.id, { expectedHeadSha: SHA_A.slice(0, 7) }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ headRef: 'wrong-branch' }) })) });
    await expect(submitAsShown(controller, store, run.id, created.card.id, {}, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'ownership_mismatch' });
    const defaultShaCard = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Local head check', payload: briefed({ prUrl: PR_URL(42) }),
    }, gen);
    if (!defaultShaCard.ok) throw new Error(defaultShaCard.message);
    // A card saved before the head was required names none.
    store.updateRun(run.id, {
      cards: store.getRun(run.id)!.cards!.map((card) => (card.id === defaultShaCard.card.id ? { ...card, payload: { prUrl: PR_URL(42) } } : card)),
    });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ headSha: SHA_B }) })) });
    await expect(submitAsShown(controller, store, run.id, defaultShaCard.card.id, { expectedHeadSha: '' }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'ownership_mismatch' });
    await expect(submitAsShown(controller, store, run.id, defaultShaCard.card.id, { expectedHeadSha: '' }, OPERATOR_ACTOR, {
      forge: { resolveProjectForge: async () => makeForge(), getBranchHead: async () => undefined, lookupMergedPullRequests: lookupMergedMock },
    })).rejects.toMatchObject({ status: 409, code: 'ownership_mismatch' });

    // 3. Real GitHub-normalized state: optional check failure blocks when requirePassingChecks=true, allowed when false; required checks & reviews still block
    const ghPolicy = { allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: false, squash_merge_commit_title: 'PR_TITLE' };
    const ghRules = { readable: true as const, requiredChecks: ['ci'], requiredApprovingReviews: 1, requiresThreadResolution: true, unresolvedThreads: 0, allowedMergeMethods: ['squash' as const] };
    const ghBasePr = {
      number: 42, title: 'Fix widget', url: PR_URL(42), state: 'OPEN', isDraft: false,
      headRefName: 'cez/abc12345', baseRefName: 'main', headRefOid: SHA_A, mergeable: 'MERGEABLE',
      mergeStateStatus: 'UNSTABLE', reviewDecision: 'APPROVED',
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', name: 'optional-lint', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
    };
    const optionalFailState = normalizeMergeState(ghBasePr, ghPolicy, ghRules);
    expect(optionalFailState).toMatchObject({ canMerge: false, canMergeWithoutOptionalChecks: true });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: optionalFailState })) });
    await expect(submitAsShown(controller, store, run.id, created.card.id, { requirePassingChecks: true }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'merge_blocked' });
    // The refusal names the failing check, not a generic checks text (hearsay-tools/squawk#5425).
    const unreadableFail = normalizeMergeState(ghBasePr, ghPolicy, { readable: false as const, requiredChecks: [] });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: unreadableFail })) });
    await expect(submitAsShown(controller, store, run.id, created.card.id, { requirePassingChecks: false }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'merge_blocked', message: 'Failing checks: optional-lint. GitHub could not confirm which checks are required.' });
    const requiredReviewBlocked = normalizeMergeState({ ...ghBasePr, reviewDecision: 'REVIEW_REQUIRED' }, ghPolicy, ghRules);
    expect(requiredReviewBlocked.canMergeWithoutOptionalChecks).toBeUndefined();
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: requiredReviewBlocked })) });
    // Ignoring optional checks, the review blocks: the text must not blame the optional check.
    expect(requiredReviewBlocked.blockers).toEqual([{ code: 'checks-failing', message: 'Failing checks: optional-lint.' }]);
    expect(requiredReviewBlocked.blockersWithoutOptionalChecks).toEqual([{ code: 'reviews', message: 'A required review is missing.' }]);
    await expect(submitAsShown(controller, store, run.id, created.card.id, { requirePassingChecks: false }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'merge_blocked', message: 'A required review is missing.' });
    currentForge = makeForge();
    const optCard = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Allow optional fail', payload: briefed({ prUrl: PR_URL(42), expectedHeadSha: SHA_A.toUpperCase() }),
    }, gen);
    if (!optCard.ok) throw new Error(optCard.message);
    const optMergePR = vi.fn(async (number: number, input: { method: 'squash' | 'merge' | 'rebase' }) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method, mergeCommitSha: SHA_B,
    }));
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: optionalFailState })), mergePR: optMergePR });
    const optDone = await submitAsShown(controller, store, run.id, optCard.card.id, { requirePassingChecks: false, expectedHeadSha: SHA_A.toUpperCase() }, OPERATOR_ACTOR);
    expect(optDone.card.phase).toBe('submitted');
    expect(optMergePR).toHaveBeenCalledWith(42, expect.objectContaining({ expectedHeadSha: SHA_A, requirePassingChecks: false }));

    // 4. Draft PR blocked when markReady: false, promoted via readyPR + merged when markReady: true
    const readyPR = vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ isDraft: false }) }));
    const mergePR = vi.fn(async (number: number, input: { method: 'squash' | 'merge' | 'rebase' }) => ({
      merged: true as const, number, url: PR_URL(number), method: input.method, mergeCommitSha: SHA_B,
    }));
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ isDraft: true }) })),
      readyPR,
      mergePR,
    });
    await expect(submitAsShown(controller, store, run.id, created.card.id, { markReady: false }, OPERATOR_ACTOR))
      .rejects.toMatchObject({ status: 409, code: 'pr_draft' });
    expect(readyPR).not.toHaveBeenCalled();

    const submitted = await submitAsShown(controller, store, run.id, created.card.id, { markReady: true, method: 'squash' }, OPERATOR_ACTOR);
    expect(readyPR).toHaveBeenCalledWith(42, { expectedHeadSha: SHA_A, expectedHeadRef: 'cez/abc12345', canProceed: expect.any(Function) });
    expect(mergePR).toHaveBeenCalledWith(42, {
      method: 'squash',
      expectedHeadSha: SHA_A,
      expectedHeadRef: 'cez/abc12345',
      requirePassingChecks: true,
      canProceed: expect.any(Function),
    });
    expect(submitted.card).toMatchObject({
      phase: 'submitted',
      outcomeData: { number: 42, method: 'squash', mergeSha: SHA_B },
    });

    // 5. A PR merged after the card opened succeeds cleanly without calling mergePR
    currentForge = makeForge();
    const cAlready = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Merge #43', payload: briefed({ prNumber: 43 }) }, gen);
    if (!cAlready.ok) throw new Error(cAlready.message);
    const alreadyMergePR = vi.fn();
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ number: 43, url: PR_URL(43), state: 'merged' }) })),
      mergePR: alreadyMergePR,
    });
    const resAlready = await submitAsShown(controller, store, run.id, cAlready.card.id, {}, OPERATOR_ACTOR);
    expect(alreadyMergePR).not.toHaveBeenCalled();
    expect(resAlready.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 43, alreadyMerged: true } });
  });

  it('persists operator-edited effectiveTarget on submitting and reconciles crashes via prMergeState or mergedPullRequestsByHost fallback', async () => {
    const run = store.createRun({ title: 'crash-reconcile', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.done);

    // Simulate a crash while submitting where the operator edited target from PR 42 to PR 99
    const editedCard: SupervisorCard = {
      id: UUID(301),
      kind: 'merge_pr',
      authority: 'operator',
      blocking: false,
      notify: 'always',
      phase: 'submitting',
      title: 'Merge PR',
      payload: { prUrl: PR_URL(42) },
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      effectiveTarget: {
        pr: { owner: 'hearsay-tools', repo: 'squawk', number: 99 },
        number: 99,
        url: PR_URL(99),
        requirePassingChecks: true,
        markReady: true,
      },
      submitToken: UUID(302),
      submitStartedAt: '2026-12-07T10:00:00.000Z',
      createdAt: '2026-12-07T09:55:00.000Z',
      updatedAt: '2026-12-07T10:00:00.000Z',
      createdByRunId: run.id,
    };
    store.updateRun(run.id, { cards: [editedCard] });

    // Case 1: live prMergeState reports edited PR 99 is merged -> commits submitted with pr=99 + continues
    const prMergeState = vi.fn(async (num: number) => ({
      available: true as const,
      mergeState: makeMergeState({ number: num, url: PR_URL(num), state: num === 99 ? 'merged' : 'open' }),
    }));
    currentForge = makeForge({ prMergeState });
    await controller.reconcileAll();
    expect(prMergeState).toHaveBeenCalledWith(99, { refresh: true });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(301))).toMatchObject({
      phase: 'submitted',
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 99 },
      outcomeData: { number: 99, reconciled: true },
    });
    expect(continueMock).toHaveBeenCalledTimes(1);

    // Case 2: live prMergeState reports open -> reverts to open, preserves original PR 42, records verification note
    const openCard: SupervisorCard = { ...editedCard, id: UUID(303), submitToken: UUID(304) };
    store.updateRun(run.id, { cards: [openCard] });
    currentForge = makeForge({
      prMergeState: vi.fn(async (num: number) => ({
        available: true as const,
        mergeState: makeMergeState({ number: num, url: PR_URL(num), state: 'open' }),
      })),
    });
    await controller.reconcileAll();
    const reverted = store.getRun(run.id)?.cards?.find((c) => c.id === UUID(303));
    expect(reverted).toMatchObject({ phase: CARD_OPEN, pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 } });
    expect(reverted?.submitToken).toBeUndefined();
    expect(store.eventLog.readEvents(run.id).some((e) => e.type === 'note' && String(e.message).includes('PR #99'))).toBe(true);

    // Case 3: prMergeState unavailable -> falls back to mergedPullRequestsByHost (merged -> submitted; numeric payload + null forge -> preserves original PR 42)
    const fallbackCard: SupervisorCard = { ...editedCard, id: UUID(305), submitToken: UUID(306), notify: 'while-open' };
    store.updateRun(run.id, { cards: [fallbackCard] });
    currentForge = makeForge({ prMergeState: undefined });
    lookupMergedMock.mockResolvedValueOnce([{ owner: 'hearsay-tools', repo: 'squawk', number: 99, mergedAt: '2026-12-07T10:01:00.000Z' }]);
    await controller.reconcileAll();
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(305))).toMatchObject({
      phase: 'submitted',
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 99 },
      outcomeData: { number: 99, mergedAt: '2026-12-07T10:01:00.000Z', reconciled: true },
    });

    // Numeric original target (prNumber: 42) edited to PR 99 keeps card.pr=42 while submitting and across null-forge crash recovery
    const numRun = store.createRun({ title: 'num-crash', workflow: 'quick-task', task: 't', steps: [] });
    const numGen = activateRun(numRun);
    currentForge = makeForge();
    const createdNum = await controller.handleAction(numRun.id, {
      action: 'set', kind: 'merge_pr', title: 'Merge numeric', payload: briefed({ prNumber: 42 }),
    }, numGen);
    if (!createdNum.ok) throw new Error(createdNum.message);
    let midSubmitCard: SupervisorCard | undefined;
    currentForge = makeForge({
      prMergeState: vi.fn(async () => {
        midSubmitCard = store.getRun(numRun.id)?.cards?.find((c) => c.id === createdNum.card.id);
        throw new Error('offline');
      }),
    });
    lookupMergedMock.mockRejectedValueOnce(new Error('network down'));
    await expect(submitAsShown(controller, store, numRun.id, createdNum.card.id, { prNumber: 99, expectedHeadRef: 'cez/abc12345' }, OPERATOR_ACTOR)).rejects.toThrow(CardActionError);
    expect(midSubmitCard).toMatchObject({
      phase: 'submitting',
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      effectiveTarget: { number: 99 },
    });
    // Simulate persisted crash state with null forge on restart -> reopens with pr=42 and cleared effectiveTarget
    store.updateRun(numRun.id, { cards: [midSubmitCard!] });
    currentForge = null;
    lookupMergedMock.mockRejectedValueOnce(new Error('network down'));
    await controller.reconcileAll();
    expect(store.getRun(numRun.id)?.cards?.find((c) => c.id === createdNum.card.id)).toMatchObject({
      phase: CARD_OPEN,
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
    });
    expect(store.getRun(numRun.id)?.cards?.find((c) => c.id === createdNum.card.id)?.effectiveTarget).toBeUndefined();
  });

  it('handles ambiguous mergePR failure by reconciling against live PR state without leaving submitting wedged', async () => {
    const run = store.createRun({ title: 'ambiguous-merge', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const created = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Merge #42', payload: briefed({ prUrl: PR_URL(42), branch: 'cez/abc12345' }),
    }, gen);
    if (!created.ok) throw new Error(created.message);

    // First prMergeState sees open; mergePR throws network error; reconcile sees merged -> commits submitted
    const prMergeState = vi.fn()
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ state: 'open' }) })
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ state: 'merged' }) });
    currentForge = makeForge({
      prMergeState,
      mergePR: vi.fn(async () => { throw new Error('socket hang up'); }),
    });
    const res = await submitAsShown(controller, store, run.id, created.card.id, {}, OPERATOR_ACTOR);
    expect(res.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, reconciled: true } });

    // If mergePR fails and reconcile sees open -> throws CardActionError and reverts to open
    currentForge = makeForge();
    const c2 = await controller.handleAction(run.id, {
      action: 'set', kind: 'merge_pr', title: 'Merge #44', payload: briefed({ prUrl: PR_URL(44) }),
    }, gen);
    if (!c2.ok) throw new Error(c2.message);
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ number: 44, url: PR_URL(44), state: 'open' }) })),
      mergePR: vi.fn(async () => ({ merged: false as const, status: 409 as const, error: 'head changed' })),
    });
    await expect(submitAsShown(controller, store, run.id, c2.card.id, {}, OPERATOR_ACTOR)).rejects.toThrow(CardActionError);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === c2.card.id)?.phase).toBe(CARD_OPEN);

    // Stop clearing a blocking submitting card aborts before readyPR / mergePR can execute
    let releaseRead!: () => void;
    let onReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => { onReadStarted = resolve; });
    const stopReadyPR = vi.fn();
    const stopMergePR = vi.fn();
    currentForge = makeForge({
      prMergeState: vi.fn(() => new Promise<{ available: true; mergeState: ReturnType<typeof makeMergeState> }>((resolve) => {
        releaseRead = () => resolve({ available: true as const, mergeState: makeMergeState({ isDraft: true }) });
        onReadStarted();
      })),
      readyPR: stopReadyPR,
      mergePR: stopMergePR,
    });
    const blkRun = store.createRun({ title: 'stop-race', workflow: 'quick-task', task: 't', steps: [] });
    const blkCard: SupervisorCard = {
      id: UUID(399), kind: 'merge_pr', authority: 'operator', blocking: true, notify: 'while-open',
      phase: CARD_OPEN, title: 'Blocking merge', payload: { prUrl: PR_URL(42), branch: 'cez/abc12345' },
      pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z', createdByRunId: blkRun.id,
    };
    store.updateRun(blkRun.id, { cards: [blkCard] });
    const inflight = submitAsShown(controller, store, blkRun.id, blkCard.id, {}, OPERATOR_ACTOR);
    await readStarted;
    clearBlockingCardsOnStop(store, blkRun.id);
    releaseRead();
    await expect(inflight).rejects.toMatchObject({ status: 409, code: 'incompatible_state' });
    expect(stopReadyPR).not.toHaveBeenCalled();
    expect(stopMergePR).not.toHaveBeenCalled();
    expect(store.getRun(blkRun.id)?.cards?.find((c) => c.id === blkCard.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'stop' });

    // Concurrent set calls revalidate synchronously after await: key updates in place and 5-card cap holds
    currentForge = makeForge();
    const raceRun = store.createRun({ title: 'concurrent-set', workflow: 'quick-task', task: 't', steps: [] });
    const raceGen = activateRun(raceRun);
    const [dupA, dupB] = await Promise.all([
      controller.handleAction(raceRun.id, { action: 'set', kind: 'merge_pr', key: 'same', title: 'Merge A', payload: briefed({ prUrl: PR_URL(42) }) }, raceGen),
      controller.handleAction(raceRun.id, { action: 'set', kind: 'merge_pr', key: 'same', title: 'Merge B', payload: briefed({ prUrl: PR_URL(42) }) }, raceGen),
    ]);
    expect(dupA.ok && dupB.ok).toBe(true);
    expect((store.getRun(raceRun.id)?.cards ?? []).filter((c) => c.phase === CARD_OPEN)).toHaveLength(1);
    const burst = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((i) =>
        controller.handleAction(raceRun.id, { action: 'set', kind: 'merge_pr', title: `Burst ${i}`, payload: briefed({ prUrl: PR_URL(40 + i) }) }, raceGen)),
    );
    expect(burst.filter((r) => r.ok)).toHaveLength(4);
    expect(burst.filter((r) => !r.ok).map((r) => r.code)).toEqual(['cards_full', 'cards_full']);
    expect((store.getRun(raceRun.id)?.cards ?? []).filter((c) => c.phase === CARD_OPEN)).toHaveLength(5);
  });

  it('rejects submission when a same-key card update lands while target resolution is awaited', async () => {
    const updateRun = store.createRun({ title: 'update-race', workflow: 'quick-task', task: 't', steps: [] });
    const updateGen = activateRun(updateRun);
    const initCard = await controller.handleAction(updateRun.id, {
      action: 'set', kind: 'merge_pr', key: 'pr-card', title: 'Merge 42', payload: briefed({ prNumber: 42 }),
    }, updateGen);
    if (!initCard.ok) throw new Error(initCard.message);
    let releaseForge!: () => void;
    let onForgeRead!: () => void;
    const forgeRead = new Promise<void>((resolve) => { onForgeRead = resolve; });
    const mergeAfterUpdate = vi.fn();
    const delayedForge = makeForge({ mergePR: mergeAfterUpdate });
    const staleSubmit = submitAsShown(controller, store, updateRun.id, initCard.card.id, {}, OPERATOR_ACTOR, {
      forge: {
        resolveProjectForge: () => new Promise<CardProjectForge | null>((resolve) => {
          releaseForge = () => resolve(delayedForge);
          onForgeRead();
        }),
        getBranchHead: async () => undefined,
        lookupMergedPullRequests: lookupMergedMock,
      },
    });
    await forgeRead;
    const updated = await controller.handleAction(updateRun.id, {
      action: 'set', kind: 'merge_pr', key: 'pr-card', title: 'Merge 99', payload: briefed({ prUrl: PR_URL(99) }),
    }, updateGen);
    expect(updated.ok).toBe(true);
    releaseForge();
    await expect(staleSubmit).rejects.toMatchObject({ status: 409, code: 'card_changed' });
    expect(mergeAfterUpdate).not.toHaveBeenCalled();
    expect(store.getRun(updateRun.id)?.cards?.find((c) => c.id === initCard.card.id)).toMatchObject({
      phase: CARD_OPEN, title: 'Merge 99', pr: { owner: 'hearsay-tools', repo: 'squawk', number: 99 },
    });
  });

  it('routes merge-queue PRs through enqueuePR or enableAutoMerge and preserves unsupported_forge and double-click lock', async () => {
    const run = store.createRun({ title: 'queue-routing', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run.id, { branch: 'cez/abc12345' });
    const gen = activateRun(run);

    // 1. Base branch requires merge queue -> selects enqueuePR, not mergePR
    const mergePR = vi.fn();
    const enqueuePR = vi.fn(async (number: number) => ({ queued: true as const, number, url: PR_URL(number), queueEntryId: 'MQE_42' }));
    const enableAutoMerge = vi.fn(async (number: number, input: { method?: 'squash' | 'merge' | 'rebase' }) => ({
      enabled: true as const, number, url: PR_URL(number), ...(input.method ? { method: input.method } : {}),
    }));
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true }) })),
      mergePR, enqueuePR, enableAutoMerge,
    });
    const c1 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Queue #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen);
    if (!c1.ok) throw new Error(c1.message);
    const r1 = await submitAsShown(controller, store, run.id, c1.card.id, {}, OPERATOR_ACTOR);
    expect(enqueuePR).toHaveBeenCalledWith(42, expect.objectContaining({ expectedHeadSha: SHA_A, expectedHeadRef: 'cez/abc12345', requirePassingChecks: true }));
    expect(mergePR).not.toHaveBeenCalled();
    expect(enableAutoMerge).not.toHaveBeenCalled();
    expect(r1.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, isInMergeQueue: true, queued: true, queueEntryId: 'MQE_42' } });

    // 2. Pending checks with requirePassingChecks=false + autoMergeAllowed -> arms enableAutoMerge
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({
        available: true as const,
        mergeState: makeMergeState({ requiresMergeQueue: true, autoMergeAllowed: true, canMerge: false, eligibility: 'pending', checks: [{ name: 'ci', state: 'pending', required: true }], blockers: [{ code: 'pending', message: 'Checks are pending.' }] }),
      })),
      mergePR, enqueuePR, enableAutoMerge,
    });
    const c2 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Arm #42', payload: briefed({ prUrl: PR_URL(42), requirePassingChecks: false }) }, gen);
    if (!c2.ok) throw new Error(c2.message);
    const r2 = await submitAsShown(controller, store, run.id, c2.card.id, { requirePassingChecks: false }, OPERATOR_ACTOR);
    expect(enableAutoMerge).toHaveBeenCalledWith(42, expect.objectContaining({ expectedHeadSha: SHA_A, requirePassingChecks: false }));
    expect(r2.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, autoMergeEnabled: true } });

    // 3. Forge omitting both enqueuePR and enableAutoMerge on merge-queue repo -> create refused; a card opened earlier gets 409 unsupported_forge and stays open
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true }) })), mergePR });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Unsupported #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen))
      .toMatchObject({ ok: false, code: 'pr_not_mergeable', message: expect.stringContaining('cannot enqueue or enable auto-merge') });
    currentForge = makeForge();
    const c3 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Unsupported #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen);
    if (!c3.ok) throw new Error(c3.message);
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true }) })), mergePR });
    await expect(submitAsShown(controller, store, run.id, c3.card.id, {}, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'unsupported_forge' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === c3.card.id)?.phase).toBe(CARD_OPEN);
    expect(mergePR).not.toHaveBeenCalled();

    // 4. Already in merge queue or auto-merge armed -> succeeds cleanly without mutating
    const alreadyEnqueue = vi.fn();
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, isInMergeQueue: true }) })), enqueuePR: alreadyEnqueue });
    const r3 = await submitAsShown(controller, store, run.id, c3.card.id, {}, OPERATOR_ACTOR);
    expect(alreadyEnqueue).not.toHaveBeenCalled();
    expect(r3.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, isInMergeQueue: true, alreadyQueued: true } });

    // 5. Concurrent double-click while enqueuePR is in flight returns 409 card_already_submitting
    let releaseQueue!: () => void;
    let onQueueStarted!: () => void;
    const queueStarted = new Promise<void>((resolve) => { onQueueStarted = resolve; });
    const slowEnqueue = vi.fn((number: number) => new Promise<{ queued: true; number: number; url: string }>((resolve) => {
      releaseQueue = () => resolve({ queued: true, number, url: PR_URL(number) });
      onQueueStarted();
    }));
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true }) })), enqueuePR: slowEnqueue });
    const c4 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Race #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen);
    if (!c4.ok) throw new Error(c4.message);
    const first = submitAsShown(controller, store, run.id, c4.card.id, {}, OPERATOR_ACTOR);
    await queueStarted;
    await expect(submitAsShown(controller, store, run.id, c4.card.id, {}, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'card_already_submitting' });
    releaseQueue();
    expect((await first).card.phase).toBe('submitted');
    expect(slowEnqueue).toHaveBeenCalledTimes(1);

    // 6. Passing BEHIND/BLOCKED PR on merge-queue branch enqueues via canEnqueue; failing required check blocks
    const behindEnqueue = vi.fn(async (number: number) => ({ queued: true as const, number, url: PR_URL(number), queueEntryId: 'MQE_BEHIND' }));
    currentForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, canMerge: false, canEnqueue: true, eligibility: 'unknown', blockers: [{ code: 'unknown', message: 'Branch is behind.' }] }) })),
      enqueuePR: behindEnqueue,
    });
    const c5 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Behind #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen);
    if (!c5.ok) throw new Error(c5.message);
    expect((await submitAsShown(controller, store, run.id, c5.card.id, {}, OPERATOR_ACTOR)).card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, queued: true, queueEntryId: 'MQE_BEHIND' } });
    const failingForge = makeForge({
      prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, canMerge: false, eligibility: 'blocked', blockers: [{ code: 'checks-failing', message: 'One or more checks are failing.' }] }) })),
      enqueuePR: behindEnqueue,
    });
    currentForge = failingForge;
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Behind fail #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen))
      .toMatchObject({ ok: false, code: 'pr_not_mergeable', message: expect.stringContaining('One or more checks are failing.') });
    currentForge = makeForge({ enqueuePR: behindEnqueue });
    const c6 = await controller.handleAction(run.id, { action: 'set', kind: 'merge_pr', title: 'Behind fail #42', payload: briefed({ prUrl: PR_URL(42) }) }, gen);
    if (!c6.ok) throw new Error(c6.message);
    currentForge = failingForge;
    await expect(submitAsShown(controller, store, run.id, c6.card.id, {}, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'merge_blocked' });
  });

  it('reconciles queue/auto-merge crashes only for matching expected head and reopens on stale-head mismatch', async () => {
    const run = store.createRun({ title: 'queue-reconcile', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.done);
    const makeSubmittingCard = (id: string, token: string, extraTarget: Record<string, unknown> = {}): SupervisorCard => ({
      id, kind: 'merge_pr', authority: 'operator', blocking: false, notify: 'always', phase: 'submitting', title: 'Merge PR #42',
      payload: { prUrl: PR_URL(42) }, pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 },
      effectiveTarget: { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 }, number: 42, url: PR_URL(42), expectedHeadSha: SHA_A, expectedHeadRef: 'cez/abc12345', requirePassingChecks: true, markReady: true, ...extraTarget },
      submitToken: token, submitStartedAt: '2026-12-07T10:00:00.000Z', createdAt: '2026-12-07T09:55:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z', createdByRunId: run.id,
    });

    // Matching head reconciled via isInMergeQueue === true and autoMergeEnabled === true
    store.updateRun(run.id, { cards: [makeSubmittingCard(UUID(501), UUID(502))] });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, isInMergeQueue: true }) })) });
    await controller.reconcileAll();
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(501))).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, isInMergeQueue: true, queued: true, reconciled: true } });
    expect(continueMock).toHaveBeenCalledTimes(1);

    store.updateRun(run.id, { cards: [makeSubmittingCard(UUID(503), UUID(504))] });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, autoMergeEnabled: true }) })) });
    await controller.reconcileAll();
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === UUID(503))).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, autoMergeEnabled: true, reconciled: true } });
    expect(continueMock).toHaveBeenCalledTimes(2);

    // Stale-head mismatch: another actor pushed+enqueued SHA_B -> must NOT reconcile head A as submitted or trigger continue
    const run2 = store.createRun({ title: 'stale-reconcile', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(run2.id, { branch: 'cez/abc12345' });
    const gen2 = activateRun(run2);
    const prMergeState = vi.fn()
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, headSha: SHA_A }) })
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, headSha: SHA_B, isInMergeQueue: true }) })
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, headSha: SHA_A }) })
      .mockResolvedValueOnce({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, headSha: SHA_A, isInMergeQueue: true }) });
    currentForge = makeForge();
    const c = await controller.handleAction(run2.id, { action: 'set', kind: 'merge_pr', title: 'Queue #42', payload: briefed({ prUrl: PR_URL(42), branch: 'cez/abc12345', expectedHeadSha: SHA_A }) }, gen2);
    if (!c.ok) throw new Error(c.message);
    currentForge = makeForge({
      prMergeState,
      enqueuePR: vi.fn()
        .mockResolvedValueOnce({ queued: false as const, status: 409, code: 'stale-head', error: 'Head changed' })
        .mockRejectedValueOnce(new Error('socket hang up')),
    });
    await expect(submitAsShown(controller, store, run2.id, c.card.id, {}, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'card_execution_failed' });
    expect(store.getRun(run2.id)?.cards?.find((card) => card.id === c.card.id)?.phase).toBe(CARD_OPEN);
    expect(continueMock).toHaveBeenCalledTimes(2);
    // Crash recovery also refuses mismatched head on autoMergeEnabled and logs note
    store.updateRun(run.id, { cards: [makeSubmittingCard(UUID(505), UUID(506))] });
    currentForge = makeForge({ prMergeState: vi.fn(async () => ({ available: true as const, mergeState: makeMergeState({ requiresMergeQueue: true, headSha: SHA_B, autoMergeEnabled: true }) })) });
    await controller.reconcileAll();
    expect(store.getRun(run.id)?.cards?.find((card) => card.id === UUID(505))?.phase).toBe(CARD_OPEN);
    expect(store.eventLog.readEvents(run.id).some((e) => e.type === 'note' && /changed head/i.test(String(e.message)))).toBe(true);
    expect(continueMock).toHaveBeenCalledTimes(2);
    // Matching-head ambiguous network error still reconciles cleanly as submitted
    currentForge = makeForge({ prMergeState, enqueuePR: vi.fn(async () => { throw new Error('socket hang up'); }) });
    const res = await submitAsShown(controller, store, run2.id, c.card.id, {}, OPERATOR_ACTOR);
    expect(res.card).toMatchObject({ phase: 'submitted', outcomeData: { number: 42, isInMergeQueue: true, queued: true, reconciled: true } });
  });
});
