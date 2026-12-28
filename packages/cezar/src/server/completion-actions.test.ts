import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { setRunStatus, seedRuns, readPersistedRuns, blockRunWrites } from '../runs/run-store.testkit.ts';
import type {
  ForgeDefinition,
  ForgeEnableAutoMergeInput,
  ForgeEnqueueInput,
  ForgeMergeInput,
  ForgePrMergeState,
  ForgePrMergeStateResult,
  ForgeProjectClient,
} from '../core/forge-registry.ts';
import type { ProjectForge } from './project-forge.ts';
import { type CompletionActionDeps, CompletionActionCoordinator } from './completion-actions.ts';

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));
function fixture(
  patch: Partial<RunRecord> = {},
  repository = 'https://github.com/o/r',
  capabilities: { enqueue?: boolean; enableAutoMerge?: boolean; merge?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'cez-complete-actions-')), dir = join(root, '.ai/squawk');
  const id = randomUUID(), token = randomUUID(), sha = 'a'.repeat(40), branch = 'cez/task';
  const record = { id, title: 'task', task: 'task', workflow: 'quick-task', steps: [], status: RUN_STATUS.done, tokensUsed: 0,
    createdAt: '2026-01-01T00:00:00.000Z', archived: false, archiveWhenDone: true, autoMergePr: true,
    completionAction: { id: token, phase: 'pending' }, branch, worktreePath: join(root, 'worktree'),
    pullRequests: [{ number: 12, url: 'https://github.com/o/r/pull/12', source: 'created' }], ...patch };
  seedRuns(dir, [record]);
  let store = RunStore.open(dir, { keepLive: true, maintenance: true });
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  let state: ForgePrMergeState = { number: 12, title: 'task', url: 'https://github.com/o/r/pull/12', state: 'open', isDraft: false,
    headRef: branch, baseRef: 'main', headSha: sha, mergeable: 'mergeable', reviewDecision: 'approved',
    checks: [{ name: 'test', state: 'passing', required: true }], methods: ['squash'], defaultMethod: 'squash',
    eligibility: 'ready', blockers: [], canMerge: true, canOverride: false };
  const read = vi.fn(async (): Promise<ForgePrMergeStateResult> => ({ available: true, mergeState: state }));
  const merge = vi.fn(async (_number: number, _input: ForgeMergeInput) => ({ merged: true as const, number: 12, url: state.url, method: 'squash' as const }));
  const enqueue = vi.fn(async (_number: number, _input: ForgeEnqueueInput) => ({ queued: true as const, number: 12, url: state.url, queueEntryId: 'MQE_12' }));
  const enableAutoMerge = vi.fn(async (_number: number, _input: ForgeEnableAutoMergeInput) => ({ enabled: true as const, number: 12, url: state.url, method: 'squash' as const }));
  const ready = vi.fn(async (): Promise<ForgePrMergeStateResult> => { state = { ...state, isDraft: false }; return { available: true, mergeState: state }; });
  const client = {
    prMergeState: read,
    readyPR: ready,
    ...(capabilities.merge !== false ? { mergePR: merge } : {}),
    ...(capabilities.enqueue ? { enqueuePR: enqueue } : {}),
    ...(capabilities.enableAutoMerge ? { enableAutoMerge } : {}),
  } as unknown as ForgeProjectClient;
  const url = new URL(repository), [owner = '', repo = ''] = url.pathname.split('/').filter(Boolean);
  const projectForge: ProjectForge = { forge: { id: 'github' } as ForgeDefinition, remote: { host: url.host, owner, repo }, login: undefined, client };
  const forge = vi.fn(async (): Promise<ProjectForge | null> => projectForge);
  const head = vi.fn(async () => sha as string | undefined);
  const deps: CompletionActionDeps = { projects: async () => [{ id: 'p', root }], forge, head,
    withStore: async (_project, work) => work(store, () => true) };
  const coordinator = () => new CompletionActionCoordinator(deps, 0);
  return { id, token, dir, read, merge, enqueue, enableAutoMerge, ready, forge, head, coordinator, store: () => store,
    state: (patch: Partial<ForgePrMergeState>) => { state = { ...state, ...patch }; },
    restart: () => { store.close(); store = RunStore.open(dir, { keepLive: true, maintenance: true }); } };
}

