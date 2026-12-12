'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PROVIDERS,
  DEFAULT_FALLBACK_ORDER,
  isCodeRabbitRateLimited,
  providerOrder,
  formatTriggerComment,
  findAlreadyRoutedReason,
  classifyProviderCheckRun,
  inspectProviderSignals,
  routeReview,
} = require('./review-router.cjs');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const OWNER = 'hearsay-tools';
const REPO = 'squawk';

function makeCheckRun(overrides = {}) {
  return {
    app: { slug: 'coderabbitai' },
    status: 'completed',
    conclusion: 'neutral',
    head_sha: HEAD,
    pull_requests: [{ number: 100, base: { ref: 'main' } }],
    output: { title: 'Review rate limited', summary: 'Result: Rate limited - Review rate limited' },
    ...overrides,
  };
}

function makePull(overrides = {}) {
  return {
    number: 100,
    state: 'open',
    draft: false,
    base: { ref: 'main' },
    head: { sha: HEAD, repo: { full_name: `${OWNER}/${REPO}` } },
    ...overrides,
  };
}

function makeFakeGithub({
  pull = makePull(),
  checkRuns = [],
  comments = [],
  reviews = [],
  reactions = [],
  commitPulls = [],
  onComment,
} = {}) {
  const posted = [];
  const state = {
    checkRuns: [...checkRuns],
    comments: [...comments],
    reviews: [...reviews],
    reactions: [...reactions],
  };
  const readGithub = {
    rest: {
      pulls: {
        get: async ({ pull_number }) => ({ data: { ...pull, number: pull_number } }),
        listReviews: 'listReviews',
      },
      checks: {
        listForRef: 'listForRef',
      },
      issues: {
        listComments: 'listComments',
      },
      reactions: {
        listForIssue: 'listForIssue',
      },
      repos: {
        listPullRequestsAssociatedWithCommit: async () => ({ data: commitPulls }),
      },
    },
    paginate: async (method) => {
      if (method === 'listForRef') return state.checkRuns;
      if (method === 'listComments') return state.comments;
      if (method === 'listReviews') return state.reviews;
      if (method === 'listForIssue') return state.reactions;
      throw new Error(`Unexpected paginate method: ${method}`);
    },
  };
  const commentGithub = {
    rest: {
      users: {
        getAuthenticated: async () => ({ data: { login: 'owner' } }),
      },
      issues: {
        createComment: async ({ issue_number, body }) => {
          posted.push({ issue_number, body });
          state.comments.push({ id: 1000 + posted.length, user: { login: 'owner' }, body });
          if (onComment) onComment({ body, state, count: posted.length });
          return { data: { id: 1000 + posted.length } };
        },
      },
    },
  };
  return { readGithub, commentGithub, posted, state };
}

function makeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    sleep: async (ms) => { current += ms; },
  };
}

test('isCodeRabbitRateLimited accepts only completed neutral CodeRabbit rate-limit runs', () => {
  assert.equal(isCodeRabbitRateLimited(makeCheckRun()), true);
  assert.equal(isCodeRabbitRateLimited(makeCheckRun({ conclusion: 'success' })), false);
  assert.equal(isCodeRabbitRateLimited(makeCheckRun({ app: { slug: 'cubic-dev-ai' } })), false);
  assert.equal(isCodeRabbitRateLimited(makeCheckRun({ output: { title: 'Review skipped', summary: 'Draft PR' } })), false);
});

test('providerOrder uses fixed Cubic -> Greptile -> Codex fallback order and respects overrides', () => {
  assert.deepEqual(DEFAULT_FALLBACK_ORDER, ['cubic', 'greptile', 'codex']);
  assert.deepEqual(providerOrder().map((p) => p.id), ['cubic', 'greptile', 'codex']);
  assert.deepEqual(providerOrder('greptile, codex, cubic').map((p) => p.id), ['greptile', 'codex', 'cubic']);
  assert.deepEqual(providerOrder('cubic,greptile,codex', 'codex').map((p) => p.id), ['codex']);
  assert.throws(() => providerOrder('cubic,unknown'), /Unknown review provider in fallback order/);
  assert.throws(() => providerOrder('cubic', 'unknown'), /Unknown review provider/);
});

