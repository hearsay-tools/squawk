// real-clock: tests drive real git worktrees and static fixture timestamps without wall-clock calendar math.
import { projectPaths } from '../project-paths.ts';
import { copyWorkspaceSeed, workspaceSeed } from './workspace-seed.testkit.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { openExecutionWorktree } from '../workflows/run/run-workspace.ts';
import { createWorktree, ownedCleanupProtection } from '../git-worktree.ts';
import { autosaveCommit } from '../autosave-commit.ts';
import { createOwnedWorkspace, deletePlainWorkspaceReceipts, ensureOwnedWorkspace, plainReceiptReflogReadable, planOwnedWorkspace, readOwnedDiff, rematerializeOwnedWorkspace, resolveWorkerBaseline, verifyOwnedWorkspace } from './workspace.ts';
import { liveGitDir } from './workspace-git.ts';
import { identityFileStore } from './identity-file-store.ts';
import { readIdentityFile, readReceipt } from './workspace-record.ts';
import { removeOwnedWorkspace } from './workspace-removal.ts';
import { roots, fixture, durableRun, git, receiptPath, WORKSPACE_TEST_TIMEOUT_MS } from './workspace-fixture.testkit.ts';

/**
 * Hold the current receipt open across `action` and prove it was replaced by rename, not rewritten in place:
 * the held descriptor still reads the old bytes from an unlinked inode while the path reads the new receipt.
 * An inode-number comparison alone is not proof, because the file system may reuse a freed inode.
 */
async function expectReplacedByRename<T>(path: string, action: () => Promise<T>): Promise<T> {
  const before = await readFile(path, 'utf8');
  const held = await open(path, 'r');
  try {
    const result = await action();
    expect(await held.readFile('utf8')).toBe(before);
    expect((await held.stat()).nlink).toBe(0);
    expect((await lstat(path)).ino).not.toBe((await held.stat()).ino);
    expect(await readFile(path, 'utf8')).not.toBe(before);
    return result;
  } finally {
    await held.close();
  }
}

function repositoryState(root: string) {
  return {
    refs: git(root, 'show-ref'),
    head: git(root, 'symbolic-ref', 'HEAD'),
    config: git(root, 'config', '--local', '--list'),
    index: git(root, 'ls-files', '--stage'),
    status: git(root, 'status', '--porcelain'),
  };
}

async function initReftableDegradeRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cez-reftable-'));
  roots.push(dir);
  let realReftable = true;
  try {
    git(dir, 'init', '-q', '--ref-format=reftable', '-b', 'main');
  } catch {
    realReftable = false;
    git(dir, 'init', '-q', '-b', 'main');
  }
  git(dir, 'config', 'gc.auto', '0');
  git(dir, 'config', 'maintenance.auto', 'false');
  await writeFile(join(dir, 'base.txt'), 'base\n');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', 'base');
  if (!realReftable) git(dir, 'config', 'extensions.refStorage', 'reftable');
  return dir;
}

it('copies seed repositories without sharing Git files or working files', async () => {
  const first = await mkdtemp(join(tmpdir(), 'cez-seed-isolation-'));
  const second = await mkdtemp(join(tmpdir(), 'cez-seed-isolation-'));
  roots.push(first, second);
  await copyWorkspaceSeed(first);
  await copyWorkspaceSeed(second);
  const template = await workspaceSeed();
  const original = repositoryState(template);
  expect(repositoryState(first)).toEqual(original);
  expect(repositoryState(second)).toEqual(original);
  for (const path of ['tracked.txt', '.git/HEAD', '.git/config', '.git/index']) {
    const files = await Promise.all([first, second, template].map(root => lstat(join(root, path), { bigint: true })));
    expect(new Set(files.map(file => `${file.dev}:${file.ino}`)).size).toBe(3);
  }
  git(first, 'checkout', '-qb', 'isolated');
  git(first, 'config', 'fixture.only', 'first');
  await writeFile(join(first, 'tracked.txt'), 'changed');
  git(first, 'commit', '-qam', 'isolated change');
  await writeFile(join(first, 'staged.txt'), 'index change');
  git(first, 'add', 'staged.txt');
  expect(repositoryState(first)).not.toEqual(original);
  for (const root of [second, template]) {
    expect(repositoryState(root)).toEqual(original);
    expect(await readFile(join(root, 'tracked.txt'), 'utf8')).toBe('base');
    expect(existsSync(join(root, 'staged.txt'))).toBe(false);
  }
});