it('merges a verified current head before committing the archive, without a live manager', async () => {
  const f = fixture();
  f.merge.mockImplementationOnce(async () => {
    expect(readPersistedRuns(f.dir)[0].archived).toBe(false);
    return { merged: true, number: 12, url: 'https://github.com/o/r/pull/12', method: 'squash' };
  });
  await f.coordinator().tick();
  expect(f.merge).toHaveBeenCalledWith(12, expect.objectContaining({ expectedHeadSha: 'a'.repeat(40), expectedHeadRef: 'cez/task', requirePassingChecks: true }));
  expect(f.merge.mock.calls[0]?.[1]).not.toHaveProperty('overrideRules');
  expect(readPersistedRuns(f.dir)[0]).toMatchObject({ archived: true, completionAction: { phase: 'complete' } });
});
it('marks its draft ready, then checks CI and merges', async () => {
  const f = fixture(); f.state({ isDraft: true });
  await f.coordinator().tick();
  expect(f.ready).toHaveBeenCalledOnce(); expect(f.merge).toHaveBeenCalledOnce();
});
it.each(['pending', 'failing', 'unknown', 'absent'] as const)('keeps %s CI visible and retries after restart', async status => {
  const f = fixture(); f.state({ checks: status === 'absent' ? [] : [{ name: 'test', state: status, required: false }] });
  await f.coordinator().tick();
  expect(f.merge).not.toHaveBeenCalled(); expect(f.store().getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('CI') } });
  f.restart(); f.state({ checks: [{ name: 'test', state: 'passing', required: false }] });
  await f.coordinator().tick(); expect(f.store().getRun(f.id)?.archived).toBe(true);
});
it('requires GitHub reviews and branch rules even when CI passes', async () => {
  const f = fixture(); f.state({ canMerge: false, canOverride: true, blockers: [{ code: 'review', message: 'Review required' }] });
  await f.coordinator().tick(); expect(f.merge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)?.completionAction?.message).toBe('Review required');
});
it.each(['head', 'branch', 'repository', 'host', 'closed'] as const)('refuses changed %s identity', async change => {
  const f = fixture();
  f.state(change === 'head' ? { headSha: 'b'.repeat(40) } : change === 'branch' ? { headRef: 'other' } : change === 'repository' ? { url: 'https://github.com/foreign/r/pull/12' }
    : change === 'host' ? { url: 'https://git.example.com/o/r/pulls/12' } : { state: 'closed' });
  await f.coordinator().tick(); expect(f.merge).not.toHaveBeenCalled(); expect(f.store().getRun(f.id)?.archived).toBe(false);
});
it.each(['unchanged', 'disable', 'continue', 'restore', 'stop', 'branch'] as const)('checks intent after a ready PR read: %s', async change => {
  const f = fixture(), c = f.coordinator();
  const readReady = f.read.getMockImplementation()!;
  f.read.mockImplementationOnce(async () => {
    if (change === 'disable') f.store().updateRun(f.id, { autoMergePr: false });
    if (change === 'continue') setRunStatus(f.store(), f.id, RUN_STATUS.running);
    if (change === 'restore') { f.store().archive.setArchived(f.id, true); f.store().archive.setArchived(f.id, false); }
    if (change === 'stop') c.stop();
    if (change === 'branch') f.store().updateRun(f.id, { branch: 'changed' });
    return readReady();
  });
  await c.tick();
  expect(f.read).toHaveBeenCalled();
  if (change === 'unchanged') {
    expect(f.merge).toHaveBeenCalledOnce();
    expect(f.store().getRun(f.id)?.archived).toBe(true);
    return;
  }
  expect(f.merge).not.toHaveBeenCalled();
  if (change !== 'disable') expect(f.store().getRun(f.id)?.archived).toBe(false);
});
it('does not archive when settings change while a GitHub merge is in flight', async () => {
  const f = fixture();
  f.merge.mockImplementationOnce(async () => {
    f.store().updateRun(f.id, { archiveWhenDone: false });
    return { merged: true, number: 12, url: 'https://github.com/o/r/pull/12', method: 'squash' };
  });
  await f.coordinator().tick(); expect(f.store().getRun(f.id)?.archived).toBe(false);
});
it('reconciles an already merged PR after response loss and restart without repeating a mutation', async () => {
  const f = fixture(); f.state({ state: 'merged' }); f.restart();
  await f.coordinator().tick(); expect(f.merge).not.toHaveBeenCalled(); expect(f.store().getRun(f.id)?.archived).toBe(true);
});
it('merges a legacy created /pulls/N link on the project host', async () => {
  const f = fixture({ pullRequests: undefined, pullRequestUrl: 'https://git.example.com/o/r/pulls/12' }, 'https://git.example.com/o/r');
  f.state({ url: 'https://git.example.com/o/r/pulls/12' });
  await f.coordinator().tick();
  expect(f.merge).toHaveBeenCalledOnce(); expect(f.store().getRun(f.id)?.archived).toBe(true);
});
it('archives no-PR completion without making a forge request', async () => {
  const f = fixture({ pullRequests: [] }); await f.coordinator().tick();
  expect(f.forge).not.toHaveBeenCalled(); expect(f.store().getRun(f.id)?.archived).toBe(true);
});
it.each([
  { number: 12, source: 'declared' as const },
  { number: 12, url: 'https://github.com/foreign/r/pull/12', source: 'created' as const },
  { number: 12, url: 'https://git.example.com/o/r/pulls/12', source: 'created' as const },
  { number: 12, source: 'created' as const },
])('does not merge an unverified PR %j', async pr => {
  const f = fixture({ pullRequests: [pr] }); await f.coordinator().tick();
  expect(f.merge).not.toHaveBeenCalled(); expect(f.store().getRun(f.id)?.archived).toBe(false);
});
it.each(['review', 'failed', 'cancelled', 'waiting'] as const)('does no automatic work in %s', async status => {
  const f = fixture({ status }); await f.coordinator().tick(); expect(f.forge).not.toHaveBeenCalled();
});
it('does not rearm a manually restored completion on restart', async () => {
  const f = fixture(); await f.coordinator().tick(); f.store().archive.setArchived(f.id, false); f.restart();
  await f.coordinator().tick(); expect(f.merge).toHaveBeenCalledOnce(); expect(f.store().getRun(f.id)?.archived).toBe(false);
});
it('leaves failed GitHub mutations visible with an actionable blocker', async () => {
  const f = fixture(); f.read.mockResolvedValueOnce({ available: false, reason: 'GitHub unavailable. Retry later.' });
  await f.coordinator().tick(); expect(f.store().getRun(f.id)?.completionAction).toMatchObject({ phase: 'blocked', message: 'GitHub unavailable. Retry later.' });
  expect(f.store().getRun(f.id)?.archived).toBe(false);
});