test('findAlreadyRoutedReason scopes reviews to current head and trusts only routerLogin markers', () => {
  const allMarkers = PROVIDERS.map((p) => ({ user: { login: 'owner' }, body: formatTriggerComment(p, HEAD) }));
  const oneMarker = [{ user: { login: 'owner' }, body: formatTriggerComment(PROVIDERS[0], HEAD) }];
  assert.equal(findAlreadyRoutedReason({ comments: allMarkers.map((c) => ({ ...c, user: { login: 'stranger' } })), reviews: [], checkRuns: [], headSha: HEAD, force: false, routerLogin: 'owner' }), null);
  assert.equal(findAlreadyRoutedReason({ comments: oneMarker, reviews: [], checkRuns: [], headSha: HEAD, force: false, routerLogin: 'owner' }), null);
  assert.match(findAlreadyRoutedReason({ comments: allMarkers, reviews: [], checkRuns: [], headSha: HEAD, force: false, routerLogin: 'owner' }), /already attempted/);
  assert.equal(findAlreadyRoutedReason({ comments: allMarkers, reviews: [], checkRuns: [], headSha: HEAD, force: true, routerLogin: 'owner' }), null);
  assert.equal(findAlreadyRoutedReason({ comments: [], reviews: [{ user: { login: 'cubic-dev-ai[bot]' }, commit_id: OLD }], checkRuns: [], headSha: HEAD, force: false }), null);
  assert.match(findAlreadyRoutedReason({ comments: [], reviews: [{ user: { login: 'cubic-dev-ai[bot]' }, commit_id: HEAD }], checkRuns: [], headSha: HEAD, force: false }), /already reviewed/);
  assert.match(findAlreadyRoutedReason({ comments: [], reviews: [], checkRuns: [{ app: { slug: 'greptile-apps' }, status: 'in_progress', conclusion: null }], headSha: HEAD, force: false }), /already ran/);
});

test('routeReview falls back when a capped Cubic run flips from in_progress to neutral and resumes partial runs', async () => {
  const clock = makeClock();
  let cubicPolls = 0;
  const { readGithub, commentGithub, posted, state } = makeFakeGithub({
    pull: makePull({ number: 100 }),
    onComment: ({ body }) => {
      if (body.includes('@cubic-dev-ai')) {
        state.checkRuns.push({ id: 510, app: { slug: 'cubic-dev-ai' }, status: 'in_progress', conclusion: null });
      } else if (body.includes('@greptileai')) {
        state.checkRuns.push({ id: 511, app: { slug: 'greptile-apps' }, status: 'completed', conclusion: 'success', output: { title: 'Base review' } });
      }
    },
  });
  const basePaginate = readGithub.paginate;
  readGithub.paginate = async (method) => {
    if (method === 'listForRef' && state.checkRuns.some((r) => r.id === 510 && r.status === 'in_progress')) {
      cubicPolls += 1;
      if (cubicPolls >= 2) {
        state.checkRuns[0] = { id: 510, app: { slug: 'cubic-dev-ai' }, status: 'completed', conclusion: 'neutral', output: { title: 'AI review line limit reached' } };
      }
    }
    return basePaginate(method);
  };
  const result = await routeReview({
    readGithub, commentGithub, owner: OWNER, repo: REPO, eventName: 'check_run',
    payload: { check_run: makeCheckRun() }, pollIntervalMs: 10_000, startTimeoutMs: 60_000, inProgressConfirmMs: 30_000, ...clock,
  });
  assert.equal(result.status, 'routed');
  assert.equal(result.provider, 'greptile');
  assert.equal(posted.length, 2);

  const resumeFake = makeFakeGithub({
    pull: makePull({ number: 100 }),
    comments: [{ id: 1, user: { login: 'owner' }, body: formatTriggerComment(PROVIDERS[0], HEAD) }],
    onComment: ({ body, state: s }) => {
      if (body.includes('@greptileai')) s.checkRuns.push({ id: 512, app: { slug: 'greptile-apps' }, status: 'completed', conclusion: 'success' });
    },
  });
  const resumed = await routeReview({
    readGithub: resumeFake.readGithub, commentGithub: resumeFake.commentGithub, owner: OWNER, repo: REPO,
    eventName: 'check_run', payload: { check_run: makeCheckRun() }, pollIntervalMs: 10_000, startTimeoutMs: 60_000, ...makeClock(),
  });
  assert.equal(resumed.status, 'routed');
  assert.equal(resumed.provider, 'greptile');
  assert.equal(resumeFake.posted.length, 1);
});

