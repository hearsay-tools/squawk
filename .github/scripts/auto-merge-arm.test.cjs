'use strict';
// The arming check in .ai/skills/auto-merge/arm-check.mjs: auto-merge is armed only
// while no review thread on the pull request is unresolved, no pre-pr-review label
// holds the PR, and no review app is still reviewing the head.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const script = path.resolve(__dirname, '../../.ai/skills/auto-merge/arm-check.mjs');
const load = () => import(pathToFileURL(script).href);
const HEAD = 'a'.repeat(40);

// A GitHub fake that serves review-thread pages in order.
function threadPages(...pages) {
  const calls = [];
  return {
    calls,
    graphql: async (_query, variables) => {
      calls.push(variables);
      const nodes = pages[calls.length - 1];
      const last = calls.length === pages.length;
      return { repository: { pullRequest: { reviewThreads: {
        nodes, pageInfo: { hasNextPage: !last, endCursor: last ? null : `cursor-${calls.length}` },
      } } } };
    },
  };
}
const thread = (id, isResolved) => ({ id, isResolved });
const NOW = Date.parse('2026-12-01T12:00:00Z');
const OPENED = '2026-12-01T11:00:00Z';
const coderabbit = (status, conclusion = status === 'completed' ? 'success' : null) => ({
  app: { slug: 'coderabbitai' }, status, conclusion, created_at: '2026-12-01T11:50:00Z', latest_check_runs_count: 1,
});
const codexDone = { user: { login: 'chatgpt-codex-connector[bot]' }, updated_at: OPENED,
  body: `<!-- codex-review-state:v1 {"code_review":{"commit_sha":"${HEAD}","status":"completed"}} -->` };
// A review-apps reader (.github/scripts/review-apps.cjs) that serves fixed GitHub state.
function reader({ pull = async () => ({ head: HEAD, createdAt: OPENED, labels: [] }), suites = [coderabbit('completed')], comments = [codexDone] } = {}) {
  return { pull, suites: async (sha) => { assert.equal(sha, HEAD); return suites; }, comments: async () => comments, reactions: async () => [], events: async () => [] };
}
const args = (github, state) => ({ github, reviewedHead: HEAD, read: reader(state), owner: 'o', repo: 'r', pullNumber: 7, now: NOW });

test('arms the head when every review thread is resolved', async () => {
  const { decideArm } = await load();
  const result = await decideArm(args(threadPages([thread('t1', true), thread('t2', true)])));
  assert.deepEqual(result, { outcome: 'arm', head: HEAD, reasons: [] });
});

test('arms a pull request with no review thread and no review app signal', async () => {
  const { decideArm } = await load();
  assert.equal((await decideArm(args(threadPages([]), { suites: [], comments: [] }))).outcome, 'arm');
});

test('arms a head CodeRabbit skipped as rate limited', async () => {
  const { decideArm } = await load();
  assert.equal((await decideArm(args(threadPages([]), { suites: [coderabbit('completed', 'neutral')] }))).outcome, 'arm');
});

test('waits while CodeRabbit is queued or reviewing the head', async () => {
  const { decideArm } = await load();
  for (const status of ['queued', 'in_progress']) {
    const result = await decideArm(args(threadPages([thread('t1', true)]), { suites: [coderabbit(status)] }));
    assert.equal(result.outcome, 'wait');
    assert.deepEqual(result.reasons, ['CodeRabbit is reviewing this head: run the check again in 5 minutes']);
  }
});

test('waits while the Codex connector can still post its first review', async () => {
  const { decideArm } = await load();
  const opened = async () => ({ head: HEAD, createdAt: new Date(NOW - 30_000).toISOString(), labels: [] });
  const result = await decideArm(args(threadPages([]), { pull: opened, comments: [] }));
  assert.equal(result.outcome, 'wait');
  assert.deepEqual(result.reasons, ['Codex connector may still start: the head was pushed, or the PR opened, turned ready or asked for a review, under 2 minutes ago: run the check again in 5 minutes']);
});

test('reads the review apps before the review threads', async () => {
  const { decideArm } = await load();
  const order = [];
  const github = { graphql: async (...call) => { order.push('threads'); return threadPages([]).graphql(...call); } };
  const read = { ...reader(), suites: async () => { order.push('apps'); return []; } };
  await decideArm({ ...args(github), read });
  assert.deepEqual(order, ['apps', 'threads']);
});

test('a check suite from another app does not hold arming', async () => {
  const { decideArm } = await load();
  const other = { ...coderabbit('in_progress'), app: { slug: 'someone-else' } };
  assert.equal((await decideArm(args(threadPages([]), { suites: [other] }))).outcome, 'arm');
});

test('an unresolved thread refuses even while CodeRabbit still reviews', async () => {
  const { decideArm } = await load();
  const result = await decideArm(args(threadPages([thread('t1', false)]), { suites: [coderabbit('in_progress')] }));
  assert.equal(result.outcome, 'refuse');
});

test('refuses while one thread is unresolved, outdated or not', async () => {
  const { decideArm } = await load();
  const result = await decideArm(args(threadPages([thread('t1', true), thread('t2', false)])));
  assert.equal(result.outcome, 'refuse');
  assert.deepEqual(result.reasons, ['1 unresolved review thread: answer each one first']);
});

