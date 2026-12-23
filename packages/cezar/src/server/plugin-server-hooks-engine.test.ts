// real-clock: the saved run has a fixed creation date that no assertion compares with the clock.
import '../core/register-all-runners.testkit.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { ServerHookDefinition } from '../core/server-hook-registry.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { projectPaths } from '../project-paths.ts';
import { seedRuns } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { clearProjectProbeCache, registerProject } from '../workspace/projects.ts';
import { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { createRunManager } from './engine-run-manager.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), 'hsq-server-hooks-engine-'));
  useTestHome(Home.sandbox(join(root, 'home')));
  vi.stubEnv('HSQ_DRY_RUN', '1');
  clearProjectProbeCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  useTestHome(undefined);
  rmSync(root, { recursive: true, force: true });
});

/** The server-hook case that needs the real run engine: only its recovery moves a saved running row. */
it('shows a server hook the change that recovery makes in a lazily built project', async () => {
  const [bootRoot, otherRoot] = [join(root, 'boot'), join(root, 'other')];
  for (const dir of [bootRoot, otherRoot]) mkdirSync(projectPaths(dir).write, { recursive: true });
  // A run that was live when the last process ended.
  seedRuns(projectPaths(otherRoot).write, [{
    id: 'live', title: 'live', task: 'live', workflow: 'quick-task', status: RUN_STATUS.running, pluginOptions: { pager: true },
    createdAt: '2026-09-25T10:00:00.000Z', tokensUsed: 0, archived: false, steps: [],
  }]);
  const store = RunStore.open(projectPaths(bootRoot).write);
  try {
    const boot = await registerProject(bootRoot, undefined, testHome());
    const other = await registerProject(otherRoot, undefined, testHome());
    const seen: Array<{ project: string; from: string; to: string; options: unknown }> = [];
    const pager: ServerHookDefinition = {
      id: 'pager',
      onProjectStoreOpened: (project) => {
        project.store.lifecycle.subscribe({ 'run.status-changed': ({ run, from, to }) => { seen.push({ project: project.id, from, to, options: run.pluginOptions }); } });
      },
    };
    const app = createApp({
      home: testHome(), repoRoot: bootRoot, bootProjectId: boot.id, store, manager: {} as RunManager, version: '0.0.0-test',
      createManager: createRunManager, semaphore: new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 0 } }), serverHooks: [pager],
    });
    const after = await (await apiRequest(app, `/api/v1/p/${other.id}/runs/live`)).json() as RunRecord;
    expect(after.status).not.toBe(RUN_STATUS.running);
    expect(seen).toEqual([{ project: other.id, from: RUN_STATUS.running, to: after.status, options: { pager: true } }]);
  } finally {
    store.close();
  }
});
