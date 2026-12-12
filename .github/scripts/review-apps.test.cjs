'use strict';
// review-apps.cjs: whether a review app can still post on a pull request's head, read
// from the signals each app leaves on GitHub.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readReviewApps, decideReviews, START_GRACE_MS, STALL_MS, ROUTER_STEP_WINDOW_MS, ROUTER_START_GRACE_MS } = require('./review-apps.cjs');
const { formatTriggerComment } = require('./review-router.cjs');

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const CODEX = 'chatgpt-codex-connector[bot]';

const suite = (status, conclusion, { age = 60_000, runs = 1, slug = 'coderabbitai' } = {}) => ({
  app: { slug }, status, conclusion, created_at: ago(age), latest_check_runs_count: runs,
});
const codexComment = (sha, status, { age = 60_000, login = CODEX } = {}) => ({
  user: { login }, updated_at: ago(age),
  body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${sha}","status":"${status}"},"security_review":{"commit_sha":null,"status":null}} -->\nSummary`,
});
const eyes = (age = 30_000) => ({ user: { login: CODEX }, content: 'eyes', created_at: ago(age) });

function reader({ suites = [], comments = [], reactions = [], events = [], routerRuns = [], pulls } = {}) {
  const queue = pulls ?? [{ head: HEAD, createdAt: ago(3_600_000) }];
  return {
    pull: async () => (queue.length > 1 ? queue.shift() : queue[0]),
    suites: async (sha) => { assert.equal(sha, HEAD); return suites; },
    comments: async () => comments,
    reactions: async () => reactions,
    events: async () => events,
    routerRuns: async (sha) => { assert.equal(sha, HEAD); return routerRuns; },
  };
}
async function appState(name, state, pull = { head: HEAD, createdAt: ago(3_600_000) }) {
  const apps = await readReviewApps({ read: reader(state), pull, now: NOW });
  const { name: _name, ...rest } = apps.find((app) => app.name === name);
  return rest;
}

test('CodeRabbit: a completed suite settles the head, and a neutral one says no review comes', async () => {
  assert.deepEqual(await appState('CodeRabbit', { suites: [suite('completed', 'neutral')] }), { reviewing: false,
    reason: 'skipped this head (rate limited or not reviewable); Review Router may request a fallback' });
  assert.deepEqual(await appState('CodeRabbit', { suites: [suite('completed', 'success')] }),
    { reviewing: false, reason: 'finished reviewing this head (success)' });
});

test('CodeRabbit: a queued or running suite is reviewing until it is stuck', async () => {
  for (const status of ['queued', 'in_progress']) {
    assert.equal((await appState('CodeRabbit', { suites: [suite(status, null)] })).reviewing, true);
  }
  assert.equal((await appState('CodeRabbit', { suites: [suite('queued', null, { runs: 0, age: START_GRACE_MS - 1 })] })).reviewing, true);
  assert.deepEqual(await appState('CodeRabbit', { suites: [suite('queued', null, { runs: 0, age: START_GRACE_MS + 1 })] }),
    { reviewing: false, reason: 'never started on this head' });
  assert.deepEqual(await appState('CodeRabbit', { suites: [suite('in_progress', null, { age: STALL_MS + 1 })] }),
    { reviewing: false, reason: 'stuck: its check suite has not completed in an hour' });
});

test('CodeRabbit: only its own latest suite counts', async () => {
  assert.deepEqual(await appState('CodeRabbit', { suites: [suite('in_progress', null, { slug: 'someone-else' })] }),
    { reviewing: false, reason: 'no check suite on this head' });
  const suites = [suite('in_progress', null, { age: 120_000 }), suite('completed', 'neutral', { age: 30_000 })];
  assert.equal((await appState('CodeRabbit', { suites })).reviewing, false);
});

test('Codex: no review state is pending only in the first minutes after the PR opens', async () => {
  const fresh = { head: HEAD, createdAt: ago(START_GRACE_MS - 1) };
  assert.deepEqual(await appState('Codex connector', {}, fresh),
    { reviewing: true, reason: 'may still start: the head was pushed, or the PR opened, turned ready or asked for a review, under 2 minutes ago' });
  assert.deepEqual(await appState('Codex connector', {}), { reviewing: false, reason: 'posted no review on this PR' });
  assert.deepEqual(await appState('Codex connector', { reactions: [eyes()] }), { reviewing: true, reason: 'is reviewing' });
});

