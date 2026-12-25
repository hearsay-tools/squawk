import { afterEach, expect, it, vi } from 'vitest';
import { makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { resolveCockpit } from '../task-cli/discovery.ts';
import { TaskCliError } from '../task-cli/http.ts';
import { openedForge, TEST_GITHUB_REMOTE } from '../server/forge-fixture.testkit.ts';
import { githubForge } from '../features/github/github-forge.ts';
import { testHome } from '../home/test-home.testkit.ts';

const projectForge = () => openedForge(githubForge, '/repo', TEST_GITHUB_REMOTE);

const tools = vi.hoisted(() => ({ output: vi.fn<(bin: string, args: string[]) => string>() }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const execFile = vi.fn((bin: string, args: string[], _options: unknown, callback: (err: null, stdout: string, stderr: string) => void) => {
    callback(null, tools.output(bin, args), '');
  });
  Object.defineProperty(execFile, promisify.custom, { value: async (bin: string, args: string[]) => ({ stdout: tools.output(bin, args), stderr: '' }) });
  return { ...actual, execFile };
});
vi.mock('../autosave-commit.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../autosave-commit.ts')>(), autosaveCommit: async () => 'clean',
}));
vi.mock('../task-branch-head.ts', () => ({ headLeftTaskBranch: async () => undefined }));

import { createDraftPr } from '../server/draft-pr.ts';
import { fetchGithubPrDiff, fetchGithubChecks } from '../features/github/github.ts';
import { openProjectRemote } from '../features/github/github-cli.ts';
import { hostProject } from '../features/github/github-project.testkit.ts';

afterEach(() => { vi.unstubAllEnvs(); tools.output.mockReset(); });

it('preferred dry-run generates GitHub results without running gh or pushing', async () => {
  vi.stubEnv('HSQ_DRY_RUN', '1'); vi.stubEnv('CEZ_DRY_RUN', '0');
  expect((await fetchGithubPrDiff(hostProject('/repo/preferred-dry'), 128)).available).toBe(true);
  expect((await fetchGithubChecks(hostProject('/repo/preferred-dry'), [128])).available).toBe(true);
  const result = await createDraftPr({ run: makeRunRecord({ worktreePath: '/repo', branch: 'cez/env' }), projectForge: projectForge(), project: { root: '/repo', dataDir: '/repo/.ai/squawk', home: testHome() }, note: () => undefined });
  expect(result).toMatchObject({ ok: true, dryRun: true });
  expect(tools.output).not.toHaveBeenCalled();
});

it('an empty preferred dry-run permits actual diff and checks queries over a legacy opt-in', async () => {
  vi.stubEnv('HSQ_DRY_RUN', ''); vi.stubEnv('CEZ_DRY_RUN', '1');
  tools.output.mockImplementation((_bin, args) => {
    if (args[0] === 'pr') return JSON.stringify({ headRefOid: 'a'.repeat(40) });
    if (args[0] === 'repo') return 'owner/repo';
    if (args[1] === 'graphql') return JSON.stringify({ data: { repository: { pr0: null } } });
    return JSON.stringify([{ filename: 'changed.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' }]);
  });
  openProjectRemote('/repo/preferred-live', TEST_GITHUB_REMOTE, () => null);
  const diff = await fetchGithubPrDiff(hostProject('/repo/preferred-live'), 71);
  expect(diff).toMatchObject({ available: true, files: [{ path: 'changed.ts' }], additions: 1 });
  expect(await fetchGithubChecks(hostProject('/repo/preferred-live'), [71, -1, 71])).toEqual({ available: true, checks: { 71: null } });
  expect(tools.output).toHaveBeenCalled();
});

it('an empty preferred dry-run publishes through git and gh over the legacy dry-run setting', async () => {
  vi.stubEnv('HSQ_DRY_RUN', ''); vi.stubEnv('CEZ_DRY_RUN', '1');
  tools.output.mockImplementation((bin, args) => bin === 'git' ? 'origin' : args[0] === 'pr' ? 'https://github.com/owner/repo/pull/71' : '');
  expect(await createDraftPr({ run: makeRunRecord({ worktreePath: '/repo', branch: 'cez/env', task: 'test', title: 'test', baseBranch: 'origin/main' }), projectForge: projectForge(), project: { root: '/repo', dataDir: '/repo/.ai/squawk', home: testHome() }, note: () => undefined }))
    .toEqual({ ok: true, url: 'https://github.com/owner/repo/pull/71', dryRun: false });
  expect(tools.output.mock.calls.map(([bin, args]) => [bin, ...args.slice(0, 2)])).toEqual([
    ['git', 'remote', 'get-url'], ['git', 'push', '-u'], ['git', 'log', '--format=%s'], ['gh', 'pr', 'create'],
  ]);
});

it('cockpit address aliases keep preferred values, clears, discovery and error hints', async () => {
  const found = { origin: 'http://found', projectId: 'found', api: 'http://found/api/v1/p/found' };
  const discover = vi.fn(async () => found);
  expect(await resolveCockpit({ HSQ_COCKPIT_URL: 'http://preferred/path', CEZ_COCKPIT_URL: 'http://legacy', HSQ_PROJECT_ID: 'preferred' }, {}, discover, 'missing'))
    .toMatchObject({ origin: 'http://preferred', projectId: 'preferred' });
  await expect(resolveCockpit({ HSQ_COCKPIT_URL: 'invalid', HSQ_PROJECT_ID: 'p' }, {}, discover, 'missing')).rejects.toMatchObject({ exitCode: 2 });
  expect(await resolveCockpit({ HSQ_URL: '', CEZ_URL: 'http://legacy' }, { repo: '/repo' }, discover, 'missing')).toBe(found);
  expect(discover).toHaveBeenCalledWith({ url: undefined, repoDir: '/repo' });
  expect(await resolveCockpit({ HSQ_URL: 'http://127.0.0.1:4321' }, {}, discover, 'missing')).toBe(found);
  expect(discover).toHaveBeenLastCalledWith({ url: 'http://127.0.0.1:4321', urlSource: 'HSQ_URL', requireRepoForLocalDiscovery: true, repoDir: process.cwd() });
  expect(await resolveCockpit({ HSQ_URL: 'http://127.0.0.1:4321' }, { url: 'http://127.0.0.1:5000' }, discover, 'missing')).toBe(found);
  expect(discover).toHaveBeenLastCalledWith({ url: 'http://127.0.0.1:5000', urlSource: '--url', requireRepoForLocalDiscovery: true, repoDir: process.cwd() });
  const failure = async () => { throw new TaskCliError(2, { code: 'no-cockpit', error: 'absent', hint: 'start a cockpit' }); };
  await expect(resolveCockpit({}, { repo: '/repo' }, failure, 'missing', { removeDiscoveryHint: true })).rejects.toMatchObject({ body: { code: 'no-cockpit', error: 'absent' } });
  await expect(resolveCockpit({}, { repo: '/repo' }, failure, 'missing')).rejects.toMatchObject({ body: { hint: 'start a cockpit' } });
});
