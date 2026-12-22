import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { githubPrMergeStateSchema } from '@open-mercato/cezar-contract/github';
import type { ForgePrMergeState, ForgeProjectClient } from '../core/forge-registry.ts';
import { createRunner } from '../core/runner-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { RunManager } from '../workflows/run.ts';
import { QUICK_TASK_WORKFLOW } from '../workflows/types.ts';
import { until } from '../workflows/worker-wait-timeline.testkit.ts';
import { createRunManager } from './engine-run-manager.testkit.ts';
import { heldPullRequestReader } from './project-forge.ts';
import { createServerForgeResolvers, type ServerForgeResolvers } from './forge-cache-client.ts';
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

const PR_STATE = githubPrMergeStateSchema.shape.state.enum;
const closed: ForgePrMergeState = {
  number: 42, title: 'PR', url: 'https://github.com/acme/demo/pull/42', state: PR_STATE.closed, isDraft: false, headRef: 'x', baseRef: 'main', headSha: 'c'.repeat(40),
  mergeable: 'unknown', reviewDecision: 'unknown', checks: [], methods: [], defaultMethod: null, eligibility: 'blocked', blockers: [], canMerge: false, canOverride: false,
};
const statusRead = async (forges: ServerForgeResolvers) => { await (await forges.cachedProjectForge(root))!.client.refStatus!({ prs: [42] }); };
const mergeCardRead = async (forges: ServerForgeResolvers) => { await (await forges.liveProjectForge(root))!.client.prMergeState!(42, { refresh: true }); };

it.each([
  { held: 'an open status', reads: [statusRead], state: PR_STATE.open },
  { held: 'only a closed merge state', reads: [mergeCardRead], state: PR_STATE.closed },
  { held: 'an open status and a newer closed merge state', reads: [statusRead, mergeCardRead], state: PR_STATE.closed },
  { held: 'a closed merge state and a newer open status', reads: [mergeCardRead, statusRead], state: PR_STATE.open },
])('squawk_report stores the pull request state from the forge cache that holds $held, with no PR wait and no request', async ({ reads, state }) => {
  const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
    .mockResolvedValue({ available: true, prs: { 42: 'ready' }, issues: {}, recheckAfterMs: 60_000 });
  const prMergeState = vi.fn<NonNullable<ForgeProjectClient['prMergeState']>>().mockResolvedValue({ available: true, mergeState: closed });
  const home = testHome();
  let now = 1_000;
  const resolvers = createServerForgeResolvers({
    home, forgeCacheNow: () => now, projectForge: projectForgeOf(fakeForge({ client: { refStatus, prMergeState } }), FAKE_FORGE_REMOTE),
  });
  for (const read of reads) {
    await read(resolvers);
    now += 1_000;
  }
  expect(refStatus.mock.calls.length + prMergeState.mock.calls.length).toBe(reads.length);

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

    expect(store.getRun(run.id)?.report?.fingerprint.pullRequests).toEqual([{ number: 42, headSha: 'unknown', state }]);
    expect(refStatus.mock.calls.length + prMergeState.mock.calls.length).toBe(reads.length);
    manager.cancel(run.id);
    await until(() => !manager.isActive(run.id));
  } finally {
    contexts.disposeAll();
    resolvers.close();
  }
});

it('gives no held state when the project now has another repository', async () => {
  const cachedRefStatuses = () => ({ prs: { 42: 'closed' as const }, issues: {} });
  const read = heldPullRequestReader(root, projectForgeOf(fakeForge({ client: { cachedRefStatuses } }), FAKE_FORGE_REMOTE));
  expect((await read(FAKE_FORGE_REMOTE, [42])).get(42)).toEqual([{ state: PR_STATE.closed }]);
  expect((await read({ ...FAKE_FORGE_REMOTE, repo: 'renamed' }, [42])).size).toBe(0);
});
