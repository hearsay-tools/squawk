// real-clock: fixed ISO timestamps and mocked gh child_process calls only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
import { githubRequestGate } from '../../core/github-request-gate.ts';
import { createGithubProjectClient, evictGithubProjectCaches } from './github.ts';
import { githubForge } from './github-forge.ts';
import { mergedPullRequestObservations } from './merge-observations.ts';
import { hostProject } from './github-project.testkit.ts';

const root = '/queue-mutations-forge';
const driver = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'org', repo: 'repo' } });
const sha = 'a'.repeat(40);
const prNodeId = 'PR_kwDOTest42';
let pr: Record<string, unknown>;
let rules: unknown;
let repoPolicy: Record<string, unknown>;
let isInMergeQueue: boolean;
let calls: string[][];
let workflowPage: unknown;
let graphqlHandler: ((args: string[]) => { err?: Error & { stdout?: string; stderr?: string }; output?: unknown }) | undefined;

type ReplyFn = (err: Error | null, res: { stdout: string; stderr: string }) => void;

function handleGraphqlMock(args: string[], reply: ReplyFn): void {
  const query = args.find(arg => arg.startsWith('query=')) ?? '';
  if (graphqlHandler) {
    const custom = graphqlHandler(args);
    if (custom.err) { reply(custom.err, { stdout: custom.err.stdout ?? '', stderr: custom.err.stderr ?? '' }); return; }
    if (custom.output !== undefined) { reply(null, { stdout: JSON.stringify(custom.output), stderr: '' }); return; }
  }
  if (query.includes('enqueuePullRequest')) {
    reply(null, { stdout: JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED' } } } }), stderr: '' });
    return;
  }
  if (query.includes('enablePullRequestAutoMerge')) {
    reply(null, {
      stdout: JSON.stringify({ data: { enablePullRequestAutoMerge: { pullRequest: { id: prNodeId, number: 42, url: pr.url, isInMergeQueue: false, autoMergeRequest: { enabledAt: null } } } } }),
      stderr: '',
    });
    return;
  }
  if (query.includes('reviewThreads')) {
    reply(null, { stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: pr.headRefOid, isInMergeQueue, reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } } }), stderr: '' });
    return;
  }
  if (query.includes('isInMergeQueue')) {
    reply(null, { stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: pr.headRefOid, isInMergeQueue } } } }), stderr: '' });
    return;
  }
  if (query.includes('pullRequest(number:$number){id}')) {
    reply(null, { stdout: JSON.stringify({ data: { repository: { pullRequest: { id: prNodeId } } } }), stderr: '' });
    return;
  }
  throw new Error(`Unexpected GraphQL query: ${query}`);
}

function handleGhMock(_file: unknown, args: string[], _opts: unknown, reply: ReplyFn): void {
  calls.push(args);
  if (args[0] === 'repo' && args[1] === 'view') { reply(null, { stdout: 'org/repo\n', stderr: '' }); return; }
  if (args[0] === 'pr' && args[1] === 'view') { reply(null, { stdout: JSON.stringify(pr), stderr: '' }); return; }
  if (args.some(arg => arg.includes('/actions/runs?'))) { reply(null, { stdout: JSON.stringify(workflowPage), stderr: '' }); return; }
  if (args[1] === 'repos/org/repo') { reply(null, { stdout: JSON.stringify(repoPolicy), stderr: '' }); return; }
  if (args[1]?.includes('/rules/branches/')) { reply(null, { stdout: JSON.stringify(rules), stderr: '' }); return; }
  if (args[1] === 'repos/org/repo/branches/main') { reply(null, { stdout: JSON.stringify({ protected: false }), stderr: '' }); return; }
  if (args[0] === 'api' && args[1] === 'graphql') { handleGraphqlMock(args, reply); return; }
  throw new Error(`Unexpected gh arguments: ${args.join(' ')}`);
}

let clock = Date.parse('2026-11-01T10:00:00Z');

beforeEach(() => {
  clock += 30 * 60_000;
  vi.useFakeTimers({ now: clock, toFake: ['Date'] });
  vi.stubEnv('HSQ_DRY_RUN', '0');
  evictGithubProjectCaches(hostProject(root));
  mergedPullRequestObservations.clear();
  githubRequestGate.record(false);
  pr = {
    id: prNodeId, number: 42, title: 'Queue PR', url: 'https://github.com/org/repo/pull/42', state: 'OPEN',
    isDraft: false, headRefName: 'cez/task', baseRefName: 'main', headRefOid: sha, mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }], autoMergeRequest: null,
  };
  rules = [[{ type: 'merge_queue', parameters: {} }]];
  repoPolicy = { allow_squash_merge: true, allow_merge_commit: true, allow_auto_merge: true };
  isInMergeQueue = false;
  calls = [];
  workflowPage = { total_count: 1, workflow_runs: [[1, 'completed', true, 1, 'success', 'CI', 'pull_request']] };
  graphqlHandler = undefined;
  execFileMock.mockReset().mockImplementation(handleGhMock);
});