test('Codex: a completed review settles every head, including heads pushed after it', async () => {
  assert.deepEqual(await appState('Codex connector', { comments: [codexComment(HEAD, 'completed')] }),
    { reviewing: false, reason: 'finished reviewing this head' });
  assert.deepEqual(await appState('Codex connector', { comments: [codexComment(OLD, 'completed')] }),
    { reviewing: false, reason: `reviewed ${OLD.slice(0, 9)}; it started no review of this head` });
});

test('Codex: a running review is pending until it is stuck, and the 👀 reaction counts as running', async () => {
  assert.equal((await appState('Codex connector', { comments: [codexComment(HEAD, 'in_progress')] })).reviewing, true);
  assert.equal((await appState('Codex connector', { comments: [codexComment(HEAD, 'completed')], reactions: [eyes()] })).reviewing, true);
  assert.equal((await appState('Codex connector', { comments: [codexComment(HEAD, 'in_progress', { age: STALL_MS + 1 })] })).reviewing, false);
});

test('Codex: a PR turned ready or a review request restarts the start allowance', async () => {
  const old = codexComment(OLD, 'completed', { age: 3_600_000 });
  const ready = { event: 'ready_for_review', created_at: ago(30_000) };
  assert.deepEqual(await appState('Codex connector', { events: [ready] }), { reviewing: true,
    reason: 'may still start: the head was pushed, or the PR opened, turned ready or asked for a review, under 2 minutes ago' });
  assert.equal((await appState('Codex connector', { comments: [old], events: [ready] })).reviewing, true);
  const request = { user: { login: 'owner' }, created_at: ago(30_000), body: '@codex review' };
  assert.equal((await appState('Codex connector', { comments: [old, request] })).reviewing, true);
  const answered = codexComment(HEAD, 'completed', { age: 10_000 });
  assert.equal((await appState('Codex connector', { comments: [request, answered], events: [ready] })).reviewing, false);
  const stale = { event: 'ready_for_review', created_at: ago(START_GRACE_MS + 1) };
  assert.equal((await appState('Codex connector', { comments: [old], events: [stale] })).reviewing, false);
});

test('Codex: a push of the head restarts the start allowance, for a connector that reviews each push', async () => {
  const old = codexComment(OLD, 'completed', { age: 3_600_000 });
  const pushed = (age) => [suite('completed', 'neutral', { age })];
  assert.equal((await appState('Codex connector', { comments: [old], suites: pushed(30_000) })).reviewing, true);
  const done = codexComment(HEAD, 'completed', { age: 300_000 });
  const laterSuite = [...pushed(600_000), suite('completed', 'success', { age: 30_000, slug: 'github-actions' })];
  assert.equal((await appState('Codex connector', { comments: [done], suites: laterSuite })).reviewing, false);
  assert.deepEqual(await appState('Codex connector', { comments: [old], suites: pushed(START_GRACE_MS + 1) }),
    { reviewing: false, reason: `reviewed ${OLD.slice(0, 9)}; it started no review of this head` });
});

test('Codex: the 👀 reaction keeps its own clock, beside a summary or without one', async () => {
  const oldSummary = codexComment(OLD, 'completed', { age: STALL_MS + 1 });
  assert.equal((await appState('Codex connector', { comments: [oldSummary], reactions: [eyes()] })).reviewing, true);
  assert.deepEqual(await appState('Codex connector', { reactions: [eyes(STALL_MS + 1)] }), { reviewing: false, reason: 'posted no review on this PR' });
});

test('Codex: a state comment from another author is ignored, and a malformed one is an error', async () => {
  const forged = codexComment(HEAD, 'in_progress', { login: 'someone' });
  assert.deepEqual(await appState('Codex connector', { comments: [forged] }), { reviewing: false, reason: 'posted no review on this PR' });
  const malformed = { ...codexComment(HEAD, 'completed'), body: '<!-- codex-review-state:v1 {nope} -->' };
  await assert.rejects(appState('Codex connector', { comments: [malformed] }), /Malformed Codex review state/);
});

