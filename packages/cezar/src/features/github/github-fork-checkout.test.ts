import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
import { __clearRepoHandleCacheForTests, createGithubProjectClient, githubCacheContext, type GithubProjectClient } from './github.ts';
import { readGitRemote } from './github-create-pr.ts';
import { parseRemote } from '../../core/forge-registry.ts';
import { hostProject } from './github-project.testkit.ts';

/**
 * A fork checkout: `origin` is `me/app`, `upstream` is `them/app`, and both have an issue and a pull
 * request 7 (hearsay-tools/squawk#5728). The fake `gh` answers for `them/app` when a command names
 * no repository, as the real one does.
 */
const HEAD = 'a'.repeat(40);
const remote = { host: 'github.com', owner: 'me', repo: 'app' };
const ORIGIN = '[remote "origin"]\n\turl = https://github.com/me/app.git\n';
const UPSTREAM = '[remote "upstream"]\n\turl = https://github.com/them/app.git\n';

let root: string;
let calls: string[][];
let isDraft: boolean;

/** The repository a command names, or the upstream that `gh` selects without a name. */
function repositoryOf(args: string[]): string {
  const flag = args.indexOf('--repo');
  const variable = (key: string) => args.find(arg => arg.startsWith(`${key}=`))?.slice(key.length + 1);
  const owner = variable('owner');
  const named = flag >= 0 ? args[flag + 1] : args[0] === 'repo' ? args[2]
    : owner ? `${owner}/${variable('name') ?? variable('repo')}` : args.map(arg => /^repos\/([^/]+\/[^/?]+)/.exec(arg)?.[1]).find(Boolean);
  return named && !named.startsWith('-') && !named.includes('{') ? named.replace('github.com/', '') : 'them/app';
}

function graphql(query: string, slug: string): unknown {
  if (query.includes('viewer')) return { data: { viewer: { login: 'me' } } };
  const side = query.includes('issues(first') ? 'issues' : 'pullRequests';
  return { data: { repository: { nameWithOwner: slug, [side]: {
    totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [{ ...item(slug, side === 'issues' ? 'issues' : 'pull'), labels: { nodes: [] }, assignees: { nodes: [] } }],
  } } } };
}

const item = (slug: string, path: string) => ({
  number: 7, title: `${slug} title`, author: { login: slug }, createdAt: '2026-12-01T00:00:00Z', labels: [],
  body: `${slug} body`, url: `https://github.com/${slug}/${path}/7`,
});

function rest(args: string[], slug: string): unknown {
  const path = args.find(arg => arg.startsWith('repos/')) ?? '';
  const row = (kind: string) => ({ id: 1, user: { login: `${slug} ${kind}` }, body: kind, html_url: `https://github.com/${slug}` });
  if (args.includes('PUT')) return { merged: true, sha: 'b'.repeat(40) };
  if (path.includes('/timeline')) return [{ event: 'commented', ...row('comment'), created_at: '2026-12-01T00:00:00Z' }];
  if (path.includes('/reviews')) return [{ ...row('review'), state: 'APPROVED', submitted_at: '2026-12-02T00:00:00Z' }];
  if (path.includes('/files')) return [{ filename: `${slug}.ts`, status: 'modified', additions: 1, deletions: 0, patch: '+a' }];
  if (path.includes('/rules/branches/')) return [[]];
  if (path.includes('/branches/')) return { protected: false };
  if (path.includes('/actions/runs')) return { total_count: 0, workflow_runs: [] };
  if (path.includes('/issues/7')) return slug === 'me/app' ? 3 : 40;
  return { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true };
}

function gh(args: string[]): string {
  const slug = repositoryOf(args);
  if (args[0] === 'auth') return 'token';
  if (args[0] === 'repo') return args.includes('--jq') ? slug : JSON.stringify({ nameWithOwner: slug });
  if (args[1] === 'create') return `https://github.com/${slug}/pull/8`;
  if (args[1] === 'ready') { isDraft = false; return ''; }
  if (args[1] === 'graphql') return JSON.stringify(graphql(args.find(arg => arg.startsWith('query=')) ?? '', slug));
  if (args[0] === 'api') return JSON.stringify(rest(args, slug));
  if (args[0] === 'search') return JSON.stringify([item(slug, args[1] === 'prs' ? 'pull' : 'issues')]);
  return JSON.stringify({
    ...item(slug, args[0] === 'pr' ? 'pull' : 'issues'), id: slug, state: 'OPEN', isDraft, additions: 1, deletions: 0,
    headRefName: 'fix/x', baseRefName: 'main', headRefOid: slug === 'me/app' ? HEAD : 'c'.repeat(40),
    mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [],
  });
}

