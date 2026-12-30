import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

/** These roots are not checkouts, so the project remote names their repository. */
vi.mock('./project-remote.ts', async (original) => ({
  ...await original<typeof import('./project-remote.ts')>(),
  projectRemote: () => ({ host: 'github.com', owner: 'acme', repo: 'demo' }),
}));
import { ForgeRateLimitedError } from '../../core/forge-registry.ts';
import { GITHUB_REQUEST_LIMIT, GithubRateLimitedError, githubRequestGate } from '../../core/github-request-gate.ts';
import {
  __clearChecksCacheForTests,
  __clearCommentsCacheForTests,
  __clearGithubItemCacheForTests,
  __clearGithubListCacheForTests,
  __clearMergeStateCacheForTests,
  __clearPrDiffCacheForTests,
  __clearRefStatusCacheForTests,
  __clearRepoHandleCacheForTests,
  createGithubProjectClient,
  evictGithubProjectCaches,
  fetchGithub,
  fetchGithubChecks,
  fetchGithubCommentCounts,
  fetchGithubComments,
  fetchGithubItem,
  fetchGithubPrDiff,
  fetchGithubRefStatus,
  fetchPrMergeState,
  getGithubTelemetrySnapshot,
  resetGithubTelemetryForTests,
  searchGithubItems,
  viewGithubItem,
} from './github.ts';
import { githubForge } from './github-forge.ts';
import { hostProject } from './github-project.testkit.ts';

type PendingCall = {
  args: string[];
  reply: (err: Error | null, res: { stdout: string; stderr: string }) => void;
};

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);

let clock = Date.parse('2026-12-18T12:00:00Z');
let pendingCalls: PendingCall[];
const waiters = new Set<() => void>();

function waitForCount(select: () => PendingCall[], count: number): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (select().length < count) return;
      waiters.delete(check);
      resolve();
    };
    waiters.add(check);
    check();
  });
}

function answerCall(call: PendingCall, stdout: string, err: Error | null = null, stderr = ''): void {
  call.reply(err, { stdout, stderr });
}

