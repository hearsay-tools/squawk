import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ForgeProjectClient } from '../core/forge-registry.ts';
import { createRunner } from '../core/runner-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { QUICK_TASK_WORKFLOW } from '../workflows/types.ts';
import { until } from '../workflows/worker-wait-timeline.testkit.ts';
import { createRunManager } from './engine-run-manager.testkit.ts';
import { createServerForgeResolvers } from './forge-cache-client.ts';
import { FAKE_FORGE_REMOTE, fakeForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { createWorkspaceProjectContexts } from './workspace-projects.ts';

sealTestRunners(claudeRunner);

let root: string;
beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_AUTONAME', '0');
  root = mkdtempSync(join(tmpdir(), 'cez-held-state-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'base'], { cwd: root });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

it('squawk_report stores the pull request state the forge cache holds, with no PR wait and no request', async () => {
  const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
    .mockResolvedValue({ available: true, prs: { 42: 'ready' }, issues: {}, recheckAfterMs: 60_000 });
  const home = testHome();
  const resolvers = createServerForgeResolvers({ home, projectForge: projectForgeOf(fakeForge({ client: { refStatus } }), FAKE_FORGE_REMOTE) });
  await (await resolvers.cachedProjectForge(root))!.client.refStatus!({ prs: [42] });
  expect(refStatus).toHaveBeenCalledTimes(1);

  const generations = vi.spyOn(RunManager.prototype, 'squawkToolHandlers');
  const contexts = createWorkspaceProjectContexts({
    home, createRunner, createManager: createRunManager, projectForge: resolvers.liveProjectForge, cachedProjectForge: resolvers.cachedProjectForge,
  }, { listProjects: async () => [{ id: 'a', root, status: 'ok' }] });
  try {
    const { store, manager } = await contexts.context('a');
    const run = await manager.startRun(QUICK_TASK_WORKFLOW, { task: 'report' });
    await until(() => generations.mock.calls.some(([id]) => id === run.id) && store.getRun(run.id)?.status !== 'queued');
    store.updateRun(run.id, { pullRequests: [{ number: 42, source: 'declared' }] });
    const generation = generations.mock.calls.filter(([id]) => id === run.id).at(-1)![1];

    expect(await (manager as RunManager).squawkToolHandlers(run.id, generation).report!({ headline: 'PR open' }, new AbortController().signal)).toMatchObject({ ok: true });

    expect(store.getRun(run.id)?.report?.fingerprint.pullRequests).toEqual([{ number: 42, headSha: 'unknown', state: 'open' }]);
    expect(refStatus).toHaveBeenCalledTimes(1);
    manager.cancel(run.id);
    await until(() => !manager.isActive(run.id));
  } finally {
    contexts.disposeAll();
    resolvers.close();
  }
});