/** A client of a checkout whose `.git/config` holds `config`. */
function checkout(config: string): GithubProjectClient {
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), config);
  writeFileSync(join(root, '.git', 'shared.inc'), ORIGIN);
  return createGithubProjectClient({ repoRoot: root, remote });
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-22T12:00:00Z'), toFake: ['Date'] });
  vi.stubEnv('HSQ_DRY_RUN', '');
  vi.stubEnv('GH_TOKEN', 'test-token');
  __clearRepoHandleCacheForTests();
  root = mkdtempSync(join(tmpdir(), 'hsq-fork-checkout-'));
  calls = [];
  isDraft = false;
  execFileMock.mockReset().mockImplementation((_file, args: string[], _options, reply) => {
    calls.push(args);
    const stdout = gh(args);
    // `gh pr create` takes the callback itself; every other call goes through `promisify`.
    if (args[1] === 'create') reply(null, stdout, '');
    else reply(null, { stdout, stderr: '' });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// Git also reads included files and rewrites URLs. Then only the project's own remote names the one git uses.
describe.each([
  ['the checkout', ORIGIN + UPSTREAM],
  ['the project, with a config that names no remote', '[core]\n\tbare = false\n'],
  ['the project, with a config that names only upstream', UPSTREAM],
  ['the project, with a rewritten origin URL', '[url "https://github.com/me/"]\n\tinsteadOf = https://github.com/them/\n[remote "origin"]\n\turl = https://github.com/them/app.git\n'],
  ['the project, with an included origin before the one in the config', '[include]\n\tpath = shared.inc\n[remote "origin"]\n\turl = https://github.com/them/app.git\n'],
])('a fork with an upstream, its remote read from %s', (_source, config) => {
  it('lists and finds the issues and pull requests of origin', async () => {
    const client = checkout(config);
    expect(await client.list()).toMatchObject({
      repo: 'me/app', issues: [{ title: 'me/app title' }], prs: [{ title: 'me/app title' }],
    });
    expect(await client.searchItems('pr', 'title')).toMatchObject({ available: true, items: [{ title: 'me/app title' }] });
  });

  it.each(['issue', 'pr'] as const)('shows the %s of origin with its comment count', async (kind) => {
    expect(await checkout(config).item(kind, 7)).toMatchObject({ available: true, item: { title: 'me/app title', comments: 3 } });
  });

  it('shows the comments, reviews and body of origin', async () => {
    const thread = await checkout(config).pullRequestComments(7);
    expect(thread.comments.map(comment => comment.author)).toEqual(['me/app comment', 'me/app review']);
    expect(thread.detail).toMatchObject({ body: 'me/app body' });
  });

  it('shows the diff of origin', async () => {
    expect(await checkout(config).prDiff(7)).toMatchObject({ available: true, headSha: HEAD, files: [{ path: 'me/app.ts' }] });
  });

  it('reads the merge state of origin, marks its draft ready and merges it', async () => {
    isDraft = true;
    const client = checkout(config);
    expect(await client.prMergeState(7)).toMatchObject({ available: true, mergeState: { headSha: HEAD } });
    expect(await client.readyPR(7, { expectedHeadSha: HEAD, expectedHeadRef: 'fix/x' })).toMatchObject({ available: true });
    expect(await client.mergePR(7, { method: 'squash', expectedHeadSha: HEAD })).toMatchObject({ merged: true });
    expect(calls.find(args => args[1] === 'ready')).toContain('github.com/me/app');
    expect(calls.find(args => args.includes('PUT'))).toContain('repos/me/app/pulls/7/merge');
  });

  it('opens a new pull request in origin', async () => {
    expect(await checkout(config).createPullRequest({ branch: 'fix/x', title: 'T', body: 'B', draft: true }))
      .toEqual({ ok: true, url: 'https://github.com/me/app/pull/8' });
  });
});

it('starts no gh command that would select a repository when the project has no remote', async () => {
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), '');
  const client = createGithubProjectClient({ repoRoot: root });
  expect(await client.list()).toMatchObject({ available: false, reason: 'no git remotes found' });
  expect(await client.createPullRequest({ branch: 'fix/x', title: 'T', body: 'B', draft: true })).toMatchObject({ ok: false });
  expect(calls).toEqual([]);
});