test('reads every page of threads before it decides', async () => {
  const { decideArm } = await load();
  const first = Array.from({ length: 100 }, (_, i) => thread(`t${i}`, true));
  const github = threadPages(first, [thread('late', false), thread('later', false)]);
  const result = await decideArm(args(github));
  assert.equal(github.calls.length, 2);
  assert.equal(github.calls[1].cursor, 'cursor-1');
  assert.deepEqual(result.reasons, ['2 unresolved review threads: answer each one first']);
});

test('refuses when the live head is not the reviewed head, before any other read', async () => {
  const { decideArm } = await load();
  const github = threadPages([]);
  const result = await decideArm(args(github, { pull: async () => ({ head: 'b'.repeat(40), createdAt: OPENED, labels: [] }) }));
  assert.equal(result.outcome, 'refuse');
  assert.deepEqual(result.reasons, [`the head is ${'b'.repeat(40)}, not the reviewed head ${HEAD}: decide again for the new head`]);
  assert.equal(github.calls.length, 0);
});

test('refuses when the head moves during the check', async () => {
  const { decideArm } = await load();
  const pulls = [{ head: HEAD, createdAt: OPENED, labels: [] }, { head: 'b'.repeat(40), createdAt: OPENED, labels: [] }];
  const result = await decideArm(args(threadPages([]), { pull: async () => pulls.shift() }));
  assert.equal(result.outcome, 'refuse');
  assert.match(result.reasons[0], /the head moved/);
});

test('refuses while the PR carries the pre-pr-review label, including when added during the check, and arms once removed', async () => {
  const { decideArm } = await load();
  const pull = (labels) => async () => ({ head: HEAD, createdAt: OPENED, labels });
  const labeled = await decideArm(args(threadPages([]), { pull: pull([{ name: 'auto-merge' }, { name: 'pre-pr-review' }]) }));
  assert.deepEqual(labeled, { outcome: 'refuse', head: HEAD,
    reasons: ['the PR carries the pre-pr-review label: arm only after the review round marks it clean'] });
  const addedDuring = [{ head: HEAD, createdAt: OPENED, labels: [] }, { head: HEAD, createdAt: OPENED, labels: [{ name: 'pre-pr-review' }] }];
  assert.equal((await decideArm(args(threadPages([]), { pull: async () => addedDuring.shift() }))).outcome, 'refuse');
  assert.equal((await decideArm(args(threadPages([]), { pull: pull([{ name: 'auto-merge' }]) }))).outcome, 'arm');
});

test('a malformed thread page is an error, not a decision', async () => {
  const { decideArm } = await load();
  await assert.rejects(decideArm(args(threadPages([{ id: 't1' }]))), /Malformed review thread/);
});

// Runs the script with a fake `gh` first on PATH. The fake answers from fixture JSON.
function runCli(t, fixture, cliArgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arm-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify(fixture));
  const fake = path.join(dir, 'gh');
  fs.writeFileSync(fake, `#!${process.execPath}
const fixture = require(${JSON.stringify(path.join(dir, 'fixture.json'))});
const argv = process.argv.slice(2);
if (fixture.fail) { process.stderr.write(fixture.fail + '\\n'); process.exit(1); }
if (argv[0] === 'repo') process.stdout.write('o/r\\n');
else if (argv[0] === 'pr') {
  if (!argv.includes('headRefOid,createdAt,labels')) process.exit(4);
  process.stdout.write(JSON.stringify({ headRefOid: fixture.head, createdAt: '2026-01-01T00:00:00Z', labels: fixture.labels ?? [] }));
}
else if (argv[1] !== 'graphql') {
  const url = argv[argv.length - 1].replace('repos/hearsay-tools/squawk/', 'repos/o/r/');
  if (url === 'repos/o/r/commits/' + fixture.head + '/check-suites?per_page=100') process.stdout.write(JSON.stringify([{ check_suites: fixture.suites ?? [] }]));
  else if (['comments', 'reactions', 'events'].some((kind) => url === 'repos/o/r/issues/7/' + kind + '?per_page=100')) process.stdout.write('[[]]');
  else if (url === 'repos/o/r/actions/workflows/review-router.yml/runs?head_sha=' + fixture.head + '&per_page=20') process.stdout.write(JSON.stringify({ workflow_runs: [] }));
  else process.exit(3);
}
else process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: {
  nodes: fixture.threads, pageInfo: { hasNextPage: false, endCursor: null } } } } } }));
`, { mode: 0o755 });
  const current = { state: 'current', observedSha: fixture.head };
  const report = {
    mode: 'local', gate: 'merge', configured: true, status: 'pass', target: { headSha: fixture.head },
    items: [
      { id: 'verification', ...current, phases: ['static', 'tests'].map(name => ({ name, ...current })) },
      { id: 'review', ...current, ...fixture.review },
    ],
  };
  fs.writeFileSync(path.join(dir, 'uv'), `#!${process.execPath}
if (!process.argv.includes('merge')) process.exit(1);
console.log(${JSON.stringify(JSON.stringify(report))});
`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'src/sdlc_tools'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/sdlc_tools/__main__.py'), '');
  return spawnSync(process.execPath, [script, ...cliArgs], {
    encoding: 'utf8', env: { ...process.env,
      GITHUB_ACTIONS: 'true', GITHUB_WORKFLOW_REF: fixture.workflow ?? '', GITHUB_JOB: 'propose',
      SDLC_TOOLS_DIR: fixture.workflow ? '' : dir, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
  });
}

test('the command prints ARM with the head and exits 0', (t) => {
  const run = runCli(t, { head: HEAD, threads: [thread('t1', true)], labels: [{ name: 'auto-merge' }] }, ['--pr', '7', '--head', HEAD]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, `ARM ${HEAD}\n`);
});

test('the command prints DO NOT ARM and exits 1 on an unresolved thread', (t) => {
  const run = runCli(t, { head: HEAD, threads: [thread('t1', false)] }, ['--pr', '7', '--head', HEAD, '--repo', 'o/r']);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, 'DO NOT ARM\n- 1 unresolved review thread: answer each one first\n');
});

