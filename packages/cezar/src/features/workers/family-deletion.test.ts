import './boot.testkit.ts';
import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { createProjectPluginState } from '../../core/server-hook-registry.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { projectPaths } from '../../project-paths.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import type { ProjectContext } from '../../server/project-context.ts';
import { USAGE_HOLD_REMOVAL_REFUSAL } from '../../server/run-checkout.ts';
import { deleteOperatorRun } from '../../server/runs-routes-helpers.ts';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import type { RunManager } from '../../workflows/run.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { completedWorker, DISCARD } from './destruction-results.testkit.ts';
import { fixture } from './service.testkit.ts';

sealTestRunners();

// Git worktree teardown contends under full-suite workers, as in destruction-results.test.ts.
describe('operator Delete of a task removes its worker family first', { timeout: 30_000 }, () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { onTestFinished(scopeFixtureProcesses()); f = fixture(workerCleanups()); });
  afterEach(async () => {
    for (const run of f.store.queries.listRuns()) f.manager.cancel(run.id);
    vi.restoreAllMocks(); await f.close();
  });
  const project = (): ProjectContext => ({ home: testHome(), id: 'project', root: f.root, dataDir: projectPaths(f.root).write,
    store: f.store, manager: f.manager as unknown as RunManager, state: createProjectPluginState() });
  const deleteRoot = (discardWork: boolean) => deleteOperatorRun(project(), f.parent.id, discardWork, testHome(), undefined, f.service.cleanups()[0]);
  /** The root stopped by the operator: cancelled, with no worktree of its own. */
  const stopRoot = () => setRunStatus(f.store, f.parent.id, RUN_STATUS.cancelled, { worktreePath: undefined });

  it('destroys a worker that still has its worktree, deletes every worker history, then the root', async () => {
    const destroyed = await completedWorker(f);
    expect(await f.service.destroy(f.caller, { workerId: destroyed.workerId }, DISCARD)).toMatchObject({ state: 'complete' });
    const pending = await completedWorker(f);
    stopRoot();
    const deleted = await deleteRoot(true);
    expect(deleted, JSON.stringify(deleted)).toMatchObject({ status: 200, body: { removedHistory: true } });
    for (const id of [f.parent.id, destroyed.workerId, pending.workerId]) expect(f.store.getRun(id)).toBeUndefined();
    expect(existsSync(pending.workspace.path)).toBe(false);
  });

  it('holds the root against Continue from before the first worker until its own admission', async () => {
    const worker = await completedWorker(f);
    stopRoot();
    const held = new Set<string>();
    const claims: string[] = [];
    vi.spyOn(f.manager, 'claimForPublish').mockImplementation((id: string) => {
      claims.push(id);
      if (held.has(id)) return null;
      held.add(id);
      return () => { held.delete(id); };
    });
    const deleteRun = f.store.retention.deleteRun.bind(f.store.retention);
    const heldDuringWorker: boolean[] = [];
    vi.spyOn(f.store.retention, 'deleteRun').mockImplementation((id: string) => {
      if (id === worker.workerId) heldDuringWorker.push(held.has(f.parent.id));
      return deleteRun(id);
    });
    expect(await deleteRoot(true)).toMatchObject({ status: 200 });
    expect(heldDuringWorker).toEqual([true]);
    expect(claims).toEqual([f.parent.id, worker.workerId, f.parent.id]);
    expect(held.size).toBe(0);
  });

  it('refuses an active root before it touches any worker', async () => {
    const worker = await completedWorker(f);
    vi.spyOn(f.manager, 'isActive').mockImplementation(id => id === f.parent.id);
    expect(await deleteRoot(true)).toEqual({ status: 409, body: { error: 'run is active — cancel it first' } });
    expect(f.store.getRun(worker.workerId)).toBeDefined();
    expect(existsSync(worker.workspace.path)).toBe(true);
  });

  it('refuses a root on a usage-limit hold before it touches any worker', async () => {
    const worker = await completedWorker(f);
    setRunStatus(f.store, f.parent.id, RUN_STATUS.waiting, { worktreePath: undefined, autoResumeAt: f.parent.createdAt });
    expect(await deleteRoot(true)).toEqual({ status: 409, body: { error: USAGE_HOLD_REMOVAL_REFUSAL } });
    expect(f.store.getRun(worker.workerId)).toBeDefined();
    expect(existsSync(worker.workspace.path)).toBe(true);
  });

  it('keeps unlanded worker work and the root when Delete must not discard work', async () => {
    const worker = await completedWorker(f);
    stopRoot();
    const deleted = await deleteRoot(false);
    expect(deleted).toMatchObject({ status: 409, body: { error: expect.stringContaining(`worker ${worker.workerId} cleanup incomplete`) } });
    expect(f.store.getRun(f.parent.id)).toBeDefined();
    expect(existsSync(worker.workspace.path)).toBe(true);
  });
});