function replyGraphql(query: string, version: number): string {
  if (query.includes('viewer { login }')) return JSON.stringify({ data: { viewer: { login: 'octocat' } } });
  if (query.includes('issues(first')) {
    return JSON.stringify({
      data: { repository: { nameWithOwner: 'acme/demo', issues: { totalCount: version, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
    });
  }
  if (query.includes('pullRequests(first')) {
    return JSON.stringify({
      data: { repository: { nameWithOwner: 'acme/demo', pullRequests: { totalCount: version, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
    });
  }
  if (query.includes('comments { totalCount }')) {
    const repo: Record<string, { comments: { totalCount: number } }> = {};
    for (const m of query.matchAll(/(n\d+): issueOrPullRequest/g)) repo[m[1]!] = { comments: { totalCount: version * 10 } };
    return JSON.stringify({ data: { repository: repo } });
  }
  if (query.includes('pullRequest(number:')) {
    const repo: Record<string, unknown> = {};
    for (const m of query.matchAll(/(p\d+): pullRequest/g)) {
      repo[m[1]!] = { commits: { nodes: [{ commit: { statusCheckRollup: { state: version === 1 ? 'SUCCESS' : 'FAILURE' } } }] } };
    }
    return JSON.stringify({ data: { repository: repo } });
  }
  const repo: Record<string, unknown> = { nameWithOwner: 'acme/demo' };
  for (const m of query.matchAll(/(r\d+): issueOrPullRequest/g)) {
    repo[m[1]!] = { __typename: 'Issue', state: version === 1 ? 'OPEN' : 'CLOSED', stateReason: version === 1 ? null : 'COMPLETED' };
  }
  return JSON.stringify({ data: { repository: repo } });
}

function replyPrView(joined: string, version: number): string {
  const headRefOid = version === 1 ? SHA_1 : SHA_2;
  if (joined.includes('headRefOid') && !joined.includes('mergeable')) return JSON.stringify({ headRefOid });
  if (joined.includes('mergeable')) {
    return JSON.stringify({
      id: `PR_${version}`, number: 42, title: `PR v${version}`, url: 'https://github.com/acme/demo/pull/42',
      state: 'OPEN', isDraft: false, headRefName: 'feat/x', baseRefName: 'main', headRefOid,
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }],
    });
  }
  if (joined.includes('body,additions,deletions')) return JSON.stringify({ body: `body v${version}`, additions: version, deletions: 0 });
  return JSON.stringify({
    number: 42, title: `Item v${version}`, author: { login: 'octocat' }, createdAt: '2026-12-18T10:00:00Z',
    labels: [], body: `body v${version}`, url: 'https://github.com/acme/demo/pull/42',
    state: 'OPEN', isDraft: false, additions: version, deletions: 0,
  });
}

function replyRestApi(args: string[], joined: string, version: number): string {
  if (joined.includes('/issues/42/timeline')) {
    return JSON.stringify([
      { event: 'commented', id: version, user: { login: `user${version}` }, created_at: '2026-12-18T10:00:00Z', body: `c${version}`, html_url: `https://github.com/acme/demo/pull/42#issuecomment-${version}` },
    ]);
  }
  if (joined.includes('/pulls/42/reviews')) return '[]';
  if (joined.includes('/issues/42') && args.includes('--jq')) return String(version);
  if (joined.includes('/pulls/42/files')) {
    return JSON.stringify([{ filename: `file-v${version}.ts`, status: 'modified', additions: version, deletions: 0, patch: '@@ -1 +1 @@\n-a\n+b' }]);
  }
  if (args[1] === 'repos/acme/demo') return JSON.stringify({ allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true });
  if (joined.includes('/rules/branches/')) return '[[]]';
  if (joined.includes('/branches/main')) return JSON.stringify({ protected: false });
  throw new Error(`Unhandled REST gh call: ${joined}`);
}

function defaultReplyFor(args: string[], version = 1): string {
  const joined = args.join(' ');
  if (args[0] === 'auth') return 'tok\n';
  if (args[0] === 'repo') return args.includes('--jq') ? 'acme/demo\n' : JSON.stringify({ nameWithOwner: 'acme/demo' });
  if (args[0] === 'api' && args[1] === 'graphql') return replyGraphql(args.find((a) => a.startsWith('query=')) ?? '', version);
  if (args[0] === 'pr') return replyPrView(joined, version);
  if (args[0] === 'api') return replyRestApi(args, joined, version);
  if (args[0] === 'search') return '[]';
  throw new Error(`Unhandled gh call: ${joined}`);
}

function installQueuedMock(): void {
  execFileMock.mockReset().mockImplementation((_bin: unknown, args: string[], _opts: unknown, reply: PendingCall['reply']) => {
    pendingCalls.push({ args, reply });
    for (const check of waiters) check();
  });
}

function installAutoMock(getVersion: () => number): string[][] {
  const seen: string[][] = [];
  execFileMock.mockReset().mockImplementation((_bin: unknown, args: string[], _opts: unknown, reply: PendingCall['reply']) => {
    seen.push(args);
    reply(null, { stdout: defaultReplyFor(args, getVersion()), stderr: '' });
  });
  return seen;
}

beforeEach(() => {
  clock += 30 * 60_000;
  vi.useFakeTimers({ now: clock, toFake: ['Date'] });
  vi.stubEnv('HSQ_DRY_RUN', '');
  vi.stubEnv('GH_TOKEN', 'test-token-1');
  githubRequestGate.record(false);
  __clearRepoHandleCacheForTests();
  __clearGithubListCacheForTests();
  __clearGithubItemCacheForTests();
  __clearCommentsCacheForTests();
  __clearChecksCacheForTests();
  __clearRefStatusCacheForTests();
  __clearPrDiffCacheForTests();
  __clearMergeStateCacheForTests();
  resetGithubTelemetryForTests();
  pendingCalls = [];
  waiters.clear();
});

afterEach(() => {
  clock += 30 * 60_000;
  vi.setSystemTime(clock);
  githubRequestGate.record(false);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('singleflight coalescing across all 7 GitHub driver read paths', () => {
  it('coalesces concurrent misses on list into one gh sequence', async () => {
    installQueuedMock();
    const p1 = fetchGithub(hostProject('/sf/list'));
    const p2 = fetchGithub(hostProject('/sf/list'));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'repo'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'repo')).toHaveLength(1);
    answerCall(pendingCalls[0]!, 'acme/demo\n');
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 3);
    const apiCalls = pendingCalls.filter((c) => c.args[0] === 'api');
    expect(apiCalls).toHaveLength(3);
    for (const call of apiCalls) answerCall(call, defaultReplyFor(call.args, 1));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ available: true, issuesTotal: 1, prsTotal: 1 });
    expect(r2).toEqual(r1);
  });

  it('coalesces concurrent misses on item into one gh sequence', async () => {
    installQueuedMock();
    const p1 = fetchGithubItem(hostProject('/sf/item'), 'pr', 42);
    const p2 = fetchGithubItem(hostProject('/sf/item'), 'pr', 42);
    // Warm detect + pr view + comments count sequentially as they arrive
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'auth'), 1);
    answerCall(pendingCalls.at(-1)!, 'tok\n');
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'repo'), 1);
    answerCall(pendingCalls.at(-1)!, JSON.stringify({ nameWithOwner: 'acme/demo' }));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'pr')).toHaveLength(1);
    answerCall(pendingCalls.at(-1)!, defaultReplyFor(pendingCalls.at(-1)!.args, 1));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 1);
    answerCall(pendingCalls.at(-1)!, '1');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ available: true, item: { title: 'Item v1' } });
    expect(r2).toEqual(r1);
    expect(pendingCalls.filter((c) => c.args[0] === 'pr')).toHaveLength(1);
  });

  it('coalesces concurrent misses on comments into one gh sequence', async () => {
    installQueuedMock();
    const p1 = fetchGithubComments(hostProject('/sf/comments'), 'pr', 42);
    const p2 = fetchGithubComments(hostProject('/sf/comments'), 'pr', 42);
    await waitForCount(() => pendingCalls.filter((c) => c.args.join(' ').includes('/timeline')), 1);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 1);
    expect(pendingCalls.filter((c) => c.args.join(' ').includes('/timeline'))).toHaveLength(1);
    for (const call of [...pendingCalls]) answerCall(call, defaultReplyFor(call.args, 1));
    await waitForCount(() => pendingCalls.filter((c) => c.args.join(' ').includes('/reviews')), 1);
    expect(pendingCalls.filter((c) => c.args.join(' ').includes('/reviews'))).toHaveLength(1);
    answerCall(pendingCalls.find((c) => c.args.join(' ').includes('/reviews'))!, '[]');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ available: true, comments: [{ author: 'user1' }] });
    expect(r2).toEqual(r1);
  });

  it('coalesces concurrent identical and overlapping misses on commentCounts', async () => {
    installQueuedMock();
    const p1 = fetchGithubCommentCounts(hostProject('/sf/counts'), 'pr', [42, 43]);
    const p2 = fetchGithubCommentCounts(hostProject('/sf/counts'), 'pr', [42, 43]);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'repo'), 1);
    answerCall(pendingCalls[0]!, 'acme/demo\n');
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'api')).toHaveLength(1);
    const q = pendingCalls.find((c) => c.args[0] === 'api')!;
    answerCall(q, defaultReplyFor(q.args, 1));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ available: true, counts: { 42: 10, 43: 10 } });
    expect(r2).toEqual(r1);
  });

  it('coalesces concurrent misses on checks into one gh sequence', async () => {
    installQueuedMock();
    const p1 = fetchGithubChecks(hostProject('/sf/checks'), [42, 43]);
    const p2 = fetchGithubChecks(hostProject('/sf/checks'), [42, 43]);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'repo'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'repo')).toHaveLength(1);
    answerCall(pendingCalls[0]!, 'acme/demo\n');
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'api')).toHaveLength(1);
    const q = pendingCalls.find((c) => c.args[0] === 'api')!;
    answerCall(q, defaultReplyFor(q.args, 1));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ available: true, checks: { 42: 'passing', 43: 'passing' } });
    expect(r2).toEqual(r1);
  });

  it('coalesces concurrent misses on prDiff into one gh sequence and detaches on refresh', async () => {
    installQueuedMock();
    const p1 = fetchGithubPrDiff(hostProject('/sf/diff'), 42);
    const p2 = fetchGithubPrDiff(hostProject('/sf/diff'), 42);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'pr')).toHaveLength(1);
    // Start a refresh while the normal miss is still in flight: it starts a separate flight and detaches normal.
    const pRefresh = fetchGithubPrDiff(hostProject('/sf/diff'), 42, true);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 2);
    // A subsequent normal call while refresh is active joins the refresh flight rather than the detached flight.
    const pJoinedRefresh = fetchGithubPrDiff(hostProject('/sf/diff'), 42);
    const [normalHead, refreshHead] = pendingCalls.filter((c) => c.args[0] === 'pr');
    // Finish refresh first with SHA_2 / v2
    answerCall(refreshHead!, defaultReplyFor(refreshHead!.args, 2));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 1);
    answerCall(pendingCalls.find((c) => c.args[0] === 'api')!, defaultReplyFor(pendingCalls.find((c) => c.args[0] === 'api')!.args, 2));
    const [rRefresh, rJoined] = await Promise.all([pRefresh, pJoinedRefresh]);
    expect(rRefresh).toMatchObject({ available: true, headSha: SHA_2, files: [{ path: 'file-v2.ts' }] });
    expect(rJoined).toEqual(rRefresh);
    // Finish older detached normal flight with SHA_1 / v1.
    answerCall(normalHead!, defaultReplyFor(normalHead!.args, 1));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 2);
    const normalFiles = pendingCalls.filter((c) => c.args[0] === 'api')[1]!;
    answerCall(normalFiles, defaultReplyFor(normalFiles.args, 1));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ available: true, headSha: SHA_1, files: [{ path: 'file-v1.ts' }] });
    expect(r2).toEqual(r1);
  });

  it('coalesces concurrent misses on mergeState into one gh sequence and detaches on mid-flight eviction', async () => {
    installQueuedMock();
    const ref = { owner: 'acme', repo: 'demo' };
    const p1 = fetchPrMergeState(hostProject('/sf/merge'), ref, 42);
    const p2 = fetchPrMergeState(hostProject('/sf/merge'), ref, 42);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 1);
    expect(pendingCalls.filter((c) => c.args[0] === 'pr')).toHaveLength(1);
    // Evict mid-flight so a subsequent concurrent read starts a new flight instead of joining the evicted one.
    evictGithubProjectCaches(hostProject('/sf/merge'));
    const p3 = fetchPrMergeState(hostProject('/sf/merge'), ref, 42);
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'pr'), 2);
    const [oldPr, newPr] = pendingCalls.filter((c) => c.args[0] === 'pr');
    answerCall(newPr!, defaultReplyFor(newPr!.args, 2));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), 3);
    for (const c of pendingCalls.filter((call) => call.args[0] === 'api')) answerCall(c, defaultReplyFor(c.args, 2));
    expect(await p3).toMatchObject({ available: true, mergeState: { title: 'PR v2' } });
    const apiBeforeOld = pendingCalls.filter((c) => c.args[0] === 'api').length;
    answerCall(oldPr!, defaultReplyFor(oldPr!.args, 1));
    await waitForCount(() => pendingCalls.filter((c) => c.args[0] === 'api'), apiBeforeOld + 3);
    for (const c of pendingCalls.filter((call) => call.args[0] === 'api').slice(apiBeforeOld)) answerCall(c, defaultReplyFor(c.args, 1));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toMatchObject({ available: true, mergeState: { title: 'PR v1' } });
    expect(r2).toEqual(r1);
  });
});

