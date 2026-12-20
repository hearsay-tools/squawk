import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { overwriteRunColumns, setRunStatus } from '../runs/run-store.testkit.ts';
import { releaseEndedWorkerBranches } from '../workspaces/family-branch-cleanup.ts';
import { RunStore } from '../runs/store.ts';
import { projectPaths } from '../project-paths.ts';
import { removeOwnedWorkspace } from '../workspaces/workspace-removal.ts';
import { createOwnedWorkspace } from '../workspaces/workspace.ts';
import { durableRun, fixture, git, stores, WORKSPACE_TEST_TIMEOUT_MS } from '../workspaces/workspace-fixture.testkit.ts';
// Its runs are deleted, reclaimed or archived, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';

/** The branch step of the family-end rule (hearsay-tools/squawk#911): after retention reclaimed a
 *  worker's directory, its branch goes only once the family has ended and no work would be lost. */
describe('releasing the branches of ended worker families', { timeout: WORKSPACE_TEST_TIMEOUT_MS }, () => {
  function release(): void { /* nothing is held */ }
  function claim(): () => void { return release; }

  async function reclaimedWorker(commit: boolean) {
    const { root, first } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), first);
    if (commit) {
      await writeFile(join(workspace.path, 'tracked.txt'), 'worker');
      git(workspace.path, 'commit', '-qam', 'worker');
    }
    const { run, store } = durableRun(root, workspace);
    const generation = store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
    setRunStatus(store, run.id, RUN_STATUS.done, { finishedAt: '2026-07-01T00:00:00Z' });
    expect(store.taskExecutions.commitTaskExecutionComplete(run.id, generation)).toBe(true);
    git(root, 'worktree', 'remove', workspace.path);
    const parentId = run.delegation?.role === 'worker' ? run.delegation.parentRunId : '';
    setRunStatus(store, parentId, RUN_STATUS.failed, { finishedAt: '2026-07-02T00:00:00Z' });
    return { root, workspace, store, workerId: run.id, parentId };
  }

  it('deletes a baseline branch once the parent is archived, and completes the destroy', async () => {
    const { root, workspace, store, workerId, parentId } = await reclaimedWorker(false);
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
    expect(git(root, 'branch', '--list', workspace.branch)).not.toBe('');
    store.archive.setArchived(parentId, true);
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([workerId]);
    expect(git(root, 'branch', '--list', workspace.branch)).toBe('');
    expect(store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'complete', remaining: [] } });
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
  });

  it('persists revision-verified destroys, skips full reads on restart, and invalidates revisions', async () => {
    const { root, store, workerId, parentId } = await reclaimedWorker(false);
    store.archive.setArchived(parentId, true);
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([workerId]);
    store.persistence.flush();
    // First verification reads the completed destroy and writes the compact stamp.
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
    store.close();
    const reopened = RunStore.open(projectPaths(root).write);
    stores.push(reopened);
    const get = vi.spyOn(reopened, 'getRun');
    expect(await releaseEndedWorkerBranches(root, reopened, claim)).toEqual([]);
    expect(get).not.toHaveBeenCalledWith(workerId);
    const current = reopened.getRun(workerId)!;
    if (current.delegation?.role !== 'worker') throw new Error('Missing worker');
    const { destroy: _destroy, ...delegation } = current.delegation;
    reopened.commitDelegation([{ id: workerId, delegation }]);
    reopened.persistence.flush();
    get.mockClear();
    expect(await releaseEndedWorkerBranches(root, reopened, claim)).toEqual([workerId]);
    expect(get).toHaveBeenCalledWith(workerId);
  });

  it('finishes a destroy after cleanup completed before the delegation commit', async () => {
    const { root, workspace, store, workerId, parentId } = await reclaimedWorker(false);
    store.archive.setArchived(parentId, true);
    expect(await removeOwnedWorkspace(root, workspace)).toMatchObject({ state: 'complete' });
    store.persistence.flush();
    const get = vi.spyOn(store, 'getRun');
    const commit = vi.spyOn(store, 'commitDelegation');
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([workerId]);
    expect(get).toHaveBeenCalledWith(workerId);
    expect(commit).toHaveBeenCalledWith([expect.objectContaining({ id: workerId,
      delegation: expect.objectContaining({ destroy: expect.objectContaining({ phase: 'complete' }) }) })]);
  });

  it('skips a completed orphan without reading a full run', async () => {
    const { root, first } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), first);
    expect(await removeOwnedWorkspace(root, workspace)).toMatchObject({ state: 'complete' });
    const { store } = durableRun(root, await createOwnedWorkspace(root, randomUUID(), first));
    const get = vi.spyOn(store, 'getRun');
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
    expect(get).not.toHaveBeenCalledWith(workspace.ownerRunId);
  });

  it('keeps the branch while the archived root still runs', async () => {
    const { root, workspace, store, parentId } = await reclaimedWorker(false);
    setRunStatus(store, parentId, RUN_STATUS.running);
    store.archive.setArchived(parentId, true);
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
    expect(git(root, 'branch', '--list', workspace.branch)).not.toBe('');
  });

  it('keeps a branch with commits no other ref keeps, and a run in use', async () => {
    const { root, workspace, store, workerId, parentId } = await reclaimedWorker(true);
    store.archive.setArchived(parentId, true);
    expect(await releaseEndedWorkerBranches(root, store, () => null)).toEqual([]);
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([]);
    expect(git(root, 'branch', '--list', workspace.branch)).not.toBe('');
    expect(store.getRun(workerId)?.delegation).not.toHaveProperty('destroy');
  });

  it('reclaims the clean directory of a receipt whose run no longer exists, then its branch, and keeps a dirty one', async () => {
    const { root, first } = await fixture();
    const clean = await createOwnedWorkspace(root, randomUUID(), first);
    const dirty = await createOwnedWorkspace(root, randomUUID(), first);
    await writeFile(join(dirty.path, 'tracked.txt'), 'uncommitted');
    const { store } = durableRun(root, await createOwnedWorkspace(root, randomUUID(), first));
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([clean.ownerRunId]);
    expect(existsSync(clean.path)).toBe(false);
    expect(git(root, 'branch', '--list', clean.branch)).toBe('');
    expect(await readFile(join(dirty.path, 'tracked.txt'), 'utf8')).toBe('uncommitted');
    expect(git(root, 'branch', '--list', dirty.branch)).not.toBe('');
  });

  it('releases the baseline branch of a receipt whose run no longer exists', async () => {
    const { root, first } = await fixture();
    const workspace = await createOwnedWorkspace(root, randomUUID(), first);
    git(root, 'worktree', 'remove', workspace.path);
    const { store } = durableRun(root, await createOwnedWorkspace(root, randomUUID(), first));
    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([workspace.ownerRunId]);
    expect(git(root, 'branch', '--list', workspace.branch)).toBe('');
  });

  it('never reaps a plain-task receipt while its run row exists (live, settled, archived, or unreadable) (E4 S4)', async () => {
    const { root, first } = await fixture();
    const dataDir = projectPaths(root).write;
    const store = RunStore.open(dataDir);
    stores.push(store);

    async function seedPlain(status: typeof RUN_STATUS[keyof typeof RUN_STATUS], archived = false, removeDir = false) {
      const rec = store.createRun({ title: `plain-${status}`, workflow: 'quick-task', task: 'work', steps: [] });
      const planned = rec.workspace!;
      if (planned.kind !== 'owned') throw new Error('expected owned workspace');
      const ws = await createOwnedWorkspace(root, rec.id, first, {
        ownerRunId: rec.id, resourceId: planned.resourceId, kind: 'owned-isolated',
        path: planned.path, branch: planned.branch, baselineSha: first,
      });
      setRunStatus(store, rec.id, status, {
        worktreePath: ws.path, branch: ws.branch, baseBranch: 'main',
        workspace: { kind: 'owned', resourceId: ws.resourceId, path: ws.path, branch: ws.branch, baselineSha: ws.baselineSha },
      });
      if (archived) store.archive.setArchived(rec.id, true);
      if (removeDir) git(root, 'worktree', 'remove', ws.path);
      return { id: rec.id, ws };
    }

    const live = await seedPlain(RUN_STATUS.running);
    const queued = await seedPlain(RUN_STATUS.queued);
    const archivedReclaimed = await seedPlain(RUN_STATUS.done, true, true);
    const unreadable = await seedPlain(RUN_STATUS.done, true, true);
    store.persistence.flush();
    store.close();
    overwriteRunColumns(dataDir, unreadable.id, { data: '{corrupt-row' });
    const reopened = RunStore.open(dataDir);
    stores.push(reopened);

    expect(await releaseEndedWorkerBranches(root, reopened, claim)).toEqual([]);
    for (const item of [live, queued, archivedReclaimed, unreadable]) {
      expect(git(root, 'branch', '--list', item.ws.branch)).not.toBe('');
    }
    expect(existsSync(live.ws.path)).toBe(true);
    expect(existsSync(queued.ws.path)).toBe(true);
  });

  it('skips cleaned plain-task receipts and reclaims only orphaned plain-task receipts with no run row (E4 S4)', async () => {
    const { root, first } = await fixture();
    const store = RunStore.open(projectPaths(root).write);
    stores.push(store);

    // Cleaned receipt with no run row is skipped.
    const cleaned = await createOwnedWorkspace(root, randomUUID(), first);
    expect(await removeOwnedWorkspace(root, cleaned)).toMatchObject({ state: 'complete' });

    // Orphaned clean receipt with no run row is reclaimed through verified kind removal.
    const orphanClean = await createOwnedWorkspace(root, randomUUID(), first);
    // Orphaned receipt with unlanded commit is kept (verified kind removal protects unlanded work).
    const orphanUnlanded = await createOwnedWorkspace(root, randomUUID(), first);
    await writeFile(join(orphanUnlanded.path, 'tracked.txt'), 'unlanded');
    git(orphanUnlanded.path, 'commit', '-qam', 'unlanded orphan');

    expect(await releaseEndedWorkerBranches(root, store, claim)).toEqual([orphanClean.ownerRunId]);
    expect(existsSync(orphanClean.path)).toBe(false);
    expect(git(root, 'branch', '--list', orphanClean.branch)).toBe('');
    expect(git(root, 'branch', '--list', orphanUnlanded.branch)).not.toBe('');
  });
});