describe('owned workspace committed isolation', { timeout: WORKSPACE_TEST_TIMEOUT_MS }, () => {
  it('pins parent HEAD, excludes dirty tracked/untracked files, and never autosaves the parent', async () => {
    const { root, parentPath, first, second } = await fixture();
    const status = git(parentPath, 'status', '--porcelain');
    const pinned = await resolveWorkerBaseline(root, parentPath, 'parent-head');
    expect(pinned).toBe(second); expect(pinned).not.toBe(first);
    const workspace = await createOwnedWorkspace(root, randomUUID(), pinned);
    expect(workspace.baselineSha).toBe(pinned);
    expect(await readFile(join(parentPath, 'tracked.txt'), 'utf8')).toBe('dirty');
    expect(await readFile(join(workspace.path, 'tracked.txt'), 'utf8')).toBe('committed');
    expect(existsSync(join(workspace.path, 'untracked.txt'))).toBe(false);
    expect(git(parentPath, 'status', '--porcelain')).toBe(status);
    expect(git(parentPath, 'rev-parse', 'HEAD')).toBe(second);
    expect(await autosaveCommit(parentPath, 'turn end')).toBe('committed');
    expect(git(parentPath, 'log', '-1', '--format=%s')).toBe('cezar autosave (turn end)');
  });

  it('keeps a resolved named ref pinned after it moves before creation', async () => {
    const { root, parentPath, first, second } = await fixture();
    git(root, 'branch', 'chosen', first);
    const pinned = await resolveWorkerBaseline(root, parentPath, 'chosen');
    git(root, 'branch', '-f', 'chosen', second);
    const workspace = await createOwnedWorkspace(root, randomUUID(), pinned);
    expect(workspace.baselineSha).toBe(first);
    expect(git(workspace.path, 'rev-parse', 'HEAD')).toBe(first);
  });

  it('rejects non-Git parents, foreign repositories, invalid refs and noncommits', async () => {
    const { root, parentPath } = await fixture();
    const nonGit = await mkdtemp(join(tmpdir(), 'cez-owned-nongit-')); roots.push(nonGit);
    const foreign = await fixture();
    for (const cwd of [nonGit, foreign.root]) {
      await expect(resolveWorkerBaseline(root, cwd, 'main')).rejects.toMatchObject({ code: 'invalid_baseline' });
    }
    for (const ref of ['', '--output=unsafe', 'missing', 'HEAD:tracked.txt', 'a'.repeat(1025), 'HEAD\0']) {
      await expect(resolveWorkerBaseline(root, parentPath, ref)).rejects.toMatchObject({ code: 'invalid_baseline' });
    }
    await expect(createOwnedWorkspace(nonGit, randomUUID(), 'a'.repeat(40))).rejects.toThrow();
    await expect(createOwnedWorkspace(root, randomUUID(), 'main')).rejects.toThrow();
    await expect(createOwnedWorkspace(root, '../escape', git(root, 'rev-parse', 'HEAD'))).rejects.toThrow();
  });

  it('plans without Git side effects, persists intent and provisions the same resource for recovery', async () => {
    const { root, second } = await fixture();
    const workspace = await planOwnedWorkspace(root, randomUUID(), second);
    expect(existsSync(workspace.path)).toBe(false);
    expect(git(root, 'branch', '--list', workspace.branch)).toBe('');
    const { run } = durableRun(root, workspace);
    expect(RunStore.open(projectPaths(root).write).getRun(run.id)?.delegation).toEqual(run.delegation);
    expect(await ensureOwnedWorkspace(root, run)).toEqual(workspace);
    expect(await ensureOwnedWorkspace(root, run)).toEqual(workspace);
    expect(await verifyOwnedWorkspace(root, run)).toEqual(workspace);
    expect((await lstat(receiptPath(root, workspace))).mode & 0o777).toBe(0o600);
    expect((await lstat(join(root, '.git', 'cezar-owned-workspaces'))).mode & 0o777).toBe(0o700);
  });

  it.each(['branch', 'directory', 'registered', 'stale-registration'])('never adopts a colliding %s without a receipt', async (collision) => {
    const { root, second } = await fixture();
    const workspace = await planOwnedWorkspace(root, randomUUID(), second);
    const { run } = durableRun(root, workspace);
    if (collision === 'branch') git(root, 'branch', workspace.branch, second);
    else if (collision === 'directory') await mkdir(workspace.path, { recursive: true });
    else {
      await createWorktree(root, run.id, second);
      if (collision === 'stale-registration') await rm(workspace.path, { recursive: true });
    }
    const registrations = git(root, 'worktree', 'list', '--porcelain');
    await expect(ensureOwnedWorkspace(root, run)).rejects.toThrow();
    await expect(createOwnedWorkspace(root, run.id, second, workspace)).rejects.toThrow();
    expect(git(root, 'worktree', 'list', '--porcelain')).toBe(registrations);
  });

  it('rejects fresh creation even when an existing resource has a valid receipt', async () => {
    const { root, second } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), second);
    await expect(createOwnedWorkspace(root, workspace.ownerRunId, second, workspace)).rejects.toThrow();
  });

  it.each(['malformed', 'mismatch', 'symlink-file', 'symlink-directory'])('fails closed on %s receipt substitution', async (mode) => {
    const { root, second } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), second);
    const { run } = durableRun(root, workspace);
    const path = receiptPath(root, workspace);
    if (mode === 'malformed') await writeFile(path, '{broken');
    if (mode === 'mismatch') {
      const receipt = JSON.parse(await readFile(path, 'utf8'));
      receipt.workspace.resourceId = randomUUID(); await writeFile(path, JSON.stringify(receipt));
    }
    if (mode === 'symlink-file') {
      const copy = join(root, 'copy.json'); await writeFile(copy, await readFile(path));
      await rm(path); await symlink(copy, path);
    }
    if (mode === 'symlink-directory') {
      const dir = join(root, '.git', 'cezar-owned-workspaces');
      const copy = join(root, 'receipts'); await mkdir(copy);
      await writeFile(join(copy, `${workspace.resourceId}.json`), await readFile(path));
      await rm(dir, { recursive: true }); await symlink(copy, dir);
    }
    await expect(ensureOwnedWorkspace(root, run)).rejects.toThrow();
    await expect(readOwnedDiff(root, run)).rejects.toMatchObject({ code: 'unavailable_diff' });
    expect(existsSync(workspace.path)).toBe(true);
  });

  it('rejects a resource removed and recreated by Git at the same path and administrative directory', async () => {
    const { root, second } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), second);
    const { run } = durableRun(root, workspace);
    const gitDir = git(workspace.path, 'rev-parse', '--absolute-git-dir');
    git(root, 'worktree', 'remove', '--force', workspace.path);
    git(root, 'worktree', 'add', workspace.path, workspace.branch);
    expect(git(workspace.path, 'rev-parse', '--absolute-git-dir')).toBe(gitDir);
    await expect(verifyOwnedWorkspace(root, run)).rejects.toThrow();
    await expect(readOwnedDiff(root, run)).rejects.toMatchObject({ code: 'unavailable_diff' });
  });

  it.each(['missing', 'mismatch', 'symlink'])('rejects a %s administrative resource marker', async (mode) => {
    const { root, second } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), second);
    const { run } = durableRun(root, workspace);
    const marker = join(git(workspace.path, 'rev-parse', '--absolute-git-dir'), 'cezar-owned-resource');
    if (mode === 'mismatch') await writeFile(marker, randomUUID());
    else {
      await rm(marker, { force: true });
      if (mode === 'symlink') {
        const copy = join(root, 'marker-copy'); await writeFile(copy, workspace.resourceId, { mode: 0o600 });
        await symlink(copy, marker);
      }
    }
    await expect(verifyOwnedWorkspace(root, run)).rejects.toThrow();
    expect(existsSync(workspace.path)).toBe(true);
  });

  it.each(['receipt', 'marker'])('preserves resources when %s writing fails after Git creation', async (failure) => {
    const { root, second } = await fixture();
    const workspace = await planOwnedWorkspace(root, randomUUID(), second);
    const { run } = durableRun(root, workspace);
    // A post-checkout hook simulates the crash-window competitor after worktree add.
    const hook = join(root, '.git', 'hooks', 'post-checkout');
    const block = failure === 'receipt'
      ? `mkdir -p '${receiptPath(root, workspace)}'`
      : 'mkdir "$(git rev-parse --absolute-git-dir)/cezar-owned-resource"';
    await writeFile(hook, `#!/bin/sh\n${block}\n`, { mode: 0o700 });
    await expect(ensureOwnedWorkspace(root, run)).rejects.toThrow();
    expect(existsSync(workspace.path)).toBe(true);
    expect(git(root, 'branch', '--list', workspace.branch)).toContain(workspace.branch);
    await expect(ensureOwnedWorkspace(root, run)).rejects.toThrow();
  });

  it('verifies receipted plain owned tasks and rejects reclaimed, tampered, or symlinked receipts and markers (E4 S4)', async () => {
    const { root, second } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    try {
      const queued = store.createRun({ title: 'plain owned', workflow: 'quick-task', task: 'work', steps: [] });
      expect(queued.workspace).toMatchObject({ kind: 'owned', branch: `cez/${queued.id.slice(0, 8)}` });
      expect(queued.workspace?.kind === 'owned' ? queued.workspace.baselineSha : 'wrong').toBeUndefined();
      const planned = queued.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');

      const owned = await createOwnedWorkspace(root, queued.id, second, {
        ownerRunId: queued.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: second,
      });
      store.updateRun(queued.id, {
        worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
      });

      expect(await verifyOwnedWorkspace(root, store.getRun(queued.id)!)).toEqual(owned);
      // Root delegation keeps plain-task workspace verification working too.
      store.updateRun(queued.id, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] } });
      expect(await verifyOwnedWorkspace(root, store.getRun(queued.id)!)).toEqual(owned);

      // Generic guard keeps uncertain: false because plain receipts use kind: 'owned-isolated'.
      const protection = await ownedCleanupProtection(root);
      expect(protection.uncertain).toBe(false);
      expect(protection.paths.has(owned.path)).toBe(true);
      expect(protection.branches.has(owned.branch)).toBe(true);

      // A receipt still stamped reclaimedAt fails verification.
      const loc = receiptPath(root, owned);
      const original = await readReceipt(loc);
      await writeFile(loc, JSON.stringify({ ...original, reclaimedAt: '2026-12-03T12:00:00.000Z' }), { mode: 0o600 });
      await expect(verifyOwnedWorkspace(root, store.getRun(queued.id)!)).rejects.toThrow(/marked reclaimed/);

      // Restoring receipt passes again; symlinked marker fails closed.
      await writeFile(loc, JSON.stringify(original), { mode: 0o600 });
      expect(await verifyOwnedWorkspace(root, store.getRun(queued.id)!)).toEqual(owned);
      const marker = join(await liveGitDir(root, owned), 'cezar-owned-resource');
      const decoy = join(root, 'plain-marker-decoy');
      await writeFile(decoy, owned.resourceId, { mode: 0o600 });
      await rm(marker);
      await symlink(decoy, marker);
      await expect(verifyOwnedWorkspace(root, store.getRun(queued.id)!)).rejects.toThrow();
    } finally {
      store.close();
    }
  });

  it('rematerializes a reclaimed plain owned workspace atomically, writes the new marker, keeps branchIdentity, and resists refs/replace', async () => {
    const { root, first, second } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    try {
      const rec = store.createRun({ title: 'remat plain', workflow: 'quick-task', task: 'work', steps: [] });
      const planned = rec.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');
      const owned = await createOwnedWorkspace(root, rec.id, second, {
        ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: second,
      });
      await writeFile(join(owned.path, 'saved.txt'), 'kept across reclaim\n');
      git(owned.path, 'add', 'saved.txt');
      git(owned.path, 'commit', '-q', '-m', 'plain commit');
      const tipSha = git(owned.path, 'rev-parse', 'HEAD');
      store.updateRun(rec.id, {
        worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
      });

      const reclaimStamp = '2026-12-03T12:10:00.000Z';
      const reclaimed = await removeOwnedWorkspace(root, owned, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: reclaimStamp });
      expect(reclaimed.state).toBe('complete');
      store.updateRun(rec.id, { worktreeReclaimedAt: reclaimStamp });
      const loc = receiptPath(root, owned);
      const beforeReceipt = (await readReceipt(loc))!;
      expect(beforeReceipt.reclaimedAt).toBe(reclaimStamp);
      expect(beforeReceipt.branchIdentity).toBeTruthy();

      // Refuses while workspaceRemoval intent exists.
      store.updateRun(rec.id, { workspaceRemoval: { mode: 'remove', requestedAt: '2026-12-03T12:11:00.000Z' } });
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/removal has begun/);
      store.updateRun(rec.id, { workspaceRemoval: undefined });

      // refs/replace substituting the branch tip with an earlier commit must not break --no-replace-objects proof.
      git(root, 'replace', tipSha, first);
      expect(await expectReplacedByRename(loc, () => rematerializeOwnedWorkspace(root, store.getRun(rec.id)!))).toEqual(owned);
      const newGitDir = await liveGitDir(root, owned);
      expect(await readIdentityFile(join(newGitDir, 'cezar-owned-resource'), 36, false)).toBe(owned.resourceId);
      const afterReceipt = (await readReceipt(loc))!;
      expect(afterReceipt.gitDir).toBe(newGitDir);
      expect(afterReceipt.reclaimedAt).toBeUndefined();
      expect(afterReceipt.branchIdentity).toEqual(beforeReceipt.branchIdentity);
      expect(await readFile(join(owned.path, 'saved.txt'), 'utf8')).toBe('kept across reclaim\n');
      expect(await verifyOwnedWorkspace(root, store.getRun(rec.id)!)).toEqual(owned);
    } finally {
      store.close();
    }
  });

  it('detects unreadable plain reflogs (core.logAllRefUpdates=false and reftable) and rolls back on proof failure (A1)', async () => {
    const { root, second } = await fixture();
    expect(await plainReceiptReflogReadable(root)).toEqual({ ok: true });

    git(root, 'config', 'core.logAllRefUpdates', 'false');
    expect(await plainReceiptReflogReadable(root)).toEqual({ ok: false, reason: 'core.logAllRefUpdates is disabled' });

    const runId = randomUUID();
    const intent = await planOwnedWorkspace(root, runId, second);
    // rollbackOnProofFailure removes both the newly created checkout and branch when branchLog fails.
    await expect(createOwnedWorkspace(root, runId, second, intent, {
      addTimeoutMs: null, retryFreshAdd: false, rollbackOnProofFailure: true,
    })).rejects.toThrow();
    expect(existsSync(intent.path)).toBe(false);
    expect(git(root, 'branch', '--list', intent.branch)).toBe('');

    git(root, 'config', '--unset', 'core.logAllRefUpdates');
    // D1: when post-creation proof fails and worktree rollback is refused (e.g. locked worktree),
    // the still-checked-out branch must be preserved rather than deleted by update-ref.
    const lockedId = randomUUID();
    const lockedIntent = await planOwnedWorkspace(root, lockedId, second);
    const writeSpy = vi.spyOn(identityFileStore(), 'write').mockImplementationOnce(async () => {
      git(root, 'worktree', 'lock', lockedIntent.path);
      throw new Error('injected proof failure');
    });
    try {
      await expect(createOwnedWorkspace(root, lockedId, second, lockedIntent, {
        addTimeoutMs: null, retryFreshAdd: false, rollbackOnProofFailure: true,
      })).rejects.toThrow('injected proof failure');
      expect(existsSync(lockedIntent.path)).toBe(true);
      expect(git(root, 'rev-parse', '--verify', `refs/heads/${lockedIntent.branch}`)).toBe(second);
    } finally {
      writeSpy.mockRestore();
      git(root, 'worktree', 'unlock', lockedIntent.path);
    }

    const reftableRoot = await initReftableDegradeRepo();
    expect(await plainReceiptReflogReadable(reftableRoot)).toEqual({ ok: false, reason: expect.any(String) });
    const reftableStore = RunStore.open(projectPaths(reftableRoot).write);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const rec = reftableStore.createRun({ title: 'reftable plain', workflow: 'quick-task', task: 'work', steps: [] });
      const opened = await openExecutionWorktree(
        reftableStore, reftableRoot, projectPaths(reftableRoot).write,
        { runId: rec.id, startAt: 0 } as never,
        { ownedRun: rec } as never,
        'main', undefined,
      );
      expect(opened.workspace).toBeUndefined();
      expect(existsSync(opened.path)).toBe(true);
      expect(reftableStore.getRun(rec.id)?.workspace).toBeUndefined();
      expect(existsSync(join(reftableRoot, '.git', 'cezar-owned-workspaces'))).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      reftableStore.close();
    }
  });

  it('recovers crash-interrupted rematerialize only with rematerializing proof and refuses manually recreated checkouts (B3/C1)', async () => {
    const { root, second } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    try {
      const rec = store.createRun({ title: 'crash remat', workflow: 'quick-task', task: 'work', steps: [] });
      const planned = rec.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');
      const owned = await createOwnedWorkspace(root, rec.id, second, {
        ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: second,
      });
      store.updateRun(rec.id, {
        worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
      });

      const stamp = '2026-12-03T12:20:00.000Z';
      expect((await removeOwnedWorkspace(root, owned, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: stamp })).state).toBe('complete');
      store.updateRun(rec.id, { worktreeReclaimedAt: stamp });
      const loc = receiptPath(root, owned);

      // C1 negative: a manually recreated registered checkout on the retained branch (no rematerializing proof)
      // MUST NOT be adopted or given a marker; private edits stay untouched.
      git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
      await writeFile(join(owned.path, 'private.txt'), 'operator private edit\n');
      const manualGitDir = await liveGitDir(root, owned);
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/already exists/);
      expect(existsSync(join(manualGitDir, 'cezar-owned-resource'))).toBe(false);
      expect((await readReceipt(loc))?.reclaimedAt).toBe(stamp);
      expect(await readFile(join(owned.path, 'private.txt'), 'utf8')).toBe('operator private edit\n');
      git(root, 'worktree', 'remove', '--force', owned.path);

      // C2 negative: a concurrent external git worktree add + private edit inserted between slot check
      // and exclusive mkdir reservation fails with EEXIST without invoking forced rollback or keeping rematerializing.
      const storeImpl = identityFileStore();
      const realReplace = storeImpl.replace.bind(storeImpl);
      const replaceSpy = vi.spyOn(storeImpl, 'replace').mockImplementationOnce(async (path, content, cap, assertCurrent) => {
        await realReplace(path, content, cap, assertCurrent);
        git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
        await writeFile(join(owned.path, 'private-race.txt'), 'do not delete\n');
      });
      try {
        await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/EEXIST/);
      } finally {
        replaceSpy.mockRestore();
      }
      expect(await readFile(join(owned.path, 'private-race.txt'), 'utf8')).toBe('do not delete\n');
      expect(existsSync(join(await liveGitDir(root, owned), 'cezar-owned-resource'))).toBe(false);
      expect((await readReceipt(loc))?.rematerializing).toBeUndefined();
      expect((await readReceipt(loc))?.reclaimedAt).toBe(stamp);
      git(root, 'worktree', 'remove', '--force', owned.path);

      // 1. Crash right after rematerializing intent + git worktree add (no marker yet, receipt has rematerializing: true).
      const reclaimedReceipt = (await readReceipt(loc))!;
      await writeFile(loc, JSON.stringify({ ...reclaimedReceipt, rematerializing: true }), { mode: 0o600 });
      git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
      // Even with rematerializing: true, uncommitted edits block adoption.
      await writeFile(join(owned.path, 'stray.txt'), 'dirty\n');
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/uncommitted changes/);
      await rm(join(owned.path, 'stray.txt'));
      expect(await rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).toEqual(owned);
      const gitDir1 = await liveGitDir(root, owned);
      expect(await readIdentityFile(join(gitDir1, 'cezar-owned-resource'), 36, false)).toBe(owned.resourceId);
      expect((await readReceipt(loc))?.reclaimedAt).toBeUndefined();
      expect((await readReceipt(loc))?.rematerializing).toBeUndefined();
      expect((await readReceipt(loc))?.gitDir).toBe(gitDir1);

      // 2. Crash after marker write but before atomic receipt replace (marker exists, receipt still rematerializing + reclaimedAt).
      expect((await removeOwnedWorkspace(root, owned, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: stamp })).state).toBe('complete');
      const reclaimed2 = (await readReceipt(loc))!;
      await writeFile(loc, JSON.stringify({ ...reclaimed2, rematerializing: true }), { mode: 0o600 });
      git(root, 'worktree', 'add', '--quiet', owned.path, owned.branch);
      const gitDir2 = await liveGitDir(root, owned);
      await writeFile(join(gitDir2, 'cezar-owned-resource'), owned.resourceId, { mode: 0o600 });
      expect(await rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).toEqual(owned);
      expect((await readReceipt(loc))?.reclaimedAt).toBeUndefined();
      expect((await readReceipt(loc))?.rematerializing).toBeUndefined();
      expect((await readReceipt(loc))?.gitDir).toBe(gitDir2);

      // 3. Negative: an unregistered foreign directory at workspace.path while receipt is reclaimed fails closed.
      expect((await removeOwnedWorkspace(root, owned, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: stamp })).state).toBe('complete');
      await mkdir(owned.path, { recursive: true });
      await writeFile(join(owned.path, 'foreign.txt'), 'foreign\n');
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/already exists/);
    } finally {
      store.close();
    }
  });

  it('drops prune protection after verified cleanup and deletes plain receipts without touching worker receipts (B2)', async () => {
    const { root, second } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    try {
      const workerId = randomUUID();
      const workerWs = await createOwnedWorkspace(root, workerId, second);
      const workerRec = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
      store.updateRun(workerRec.id, {
        delegation: {
          role: 'worker', parentRunId: randomUUID(), permissions: [],
          workspace: { ...workerWs, ownerRunId: workerRec.id },
        },
        workspace: { kind: 'owned', resourceId: workerWs.resourceId, path: workerWs.path, branch: workerWs.branch, baselineSha: second },
      });
      // Active uncleaned checkout holds prune protection via live admin marker.
      expect((await ownedCleanupProtection(root)).pruneProtected).toBe(true);
      expect((await removeOwnedWorkspace(root, workerWs)).state).toBe('complete');
      // After verified cleanup (phase: complete) and no live marker, pruneProtected clears so legacy prunes can run.
      expect((await ownedCleanupProtection(root)).pruneProtected).toBe(false);
      // Worker receipt is retained even if deletePlainWorkspaceReceipts is called.
      await deletePlainWorkspaceReceipts(root, store.getRun(workerRec.id)!);
      expect(existsSync(receiptPath(root, workerWs))).toBe(true);

      // Plain task receipt + cleanup checkpoint are deleted by deletePlainWorkspaceReceipts only after phase === 'complete'.
      const plain = store.createRun({ title: 'plain-del', workflow: 'quick-task', task: 'p', steps: [] });
      const planned = plain.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');
      const plainWs = await createOwnedWorkspace(root, plain.id, second, {
        ownerRunId: plain.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: second,
      });
      store.updateRun(plain.id, {
        worktreePath: plainWs.path, branch: plainWs.branch,
        workspace: { kind: 'owned', resourceId: plainWs.resourceId, path: plainWs.path, branch: plainWs.branch, baselineSha: second },
      });
      await deletePlainWorkspaceReceipts(root, store.getRun(plain.id)!);
      expect(existsSync(receiptPath(root, plainWs))).toBe(true);
      expect((await removeOwnedWorkspace(root, plainWs)).state).toBe('complete');
      await deletePlainWorkspaceReceipts(root, store.getRun(plain.id)!);
      expect(existsSync(receiptPath(root, plainWs))).toBe(false);
      expect(existsSync(receiptPath(root, plainWs).replace(/\.json$/, '.cleanup.json'))).toBe(false);
    } finally {
      store.close();
    }
  });

  it('recreates a swept reclaimed branch from the current base with a fresh receipt while keeping fail-closed guards (hearsay-tools/squawk#5011)', async () => {
    const { root, second } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    try {
      const rec = store.createRun({ title: 'swept remat', workflow: 'quick-task', task: 'work', steps: [] });
      const planned = rec.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');
      const owned = await createOwnedWorkspace(root, rec.id, second, {
        ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: second,
      });
      store.updateRun(rec.id, {
        worktreePath: owned.path, branch: owned.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: owned.resourceId, path: owned.path, branch: owned.branch, baselineSha: owned.baselineSha },
      });

      const stamp = '2026-12-06T09:00:00.000Z';
      expect((await removeOwnedWorkspace(root, owned, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: stamp })).state).toBe('complete');
      store.updateRun(rec.id, { worktreeReclaimedAt: stamp });
      const loc = receiptPath(root, owned);
      const beforeReceipt = (await readReceipt(loc))!;

      // Advance main (simulating PR merge) and sweep the merged branch.
      await writeFile(join(root, 'merged.txt'), 'merged pr\n');
      git(root, 'add', 'merged.txt');
      git(root, 'commit', '-q', '-m', 'merge pr');
      const mergedSha = git(root, 'rev-parse', 'main');
      git(root, 'branch', '-D', owned.branch);

      // Guard: workspaceRemoval in progress refuses without recreating branch or directory.
      store.updateRun(rec.id, { workspaceRemoval: { mode: 'remove', requestedAt: '2026-12-06T09:01:00.000Z' } });
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/removal has begun/);
      expect(existsSync(owned.path)).toBe(false);
      expect(git(root, 'branch', '--list', owned.branch)).toBe('');
      store.updateRun(rec.id, { workspaceRemoval: undefined });

      // Guard: foreign directory at workspace.path refuses without touching it or creating the branch.
      await mkdir(owned.path, { recursive: true });
      await writeFile(join(owned.path, 'foreign.txt'), 'keep me\n');
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/already exists/);
      expect(await readFile(join(owned.path, 'foreign.txt'), 'utf8')).toBe('keep me\n');
      expect(git(root, 'branch', '--list', owned.branch)).toBe('');
      await rm(owned.path, { recursive: true, force: true });

      // Guard: branch recreated externally with a different identity fails closed.
      git(root, 'branch', owned.branch, mergedSha);
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/Branch ownership changed/);
      expect(existsSync(owned.path)).toBe(false);
      git(root, 'branch', '-D', owned.branch);

      // Guard: symbolic ref at the branch path fails closed.
      git(root, 'symbolic-ref', `refs/heads/${owned.branch}`, 'refs/heads/main');
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/symbolic ref/);
      expect(existsSync(owned.path)).toBe(false);
      git(root, 'symbolic-ref', '-d', `refs/heads/${owned.branch}`);

      // Guard: proof failure during swept recreate rolls back worktree + branch and clears rematerializing.
      const writeSpy = vi.spyOn(identityFileStore(), 'write').mockRejectedValueOnce(new Error('injected swept proof failure'));
      try {
        await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow('injected swept proof failure');
      } finally {
        writeSpy.mockRestore();
      }
      expect(existsSync(owned.path)).toBe(false);
      expect(git(root, 'branch', '--list', owned.branch)).toBe('');
      expect((await readReceipt(loc))?.reclaimedAt).toBe(stamp);
      expect((await readReceipt(loc))?.rematerializing).toBeUndefined();

      // Guard: unreclaimed receipt with missing branch fails closed.
      await writeFile(loc, JSON.stringify({ workspace: beforeReceipt.workspace, gitDir: beforeReceipt.gitDir, branchIdentity: beforeReceipt.branchIdentity }), { mode: 0o600 });
      await expect(rematerializeOwnedWorkspace(root, store.getRun(rec.id)!)).rejects.toThrow(/branch is missing/);
      expect(existsSync(owned.path)).toBe(false);
      await writeFile(loc, JSON.stringify(beforeReceipt), { mode: 0o600 });

      // Happy path: recreates cez/<id8> at current main with a fresh receipt and admin marker.
      const recreated = await expectReplacedByRename(loc, () => rematerializeOwnedWorkspace(root, store.getRun(rec.id)!));
      expect(recreated).toEqual({ ...owned, baselineSha: mergedSha });
      expect(git(recreated.path, 'rev-parse', 'HEAD')).toBe(mergedSha);
      expect(git(recreated.path, 'symbolic-ref', '--short', 'HEAD')).toBe(owned.branch);
      const newGitDir = await liveGitDir(root, recreated);
      expect(await readIdentityFile(join(newGitDir, 'cezar-owned-resource'), 36, false)).toBe(owned.resourceId);
      const afterReceipt = (await readReceipt(loc))!;
      expect(afterReceipt.workspace).toEqual(recreated);
      expect(afterReceipt.gitDir).toBe(newGitDir);
      expect(afterReceipt.reclaimedAt).toBeUndefined();
      expect(afterReceipt.rematerializing).toBeUndefined();
      expect(afterReceipt.branchIdentity).toBeTruthy();
      expect(afterReceipt.branchIdentity).not.toEqual(beforeReceipt.branchIdentity);

      store.updateRun(rec.id, {
        worktreeReclaimedAt: undefined,
        workspace: { kind: 'owned', resourceId: recreated.resourceId, path: recreated.path, branch: recreated.branch, baselineSha: recreated.baselineSha },
      });
      expect(await verifyOwnedWorkspace(root, store.getRun(rec.id)!)).toEqual(recreated);
      // Fresh receipt supports subsequent verified full removal cleanly.
      expect((await removeOwnedWorkspace(root, recreated)).state).toBe('complete');

      // D1 & D2 crash recovery for swept-branch recreate:
      const rec2 = store.createRun({ title: 'swept crash', workflow: 'quick-task', task: 'work', steps: [] });
      const planned2 = rec2.workspace!;
      if (planned2.kind !== 'owned') throw new Error('expected owned workspace');
      const owned2 = await createOwnedWorkspace(root, rec2.id, second, {
        ownerRunId: rec2.id, resourceId: planned2.resourceId, kind: 'owned-isolated',
        path: planned2.path, branch: planned2.branch, baselineSha: second,
      });
      store.updateRun(rec2.id, {
        worktreePath: owned2.path, branch: owned2.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: owned2.resourceId, path: owned2.path, branch: owned2.branch, baselineSha: second },
      });
      expect((await removeOwnedWorkspace(root, owned2, undefined, undefined, undefined, { removeBranch: false, reclaimedAt: stamp })).state).toBe('complete');
      store.updateRun(rec2.id, { worktreeReclaimedAt: stamp });
      git(root, 'branch', '-D', owned2.branch);
      const loc2 = receiptPath(root, owned2);
      const sweptIntent = { workspace: { ...owned2, baselineSha: mergedSha }, gitDir: (await readReceipt(loc2))!.gitDir, reclaimedAt: stamp, rematerializing: true as const };

      // D1: crash right after `worktree add -b` (before marker and final receipt replace) recovers cleanly.
      await writeFile(loc2, JSON.stringify(sweptIntent), { mode: 0o600 });
      git(root, 'worktree', 'add', '--quiet', '--no-track', '-b', owned2.branch, owned2.path, mergedSha);
      const recoveredD1 = await rematerializeOwnedWorkspace(root, store.getRun(rec2.id)!);
      expect(recoveredD1).toEqual({ ...owned2, baselineSha: mergedSha });
      const d1Receipt = (await readReceipt(loc2))!;
      expect(d1Receipt.reclaimedAt).toBeUndefined();
      expect(d1Receipt.rematerializing).toBeUndefined();
      expect(d1Receipt.branchIdentity).toBeTruthy();

      // D2: crash after final receipt replace but before store.updateRun persisted the new baselineSha recovers cleanly.
      // (`rec2` in store still holds `baselineSha: second` and `worktreeReclaimedAt: stamp`.)
      const recoveredD2 = await rematerializeOwnedWorkspace(root, store.getRun(rec2.id)!);
      expect(recoveredD2).toEqual({ ...owned2, baselineSha: mergedSha });
      store.updateRun(rec2.id, {
        worktreeReclaimedAt: undefined,
        workspace: { kind: 'owned', resourceId: owned2.resourceId, path: owned2.path, branch: owned2.branch, baselineSha: mergedSha },
      });
      expect(await verifyOwnedWorkspace(root, store.getRun(rec2.id)!)).toEqual({ ...owned2, baselineSha: mergedSha });
    } finally {
      store.close();
    }
  });
});
