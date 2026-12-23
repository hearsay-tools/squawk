'use strict';

// Guards priority merge-queue admission and jump: true authority boundaries for
// main-CI repair PRs (hearsay-tools/squawk#5761).
const assert = require('node:assert/strict');
const test = require('node:test');
const {
  ENQUEUE_MUTATION,
  AUTHORITY_DENIED,
  enqueueMainCiRepair,
  parseRepairIssueRefs,
  classifyEnqueueError,
  createGhClient,
  parseArgs,
  main,
} = require('./main-ci-repair-queue.cjs');

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const OWNER = 'hearsay-tools';
const REPO = 'squawk';

function makePr(overrides = {}) {
  return {
    id: 'PR_kwDOUKFzJM6repair1',
    number: 6001,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    baseRepository: { nameWithOwner: `${OWNER}/${REPO}` },
    headRefName: 'fix/main-ci-repair',
    headRefOid: HEAD,
    headRepository: { nameWithOwner: `${OWNER}/${REPO}` },
    isInMergeQueue: false,
    mergeQueueEntry: null,
    body: `Closes ${OWNER}/${REPO}#5900\n\nRestores green main CI.`,
    ...overrides,
  };
}

function makeSummaryIssue(number = 5900, overrides = {}) {
  return {
    number,
    state: 'open',
    labels: [{ name: 'area-ci' }, { name: 'main-ci-failure' }],
    body: `<!-- cez-main-ci-attempt:v1:${OWNER}/${REPO}:44001:1 -->\n\nRepair summary`,
    ...overrides,
  };
}

function makeFixture({
  pr = makePr(),
  mergeQueue = { id: 'MQ_kwDO1' },
  issues = { 5900: makeSummaryIssue(5900) },
  workflow = { id: 101, path: '.github/workflows/ci.yml', state: 'active' },
  runs = [{
    id: 7701, run_attempt: 1, workflow_id: 101, path: '.github/workflows/ci.yml', event: 'pull_request',
    status: 'completed', conclusion: 'success', head_sha: HEAD, head_branch: 'fix/main-ci-repair',
    repository: { full_name: `${OWNER}/${REPO}` }, head_repository: { full_name: `${OWNER}/${REPO}` },
    pull_requests: [{ number: 6001, head: { sha: HEAD }, base: { ref: 'main' } }],
  }],
  jobs = [{ id: 8801, name: 'Unit, build, E2E, and package', status: 'completed', conclusion: 'success' }],
  threads = [{ id: 'PRRT_1', isResolved: true }],
  enqueueImpl,
} = {}) {
  const mutations = [];
  const github = {
    async graphql(query, variables) {
      if (query.includes('enqueuePullRequest')) {
        mutations.push({ query, variables });
        if (enqueueImpl) return enqueueImpl(variables);
        return { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', position: 1, state: 'QUEUED', jump: true } } };
      }
      if (query.includes('reviewThreads')) {
        return { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: threads } } } };
      }
      return { repository: { mergeQueue, pullRequest: pr } };
    },
    async request(route, args) {
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}') {
        const issue = issues[args.issue_number];
        if (!issue) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { data: issue };
      }
      if (route === 'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}') return { data: workflow };
      if (route === 'GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs') {
        const filtered = runs.filter((r) => r.event === args.event && r.head_sha === args.head_sha);
        return { data: { total_count: filtered.length, workflow_runs: filtered } };
      }
      if (route === 'GET /repos/{owner}/{repo}/actions/runs/{run_id}') return { data: runs.find((r) => r.id === args.run_id) };
      if (route === 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs') return { data: { total_count: jobs.length, jobs } };
      throw new Error(`Unexpected route: ${route}`);
    },
  };
  return { github, mutations };
}

test('parseRepairIssueRefs extracts repo-qualified, URL, and bare issue refs without foreign repos', () => {
  const refs = parseRepairIssueRefs(
    'Closes hearsay-tools/squawk#5900, Refs other/repo#123, https://github.com/hearsay-tools/squawk/issues/5901, and #5902.',
    OWNER,
    REPO,
  );
  assert.deepEqual(refs, [5900, 5901, 5902]);
});

test('enqueues a verified main-CI repair PR with jump: true and expectedHeadOid', async () => {
  const fx = makeFixture();
  const result = await enqueueMainCiRepair({
    github: fx.github,
    owner: OWNER,
    repo: REPO,
    pullNumber: 6001,
    expectedHeadOid: HEAD,
  });
  assert.equal(result.status, 'enqueued');
  assert.equal(result.repairIssue, 5900);
  assert.equal(result.runId, 7701);
  assert.equal(result.entry.jump, true);
  assert.equal(result.entry.position, 1);
  assert.equal(fx.mutations.length, 1);
  assert.equal(fx.mutations[0].query, ENQUEUE_MUTATION);
  assert.deepEqual(fx.mutations[0].variables, {
    pullRequestId: 'PR_kwDOUKFzJM6repair1',
    expectedHeadOid: HEAD,
    jump: true,
  });
});

test('dry-run validates eligibility without calling enqueuePullRequest', async () => {
  const fx = makeFixture();
  const result = await enqueueMainCiRepair({
    github: fx.github,
    owner: OWNER,
    repo: REPO,
    pullNumber: 6001,
    expectedHeadOid: HEAD,
    dryRun: true,
  });
  assert.equal(result.status, 'eligible');
  assert.equal(result.jump, true);
  assert.equal(fx.mutations.length, 0);
});