describe('refresh isolation, wasted-spawn elimination, gate priority, pause fail-fast, and telemetry', () => {
  it('fetches live responses with refresh: true on all 8 methods (including driver and forge client)', async () => {
    let version = 1;
    installAutoMock(() => version);
    const root = '/refresh/all';
    const client = githubForge.open({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'demo' } });

    expect(await client.list!()).toMatchObject({ available: true, issuesTotal: 1 });
    expect(await client.item!('pr', 42)).toMatchObject({ available: true, item: { title: 'Item v1' } });
    expect(await client.pullRequestComments(42)).toMatchObject({ available: true, comments: [{ author: 'user1' }] });
    expect(await client.commentCounts!('pr', [42])).toEqual({ available: true, counts: { 42: 10 } });
    expect(await client.checks!([42])).toEqual({ available: true, checks: { 42: 'passing' } });
    expect(await client.refStatus!({ issues: [42] })).toMatchObject({ available: true, issues: { 42: 'open' } });
    expect(await client.prDiff!(42)).toMatchObject({ available: true, headSha: SHA_1, files: [{ path: 'file-v1.ts' }] });
    expect(await client.prMergeState!(42)).toMatchObject({ available: true, mergeState: { title: 'PR v1' } });

    version = 2;
    expect(await client.list!({ refresh: true })).toMatchObject({ available: true, issuesTotal: 2 });
    expect(await client.item!('pr', 42, { refresh: true })).toMatchObject({ available: true, item: { title: 'Item v2' } });
    expect(await client.pullRequestComments(42, { refresh: true })).toMatchObject({ available: true, comments: [{ author: 'user2' }] });
    expect(await client.commentCounts!('pr', [42], { refresh: true })).toEqual({ available: true, counts: { 42: 20 } });
    expect(await client.checks!([42], { refresh: true })).toEqual({ available: true, checks: { 42: 'failing' } });
    expect(await client.refStatus!({ issues: [42] }, { refresh: true })).toMatchObject({ available: true, issues: { 42: 'completed' } });
    expect(await client.prDiff!(42, { refresh: true })).toMatchObject({ available: true, headSha: SHA_2, files: [{ path: 'file-v2.ts' }] });
    expect(await client.prMergeState!(42, { refresh: true })).toMatchObject({ available: true, mergeState: { title: 'PR v2' } });
  });

  it('reuses resolveRepoHandleStrict in fetchGithubChecks and fetches prDiff directly without repo discovery', async () => {
    let version = 1;
    const seen = installAutoMock(() => version);
    const root = '/spawns/clean';

    // Warm repo handle via fetchGithubChecks([42]): counts both discovery and GraphQL spawns.
    expect(await fetchGithubChecks(hostProject(root), [42])).toEqual({ available: true, checks: { 42: 'passing' } });
    expect(seen.filter((a) => a[0] === 'repo')).toHaveLength(1);
    expect(getGithubTelemetrySnapshot().bySurface.checks).toEqual({ spawns: 2, cacheHits: 0 });
    // Next PR [43] reuses memoized handle (no second `gh repo view`, only 1 GraphQL spawn).
    expect(await fetchGithubChecks(hostProject(root), [43])).toEqual({ available: true, checks: { 43: 'passing' } });
    expect(seen.filter((a) => a[0] === 'repo')).toHaveLength(1);
    expect(getGithubTelemetrySnapshot().bySurface.checks).toEqual({ spawns: 3, cacheHits: 0 });

    // prDiff spawns pr view + files API directly (no repo discovery).
    const beforeColdDiff = seen.length;
    expect(await fetchGithubPrDiff(hostProject(root), 42)).toMatchObject({ available: true, headSha: SHA_1, files: [{ path: 'file-v1.ts' }] });
    expect(seen.slice(beforeColdDiff).map((a) => a[0])).toEqual(['pr', 'api']);

    version = 2;
    const beforeRefreshDiff = seen.length;
    expect(await fetchGithubPrDiff(hostProject(root), 42, true)).toMatchObject({ available: true, headSha: SHA_2, files: [{ path: 'file-v2.ts' }] });
    expect(seen.slice(beforeRefreshDiff).map((a) => a[0])).toEqual(['pr', 'api']);
  });

  it('routes interactive reads (including cold discovery) through githubRequestGate with interactive priority ahead of queued background callers', async () => {
    installQueuedMock();
    const releaseHolders: Array<() => void> = [];
    for (let i = 0; i < GITHUB_REQUEST_LIMIT; i++) {
      releaseHolders.push(await githubRequestGate.admit({ priority: 'background' }));
    }

    const order: string[] = [];
    const bgWaiter = githubRequestGate.run(async () => { order.push('background'); }, { priority: 'background' });
    const interactive = fetchGithubChecks(hostProject('/gate/priority'), [2]);

    // Let both callers enter their respective RequestPermits queues; cold discovery must wait for a permit.
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(pendingCalls).toHaveLength(0);
    expect(order).toEqual([]);

    // Release one permit: interactive discovery must acquire and spawn gh ahead of the queued background waiter.
    releaseHolders.shift()!();
    await waitForCount(() => pendingCalls, 1);
    expect(pendingCalls[0]!.args[0]).toBe('repo');
    expect(order).toEqual([]);
    order.push('interactive');
    answerCall(pendingCalls[0]!, 'acme/demo\n');
    await waitForCount(() => pendingCalls, 2);
    answerCall(pendingCalls[1]!, defaultReplyFor(pendingCalls[1]!.args, 1));
    expect(await interactive).toEqual({ available: true, checks: { 2: 'passing' } });

    for (const release of releaseHolders) release();
    await bgWaiter;
    expect(order).toEqual(['interactive', 'background']);
  });

  it('fails fast with ForgeRateLimitedError and zero gh spawns when the gate is paused, and tracks spawn/detect-hit telemetry', async () => {
    const seen = installAutoMock(() => 1);
    const root = '/gate/telemetry';

    // Live prDiff spawns update spawn telemetry; detect cache hits update detect cacheHits telemetry.
    await fetchGithubPrDiff(hostProject(root), 42);
    const afterMiss = getGithubTelemetrySnapshot();
    expect(afterMiss.bySurface.prDiff).toEqual({ spawns: 2, cacheHits: 0 });
    expect(afterMiss.totalSpawns).toBe(2);
    expect(afterMiss.totalCacheHits).toBe(0);

    const driver = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'demo' } });
    expect(await driver.detect()).toEqual({ available: true });
    expect(await driver.detect()).toEqual({ available: true });
    const afterDetectHit = getGithubTelemetrySnapshot();
    expect(afterDetectHit.bySurface.detect).toEqual({ spawns: 1, cacheHits: 1 });
    expect(afterDetectHit.totalCacheHits).toBe(1);

    // Pause the gate: every interactive read must fail fast with ForgeRateLimitedError and spawn 0 gh commands.
    resetGithubTelemetryForTests();
    const callsBeforePause = seen.length;
    githubRequestGate.record(true);
    expect(githubRequestGate.pausedUntil()).toBeTypeOf('number');

    await expect(fetchGithub(hostProject('/gate/paused'))).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubItem(hostProject('/gate/paused'), 'pr', 42)).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubComments(hostProject('/gate/paused'), 'pr', 42)).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubCommentCounts(hostProject('/gate/paused'), 'pr', [42])).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubChecks(hostProject('/gate/paused'), [42])).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubRefStatus(hostProject('/gate/paused'), { issues: [42] })).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(fetchGithubPrDiff(hostProject('/gate/paused'), 42)).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(driver.prMergeState!(42)).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(searchGithubItems(hostProject('/gate/paused'), 'pr', 'bug')).rejects.toBeInstanceOf(ForgeRateLimitedError);
    await expect(viewGithubItem(hostProject('/gate/paused'), 'pr', 42)).rejects.toBeInstanceOf(ForgeRateLimitedError);

    expect(seen.length).toBe(callsBeforePause);
    expect(getGithubTelemetrySnapshot()).toEqual({ totalSpawns: 0, totalCacheHits: 0, bySurface: {} });
  });

  it('pauses the shared gate and throws GithubRateLimitedError when gh stderr reports a rate limit', async () => {
    execFileMock.mockReset().mockImplementation((_bin: unknown, _args: string[], _opts: unknown, reply: PendingCall['reply']) => {
      const err = Object.assign(new Error('Command failed: gh pr view'), { stderr: 'HTTP 403: API rate limit exceeded' });
      reply(err, { stdout: '', stderr: 'HTTP 403: API rate limit exceeded' });
    });

    await expect(fetchGithubPrDiff(hostProject('/gate/stderr-rl'), 42)).rejects.toBeInstanceOf(GithubRateLimitedError);
    expect(githubRequestGate.pausedUntil()).toBeTypeOf('number');
  });
});
