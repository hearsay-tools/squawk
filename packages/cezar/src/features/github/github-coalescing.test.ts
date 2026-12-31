import { REPO_HANDLE_DISCOVERY_STATUSES } from '../../core/repo-handle-discovery.ts';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
/** These roots are not checkouts, so the project remote names their repository, on the host of `GH_HOST`. */
vi.mock('./project-remote.ts', async (original) => ({
  ...await original<typeof import('./project-remote.ts')>(),
  projectRemote: () => ({ host: process.env.GH_HOST ?? 'github.com', owner: 'owner', repo: 'repo' }),
}));
import { __clearRepoHandleCacheForTests, __clearRefStatusCacheForTests, createGithubProjectClient, discoverRepoHandle,
  resolveRepoHandle, fetchGithub, fetchGithubRefStatus, forgetRefStatus } from './github.ts';
import { hostProject } from './github-project.testkit.ts';

const DISCOVERY_STATUS = z.enum(REPO_HANDLE_DISCOVERY_STATUSES).enum;

type Call = { args: string[]; cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; reply: (error: Error | null, result: { stdout: string; stderr: string }) => void };
let calls: Call[];
const answer = (call: Call, stdout = 'owner/repo', error: Error | null = null) => call.reply(error, { stdout, stderr: '' });
const discoveries = () => calls.filter(c => c.args[0] === 'repo');
const queries = () => calls.filter(c => c.args.some(a => a.includes('issueOrPullRequest')));
function statuses(call: Call) {
  const query = call.args.find(a => a.startsWith('query='))!;
  const repository = Object.fromEntries([...query.matchAll(/(r\d+): issueOrPullRequest\(number: (\d+)\)/g)].map(m => [m[1], { __typename: 'Issue', state: 'OPEN' }]));
  answer(call, JSON.stringify({ data: { repository } }));
}
/** An empty page of whichever list connection `call` asks for (hearsay-tools/cezarion#1183). */
function listReply(call: Call): string {
  const query = call.args.find(a => a.startsWith('query=')) ?? '';
  const side = query.includes('pullRequests(first') ? 'pullRequests' : query.includes('issues(first') ? 'issues' : null;
  return side
    ? JSON.stringify({ data: { repository: { nameWithOwner: 'owner/repo', [side]: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } })
    : '{"data":{}}';
}
const callWaiters = new Set<() => void>();
/** Wait for the subprocess request that makes the next assertion meaningful. */
function waitForCalls(select: () => Call[], count: number): Promise<void> {
  return new Promise(resolve => {
    const check = () => {
      if (select().length < count) return;
      callWaiters.delete(check);
      resolve();
    };
    callWaiters.add(check);
    check();
  });
}
beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '');
  __clearRepoHandleCacheForTests(); __clearRefStatusCacheForTests();
  calls = [];
  callWaiters.clear();
  execFileMock.mockReset().mockImplementation((_file, args, opts, reply) => {
    calls.push({ args, ...opts, reply });
    for (const check of callWaiters) check();
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('shared GitHub discovery and status misses', () => {
  it('shares list discovery with status and skips discovery on a fresh list refresh', async () => {
    const list = fetchGithub(hostProject('/shared'), true);
    const status = fetchGithubRefStatus(hostProject('/shared'), { issues: [1] });
    await waitForCalls(discoveries, 1);
    expect(discoveries()).toHaveLength(1);
    answer(discoveries()[0]!);
    await waitForCalls(queries, 1);
    await waitForCalls(() => calls.filter(c => c.args.join(' ').includes('issues(first')), 1);
    await waitForCalls(() => calls.filter(c => c.args.join(' ').includes('pullRequests(first')), 1);
    for (const c of calls.filter(c => c.args[0] !== 'repo')) {
      if (queries().includes(c)) statuses(c);
      else answer(c, listReply(c));
    }
    expect((await list).available).toBe(true);
    expect(await status).toMatchObject({ available: true, issues: { 1: 'open' } });
    const count = calls.length;
    const refresh = fetchGithub(hostProject('/shared'), true);
    await waitForCalls(() => calls.filter(c => c.args.join(' ').includes('issues(first')), 2);
    await waitForCalls(() => calls.filter(c => c.args.join(' ').includes('pullRequests(first')), 2);
    for (const c of calls.slice(count)) answer(c, listReply(c));
    expect((await refresh).available).toBe(true);
    expect(discoveries()).toHaveLength(1);
    expect(calls.filter(c => c.args.join(' ').includes('issues(first'))).toHaveLength(2);
  });

  it('coalesces identical and overlapping references while returning only requested numbers', async () => {
    const a = fetchGithubRefStatus(hostProject('/overlap'), { issues: [1, 2] });
    const b = fetchGithubRefStatus(hostProject('/overlap'), { prs: [2], issues: [3] });
    const c = fetchGithubRefStatus(hostProject('/overlap'), { issues: [1, 2] });
    await waitForCalls(discoveries, 1);
    expect(discoveries()).toHaveLength(1);
    answer(discoveries()[0]!); await waitForCalls(queries, 2);
    expect(queries()).toHaveLength(2);
    expect(queries().flatMap(c => [...c.args.join(' ').matchAll(/issueOrPullRequest\(number: (\d+)\)/g)].map(m => Number(m[1]))).sort()).toEqual([1, 2, 3]);
    queries().forEach(statuses);
    expect(await a).toMatchObject({ available: true, issues: { 1: 'open', 2: 'open' } });
    expect(await b).toMatchObject({ available: true, prs: {}, issues: { 2: 'open', 3: 'open' } });
    expect(await c).toEqual(await a);
  });

  it.each(['discovery', 'query'])('preserves concurrent %s failures and allows retry', async (stage) => {
    const a = fetchGithubRefStatus(hostProject('/failure'), { issues: [1] });
    const b = fetchGithubRefStatus(hostProject('/failure'), { issues: [1] });
    await waitForCalls(discoveries, 1);
    expect(discoveries()).toHaveLength(1);
    answer(discoveries()[0]!, 'owner/repo', stage === 'discovery' ? new Error('HTTP 401: Bad credentials') : null);
    if (stage === 'query') await waitForCalls(queries, 1);
    if (stage === 'query') { expect(queries()).toHaveLength(1); answer(queries()[0]!, '', new Error('HTTP 401: Bad credentials')); }
    expect(await a).toMatchObject({ available: false, reason: 'HTTP 401: Bad credentials' });
    expect(await b).toEqual(await a);
    const retry = fetchGithubRefStatus(hostProject('/failure'), { issues: [1] });
    if (stage === 'discovery') { await waitForCalls(discoveries, 2); answer(discoveries()[1]!); }
    await waitForCalls(queries, stage === 'query' ? 2 : 1);
    statuses(queries().at(-1)!);
    expect(await retry).toMatchObject({ available: true, issues: { 1: 'open' } });
  });

  it('cancels one discovery subscriber without cancelling another owner', async () => {
    const controller = new AbortController();
    const a = discoverRepoHandle(hostProject('/cancel'), controller.signal);
    const b = resolveRepoHandle(hostProject('/cancel'));
    await waitForCalls(discoveries, 1);
    expect(discoveries()).toHaveLength(1);
    controller.abort();
    expect(await a).toEqual({ status: DISCOVERY_STATUS.cancelled });
    expect(discoveries()[0]!.signal?.aborted).toBe(false);
    answer(discoveries()[0]!);
    expect(await b).toEqual({ owner: 'owner', name: 'repo' });
  });

  it('aborts an unowned discovery and prevents late publication over a replacement', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const a = discoverRepoHandle(hostProject('/abandon'), controller.signal);
    await waitForCalls(discoveries, 1);
    controller.abort();
    expect(await a).toEqual({ status: DISCOVERY_STATUS.cancelled });
    expect(discoveries()[0]!.signal?.aborted).toBe(true);
    const b = resolveRepoHandle(hostProject('/abandon'));
    await waitForCalls(discoveries, 2);
    answer(discoveries()[1]!, 'new/repo');
    expect(await b).toEqual({ owner: 'new', name: 'repo' });
    answer(discoveries()[0]!, 'old/repo');
    // The cancelled subscriber has settled; drain its late promise completion without real time.
    await vi.advanceTimersByTimeAsync(0);
    expect(await resolveRepoHandle(hostProject('/abandon'))).toEqual({ owner: 'new', name: 'repo' });
  });

  it('keeps repository roots isolated even when their handles match', async () => {
    const a = fetchGithubRefStatus(hostProject('/a'), { issues: [1] });
    const b = fetchGithubRefStatus(hostProject('/b'), { issues: [1] });
    await waitForCalls(discoveries, 2);
    expect(discoveries()).toHaveLength(2);
    discoveries().forEach(c => answer(c)); await waitForCalls(queries, 2);
    expect(queries()).toHaveLength(2);
    queries().forEach(statuses);
    expect((await a).available).toBe(true); expect((await b).available).toBe(true);
  });
  it('keeps successful overlapping references when another batch fails', async () => {
    const a = fetchGithubRefStatus(hostProject('/partial'), { issues: [1] });
    const b = fetchGithubRefStatus(hostProject('/partial'), { issues: [1, 2] });
    await waitForCalls(discoveries, 1);
    answer(discoveries()[0]!); await waitForCalls(queries, 2);
    statuses(queries()[0]!); answer(queries()[1]!, '', new Error('HTTP 503'));
    expect(await a).toMatchObject({ available: true, issues: { 1: 'open' } });
    expect(await b).toMatchObject({ available: false, reason: 'HTTP 503' });
    const retry = fetchGithubRefStatus(hostProject('/partial'), { issues: [1, 2] }); await waitForCalls(queries, 3);
    statuses(queries().at(-1)!);
    expect(await retry).toMatchObject({ available: true, issues: { 1: 'open', 2: 'open' } });
  });

  it('keeps strict diagnostics when discovery is also owned by a fail-open caller', async () => {
    const a = discoverRepoHandle(hostProject('/missing'));
    const b = fetchGithubRefStatus(hostProject('/missing'), { issues: [1] });
    await waitForCalls(discoveries, 1);
    expect(discoveries()).toHaveLength(1);
    answer(discoveries()[0]!, '', Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
    expect(await a).toEqual({ status: 'unknown' });
    expect(await b).toMatchObject({ available: false, reason: 'gh CLI not found — install it and run `gh auth login`' });
    const retry = resolveRepoHandle(hostProject('/missing'));
    await waitForCalls(discoveries, 2);
    answer(discoveries()[1]!);
    expect(await retry).toEqual({ owner: 'owner', name: 'repo' });
  });

  it('detaches invalidated reference ownership on forgetRefStatus and branchPushed and resets UNKNOWN mergeability backoff', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const unknownPr = JSON.stringify({
      data: { repository: { r0: { __typename: 'PullRequest', state: 'OPEN', isDraft: false, reviewDecision: null, mergeable: 'UNKNOWN', commits: { nodes: [] }, reviews: { nodes: [] } } } },
    });
    const old = fetchGithubRefStatus(hostProject('/invalidate'), { prs: [1] });
    await waitForCalls(discoveries, 1);
    answer(discoveries()[0]!); await waitForCalls(queries, 1);
    forgetRefStatus(hostProject('/invalidate'), 1);
    const fresh = fetchGithubRefStatus(hostProject('/invalidate'), { prs: [1] }); await waitForCalls(queries, 2);
    expect(queries()).toHaveLength(2);
    answer(queries()[1]!, unknownPr);
    expect(await fresh).toMatchObject({ available: true, prs: { 1: 'ready' }, recheckAfterMs: 5_000 });
    // Advance past the 60s UNKNOWN window so the older detached flight cannot affect state and the backoff hits 60s.
    vi.advanceTimersByTime(61_000);
    answer(queries()[0]!, unknownPr);
    await old;
    const backedOff = fetchGithubRefStatus(hostProject('/invalidate'), { prs: [1] }); await waitForCalls(queries, 3);
    answer(queries()[2]!, unknownPr);
    expect(await backedOff).toMatchObject({ available: true, recheckAfterMs: 60_000 });
    // branchPushed resets mergeabilityUnknownSince so the next UNKNOWN restarts the 5s fast cadence.
    createGithubProjectClient({ repoRoot: '/invalidate' }).branchPushed([1]);
    const afterPush = fetchGithubRefStatus(hostProject('/invalidate'), { prs: [1] }); await waitForCalls(queries, 4);
    answer(queries()[3]!, unknownPr);
    expect(await afterPush).toMatchObject({ available: true, recheckAfterMs: 5_000 });
  });

  it('bounds retained reference ownership and completes overflow without evicting live owners', async () => {
    const requests = Array.from({ length: 6 }, (_, batch) => fetchGithubRefStatus(hostProject('/bounded'), {
      issues: Array.from({ length: 100 }, (_, n) => batch * 100 + n + 1),
    }));
    await waitForCalls(discoveries, 1);
    answer(discoveries()[0]!); await waitForCalls(queries, 4);
    const first = fetchGithubRefStatus(hostProject('/bounded'), { issues: [1] });
    const overflow = fetchGithubRefStatus(hostProject('/bounded'), { issues: [600] });
    queries().slice(0, 4).forEach(statuses);
    await waitForCalls(queries, 7);
    expect(queries()).toHaveLength(7); // #1 still joins; #600 exceeds the ownership bound
    queries().slice(4).forEach(statuses);
    expect((await Promise.all([...requests, first, overflow])).every(r => r.available)).toBe(true);
  });

  it.each(['GH_CONFIG_DIR', 'GH_HOST'])('isolates discovery and status ownership across %s contexts', async (setting) => {
    vi.stubEnv(setting, 'first');
    const a = fetchGithubRefStatus(hostProject('/account'), { issues: [1] });
    vi.stubEnv(setting, 'second');
    const b = fetchGithubRefStatus(hostProject('/account'), { issues: [1] });
    await waitForCalls(discoveries, 2);
    expect(discoveries()).toHaveLength(2);
    discoveries().forEach(c => answer(c)); await waitForCalls(queries, 2);
    expect(queries()).toHaveLength(2);
    expect(queries().map(c => c.env?.[setting])).toEqual(['first', 'second']);
    queries().forEach(statuses);
    expect((await a).available).toBe(true); expect((await b).available).toBe(true);
    vi.stubEnv(setting, 'third');
    const c = fetchGithubRefStatus(hostProject('/account'), { issues: [1] });
    await waitForCalls(discoveries, 3);
    expect(discoveries()).toHaveLength(3);
    answer(discoveries()[2]!); await waitForCalls(queries, 3); statuses(queries()[2]!);
    expect((await c).available).toBe(true);
  });

  it('prevents a late overflow flight from seeding mergeabilityUnknownSince', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const unknownPr = JSON.stringify({
      data: { repository: { r0: { __typename: 'PullRequest', state: 'OPEN', isDraft: false, reviewDecision: null, mergeable: 'UNKNOWN', commits: { nodes: [] }, reviews: { nodes: [] } } } },
    });
    const holders = Array.from({ length: 5 }, (_, batch) => fetchGithubRefStatus(hostProject('/overflow'), {
      issues: Array.from({ length: 100 }, (_, n) => batch * 100 + n + 1),
    }));
    await waitForCalls(discoveries, 1);
    answer(discoveries()[0]!); await waitForCalls(queries, 4);
    const overflow = fetchGithubRefStatus(hostProject('/overflow'), { prs: [600] });
    queries().slice(0, 4).forEach(statuses);
    await waitForCalls(queries, 6);
    const overflowQuery = queries().find(c => c.args.join(' ').includes('number: 600)'))!;
    const fifthHolder = queries().slice(4).find(c => c !== overflowQuery)!;
    statuses(fifthHolder);
    await Promise.all(holders);
    // Overflow flight settles with UNKNOWN when canStore() is false, so it must NOT seed mergeabilityUnknownSince.
    answer(overflowQuery, unknownPr);
    expect(await overflow).toMatchObject({ available: true, prs: { 600: 'ready' }, recheckAfterMs: 5_000 });
    vi.advanceTimersByTime(61_000);
    // Because the overflow flight did not seed mergeabilityUnknownSince, the next read starts a fresh 5s window.
    const next = fetchGithubRefStatus(hostProject('/overflow'), { prs: [600] }); await waitForCalls(queries, 7);
    answer(queries()[6]!, unknownPr);
    expect(await next).toMatchObject({ available: true, prs: { 600: 'ready' }, recheckAfterMs: 5_000 });
  });

});
