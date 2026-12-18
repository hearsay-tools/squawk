import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFileSyncSpy = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      readFileSyncSpy(...args);
      return actual.readFileSync(...args);
    },
  };
});
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = actual.execFile as (...args: unknown[]) => unknown;
  const execFile = (...args: unknown[]) => (args[0] === 'gh' ? execFileMock(...args) : run(...args));
  Object.defineProperty(execFile, promisify.custom, {
    value: (...args: unknown[]) =>
      args[0] === 'gh'
        ? new Promise((resolve, reject) =>
            execFileMock(...args, (err: Error | null, res: unknown) => (err ? reject(err) : resolve(res))),
          )
        : (promisify(actual.execFile) as (...args: unknown[]) => Promise<unknown>)(...args),
  });
  return { ...actual, execFile };
});

import {
  __clearChecksCacheForTests,
  __clearCommentsCacheForTests,
  __clearGithubItemCacheForTests,
  __clearGithubListCacheForTests,
  __clearMergeStateCacheForTests,
  __clearPrDiffCacheForTests,
  __clearRefStatusCacheForTests,
  __clearRepoHandleCacheForTests,
  __seedRefStatusCacheForTests,
  fetchGithub,
  fetchGithubChecks,
  fetchGithubCommentCounts,
  fetchGithubComments,
  fetchGithubItem,
  fetchGithubPrDiff,
  fetchGithubRefStatus,
  fetchPrMergeState,
  githubCacheContext,
  githubCacheContextKey,
  readCachedRefStatuses,
  readLocalGitRemote,
  resolveGithubAuthFingerprint,
} from './github.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function initRepo(dir: string, remoteUrl: string): void {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir });
}

type Variant = {
  repo: string;
  title: string;
  commentAuthor: string;
  commentCount: number;
  checksState: 'SUCCESS' | 'FAILURE';
  refState: 'OPEN' | 'CLOSED';
  diffFile: string;
  headSha: string;
};

const VARIANT_A: Variant = {
  repo: 'acme/alpha',
  title: 'Alpha PR',
  commentAuthor: 'alice',
  commentCount: 3,
  checksState: 'SUCCESS',
  refState: 'OPEN',
  diffFile: 'src/alpha.ts',
  headSha: SHA_A,
};

const VARIANT_B: Variant = {
  repo: 'acme/beta',
  title: 'Beta PR',
  commentAuthor: 'bob',
  commentCount: 9,
  checksState: 'FAILURE',
  refState: 'CLOSED',
  diffFile: 'src/beta.ts',
  headSha: SHA_B,
};

function variantGraphqlReply(query: string, v: Variant): string {
  if (query.includes('viewer { login }')) return JSON.stringify({ data: { viewer: { login: v.commentAuthor } } });
  if (query.includes('issues(first')) {
    return JSON.stringify({
      data: {
        repository: {
          issues: {
            totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 1, title: v.title, author: { login: v.commentAuthor }, createdAt: '2026-12-18T10:00:00Z', url: `https://github.com/${v.repo}/issues/1`, body: '', labels: { nodes: [] }, assignees: { nodes: [] } }],
          },
        },
      },
    });
  }
  if (query.includes('pullRequests(first')) {
    return JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 42, title: v.title, author: { login: v.commentAuthor }, createdAt: '2026-12-18T10:00:00Z', url: `https://github.com/${v.repo}/pull/42`, body: '', labels: { nodes: [] }, isDraft: false, additions: 1, deletions: 0 }],
          },
        },
      },
    });
  }
  if (query.includes('comments { totalCount }')) {
    return JSON.stringify({ data: { repository: { n42: { comments: { totalCount: v.commentCount } } } } });
  }
  if (query.includes('p0: pullRequest(number: 42)')) {
    return JSON.stringify({ data: { repository: { p0: { commits: { nodes: [{ commit: { statusCheckRollup: { state: v.checksState } } }] } } } } });
  }
  return JSON.stringify({
    data: { repository: { nameWithOwner: v.repo, r0: { __typename: 'Issue', state: v.refState, stateReason: v.refState === 'CLOSED' ? 'COMPLETED' : null } } },
  });
}