test('classifyProviderCheckRun and inspectProviderSignals classify all provider outcomes', () => {
  for (const [run, expected] of [
    [{ status: 'queued', conclusion: null }, null],
    [{ status: 'in_progress', conclusion: null }, 'accepted'],
    [{ status: 'completed', conclusion: 'success', output: { title: 'OK' } }, 'accepted'],
    [{ status: 'completed', conclusion: 'success', output: { title: 'AI review not needed for merge commit' } }, 'rate_limited'],
    [{ status: 'completed', conclusion: 'action_required', output: { title: 'Issues' } }, 'accepted'],
    [{ status: 'completed', conclusion: 'neutral', output: { title: 'Limit' } }, 'rate_limited'],
    [{ status: 'completed', conclusion: 'skipped', output: { title: 'Skipped' } }, 'rate_limited'],
    [{ status: 'completed', conclusion: 'failure', output: { title: 'Err' } }, 'failed'],
  ]) {
    assert.equal(classifyProviderCheckRun(run)?.outcome ?? null, expected);
  }
  const empty = { runSignatures: new Map(), commentSignatures: new Map(), reviewIds: new Set(), reactionIds: new Set() };
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[0], headSha: HEAD, checkRuns: [], comments: [{ id: 1, user: { login: 'cubic-dev-ai[bot]' }, body: 'Review limit reached' }], reviews: [], before: empty }).outcome, 'rate_limited');
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[1], headSha: HEAD, checkRuns: [], comments: [{ id: 1, user: { login: 'greptile-apps[bot]' }, body: 'You have run out of review credits' }], reviews: [], before: empty }).outcome, 'rate_limited');
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[1], headSha: HEAD, checkRuns: [], comments: [{ id: 1, user: { login: 'greptile-apps[bot]' }, body: 'Cannot review this PR right now' }], reviews: [], before: empty }), null);
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[0], headSha: HEAD, checkRuns: [], comments: [], reviews: [{ id: 2, user: { login: 'cubic-dev-ai[bot]' }, commit_id: OLD }], before: empty }), null);
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[0], headSha: HEAD, checkRuns: [], comments: [], reviews: [{ id: 2, user: { login: 'cubic-dev-ai[bot]' }, commit_id: HEAD }], before: empty }).outcome, 'accepted');
  assert.equal(inspectProviderSignals({ provider: PROVIDERS[2], headSha: HEAD, checkRuns: [], comments: [{ id: 3, user: { login: 'chatgpt-codex-connector[bot]' }, body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${OLD}","status":"completed"}} -->` }], reviews: [], before: empty }), null);
  assert.match(findAlreadyRoutedReason({ comments: [], reviews: [], checkRuns: [{ app: { slug: 'cubic-dev-ai' }, status: 'completed', conclusion: 'action_required' }], headSha: HEAD, force: false }), /already ran/);
});

test('routeReview skips cleanly when REVIEW_ROUTER_TOKEN is absent', async () => {
  const { readGithub } = makeFakeGithub();
  const result = await routeReview({
    readGithub,
    commentGithub: null,
    owner: OWNER,
    repo: REPO,
    eventName: 'check_run',
    payload: { check_run: makeCheckRun() },
  });
  assert.equal(result.status, 'skipped');
  assert.match(result.reason, /REVIEW_ROUTER_TOKEN/);
});

test('routeReview tries Cubic first and stops once Cubic accepts', async () => {
  const clock = makeClock();
  const { readGithub, commentGithub, posted } = makeFakeGithub({
    pull: makePull({ number: 100 }),
    onComment: ({ body, state }) => {
      if (body.includes('@cubic-dev-ai')) {
        state.checkRuns.push({ id: 501, app: { slug: 'cubic-dev-ai' }, status: 'in_progress', conclusion: null });
      }
    },
  });
  const result = await routeReview({
    readGithub,
    commentGithub,
    owner: OWNER,
    repo: REPO,
    eventName: 'check_run',
    payload: { check_run: makeCheckRun() },
    pollIntervalMs: 10_000,
    startTimeoutMs: 60_000,
    ...clock,
  });
  assert.equal(result.status, 'routed');
  assert.equal(result.provider, 'cubic');
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /^@cubic-dev-ai\n/);
});

test('routeReview falls back Cubic -> Greptile -> Codex and detects Codex eyes reaction', async () => {
  const clock = makeClock();
  const { readGithub, commentGithub, posted } = makeFakeGithub({
    pull: makePull({ number: 100 }),
    onComment: ({ body, state }) => {
      if (body.includes('@cubic-dev-ai')) {
        state.checkRuns.push({
          id: 501,
          app: { slug: 'cubic-dev-ai' },
          status: 'completed',
          conclusion: 'neutral',
          output: { title: 'AI review line limit reached' },
        });
      } else if (body.includes('@codex review')) {
        state.reactions.push({
          id: 901,
          user: { login: 'chatgpt-codex-connector[bot]' },
          content: 'eyes',
        });
      }
    },
  });
  const result = await routeReview({
    readGithub,
    commentGithub,
    owner: OWNER,
    repo: REPO,
    eventName: 'check_run',
    payload: { check_run: makeCheckRun() },
    pollIntervalMs: 10_000,
    startTimeoutMs: 30_000,
    ...clock,
  });
  assert.equal(result.status, 'routed');
  assert.equal(result.provider, 'codex');
  assert.equal(posted.length, 3);
  assert.deepEqual(
    result.attempts.map((a) => [a.provider, a.outcome]),
    [
      ['cubic', 'rate_limited'],
      ['greptile', 'timed_out'],
      ['codex', 'accepted'],
    ],
  );
});

test('routeReview detects in-place Codex summary comment edits', async () => {
  const clock = makeClock();
  const codexSummary = {
    id: 42,
    user: { login: 'chatgpt-codex-connector[bot]' },
    updated_at: '2026-12-12T10:00:00Z',
    body: '<!-- codex-review-state:v1 {"code_review":{"commit_sha":"old","status":"completed"}} -->',
  };
  const { readGithub, commentGithub } = makeFakeGithub({
    pull: makePull({ number: 100 }),
    comments: [codexSummary],
    onComment: ({ body, state }) => {
      if (body.includes('@codex review')) {
        state.comments[0] = {
          ...codexSummary,
          updated_at: '2026-12-12T10:05:00Z',
          body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD}","status":"in_progress"}} -->`,
        };
      }
    },
  });
  const result = await routeReview({
    readGithub,
    commentGithub,
    owner: OWNER,
    repo: REPO,
    eventName: 'workflow_dispatch',
    payload: {},
    inputs: { pr_number: '100', provider: 'codex', force: 'false' },
    pollIntervalMs: 10_000,
    startTimeoutMs: 30_000,
    ...clock,
  });
  assert.equal(result.status, 'routed');
  assert.equal(result.provider, 'codex');
});

test('routeReview looks up PR by commit SHA when check_run.pull_requests is empty', async () => {
  const clock = makeClock();
  const { readGithub, commentGithub } = makeFakeGithub({
    pull: makePull({ number: 102 }),
    commitPulls: [makePull({ number: 102 })],
    onComment: ({ state }) => {
      state.checkRuns.push({ id: 503, app: { slug: 'cubic-dev-ai' }, status: 'in_progress', conclusion: null });
    },
  });
  const result = await routeReview({
    readGithub,
    commentGithub,
    owner: OWNER,
    repo: REPO,
    eventName: 'check_run',
    payload: { check_run: makeCheckRun({ pull_requests: [] }) },
    pollIntervalMs: 10_000,
    startTimeoutMs: 60_000,
    ...clock,
  });
  assert.equal(result.status, 'routed');
  assert.equal(result.pullNumber, 102);
});

test('routeReview ignores stale heads, drafts, and fork PRs', async () => {
  const { readGithub: r1, commentGithub: c1 } = makeFakeGithub({ pull: makePull({ draft: true }) });
  const draftRes = await routeReview({
    readGithub: r1, commentGithub: c1, owner: OWNER, repo: REPO, eventName: 'check_run', payload: { check_run: makeCheckRun() },
  });
  assert.equal(draftRes.status, 'skipped');
  assert.match(draftRes.reason, /draft/);

  const { readGithub: r2, commentGithub: c2 } = makeFakeGithub({ pull: makePull({ head: { sha: HEAD, repo: { full_name: 'fork/squawk' } } }) });
  const forkRes = await routeReview({
    readGithub: r2, commentGithub: c2, owner: OWNER, repo: REPO, eventName: 'check_run', payload: { check_run: makeCheckRun() },
  });
  assert.equal(forkRes.status, 'skipped');
  assert.match(forkRes.reason, /fork/);

  const { readGithub: r3, commentGithub: c3 } = makeFakeGithub({ pull: makePull({ head: { sha: OLD, repo: { full_name: `${OWNER}/${REPO}` } } }) });
  const staleRes = await routeReview({
    readGithub: r3, commentGithub: c3, owner: OWNER, repo: REPO, eventName: 'check_run', payload: { check_run: makeCheckRun() },
  });
  assert.equal(staleRes.status, 'skipped');
  assert.match(staleRes.reason, /head moved/);
});

test('routeReview stops fallback chain if PR head moves before first attempt or mid-routing', async () => {
  let getCalls = 0;
  const firstMovePull = makePull({ number: 100 });
  const firstFake = makeFakeGithub({ pull: firstMovePull });
  firstFake.readGithub.rest.pulls.get = async () => {
    getCalls += 1;
    return { data: getCalls === 1 ? { ...firstMovePull } : { ...firstMovePull, head: { sha: OLD, repo: { full_name: `${OWNER}/${REPO}` } } } };
  };
  const beforeFirst = await routeReview({
    readGithub: firstFake.readGithub, commentGithub: firstFake.commentGithub, owner: OWNER, repo: REPO,
    eventName: 'check_run', payload: { check_run: makeCheckRun() }, pollIntervalMs: 10_000, startTimeoutMs: 20_000, ...makeClock(),
  });
  assert.equal(beforeFirst.status, 'stale');
  assert.equal(firstFake.posted.length, 0);

  const clock = makeClock();
  const livePull = makePull({ number: 100 });
  const { readGithub, commentGithub, posted } = makeFakeGithub({
    pull: livePull,
    onComment: () => { livePull.head = { sha: OLD, repo: { full_name: `${OWNER}/${REPO}` } }; },
  });
  readGithub.rest.pulls.get = async () => ({ data: { ...livePull } });
  const result = await routeReview({
    readGithub, commentGithub, owner: OWNER, repo: REPO, eventName: 'check_run',
    payload: { check_run: makeCheckRun() }, pollIntervalMs: 10_000, startTimeoutMs: 20_000, ...clock,
  });
  assert.equal(result.status, 'stale');
  assert.equal(posted.length, 1);
});

test('routeReview returns exhausted when all three providers are unavailable', async () => {
  const clock = makeClock();
  const { readGithub, commentGithub, posted } = makeFakeGithub({ pull: makePull({ number: 100 }) });
  const result = await routeReview({
    readGithub, commentGithub, owner: OWNER, repo: REPO, eventName: 'workflow_dispatch', payload: {},
    inputs: { pr_number: '100', provider: 'auto', force: 'false' }, pollIntervalMs: 10_000, startTimeoutMs: 20_000, ...clock,
  });
  assert.equal(result.status, 'exhausted');
  assert.equal(posted.length, 3);
});