afterEach(() => {
  githubRequestGate.record(false);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('merge-queue state discovery and GraphQL mutations', () => {
  it('exposes requiresMergeQueue, isInMergeQueue, autoMergeEnabled, and autoMergeAllowed on prMergeState', async () => {
    isInMergeQueue = true;
    pr.autoMergeRequest = { enabledAt: null };
    const result = await driver.prMergeState!(42, { refresh: true });
    expect(result.available).toBe(true);
    if (!result.available) throw new Error(result.reason);
    expect(result.mergeState).toMatchObject({ requiresMergeQueue: true, isInMergeQueue: true, autoMergeEnabled: true, autoMergeAllowed: true });
  });

  it('reads isInMergeQueue in the same GraphQL query when thread resolution is also required', async () => {
    isInMergeQueue = true;
    rules = [[
      { type: 'merge_queue', parameters: {} },
      { type: 'pull_request', parameters: { required_approving_review_count: 0, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true } },
    ]];
    const result = await driver.prMergeState!(42, { refresh: true });
    expect(result).toMatchObject({ available: true, mergeState: { requiresMergeQueue: true, isInMergeQueue: true } });
    expect(calls.filter(args => args[1] === 'graphql')).toHaveLength(1);
  });

  it('sets mergeQueueEvicted on prMergeState after non-MERGED removal and clears it after a new commit or MERGED reason', async () => {
    const withTimeline = (nodes: unknown[]) => () => ({ output: { data: { repository: { pullRequest: { headRefOid: sha, isInMergeQueue: false, timelineItems: { nodes } } } } } });
    graphqlHandler = withTimeline([{ __typename: 'RemovedFromMergeQueueEvent', reason: 'failed_checks' }]);
    expect(await driver.prMergeState!(42, { refresh: true })).toMatchObject({ available: true, mergeState: { mergeQueueEvicted: true } });
    graphqlHandler = withTimeline([{ __typename: 'RemovedFromMergeQueueEvent', reason: 'MERGED' }]);
    const mergedEvict = await driver.prMergeState!(42, { refresh: true });
    expect(mergedEvict.available && mergedEvict.mergeState.mergeQueueEvicted).toBeUndefined();
    graphqlHandler = withTimeline([{ __typename: 'PullRequestCommit' }]);
    const pushed = await driver.prMergeState!(42, { refresh: true });
    expect(pushed.available && pushed.mergeState.mergeQueueEvicted).toBeUndefined();
  });

  it('marks queueStateUnknown on GraphQL queue read failure and rejects torn head reads without caching', async () => {
    graphqlHandler = () => ({ err: new Error('network error') });
    const unknown = await driver.prMergeState!(42, { refresh: true });
    expect(unknown).toMatchObject({ available: true, mergeState: { requiresMergeQueue: true, queueStateUnknown: true } });
    expect(unknown.available && unknown.mergeState.isInMergeQueue).toBeUndefined();
    graphqlHandler = () => ({ output: { data: { repository: { pullRequest: { headRefOid: 'b'.repeat(40), isInMergeQueue: true } } } } });
    expect(await driver.prMergeState!(42, { refresh: true })).toMatchObject({ available: false, reason: expect.stringMatching(/head changed/i) });
    graphqlHandler = undefined;
    expect(await driver.prMergeState!(42)).toMatchObject({ available: true, mergeState: { headSha: sha, requiresMergeQueue: true } });
  });

  it('enqueues a pull request via GraphQL enqueuePullRequest with expectedHeadOid through GithubRequestGate', async () => {
    const runSpy = vi.spyOn(githubRequestGate, 'run');
    const result = await driver.enqueuePR!(42, { expectedHeadSha: sha.toUpperCase(), expectedHeadRef: 'cez/task', requirePassingChecks: true });
    expect(result).toEqual({ queued: true, number: 42, url: 'https://github.com/org/repo/pull/42', queueEntryId: 'MQE_1' });
    expect(runSpy).toHaveBeenCalled();
    const mutationCall = calls.find(args => args.some(arg => arg.includes('enqueuePullRequest')));
    expect(mutationCall).toEqual(expect.arrayContaining(['api', 'graphql', '-f', `pullRequestId=${prNodeId}`, '-f', `expectedHeadOid=${sha}`]));
  });

  it('resolves the pull request node id via GraphQL when pr view omits id', async () => {
    delete pr.id;
    const result = await driver.enqueuePR!(42, { expectedHeadSha: sha, expectedHeadRef: 'cez/task' });
    expect(result).toMatchObject({ queued: true, queueEntryId: 'MQE_1' });
    expect(calls.some(args => args.some(arg => arg.includes('pullRequest(number:$number){id}')))).toBe(true);
  });

  it('allows BEHIND and BLOCKED pull requests to enqueue on merge-queue branches while blocking failing checks', async () => {
    for (const status of ['BEHIND', 'BLOCKED'] as const) {
      pr.mergeStateStatus = status;
      expect(await driver.enqueuePR!(42, { expectedHeadSha: sha, expectedHeadRef: 'cez/task', requirePassingChecks: true })).toMatchObject({ queued: true, queueEntryId: 'MQE_1' });
    }
    expect(await driver.enableAutoMerge!(42, { expectedHeadSha: sha, expectedHeadRef: 'cez/task', requirePassingChecks: true })).toMatchObject({ enabled: true, number: 42 });
    pr.statusCheckRollup = [{ name: 'test', conclusion: 'FAILURE' }];
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha, requirePassingChecks: true })).toMatchObject({ queued: false, status: 409, code: 'checks-not-passing' });
  });

  it('rechecks canProceed after acquiring a GithubRequestGate permit and after resolving PR node id', async () => {
    const origRun = githubRequestGate.run.bind(githubRequestGate);
    for (const op of ['enqueue', 'autoMerge'] as const) {
      let proceed = true;
      let onGate!: () => void;
      const gateEntered = new Promise<void>(r => { onGate = r; });
      const runSpy = vi.spyOn(githubRequestGate, 'run').mockImplementation((req, opts) => { onGate(); return origRun(req, opts); });
      const releases = await Promise.all([0, 1, 2, 3].map(() => githubRequestGate.admit()));
      try {
        const before = calls.length;
        const pending = op === 'enqueue'
          ? driver.enqueuePR!(42, { expectedHeadSha: sha, canProceed: () => proceed })
          : driver.enableAutoMerge!(42, { expectedHeadSha: sha, canProceed: () => proceed });
        await gateEntered;
        await Promise.resolve();
        proceed = false;
        releases.splice(0).forEach(r => r());
        expect(await pending).toMatchObject(op === 'enqueue' ? { queued: false, status: 409, code: 'cancelled' } : { enabled: false, status: 409, code: 'cancelled' });
        expect(calls.slice(before).some(a => a.some(s => s.includes('enqueuePullRequest') || s.includes('enablePullRequestAutoMerge')))).toBe(false);
      } finally {
        releases.splice(0).forEach(r => r());
        runSpy.mockRestore();
      }
    }
    evictGithubProjectCaches(hostProject(root));
    delete pr.id;
    let proceedAfterResolve = true;
    const before = calls.length;
    graphqlHandler = args => {
      if (args.some(a => a.includes('pullRequest(number:$number){id}'))) { proceedAfterResolve = false; return { output: { data: { repository: { pullRequest: { id: prNodeId } } } } }; }
      return {};
    };
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha, canProceed: () => proceedAfterResolve })).toMatchObject({ queued: false, status: 409, code: 'cancelled' });
    expect(calls.slice(before).some(a => a.some(s => s.includes('enqueuePullRequest')))).toBe(false);
  });

  it('refuses stale head SHA, stale branch, draft, active CI, and invalid input before mutating', async () => {
    expect(await driver.enqueuePR!(42, { expectedHeadSha: 'not-a-sha' })).toMatchObject({ queued: false, code: 'invalid-input' });
    expect(await driver.enqueuePR!(42, { expectedHeadSha: 'b'.repeat(40) })).toMatchObject({ queued: false, code: 'stale-head' });
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha, expectedHeadRef: 'wrong' })).toMatchObject({ queued: false, code: 'stale-branch' });
    pr.isDraft = true;
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha })).toMatchObject({ queued: false, code: 'draft' });
    pr.isDraft = false;
    workflowPage = { total_count: 1, workflow_runs: [[1, 'in_progress', true, 1, null, 'CI', 'pull_request']] };
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha, requirePassingChecks: true })).toMatchObject({ queued: false, code: 'checks-active' });
    expect(calls.some(args => args.some(arg => arg.includes('enqueuePullRequest')))).toBe(false);
  });

  it('classifies GraphQL expectedHeadOid mismatch, permission errors, and rate limits on enqueuePR', async () => {
    graphqlHandler = args => args.some(a => a.includes('enqueuePullRequest'))
      ? { output: { errors: [{ message: 'Head branch was modified. Expected head OID mismatch.' }] } } : {};
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha })).toMatchObject({ queued: false, status: 409, code: 'stale-head' });

    graphqlHandler = args => args.some(a => a.includes('enqueuePullRequest'))
      ? { err: Object.assign(new Error('gh failed'), { stderr: 'HTTP 403: API rate limit exceeded' }) } : {};
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha })).toMatchObject({ queued: false, status: 429, code: 'rate-limited' });
    const beforeCalls = calls.length;
    expect(await driver.enqueuePR!(42, { expectedHeadSha: sha })).toMatchObject({ queued: false, status: 429, code: 'rate-limited' });
    expect(calls.slice(beforeCalls).some(args => args.some(arg => arg.includes('enqueuePullRequest')))).toBe(false);
  });

  it('enables auto-merge via GraphQL with optional mergeMethod and expectedHeadOid', async () => {
    const withMethod = await driver.enableAutoMerge!(42, { method: 'squash', expectedHeadSha: sha, expectedHeadRef: 'cez/task', requirePassingChecks: true });
    expect(withMethod).toEqual({ enabled: true, number: 42, url: 'https://github.com/org/repo/pull/42', method: 'squash' });
    const methodCall = calls.find(args => args.some(arg => arg.includes('mergeMethod:$mergeMethod')));
    expect(methodCall).toEqual(expect.arrayContaining(['-f', 'mergeMethod=SQUASH', '-f', `expectedHeadOid=${sha}`]));

    pr.mergeStateStatus = 'BLOCKED';
    pr.statusCheckRollup = [{ name: 'test', status: 'IN_PROGRESS', conclusion: '' }];
    const withoutMethod = await driver.enableAutoMerge!(42, { expectedHeadSha: sha, requirePassingChecks: false });
    expect(withoutMethod).toEqual({ enabled: true, number: 42, url: 'https://github.com/org/repo/pull/42' });
  });

  it('refuses conflicts, changes requested, and GraphQL failures on enableAutoMerge', async () => {
    pr.mergeable = 'CONFLICTING';
    expect(await driver.enableAutoMerge!(42, { expectedHeadSha: sha, requirePassingChecks: false })).toMatchObject({ enabled: false, status: 409, code: 'blocked' });
    pr.mergeable = 'MERGEABLE';
    pr.reviewDecision = 'CHANGES_REQUESTED';
    expect(await driver.enableAutoMerge!(42, { expectedHeadSha: sha, requirePassingChecks: false })).toMatchObject({ enabled: false, status: 409, code: 'blocked' });
    pr.reviewDecision = 'APPROVED';
    graphqlHandler = args => args.some(a => a.includes('enablePullRequestAutoMerge'))
      ? { output: { errors: [{ message: 'Pull request auto merge is not allowed for this repository' }] } } : {};
    expect(await driver.enableAutoMerge!(42, { expectedHeadSha: sha })).toMatchObject({ enabled: false, status: 409, code: 'github-blocked' });
  });

  it('supports dry-run enqueuePR and enableAutoMerge without shelling out and wires them on githubForge.open', async () => {
    const client = githubForge.open({ repoRoot: root, remote: { host: 'github.com', owner: 'org', repo: 'repo' } });
    expect(client.enqueuePR).toBeTypeOf('function');
    expect(client.enableAutoMerge).toBeTypeOf('function');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    const dry = createGithubProjectClient({ repoRoot: '/dry' });
    const expectedSha = '0123456789abcdef0123456789abcdef01234567';
    expect(await dry.enqueuePR!(42, { expectedHeadSha: expectedSha, expectedHeadRef: 'feat/dry-run' })).toMatchObject({ queued: true, number: 42 });
    expect(await dry.enableAutoMerge!(42, { method: 'squash', expectedHeadSha: expectedSha, expectedHeadRef: 'feat/dry-run' })).toMatchObject({ enabled: true, number: 42, method: 'squash' });
    expect(calls).toEqual([]);
  });
});