it('holds a committed family claim through remote reads and mutations', async () => {
  const f = fixture(), other = RunStore.open(f.dir, { keepLive: true, maintenance: true });
  try {
    f.read.mockImplementationOnce(async () => {
      f.store().persistence.flush(); // A store sweep must retain the in-flight family claim.
      expect(other.claims.runOwnership(f.id)).toBe('foreign');
      expect(other.updateRun(f.id, { autoMergePr: false })).toBeUndefined();
      return { available: true, mergeState: { number: 12, url: 'https://github.com/o/r/pull/12',
        headRef: 'cez/task', headSha: 'a'.repeat(40), state: 'merged' } as ForgePrMergeState };
    });
    await f.coordinator().tick();
    expect(f.read).toHaveBeenCalledOnce();
    expect(readPersistedRuns(f.dir)[0]).toMatchObject({ archived: true, autoMergePr: true });
  } finally { other.close(); }
});

it('does not contact GitHub while its family claim cannot commit', async () => {
  const f = fixture(), release = blockRunWrites(f.dir);
  try { await f.coordinator().tick(); } finally { release(); }
  expect(f.forge).not.toHaveBeenCalled();
  expect(f.merge).not.toHaveBeenCalled();
  expect(readPersistedRuns(f.dir)[0]).toMatchObject({ archived: false, completionAction: { phase: 'pending' } });
});

it('enqueues PRs on merge-queue branches, reconciles in-queue state across restart, and archives only after merged', async () => {
  const f = fixture({}, 'https://github.com/o/r', { enqueue: true, enableAutoMerge: true });
  f.state({ requiresMergeQueue: true });
  const coord = f.coordinator();
  await coord.tick();
  expect(f.enqueue).toHaveBeenCalledWith(12, expect.objectContaining({ expectedHeadSha: 'a'.repeat(40), expectedHeadRef: 'cez/task', requirePassingChecks: true }));
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.enableAutoMerge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('merge queue') } });

  // After restart, live state reports isInMergeQueue: true -> reconciles without repeating mutation or archiving prematurely
  f.restart();
  f.state({ requiresMergeQueue: true, isInMergeQueue: true });
  await f.coordinator().tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)?.archived).toBe(false);

  // Once GitHub finishes merging -> archives cleanly
  f.state({ state: 'merged', isInMergeQueue: false });
  await f.coordinator().tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.store().getRun(f.id)).toMatchObject({ archived: true, completionAction: { phase: 'complete' } });
});