test('refuses draft PR, head mismatch, missing repair provenance, missing CI gate, and unresolved threads', async () => {
  const cases = [
    ['draft PR', makeFixture({ pr: makePr({ isDraft: true }) }), /draft/i],
    ['wrong base', makeFixture({ pr: makePr({ baseRefName: 'release/1.0' }) }), /base/i],
    ['head mismatch', makeFixture({ pr: makePr({ headRefOid: OTHER_HEAD }) }), /head/i],
    ['missing repair provenance', makeFixture({ pr: makePr({ body: 'Normal feature PR' }) }), /main-ci-failure/i],
    ['closed summary issue', makeFixture({ issues: { 5900: makeSummaryIssue(5900, { state: 'closed' }) } }), /main-ci-failure/i],
    ['foreign summary marker', makeFixture({ issues: { 5900: makeSummaryIssue(5900, { body: '<!-- cez-main-ci-attempt:v1:other/repo:1:1 -->' }) } }), /main-ci-failure/i],
    ['failed CI gate', makeFixture({ jobs: [{ id: 8801, name: 'Unit, build, E2E, and package', status: 'completed', conclusion: 'failure' }] }), /CI gate/i],
    ['unresolved review thread', makeFixture({ threads: [{ id: 'PRRT_1', isResolved: false }] }), /review thread/i],
  ];
  for (const [label, fx, pattern] of cases) {
    await assert.rejects(
      enqueueMainCiRepair({ github: fx.github, owner: OWNER, repo: REPO, pullNumber: 6001, expectedHeadOid: HEAD }),
      pattern,
      label,
    );
    assert.equal(fx.mutations.length, 0, `${label} must not mutate queue`);
  }
});

test('returns already-queued without mutating when the PR is already in the merge queue', async () => {
  const fx = makeFixture({
    pr: makePr({
      isInMergeQueue: true,
      mergeQueueEntry: { id: 'MQE_existing', position: 1, state: 'AWAITING_CHECKS', jump: true },
    }),
  });
  const result = await enqueueMainCiRepair({
    github: fx.github,
    owner: OWNER,
    repo: REPO,
    pullNumber: 6001,
    expectedHeadOid: HEAD,
  });
  assert.equal(result.status, 'already-queued');
  assert.equal(result.entry.id, 'MQE_existing');
  assert.equal(fx.mutations.length, 0);
});

test('surfaces an explicit authority-boundary error on jump permission denial without retrying', async () => {
  const fx = makeFixture({
    enqueueImpl: async () => {
      const error = new Error('Resource not accessible by integration: must have admin permission to jump the merge queue');
      error.status = 403;
      error.errors = [{ type: 'FORBIDDEN', message: error.message }];
      throw error;
    },
  });
  await assert.rejects(
    enqueueMainCiRepair({ github: fx.github, owner: OWNER, repo: REPO, pullNumber: 6001, expectedHeadOid: HEAD }),
    (error) => {
      assert.equal(error.code, AUTHORITY_DENIED);
      assert.match(error.message, /authority boundary/i);
      assert.match(error.message, /gh pr merge 6001 --repo hearsay-tools\/squawk/);
      return true;
    },
  );
  assert.equal(fx.mutations.length, 1, 'never retry or silently downgrade a denied jump mutation');
});

test('classifyEnqueueError distinguishes authority denial from other GraphQL errors', () => {
  assert.equal(classifyEnqueueError({ status: 403, message: 'Forbidden' }), AUTHORITY_DENIED);
  assert.equal(classifyEnqueueError({ errors: [{ type: 'FORBIDDEN', message: 'Cannot jump' }] }), AUTHORITY_DENIED);
  assert.equal(classifyEnqueueError({ message: 'Pull request has merge conflicts' }), 'ENQUEUE_FAILED');
});

test('CLI parseArgs validates required flags and main returns exit code 3 on authority denial', async () => {
  assert.throws(() => parseArgs(['--pr', '6001']), /--head/);
  assert.deepEqual(parseArgs(['--pr', '6001', '--head', HEAD, '--dry-run', '--json']), {
    help: false,
    pr: 6001,
    head: HEAD,
    repo: `${OWNER}/${REPO}`,
    issue: undefined,
    dryRun: true,
    json: true,
  });
  const stderr = [];
  const fx = makeFixture({
    enqueueImpl: async () => {
      throw Object.assign(new Error('Must be a repository admin to jump the queue'), { status: 403 });
    },
  });
  const code = await main(['--pr', '6001', '--head', HEAD], {
    github: fx.github,
    out: () => {},
    err: (line) => stderr.push(line),
  });
  assert.equal(code, 3);
  assert.match(stderr.join('\n'), /authority boundary/i);

  const client = createGhClient(() => {
    const err = new Error('Command failed');
    err.stderr = 'gh: Resource not accessible (HTTP 403)';
    err.stdout = JSON.stringify({ errors: [{ type: 'FORBIDDEN', message: 'Admin required to jump' }] });
    throw err;
  });
  await assert.rejects(client.graphql(ENQUEUE_MUTATION, {}), (err) => {
    assert.equal(err.status, 403);
    assert.equal(classifyEnqueueError(err), AUTHORITY_DENIED);
    return true;
  });
});
