import '../built-in-run-slots.testkit.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { createWorktree } from '../git-worktree.ts';
import { projectPaths } from '../project-paths.ts';
import { createOwnedWorkspace, verifyOwnedWorkspace } from '../workspaces/workspace.ts';
import { liveGitDir } from '../workspaces/workspace-git.ts';
import { readIdentityFile, readReceipt, receiptLocation } from '../workspaces/workspace-record.ts';
import { expectReplacedByRename } from '../workspaces/receipt-replacement.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { RunStore, type RunRecord, type RunStatus } from './store.ts';
import { isReclaimable, reclaimWorktree, rematerializeReclaimedWorktree, rematerializeReclaimedWorktreeResult, selectReclaimableWorktrees } from './retention.ts';

/**
 * The pure retention selector (#483). It only reads a handful of fields, so the
 * tests build minimal run records rather than driving the whole store.
 */
function run(partial: {
  id: string;
  status: RunStatus;
  worktreePath?: string | null;
  createdAt?: string;
  finishedAt?: string;
  worktreeReclaimedAt?: string;
  role?: 'worker' | 'invalid';
  destroying?: boolean;
}): RunRecord {
  // The selector reads only `role`, `parentRunId`, `destroy` and the workspace kind, so a worker here is that much and
  // no more; the cast is the one loose field, and the record around it is typed.
  const delegation =
    partial.role === 'invalid'
      ? { role: 'invalid' as const }
      : partial.role === 'worker'
        ? {
            role: 'worker' as const,
            parentRunId: 'parent',
            permissions: [] as const,
            workspace: { ownerRunId: partial.id, resourceId: partial.id, kind: 'owned-isolated' as const, path: process.cwd(), branch: `cez/${partial.id}`, baselineSha: 'a'.repeat(40) },
            ...(partial.destroying
              ? {
                  destroy: {
                    requestedAt: '2026-07-01T00:00:00.000Z',
                    phase: 'requested' as const,
                    remaining: ['worktree'],
                  },
                }
              : {}),
          }
        : undefined;
  const worktreePath = partial.worktreePath === null ? undefined : partial.worktreePath ?? process.cwd();
  return makeRunRecord({
    id: partial.id,
    status: partial.status,
    createdAt: partial.createdAt ?? '2026-01-01T00:00:00.000Z',
    ...(partial.finishedAt === undefined ? {} : { finishedAt: partial.finishedAt }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(partial.worktreeReclaimedAt === undefined ? {} : { worktreeReclaimedAt: partial.worktreeReclaimedAt }),
    ...(delegation === undefined ? {} : { delegation: delegation as unknown as RunRecord['delegation'] }),
  });
}

describe('selectReclaimableWorktrees (#483)', () => {
  it('keeps the newest N finished worktrees and reclaims the older ones', () => {
    const runs = [
      run({ id: 'a', status: RUN_STATUS.done, finishedAt: '2026-07-01T00:00:00Z' }),
      run({ id: 'b', status: RUN_STATUS.done, finishedAt: '2026-07-02T00:00:00Z' }),
      run({ id: 'c', status: RUN_STATUS.failed, finishedAt: '2026-07-03T00:00:00Z' }),
      run({ id: 'd', status: RUN_STATUS.cancelled, finishedAt: '2026-07-04T00:00:00Z' }),
    ];
    // keep the 2 newest (d, c) → reclaim the 2 oldest (b, a).
    expect(selectReclaimableWorktrees(runs, 2).sort()).toEqual(['a', 'b']);
  });

  it('orders by finishedAt, falling back to createdAt when finishedAt is absent', () => {
    const runs = [
      run({ id: 'old', status: RUN_STATUS.done, createdAt: '2026-06-01T00:00:00Z' }),
      run({ id: 'new', status: RUN_STATUS.done, finishedAt: '2026-07-09T00:00:00Z' }),
    ];
    expect(selectReclaimableWorktrees(runs, 1)).toEqual(['old']);
  });

  it('excludes review and live runs from the budget entirely', () => {
    const runs = [
      run({ id: 'review', status: RUN_STATUS.review, finishedAt: '2026-07-09T00:00:00Z' }),
      run({ id: 'running', status: RUN_STATUS.running }),
      run({ id: 'queued', status: RUN_STATUS.queued }),
      run({ id: 'waiting', status: RUN_STATUS.waiting }),
      run({ id: 'done1', status: RUN_STATUS.done, finishedAt: '2026-07-01T00:00:00Z' }),
      run({ id: 'done2', status: RUN_STATUS.done, finishedAt: '2026-07-02T00:00:00Z' }),
    ];
    // Only done1/done2 count; keep=1 reclaims the older finished one (done1).
    expect(selectReclaimableWorktrees(runs, 1)).toEqual(['done1']);
  });

  it('excludes runs with no worktree dir and already-reclaimed runs', () => {
    const runs = [
      run({ id: 'nodir', status: RUN_STATUS.done, worktreePath: null, finishedAt: '2026-07-05T00:00:00Z' }),
      run({ id: 'gone', status: RUN_STATUS.done, worktreeReclaimedAt: '2026-07-05T00:00:00Z', finishedAt: '2026-07-04T00:00:00Z' }),
      run({ id: 'new-dir', status: RUN_STATUS.done, finishedAt: '2026-07-03T00:00:00Z' }),
      run({ id: 'old-dir', status: RUN_STATUS.done, finishedAt: '2026-07-02T00:00:00Z' }),
    ];
    // Excluded newer records cannot take the one slot kept for a materialized worktree.
    expect(selectReclaimableWorktrees(runs, 1)).toEqual(['old-dir']);
  });

  it('does not let a missing worktree directory occupy a keep slot (#571)', () => {
    const missingPath = join(process.cwd(), '.missing-retention-worktree-571');
    const stale = run({
      id: 'stale',
      status: RUN_STATUS.done,
      worktreePath: missingPath,
      finishedAt: '2026-07-02T00:00:00Z',
    });
    const live = run({
      id: 'live',
      status: RUN_STATUS.done,
      finishedAt: '2026-07-01T00:00:00Z',
    });

    expect(isReclaimable(stale)).toBe(false);
    expect(selectReclaimableWorktrees([stale, live], 1)).toEqual([]);
  });

  it('treats keep=0 as unlimited (never reclaims)', () => {
    const runs = [
      run({ id: 'a', status: RUN_STATUS.done, finishedAt: '2026-07-01T00:00:00Z' }),
      run({ id: 'b', status: RUN_STATUS.done, finishedAt: '2026-07-02T00:00:00Z' }),
    ];
    expect(selectReclaimableWorktrees(runs, 0)).toEqual([]);
  });

  it('reclaims nothing when the count is at or below the limit', () => {
    const runs = [run({ id: 'a', status: RUN_STATUS.done, finishedAt: '2026-07-01T00:00:00Z' })];
    expect(selectReclaimableWorktrees(runs, 10)).toEqual([]);
  });

  it('isReclaimable reflects the finished + has-dir + not-yet-reclaimed rule', () => {
    expect(isReclaimable(run({ id: 'x', status: RUN_STATUS.done }))).toBe(true);
    expect(isReclaimable(run({ id: 'x', status: RUN_STATUS.review }))).toBe(false);
    expect(isReclaimable(run({ id: 'x', status: RUN_STATUS.done, worktreePath: null }))).toBe(false);
    expect(isReclaimable(run({ id: 'x', status: RUN_STATUS.done, worktreeReclaimedAt: '2026-07-05T00:00:00Z' }))).toBe(false);
  });

  it('treats a finished worker with an existing dir as reclaimable (#575)', () => {
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.done, role: 'worker' }))).toBe(true);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.failed, role: 'worker' }))).toBe(true);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.cancelled, role: 'worker' }))).toBe(true);
  });

  // hearsay-tools/squawk#2987: a failed or cancelled parent no longer pins a worker's directory.
  it('reclaims a finished worker within keep-N once its parent settles, and past it once the parent is archived', () => {
    const worker = run({ id: 'w', status: RUN_STATUS.done, role: 'worker', finishedAt: '2026-07-01T00:00:00Z' });
    const newer = run({ id: 'n', status: RUN_STATUS.done, finishedAt: '2026-07-03T00:00:00Z' });
    const parent = (status: RunStatus) => run({ id: 'parent', status, worktreePath: null });
    for (const status of [RUN_STATUS.waiting, RUN_STATUS.review]) {
      expect(isReclaimable(worker, () => parent(status)), status).toBe(false);
      expect(selectReclaimableWorktrees([parent(status), worker, newer], 1), status).toEqual([]);
    }
    for (const status of [RUN_STATUS.done, RUN_STATUS.failed, RUN_STATUS.cancelled]) {
      expect(isReclaimable(worker, () => parent(status)), status).toBe(true);
      expect(selectReclaimableWorktrees([parent(status), worker, newer], 1), status).toEqual(['w']);
      expect(selectReclaimableWorktrees([parent(status), worker, newer], 2), status).toEqual([]);
    }
    const archived = { ...parent(RUN_STATUS.failed), archived: true };
    expect(selectReclaimableWorktrees([archived, worker, newer], 2)).toEqual(['w']);
    // A live or destroying sibling keeps the family's directories inside the budget.
    for (const sibling of [run({ id: 's', status: RUN_STATUS.running, role: 'worker' }), run({ id: 's', status: RUN_STATUS.done, role: 'worker', destroying: true })]) {
      expect(selectReclaimableWorktrees([archived, worker, newer, sibling], 2)).toEqual([]);
      expect(selectReclaimableWorktrees([archived, worker, newer, sibling], 1)).toEqual([]);
      expect(selectReclaimableWorktrees([parent(RUN_STATUS.failed), worker, newer, sibling], 1)).toEqual([]);
    }
  });

  it('counts a worker at review as settled only once its family has ended', () => {
    const worker = run({ id: 'w', status: RUN_STATUS.review, role: 'worker' });
    const parent = run({ id: 'parent', status: RUN_STATUS.done, worktreePath: null });
    expect(isReclaimable(worker, () => parent)).toBe(false);
    expect(isReclaimable(worker, () => ({ ...parent, archived: true }))).toBe(true);
  });

  it('leaves live, review, destroying, and invalid workers non-reclaimable (#575)', () => {
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.running, role: 'worker' }))).toBe(false);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.queued, role: 'worker' }))).toBe(false);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.waiting, role: 'worker' }))).toBe(false);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.review, role: 'worker' }))).toBe(false);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.done, role: 'worker', destroying: true }))).toBe(false);
    expect(isReclaimable(run({ id: 'w', status: RUN_STATUS.done, role: 'invalid' }))).toBe(false);
  });

  it('reads no parent for a worker its own record rules out, and each parent once per selection', () => {
    const lookup = vi.fn(() => run({ id: 'parent', status: RUN_STATUS.done, worktreePath: null }));
    const ruledOut = [
      run({ id: 'destroyed', status: RUN_STATUS.done, role: 'worker', destroying: true }),
      run({ id: 'gone', status: RUN_STATUS.done, role: 'worker', worktreePath: join(process.cwd(), 'no-such-worktree') }),
      run({ id: 'reclaimed', status: RUN_STATUS.done, role: 'worker', worktreeReclaimedAt: '2026-07-01T00:00:00Z' }),
      run({ id: 'running', status: RUN_STATUS.running, role: 'worker' }),
    ];
    const list = vi.fn(() => []);
    for (const worker of ruledOut) expect(isReclaimable(worker, lookup, list), worker.id).toBe(false);
    expect(list).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    const workers = ['a', 'b', 'c'].map((id) => run({ id, status: RUN_STATUS.done, role: 'worker' }));
    const workersOf = vi.fn(() => workers);
    expect(selectReclaimableWorktrees([...ruledOut, ...workers], 1, lookup, workersOf)).toHaveLength(2);
    expect(lookup).toHaveBeenCalledOnce();
    expect(workersOf).toHaveBeenCalledOnce();
  });

  it('keeps an existing finished host while a shared worker runs there', () => {
    const host = run({ id: 'host', role: 'worker', status: RUN_STATUS.done });
    const shared = makeRunRecord({ id: 'child', status: RUN_STATUS.running, delegation: {
      role: 'worker', parentRunId: 'parent', permissions: [],
      workspace: { kind: 'shared', hostRunId: host.id, ownerRunId: 'child', resourceId: 'r', path: process.cwd(), baselineSha: 'a'.repeat(40) },
    } });
    const workersOf = vi.fn(() => [shared]);
    expect(isReclaimable(host, undefined, workersOf)).toBe(false);
    expect(workersOf).toHaveBeenCalledWith('parent');
  });

  it('reclaims a finished-worker majority when over keep (#575)', () => {
    // Operator snapshot: 23 finished workers (June) + 7 finished parents (July), keep 8.
    const workers = Array.from({ length: 23 }, (_, i) =>
      run({
        id: `w${String(i).padStart(2, '0')}`,
        status: RUN_STATUS.done,
        role: 'worker',
        finishedAt: `2026-06-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
      }),
    );
    const parents = Array.from({ length: 7 }, (_, i) =>
      run({
        id: `p${i}`,
        status: RUN_STATUS.done,
        finishedAt: `2026-07-0${i + 1}T00:00:00Z`,
      }),
    );
    const reclaimed = selectReclaimableWorktrees([...workers, ...parents], 8);
    // 30 reclaimable; keep the 7 July parents + newest worker (w22). Reclaim the other 22 workers.
    expect(reclaimed).toHaveLength(22);
    expect(reclaimed.every((id) => id.startsWith('w'))).toBe(true);
    expect(reclaimed).not.toContain('w22');
    expect(parents.every((p) => !reclaimed.includes(p.id))).toBe(true);
  });
});

describe('rematerializeReclaimedWorktree for receipted plain tasks (E4 S4)', { timeout: 30_000 }, () => {
  const GIT_ID = ['-c', 'user.name=test', '-c', 'user.email=test@local'];
  const tempRoots: string[] = [];
  const openStores: RunStore[] = [];

  afterEach(() => {
    for (const s of openStores.splice(0)) s.close();
    for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function initRepo() {
    const root = mkdtempSync(join(tmpdir(), 'cez-retention-s4-'));
    tempRoots.push(root);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['config', 'gc.auto', '0'], { cwd: root });
    execFileSync('git', ['config', 'maintenance.auto', 'false'], { cwd: root });
    writeFileSync(join(root, 'base.txt'), 'base\n');
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'base'], { cwd: root });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    mkdirSync(join(root, '.ai', 'squawk'), { recursive: true });
    const store = RunStore.open(projectPaths(root).write);
    openStores.push(store);
    return { root, baseSha, store };
  }

  it('writes the admin marker and atomically replaces receipt.gitDir while clearing reclaimedAt and keeping branchIdentity', async () => {
    const { root, baseSha, store } = initRepo();
    const rec = store.createRun({ title: 'plain owned', workflow: 'quick-task', task: 'work', steps: [] });
    const planned = rec.workspace!;
    if (planned.kind !== 'owned') throw new Error('expected owned workspace');
    const owned = await createOwnedWorkspace(root, rec.id, baseSha, {
      ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
      path: planned.path, branch: planned.branch, baselineSha: baseSha,
    });
    writeFileSync(join(owned.path, 'work.txt'), 'commit on branch\n');
    execFileSync('git', ['add', 'work.txt'], { cwd: owned.path });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'task commit'], { cwd: owned.path });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
      workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
    });

    const stamp = await reclaimWorktree(root, store, store.getRun(rec.id)!);
    expect(stamp).toEqual(expect.any(String));
    expect(existsSync(owned.path)).toBe(false);
    const loc = await receiptLocation(root, owned);
    const beforeReceipt = (await readReceipt(loc))!;
    expect(beforeReceipt.reclaimedAt).toBe(stamp);
    expect(beforeReceipt.branchIdentity).toBeTruthy();

    // Refuses while workspaceRemoval exists.
    store.updateRun(rec.id, { workspaceRemoval: { mode: 'reclaim' } });
    expect(await rematerializeReclaimedWorktree(root, store, rec.id)).toBe(false);
    expect(existsSync(owned.path)).toBe(false);
    store.updateRun(rec.id, { workspaceRemoval: undefined });

    // Rematerializes cleanly, writes marker, and atomically replaces receipt.
    expect(await expectReplacedByRename(loc, () => rematerializeReclaimedWorktree(root, store, rec.id))).toBe(true);
    expect(existsSync(join(owned.path, 'work.txt'))).toBe(true);
    expect(store.getRun(rec.id)?.worktreeReclaimedAt).toBeUndefined();
    const newGitDir = await liveGitDir(root, owned);
    expect(await readIdentityFile(join(newGitDir, 'cezar-owned-resource'), 36, false)).toBe(owned.resourceId);
    const afterReceipt = (await readReceipt(loc))!;
    expect(afterReceipt.gitDir).toBe(newGitDir);
    expect(afterReceipt.reclaimedAt).toBeUndefined();
    expect(afterReceipt.branchIdentity).toEqual(beforeReceipt.branchIdentity);
    expect(await verifyOwnedWorkspace(root, store.getRun(rec.id)!)).toEqual(owned);
  });

  it('fails closed on missing or symlinked receipt and keeps pre-E4 plain tasks receipt-free', async () => {
    const { root, baseSha, store } = initRepo();
    const rec = store.createRun({ title: 'tampered', workflow: 'quick-task', task: 'work', steps: [] });
    const planned = rec.workspace!;
    if (planned.kind !== 'owned') throw new Error('expected owned workspace');
    const owned = await createOwnedWorkspace(root, rec.id, baseSha, {
      ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
      path: planned.path, branch: planned.branch, baselineSha: baseSha,
    });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
      workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
    });
    expect(await reclaimWorktree(root, store, store.getRun(rec.id)!)).toEqual(expect.any(String));

    const loc = await receiptLocation(root, owned);
    const copy = join(root, 'receipt-copy.json');
    writeFileSync(copy, JSON.stringify(await readReceipt(loc)));
    unlinkSync(loc);
    // Missing receipt fails closed.
    expect(await rematerializeReclaimedWorktree(root, store, rec.id)).toBe(false);
    expect(existsSync(owned.path)).toBe(false);
    // Symlinked receipt fails closed.
    symlinkSync(copy, loc);
    expect(await rematerializeReclaimedWorktree(root, store, rec.id)).toBe(false);
    expect(existsSync(owned.path)).toBe(false);

    // Pre-E4 legacy plain task (no workspace field) in a clean repo rematerializes without forging a receipt.
    const legacyRepo = initRepo();
    const legacy = legacyRepo.store.createRun({ title: 'legacy', workflow: 'quick-task', task: 'work', steps: [] });
    const legacyWt = await createWorktree(legacyRepo.root, legacy.id, 'main');
    setRunStatus(legacyRepo.store, legacy.id, RUN_STATUS.done, {
      worktreePath: legacyWt.path, branch: legacyWt.branch, baseBranch: 'main', workspace: undefined,
    });
    expect(await reclaimWorktree(legacyRepo.root, legacyRepo.store, legacyRepo.store.getRun(legacy.id)!)).toEqual(expect.any(String));
    expect(await rematerializeReclaimedWorktree(legacyRepo.root, legacyRepo.store, legacy.id)).toBe(true);
    expect(existsSync(legacyWt.path)).toBe(true);
    expect(legacyRepo.store.getRun(legacy.id)?.workspace).toBeUndefined();
    expect(existsSync(join(legacyRepo.root, '.git', 'cezar-owned-workspaces'))).toBe(false);
  });

  it('recreates a swept receipted plain branch from the current base, updates baselineSha, and reports real rematerialize errors (hearsay-tools/squawk#5011)', async () => {
    const { root, baseSha, store } = initRepo();
    const rec = store.createRun({ title: 'swept plain', workflow: 'quick-task', task: 'work', steps: [] });
    const planned = rec.workspace!;
    if (planned.kind !== 'owned') throw new Error('expected owned workspace');
    const owned = await createOwnedWorkspace(root, rec.id, baseSha, {
      ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
      path: planned.path, branch: planned.branch, baselineSha: baseSha,
    });
    setRunStatus(store, rec.id, RUN_STATUS.done, {
      worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
      workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
    });

    expect(await reclaimWorktree(root, store, store.getRun(rec.id)!)).toEqual(expect.any(String));
    writeFileSync(join(root, 'merged.txt'), 'merged\n');
    execFileSync('git', ['add', 'merged.txt'], { cwd: root });
    execFileSync('git', [...GIT_ID, 'commit', '-q', '-m', 'merged on main'], { cwd: root });
    const mergedSha = execFileSync('git', ['rev-parse', 'main'], { cwd: root, encoding: 'utf8' }).trim();
    execFileSync('git', ['branch', '-D', owned.branch], { cwd: root });

    // Failure path surfaces the real rematerialize error instead of swallowing it.
    execFileSync('git', ['branch', owned.branch, mergedSha], { cwd: root });
    expect(await rematerializeReclaimedWorktreeResult(root, store, rec.id)).toEqual({
      rematerialized: false,
      error: 'Branch ownership changed',
    });
    expect(await rematerializeReclaimedWorktree(root, store, rec.id)).toBe(false);
    execFileSync('git', ['branch', '-D', owned.branch], { cwd: root });

    // Swept branch recreates from current main, updates run.workspace.baselineSha, and passes verifyOwnedWorkspace.
    expect(await rematerializeReclaimedWorktreeResult(root, store, rec.id)).toEqual({ rematerialized: true });
    const updated = store.getRun(rec.id)!;
    expect(updated.worktreeReclaimedAt).toBeUndefined();
    expect(updated.workspace).toEqual({
      kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: mergedSha,
    });
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: owned.path, encoding: 'utf8' }).trim()).toBe(mergedSha);
    expect(await verifyOwnedWorkspace(root, updated)).toEqual({ ...owned, baselineSha: mergedSha });
  });
});