it('follows a changed origin with a client that is already open, also when git rewrote the first one', async () => {
  const client = checkout('[url "https://github.com/me/"]\n\tinsteadOf = https://github.com/old/\n' + ORIGIN.replace('me/app', 'old/app'));
  const before = client.cacheContextKey().key;
  expect(await client.list()).toMatchObject({ repo: 'me/app' });
  writeFileSync(join(root, '.git', 'config'), ORIGIN.replace('me/app', 'new/app'));
  expect(client.cacheContextKey().key).not.toBe(before);
  expect(await client.list()).toMatchObject({ repo: 'new/app' });
});

it.each([
  ['a rewrite rule', '[url "https://github.com/me/"]\n\tinsteadOf = https://github.com/them/\n[remote "origin"]\n\turl = https://github.com/them/app.git\n'],
  ['an included file', '[include]\n\tpath = shared.inc\n'],
])('reads origin as the real git resolves it through %s', async (_name, config) => {
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(join(root, '.git', 'shared.inc'), ORIGIN);
  writeFileSync(join(root, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n${config}`);
  const resolved = parseRemote(readGitRemote(root)?.url ?? '');
  expect(resolved).toEqual(remote);
  expect(await createGithubProjectClient({ repoRoot: root, remote: resolved }).list()).toMatchObject({ repo: 'me/app' });
});

it.each([
  ['origin', 'https://github.com/old/two.git', 'https://github.com/me/', 'me/two'],
  ['the rewrite rule', 'https://github.com/old/app.git', 'https://github.com/new/', 'new/app'],
])('asks git again with a client that is already open when %s changes under a rewrite rule', async (_name, url, base, repo) => {
  execFileSync('git', ['init', '-q', root]);
  const path = join(root, '.git', 'config');
  const config = (origin: string, target: string) => `[core]\n\trepositoryformatversion = 0\n[url "${target}"]\n\tinsteadOf = https://github.com/old/\n[remote "origin"]\n\turl = ${origin}\n`;
  writeFileSync(path, config('https://github.com/old/app.git', 'https://github.com/me/'));
  const client = createGithubProjectClient({ repoRoot: root, remote });
  expect(await client.list()).toMatchObject({ repo: 'me/app' });
  writeFileSync(path, config(url, base));
  const { key } = client.cacheContextKey();
  expect(await client.list()).toMatchObject({ repo });
  const [owner, name] = repo.split('/');
  createGithubProjectClient({ repoRoot: root, remote: { ...remote, owner: owner!, repo: name! } });
  expect(client.cacheContextKey().key).toBe(key);
});

it('keeps the remote git resolved when git fails after an unrelated config edit, and asks again when git works', async () => {
  const path = join(root, '.git', 'config');
  const config = '[core]\n\trepositoryformatversion = 0\n[url "https://github.com/me/"]\n\tinsteadOf = https://github.com/old/\n[remote "origin"]\n\turl = https://github.com/old/app.git\n';
  execFileSync('git', ['init', '-q', root]);
  writeFileSync(path, config);
  const client = createGithubProjectClient({ repoRoot: root, remote });
  const { key } = client.cacheContextKey();
  vi.stubEnv('PATH', '');
  writeFileSync(path, `${config}# note\n`);
  expect(client.cacheContextKey().key).toBe(key);
  expect(await client.list()).toMatchObject({ repo: 'me/app' });
  writeFileSync(path, config.replace('old/app', 'old/two'));
  expect(await client.list()).toMatchObject({ repo: 'old/two' });
  vi.unstubAllEnvs();
  vi.stubEnv('HSQ_DRY_RUN', '');
  vi.stubEnv('GH_TOKEN', 'test-token');
  expect(await client.list()).toMatchObject({ repo: 'me/two' });
});

it('keeps the merge states of two repositories apart when origin changes during a read', async () => {
  const before = checkout(ORIGIN);
  writeFileSync(join(root, '.git', 'config'), ORIGIN.replace('me/app', 'them/app'));
  const after = createGithubProjectClient({ repoRoot: root, remote: { ...remote, owner: 'them' } });
  const states = await Promise.all([before.prMergeState(7), after.prMergeState(7)]);
  expect(states).toMatchObject([{ mergeState: { headSha: HEAD } }, { mergeState: { headSha: 'c'.repeat(40) } }]);
});

it('reads no disk cache entry saved under the key from before reads named the repository', () => {
  const { key } = checkout(ORIGIN + UPSTREAM).cacheContextKey();
  expect(key).not.toBe(githubCacheContext(hostProject(root), { remote }).key);
  expect(key).toContain('own-remote');
});