test('the command prints WAIT and exits 1 while CodeRabbit reviews the head', (t) => {
  const suites = [{ ...coderabbit('in_progress'), created_at: new Date().toISOString() }];
  const run = runCli(t, { head: HEAD, threads: [], suites }, ['--pr', '7', '--head', HEAD]);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, 'WAIT\n- CodeRabbit is reviewing this head: run the check again in 5 minutes\n'
    + '- Codex connector may still start: the head was pushed, or the PR opened, turned ready or asked for a review, under 2 minutes ago: run the check again in 5 minutes\n');
});

test('the command prints DO NOT ARM and exits 1 while the pre-pr-review label is present', (t) => {
  const run = runCli(t, { head: HEAD, threads: [], labels: [{ name: 'auto-merge' }, { name: 'pre-pr-review' }] },
    ['--pr', '7', '--head', HEAD]);
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.stdout, 'DO NOT ARM\n- the PR carries the pre-pr-review label: arm only after the review round marks it clean\n');
});

test('the command exits 2 when gh fails or the number is missing', (t) => {
  const failed = runCli(t, { fail: 'HTTP 502' }, ['--pr', '7', '--head', HEAD]);
  assert.equal(failed.status, 2);
  assert.equal(failed.stdout, 'DO NOT ARM\n- the check failed: HTTP 502\n');
  const missing = runCli(t, { head: HEAD, threads: [] }, ['--pr', 'seven', '--head', HEAD]);
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /pass --pr <number>/);
  const noHead = runCli(t, { head: HEAD, threads: [] }, ['--pr', '7']);
  assert.equal(noHead.status, 2);
  assert.match(noHead.stdout, /pass --head <the reviewed 40-character sha>/);
});

test('native success without an independent review of this exact head cannot arm', (t) => {
  for (const review of [{ state: 'fixes-after-review' }, { state: 'stale' }, { observedSha: 'b'.repeat(40) }]) {
    const run = runCli(t, { head: HEAD, threads: [], review }, ['--pr', '7', '--head', HEAD]);
    assert.equal(run.status, 2, run.stdout);
    assert.match(run.stdout, /DO NOT ARM.*\n.*review/);
  }
});

test('publish permits pending review but never absent, stale or unconfigured verification', async () => {
  const { requireEvidence } = await import(pathToFileURL(path.join(path.dirname(script), 'evidence.mjs')).href);
  const current = { state: 'current', observedSha: HEAD };
  const phases = ['static', 'tests'].map(name => ({ name, ...current }));
  const report = {
    mode: 'local', gate: 'publish', status: 'pass', configured: true, target: { headSha: HEAD },
    items: [{ id: 'verification', ...current, phases }, { id: 'review', state: 'pending' }],
  };
  requireEvidence(report, 'publish', HEAD);
  assert.throws(() => requireEvidence({ ...report, configured: false }, 'publish', HEAD));
  assert.throws(() => requireEvidence(report, 'publish', 'b'.repeat(40)));
  phases[1].state = 'blocked';
  assert.throws(() => requireEvidence(report, 'publish', HEAD));
  phases.pop();
  assert.throws(() => requireEvidence(report, 'publish', HEAD));
});

test('only the main duration refresh job uses the GitHub guard without delivery receipts', t => {
  const workflow = 'hearsay-tools/squawk/.github/workflows/refresh-test-durations.yml@refs/heads/main';
  const args = ['--pr', '7', '--head', HEAD, '--repo', 'hearsay-tools/squawk'];
  const fixture = { head: HEAD, threads: [], workflow };
  const refresh = runCli(t, fixture, args);
  assert.equal(refresh.status, 0, refresh.stdout);
  assert.equal(runCli(t, { ...fixture, labels: ['pre-pr-review'] }, args).status, 1);
  const other = runCli(t, { ...fixture, workflow: workflow.replace('main', 'topic') }, args);
  assert.equal(other.status, 2);
  assert.match(other.stdout, /invalid SDLC_TOOLS_DIR/);
});