function variantPrViewReply(joined: string, v: Variant): string {
  if (joined.includes('headRefOid') && !joined.includes('mergeable')) return JSON.stringify({ headRefOid: v.headSha });
  if (joined.includes('mergeable')) {
    return JSON.stringify({
      id: `PR_${v.commentAuthor}`, number: 42, title: v.title, url: `https://github.com/${v.repo}/pull/42`,
      state: 'OPEN', isDraft: false, headRefName: 'feat/test', baseRefName: 'main', headRefOid: v.headSha,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }],
    });
  }
  if (joined.includes('body,additions,deletions')) return JSON.stringify({ body: v.title, additions: 1, deletions: 0 });
  return JSON.stringify({
    number: 42, title: v.title, author: { login: v.commentAuthor }, createdAt: '2026-12-18T10:00:00Z',
    labels: [], body: v.title, url: `https://github.com/${v.repo}/pull/42`,
    state: 'OPEN', isDraft: false, additions: 1, deletions: 0,
  });
}

function variantRestReply(args: string[], joined: string, v: Variant): string {
  if (joined.includes('/issues/42/timeline')) {
    return JSON.stringify([
      { event: 'commented', id: 1, user: { login: v.commentAuthor }, created_at: '2026-12-18T10:00:00Z', body: 'hi', html_url: `https://github.com/${v.repo}/pull/42#issuecomment-1` },
    ]);
  }
  if (joined.includes('/pulls/42/reviews')) return '[]';
  if (joined.includes('/issues/42') && args.includes('--jq')) return String(v.commentCount);
  if (joined.includes('/pulls/42/files')) {
    return JSON.stringify([{ filename: v.diffFile, status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n-a\n+b' }]);
  }
  if (args[1] === `repos/${v.repo}`) return JSON.stringify({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
  if (joined.includes('/rules/branches/')) return '[[]]';
  if (joined.includes('/branches/main')) return JSON.stringify({ protected: false });
  throw new Error(`Unexpected REST gh args: ${joined}`);
}

function resolveVariantStdout(args: string[], v: Variant): string {
  const joined = args.join(' ');
  if (args[0] === 'auth') return 'tok\n';
  if (args[0] === 'repo') return args.includes('--jq') ? `${v.repo}\n` : JSON.stringify({ nameWithOwner: v.repo });
  if (args[0] === 'api' && args[1] === 'graphql') return variantGraphqlReply(args.find((a) => a.startsWith('query=')) ?? '', v);
  if (args[0] === 'pr') return variantPrViewReply(joined, v);
  if (args[0] === 'api') return variantRestReply(args, joined, v);
  throw new Error(`Unexpected gh args: ${joined}`);
}

function installVariantResponder(getVariant: () => Variant): void {
  execFileMock.mockImplementation((_bin: unknown, args: string[], _opts: unknown, cb: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
    try {
      cb(null, { stdout: resolveVariantStdout(args, getVariant()), stderr: '' });
    } catch (err) {
      cb(err as Error, { stdout: '', stderr: '' });
    }
  });
}

async function readAllSurfaces(repoRoot: string, ownerRepo: { owner: string; repo: string }) {
  const list = await fetchGithub(repoRoot);
  const item = await fetchGithubItem(repoRoot, 'pr', 42);
  const comments = await fetchGithubComments(repoRoot, 'pr', 42);
  const commentCounts = await fetchGithubCommentCounts(repoRoot, 'pr', [42]);
  const checks = await fetchGithubChecks(repoRoot, [42]);
  const refStatus = await fetchGithubRefStatus(repoRoot, { issues: [42] });
  const prDiff = await fetchGithubPrDiff(repoRoot, 42);
  const mergeState = await fetchPrMergeState(repoRoot, ownerRepo, 42);
  return { list, item, comments, commentCounts, checks, refStatus, prDiff, mergeState };
}

function expectSurfacesMatch(result: Awaited<ReturnType<typeof readAllSurfaces>>, v: Variant): void {
  expect(result.list).toMatchObject({ available: true, repo: v.repo, prs: [{ title: v.title }] });
  expect(result.item).toMatchObject({ available: true, item: { title: v.title } });
  expect(result.comments).toMatchObject({ available: true, comments: [{ author: v.commentAuthor }] });
  expect(result.commentCounts).toEqual({ available: true, counts: { 42: v.commentCount } });
  expect(result.checks).toEqual({ available: true, checks: { 42: v.checksState === 'SUCCESS' ? 'passing' : 'failing' } });
  expect(result.refStatus).toMatchObject({ available: true, issues: { 42: v.refState === 'OPEN' ? 'open' : 'completed' } });
  expect(result.prDiff).toMatchObject({ available: true, headSha: v.headSha, files: [{ path: v.diffFile }] });
  expect(result.mergeState).toMatchObject({ available: true, mergeState: { title: v.title, headSha: v.headSha } });
}

describe('GitHub cache context keying and local authFingerprint (hearsay-tools/squawk#5555)', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-18T12:00:00Z'), toFake: ['Date'] });
    vi.stubEnv('HSQ_DRY_RUN', '');
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_HOST', '');
    vi.stubEnv('GH_ENTERPRISE_TOKEN', '');
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', '');
    vi.stubEnv('GH_CONFIG_DIR', '');
    tempDir = mkdtempSync(join(tmpdir(), 'hsq-gh-context-'));
    __clearRepoHandleCacheForTests(); __clearGithubListCacheForTests();
    __clearGithubItemCacheForTests(); __clearCommentsCacheForTests();
    __clearChecksCacheForTests(); __clearRefStatusCacheForTests();
    __clearPrDiffCacheForTests(); __clearMergeStateCacheForTests();
    execFileMock.mockReset(); readFileSyncSpy.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('derives env token authFingerprint with GH_TOKEN precedence and never exposes the raw secret', () => {
    const tokenA = 'ghp_secret_token_alpha_12345';
    const tokenB = 'ghp_secret_token_beta_67890';
    const fromGh = resolveGithubAuthFingerprint({ GH_TOKEN: tokenA, GITHUB_TOKEN: tokenB });
    const fromGhOnly = resolveGithubAuthFingerprint({ GH_TOKEN: tokenA });
    const fromGithub = resolveGithubAuthFingerprint({ GITHUB_TOKEN: tokenB });

    expect(fromGh.persistOnDisk).toBe(true);
    expect(fromGh.fingerprint).toMatch(/^env:[0-9a-f]{16}$/);
    expect(fromGh.fingerprint).toBe(fromGhOnly.fingerprint);
    expect(fromGh.fingerprint).not.toBe(fromGithub.fingerprint);
    expect(fromGh.fingerprint).not.toContain(tokenA);
    expect(fromGithub.fingerprint).not.toContain(tokenB);
  });

  it('derives hosts.yml authFingerprint for single-account, multi-account switch, keyring-only, and unknown fail-closed states', () => {
    const configDir = join(tempDir, 'gh-config');
    mkdirSync(configDir, { recursive: true });

    expect(resolveGithubAuthFingerprint({ GH_CONFIG_DIR: configDir })).toEqual({ fingerprint: 'unknown', persistOnDisk: false });

    const hostsPath = join(configDir, 'hosts.yml');
    writeFileSync(hostsPath, 'github.com:\n    git_protocol: https\n    users:\n        alice:\n            oauth_token: gho_alice_secret\n        bob:\n            oauth_token: gho_bob_secret\n    user: alice\n');
    const alice = resolveGithubAuthFingerprint({ GH_CONFIG_DIR: configDir });
    expect(alice.persistOnDisk).toBe(true);
    expect(alice.fingerprint).toMatch(/^hosts:alice:[0-9a-f]{16}$/);
    expect(alice.fingerprint).not.toContain('gho_alice_secret');

    writeFileSync(hostsPath, 'github.com:\n    git_protocol: https\n    users:\n        alice:\n            oauth_token: gho_alice_secret\n        bob:\n            oauth_token: gho_bob_secret\n    user: bob\n');
    const bob = resolveGithubAuthFingerprint({ GH_CONFIG_DIR: configDir });
    expect(bob.persistOnDisk).toBe(true);
    expect(bob.fingerprint).toMatch(/^hosts:bob:[0-9a-f]{16}$/);
    expect(bob.fingerprint).not.toBe(alice.fingerprint);

    writeFileSync(hostsPath, 'github.com:\n    user: carol\n    git_protocol: ssh\n');
    expect(resolveGithubAuthFingerprint({ GH_CONFIG_DIR: configDir })).toEqual({ fingerprint: 'hosts:carol', persistOnDisk: true });

    writeFileSync(hostsPath, 'github.com:\n    git_protocol: ssh\n');
    expect(resolveGithubAuthFingerprint({ GH_CONFIG_DIR: configDir })).toEqual({ fingerprint: 'unknown', persistOnDisk: false });
  });

  it('reads origin remote locally (including linked worktrees) and reflects git remote set-url immediately', () => {
    const repoDir = join(tempDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-q', '-m', 'init'], { cwd: repoDir });

    const wtDir = join(tempDir, 'worktree');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wtDir], { cwd: repoDir });

    expect(readLocalGitRemote(repoDir)).toEqual({ host: 'github.com', owner: 'acme', repo: 'alpha' });
    expect(readLocalGitRemote(wtDir)).toEqual({ host: 'github.com', owner: 'acme', repo: 'alpha' });

    const before = githubCacheContextKey(repoDir, undefined, { GH_TOKEN: 'tok-1' });
    expect(before.persistOnDisk).toBe(true);

    execFileSync('git', ['remote', 'set-url', 'origin', 'git@github.com:acme/beta.git'], { cwd: repoDir });
    expect(readLocalGitRemote(repoDir)).toEqual({ host: 'github.com', owner: 'acme', repo: 'beta' });
    expect(readLocalGitRemote(wtDir)).toEqual({ host: 'github.com', owner: 'acme', repo: 'beta' });

    const after = githubCacheContextKey(repoDir, undefined, { GH_TOKEN: 'tok-1' });
    expect(after.key).not.toBe(before.key);

    const synthetic = githubCacheContext('/nonexistent/repo', { remote: { host: 'github.com', owner: 'fallback', repo: 'demo' }, env: { GH_TOKEN: 'tok-1' } });
    expect(synthetic.remote).toEqual({ host: 'github.com', owner: 'fallback', repo: 'demo' });
    expect(synthetic.persistOnDisk).toBe(true);
  });

  it('leaks zero cached entries across all 8 driver caches when switching GH_TOKEN without restarting', async () => {
    const repoDir = join(tempDir, 'token-switch');
    mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');

    let current = VARIANT_A;
    installVariantResponder(() => current);

    vi.stubEnv('GH_TOKEN', 'token-alpha');
    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'alpha' }), VARIANT_A);

    current = VARIANT_B;
    vi.stubEnv('GH_TOKEN', 'token-beta');
    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'beta' }), VARIANT_B);
  });

  it('leaks zero cached entries across all 8 driver caches when switching hosts.yml active user without restarting', async () => {
    const repoDir = join(tempDir, 'hosts-switch');
    const configDir = join(tempDir, 'gh-dir');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');
    vi.stubEnv('GH_CONFIG_DIR', configDir);

    let current = VARIANT_A;
    installVariantResponder(() => current);

    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: alice\n    oauth_token: gho_alice\n');
    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'alpha' }), VARIANT_A);

    current = VARIANT_B;
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: bob\n    oauth_token: gho_bob\n');
    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'beta' }), VARIANT_B);
  });

  it('leaks zero cached entries across all 8 driver caches when changing origin remote via git remote set-url without restarting', async () => {
    const repoDir = join(tempDir, 'remote-switch');
    mkdirSync(repoDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');
    vi.stubEnv('GH_TOKEN', 'same-token');

    let current = VARIANT_A;
    installVariantResponder(() => current);

    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'alpha' }), VARIANT_A);

    current = VARIANT_B;
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/beta.git'], { cwd: repoDir });
    expectSurfacesMatch(await readAllSurfaces(repoDir, { owner: 'acme', repo: 'beta' }), VARIANT_B);
  });

  it('aligns gh api host and credential fingerprinting to the effective repo host when enterprise GH_HOST conflicts', async () => {
    const repoDir = join(tempDir, 'ghe-override');
    const configDir = join(tempDir, 'ghe-config');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');
    const baseEnv = { GH_HOST: 'ghe.corp.test', GH_ENTERPRISE_TOKEN: 'ghe_ent_a', GH_CONFIG_DIR: configDir };

    const tokA = githubCacheContext(repoDir, { env: { ...baseEnv, GH_TOKEN: 'ghp_one' } });
    const tokB = githubCacheContext(repoDir, { env: { ...baseEnv, GH_TOKEN: 'ghp_two' } });
    const unsetHost = githubCacheContext(repoDir, { env: { GH_TOKEN: 'ghp_one', GH_CONFIG_DIR: configDir } });
    const entRotated = githubCacheContext(repoDir, { env: { ...baseEnv, GH_ENTERPRISE_TOKEN: 'ghe_ent_b', GH_TOKEN: 'ghp_one' } });
    expect(tokA.env.GH_HOST).toBe('github.com'); expect(unsetHost.env.GH_HOST).toBe('github.com');
    expect(unsetHost.key).toBe(tokA.key); expect(tokA.key).toBe(entRotated.key);
    expect(tokA.key).not.toBe(tokB.key);

    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: alice\n    oauth_token: gho_a\n');
    const userA = githubCacheContextKey(repoDir, undefined, baseEnv);
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: bob\n    oauth_token: gho_b\n');
    expect(githubCacheContextKey(repoDir, undefined, baseEnv).key).not.toBe(userA.key);
    expect(resolveGithubAuthFingerprint(baseEnv, 'ghe.corp.test').fingerprint).toMatch(/^env:[0-9a-f]{16}$/);

    vi.stubEnv('GH_HOST', 'ghe.corp.test'); vi.stubEnv('GH_ENTERPRISE_TOKEN', 'ghe_ent_a'); vi.stubEnv('GH_TOKEN', 'ghp_one');
    installVariantResponder(() => VARIANT_A);
    await fetchGithub(repoDir);
    const apiOpts = execFileMock.mock.calls.filter((c) => c[1][0] === 'api').map((c) => (c[2] as { env?: NodeJS.ProcessEnv }).env?.GH_HOST);
    expect(apiOpts.length).toBeGreaterThan(0); expect(apiOpts.every((h) => h === 'github.com')).toBe(true);
  });

  it('resolves git config and hosts.yml once per readCachedRefStatuses batch', () => {
    const repoDir = join(tempDir, 'batch-read');
    const configDir = join(tempDir, 'batch-gh');
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    initRepo(repoDir, 'https://github.com/acme/alpha.git');
    writeFileSync(join(configDir, 'hosts.yml'), 'github.com:\n    user: alice\n    oauth_token: gho_a\n');
    vi.stubEnv('GH_CONFIG_DIR', configDir);
    __seedRefStatusCacheForTests(repoDir, [
      // oxlint-disable-next-line cez/test-enum-literal -- GitHub reference kind, not a Squawk wait kind
      [1, { kind: 'pr', status: 'draft' }],
      // oxlint-disable-next-line cez/test-enum-literal -- GitHub reference kind, not a Squawk wait kind
      [2, { kind: 'pr', status: 'merged' }],
      [3, { kind: 'issue', status: 'not-planned' }],
    ]);
    readFileSyncSpy.mockClear();
    expect(readCachedRefStatuses(repoDir, [1, 2, 3, 4, 5])).toEqual({
      issues: { 3: 'not-planned' },
      prs: { 1: 'draft', 2: 'merged' },
    });
    const reads = readFileSyncSpy.mock.calls.map((c) => String(c[0]));
    expect(reads.filter((p) => p.endsWith('hosts.yml'))).toHaveLength(1);
    expect(reads.filter((p) => p.endsWith('/config'))).toHaveLength(1);
    readFileSyncSpy.mockClear();
    expect(readCachedRefStatuses(repoDir, [])).toEqual({ issues: {}, prs: {} });
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });
});