it('falls back to enableAutoMerge on merge-queue branches when enqueuePR is omitted and reconciles autoMergeEnabled', async () => {
  const f = fixture({}, 'https://github.com/o/r', { enableAutoMerge: true });
  f.state({ requiresMergeQueue: true });
  await f.coordinator().tick();
  expect(f.enableAutoMerge).toHaveBeenCalledWith(12, expect.objectContaining({ method: 'squash', expectedHeadSha: 'a'.repeat(40), expectedHeadRef: 'cez/task', requirePassingChecks: true }));
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)?.archived).toBe(false);

  // Reconcile autoMergeEnabled across restart without re-arming
  f.restart();
  f.state({ requiresMergeQueue: true, autoMergeEnabled: true });
  await f.coordinator().tick();
  expect(f.enableAutoMerge).toHaveBeenCalledTimes(1);
  expect(f.store().getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('Auto-merge') } });
});

it('surfaces an unsupported-forge blocker when a merge-queue repo lacks both enqueuePR and enableAutoMerge', async () => {
  const f = fixture({}, 'https://github.com/o/r', { merge: true });
  f.state({ requiresMergeQueue: true });
  await f.coordinator().tick();
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('merge-queue') } });
});

it('does not re-enqueue the same head after merge-queue eviction, including across restart, until a new head is pushed', async () => {
  const f = fixture({}, 'https://github.com/o/r', { enqueue: true });
  f.state({ requiresMergeQueue: true });
  const coord = f.coordinator();
  await coord.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  // Same-process eviction: PR leaves queue while still looking canMerge on same head -> never re-enqueues
  f.state({ requiresMergeQueue: true, isInMergeQueue: false, canMerge: true });
  await coord.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.store().getRun(f.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('removed from the merge queue') } });
  // Across restart with forge-reported mergeQueueEvicted -> still refuses re-enqueue
  f.restart();
  f.state({ requiresMergeQueue: true, isInMergeQueue: false, mergeQueueEvicted: true, canMerge: true });
  await f.coordinator().tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  // New commit clears eviction -> allows enqueueing the new head once
  const nextSha = 'b'.repeat(40);
  f.head.mockResolvedValue(nextSha);
  f.state({ headSha: nextSha, requiresMergeQueue: true, isInMergeQueue: false, mergeQueueEvicted: false, canMerge: true });
  await coord.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(2);
  expect(f.enqueue).toHaveBeenLastCalledWith(12, expect.objectContaining({ expectedHeadSha: nextSha }));
});

it('enqueues passing BEHIND/BLOCKED PRs when canEnqueue is true and defers when failing or queueStateUnknown', async () => {
  const f = fixture({}, 'https://github.com/o/r', { enqueue: true });
  f.state({ requiresMergeQueue: true, canMerge: false, canEnqueue: true, eligibility: 'unknown', blockers: [{ code: 'unknown', message: 'Branch is behind.' }] });
  await f.coordinator().tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1);
  const fBlocked = fixture({}, 'https://github.com/o/r', { enqueue: true });
  fBlocked.state({ requiresMergeQueue: true, canMerge: false, eligibility: 'blocked', blockers: [{ code: 'checks-failing', message: 'Checks failing.' }] });
  await fBlocked.coordinator().tick();
  expect(fBlocked.enqueue).not.toHaveBeenCalled();
  const fUnknown = fixture({}, 'https://github.com/o/r', { enqueue: true });
  fUnknown.state({ requiresMergeQueue: true, queueStateUnknown: true, canEnqueue: true });
  await fUnknown.coordinator().tick();
  expect(fUnknown.enqueue).not.toHaveBeenCalled();
  expect(fUnknown.store().getRun(fUnknown.id)).toMatchObject({ archived: false, completionAction: { phase: 'blocked', message: expect.stringContaining('merge-queue state') } });
});

it('waits, without a second submission, for a draft that entered the merge queue while it was marked ready', async () => {
  const f = fixture({}, 'https://github.com/o/r', { enqueue: true });
  f.state({ requiresMergeQueue: true, isDraft: true });
  f.ready.mockImplementationOnce(async () => {
    f.state({ isDraft: false, isInMergeQueue: true });
    return f.read();
  });
  const coord = f.coordinator();
  await coord.tick();
  expect(f.store().getRun(f.id)?.completionAction).toMatchObject({ phase: 'blocked', message: 'PR is in the merge queue; waiting for merge to complete.' });
  // The queue drops the PR on the same head: that head counts as submitted.
  f.state({ isInMergeQueue: false });
  await coord.tick();
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)?.completionAction?.message).toContain('removed from the merge queue');
});
it('does not merge when the local branch moves after the PR was checked', async () => {
  const f = fixture();
  f.head.mockResolvedValueOnce('a'.repeat(40)).mockResolvedValueOnce('b'.repeat(40));
  await f.coordinator().tick();
  expect(f.merge).not.toHaveBeenCalled();
  expect(f.store().getRun(f.id)?.completionAction?.message).toBe('The task branch changed. Wait for CI on the new head.');
});