// A GitHub fake that serves one page of review threads.
const threads = (...nodes) => ({ graphql: async () => ({ repository: { pullRequest: { reviewThreads: {
  nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } }) });
const settledState = { suites: [suite('completed', 'neutral', { age: 600_000 })], comments: [codexComment(OLD, 'completed')] };
const decide = (github, state) => decideReviews({ github, read: reader(state), owner: 'o', repo: 'r', pullNumber: 7, now: NOW });

test('the verdict is settled only with no app reviewing and no unresolved thread', async () => {
  const settled = await decide(threads({ id: 't1', isResolved: true }), settledState);
  assert.equal(settled.outcome, 'settled');
  assert.equal(settled.lines.at(-1), '0 unresolved review threads');
  assert.equal((await decide(threads(), { ...settledState, suites: [suite('in_progress', null)] })).outcome, 'pending');
  const open = await decide(threads({ id: 't1', isResolved: false }), { ...settledState, suites: [suite('in_progress', null)] });
  assert.equal(open.outcome, 'threads');
  assert.equal(open.lines.at(-1), '1 unresolved review thread');
});

test('the apps are read before the threads, and a head that moves meanwhile is an error', async () => {
  const order = [];
  const read = { ...reader(settledState), suites: async () => { order.push('apps'); return []; } };
  const github = { graphql: async (...call) => { order.push('threads'); return threads().graphql(...call); } };
  await decideReviews({ github, read, owner: 'o', repo: 'r', pullNumber: 7, now: NOW });
  assert.deepEqual(order, ['apps', 'threads']);
  const moving = reader({ ...settledState, pulls: [{ head: HEAD, createdAt: ago(3_600_000) }, { head: OLD, createdAt: ago(3_600_000) }] });
  await assert.rejects(decideReviews({ github: threads(), read: moving, owner: 'o', repo: 'r', pullNumber: 7, now: NOW }), /the head moved/);
});

// Runs the command with a fake `gh` first on PATH, answering from a fixture.
function runCli(t, fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-apps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify(fixture));
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const f = require(${JSON.stringify(path.join(dir, 'fixture.json'))});
const argv = process.argv.slice(2), url = argv[argv.length - 1];
const out = (value) => process.stdout.write(JSON.stringify(value));
if (f.fail) { process.stderr.write(f.fail + '\\n'); process.exit(1); }
if (argv[0] === 'pr') out({ headRefOid: '${HEAD}', createdAt: '2026-01-01T00:00:00Z', labels: [] });
else if (argv[1] === 'graphql') out({ data: { repository: { pullRequest: { reviewThreads: { nodes: f.threads, pageInfo: { hasNextPage: false } } } } } });
else if (url.includes('/check-suites')) out([{ check_suites: f.suites }]);
else if (url.includes('/comments')) out([f.comments]);
else if (url.includes('/reactions') || url.includes('/events')) out([[]]);
else if (url.includes('/actions/workflows/review-router.yml/runs')) out({ workflow_runs: [] });
else process.exit(3);
`, { mode: 0o755 });
  return spawnSync(process.execPath, [path.join(__dirname, 'review-apps.cjs'), '--pr', '7', '--repo', 'o/r'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
  });
}

test('Cubic and Greptile report check-suite state on the head', async () => {
  assert.deepEqual(await appState('Cubic', { suites: [suite('in_progress', null, { slug: 'cubic-dev-ai' })] }),
    { reviewing: true, reason: 'is reviewing this head' });
  assert.deepEqual(await appState('Cubic', { suites: [suite('completed', 'neutral', { slug: 'cubic-dev-ai' })] }),
    { reviewing: false, reason: 'skipped this head (rate limited or not reviewable)' });
  assert.deepEqual(await appState('Greptile', { suites: [suite('completed', 'success', { slug: 'greptile-apps' })] }),
    { reviewing: false, reason: 'finished reviewing this head (success)' });
  assert.deepEqual(await appState('Greptile', { suites: [suite('queued', null, { slug: 'greptile-apps', runs: 0, age: START_GRACE_MS + 1 })] }),
    { reviewing: false, reason: 'never started on this head' });
});

test('Review router holds settlement pending after CodeRabbit rate limit and between fallback attempts', async () => {
  const routed = (id, { age = 60_000, assoc = 'OWNER' } = {}) => ({
    user: { login: 'owner' }, author_association: assoc, created_at: ago(age),
    body: formatTriggerComment({ id, mention: `@${id}` }, HEAD),
  });
  assert.equal((await appState('Review router', { suites: [suite('completed', 'neutral', { age: 30_000 })] })).reviewing, true);
  assert.equal((await appState('Review router', { suites: [suite('completed', 'neutral', { age: ROUTER_START_GRACE_MS + 1 })] })).reviewing, false);
  assert.equal((await appState('Review router', {
    suites: [suite('completed', 'neutral', { age: ROUTER_START_GRACE_MS + 60_000 })],
    routerRuns: [{ status: 'queued', head_sha: HEAD, created_at: ago(ROUTER_START_GRACE_MS + 30_000) }],
  })).reviewing, true);
  assert.equal((await appState('Review router', {
    suites: [suite('completed', 'neutral', { age: ROUTER_START_GRACE_MS + 60_000 })],
    routerRuns: [{ status: 'in_progress', head_sha: HEAD, created_at: ago(ROUTER_START_GRACE_MS + 30_000) }],
  })).reviewing, true);
  assert.equal((await appState('Review router', {
    suites: [suite('completed', 'neutral', { age: ROUTER_START_GRACE_MS + 60_000 })],
    routerRuns: [{ status: 'completed', head_sha: HEAD, created_at: ago(ROUTER_START_GRACE_MS + 30_000) }],
  })).reviewing, false);
  assert.equal((await appState('Review router', { comments: [routed('cubic', { assoc: 'NONE' })] })).reviewing, false);
  assert.equal((await appState('Review router', { suites: [suite('completed', 'neutral', { age: 600_000 })], comments: [routed('cubic')] })).reviewing, true);
  assert.equal((await appState('Review router', {
    suites: [suite('completed', 'neutral', { age: 600_000 }), suite('completed', 'failure', { slug: 'cubic-dev-ai' })],
    comments: [routed('cubic', { age: 120_000 }), routed('greptile', { age: 30_000 })],
  })).reviewing, true);
  assert.equal((await appState('Review router', {
    comments: [codexComment(HEAD, 'completed', { age: 120_000 }), routed('cubic', { age: 30_000 })],
  })).reviewing, true);
  assert.equal((await appState('Review router', {
    suites: [suite('completed', 'success', { slug: 'cubic-dev-ai', age: 30_000 })], comments: [routed('cubic', { age: 60_000 })],
  })).reviewing, false);
  assert.equal((await appState('Review router', { comments: [routed('codex', { age: ROUTER_STEP_WINDOW_MS + 1 })] })).reviewing, false);
});

test('the command prints SETTLED with each app and exits 0', (t) => {
  const run = runCli(t, { threads: [], suites: [suite('completed', 'neutral')], comments: [codexComment(OLD, 'completed')] });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `SETTLED ${HEAD}
- CodeRabbit skipped this head (rate limited or not reviewable); Review Router may request a fallback
- Cubic no check suite on this head
- Greptile no check suite on this head
- Codex connector reviewed ${OLD.slice(0, 9)}; it started no review of this head
- Review router did not route this head
- 0 unresolved review threads
No review app can post on this head. Stop watching for reviews; run this again after the next push.
`);
});

test('the command prints PENDING and exits 1 while an app reviews, and exits 2 on an error', (t) => {
  const pending = runCli(t, { threads: [], suites: [{ ...suite('in_progress', null), created_at: new Date().toISOString() }], comments: [] });
  assert.equal(pending.status, 1, pending.stderr);
  assert.match(pending.stdout, new RegExp(`^PENDING ${HEAD}\\n- CodeRabbit is reviewing this head\\n`));
  assert.match(pending.stdout, /Run this again in 5 minutes with a timer wait/);
  const failed = runCli(t, { fail: 'HTTP 502' });
  assert.equal(failed.status, 2);
  assert.equal(failed.stdout, 'ERROR\n- the check failed: HTTP 502\n');
});
