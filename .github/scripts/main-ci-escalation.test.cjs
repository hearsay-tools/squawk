'use strict';

// Guards the 60-minute owner mention and the missing Squeal ref warning
// (hearsay-tools/cezarion#3293).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('yaml');
const { escalateMainCiFailures, MARKER, recoveryMarkerFor } = require('./main-ci-escalation.cjs');
const { squealRefWarning } = require('./squeal-ref-warning.cjs');

const repoRoot = path.join(__dirname, '..', '..');
const workflow = (name) => yaml.parse(fs.readFileSync(path.join(repoRoot, '.github', 'workflows', name), 'utf8'));
const NOW = Date.parse('2026-11-12T12:00:00Z');
const minutesAgo = (m) => new Date(NOW - m * 60000).toISOString();

// A fake GitHub: open issues carry their comments; closed ones never come back from the list.
// `green` is the newest passing CI push run on main.
function fake({
  issues,
  green,
  pulls = [],
  prRuns = {},
  runJobs = {},
  commitPulls = [],
  failPatch = false,
  failPrComment = null,
  admins = [{ login: 'wjarka', type: 'User', permissions: { admin: true } }],
}) {
  const posted = [];
  const runReads = [];
  const pullReads = [];
  const allTargets = () => [...issues, ...pulls];
  const github = {
    async paginate(route, args) {
      if (route.includes('/collaborators')) { assert.equal(args.permission, 'admin'); return admins; }
      if (route.includes('/comments')) return allTargets().find((i) => i.number === args.issue_number)?.comments ?? [];
      assert.equal(args.labels, 'main-ci-failure');
      assert.equal(args.state, 'open');
      return issues.filter((i) => i.state !== 'closed');
    },
    async request(route, args) {
      if (route === 'GET /repos/{owner}/{repo}/issues') {
        assert.equal(args.labels, 'main-ci-failure');
        assert.equal(args.state, 'closed');
        return { data: issues.filter((i) => i.state === 'closed') };
      }
      if (route === 'GET /repos/{owner}/{repo}/pulls') {
        pullReads.push(args);
        return { data: pulls.filter((p) => p.state !== 'closed') };
      }
      if (route === 'GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls') {
        return { data: commitPulls };
      }
      if (route === 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs') {
        return { data: { jobs: runJobs[args.run_id] ?? [] } };
      }
      if (route.includes('/actions/workflows/')) {
        runReads.push(args);
        if (args.head_sha) {
          return { data: { workflow_runs: prRuns[args.head_sha] ?? [] } };
        }
        return { data: { workflow_runs: green ? [green] : [] } };
      }
      if (route.startsWith('PATCH ')) {
        if (failPatch) { failPatch = false; throw new Error('close failed'); }
        Object.assign(issues.find((i) => i.number === args.issue_number), { state: args.state, state_reason: args.state_reason });
        return;
      }
      assert.match(route, /^POST .*comments$/);
      if (failPrComment) {
        const failure = failPrComment(args);
        if (failure instanceof Error) throw failure;
        if (failure) throw Object.assign(new Error('comment failed'), { status: typeof failure === 'number' ? failure : 500 });
      }
      posted.push(args);
      const target = allTargets().find((i) => i.number === args.issue_number);
      target.comments = [...(target.comments ?? []), { user: { login: 'github-actions[bot]' }, body: args.body }];
    },
  };
  return { github, posted, runReads, pullReads };
}
const run = (f, extra = {}) => escalateMainCiFailures({ github: f.github, owner: 'o', repo: 'r', now: NOW, ...extra });

test('a summary open for 60 minutes gets one owner mention, and a later run adds none', async () => {
  const f = fake({ issues: [{ number: 1, created_at: minutesAgo(60) }, { number: 2, created_at: minutesAgo(59) }] });
  assert.deepEqual((await run(f)).mentioned, [1]);
  assert.match(f.posted[0].body, /^@wjarka /);
  assert.ok(f.posted[0].body.includes(MARKER));
  assert.deepEqual((await run(f)).mentioned, []);
  assert.equal(f.posted.length, 1);
});

// Summaries stayed open after main was green (hearsay-tools/squawk#1946,
// hearsay-tools/squawk#3425, hearsay-tools/squawk#3466).
const summary = (number, run, attempt = 1) => ({ number, created_at: minutesAgo(90), body: `<!-- cez-main-ci-attempt:v1:o/r:${run}:${attempt} -->\n\nRepair` });
test('a summary closes once a later main CI run or attempt passed; its members are not touched', async () => {
  const green = { id: 20, run_attempt: 2, head_sha: 'a'.repeat(40), html_url: 'https://github.com/o/r/actions/runs/20' };
  const issues = [summary(1, 10), summary(2, 20), summary(3, 20, 2), summary(4, 30), { number: 5, created_at: minutesAgo(90), body: 'A legacy report' },
    { ...summary(6, 10), labels: [{ name: 'main-ci-failure' }, { name: 'do-not-close' }] }];
  const f = fake({ issues, green });
  const result = await run(f);
  assert.deepEqual(result.closed, [1, 2]);
  assert.deepEqual(issues.map((i) => i.state ?? 'open'), ['closed', 'closed', 'open', 'open', 'open', 'open']);
  assert.equal(issues[0].state_reason, 'completed');
  assert.match(f.posted[0].body, /^Main CI passed after this attempt: \[run 20 attempt 2\]/);
  assert.deepEqual(f.runReads.map((a) => [a.workflow_id, a.branch, a.event, a.status]), [['ci.yml', 'main', 'push', 'success']]);
  assert.deepEqual(result.mentioned, [3, 4, 5, 6]);
});

test('a close that failed after its comment retries without a second comment', async () => {
  const issues = [summary(1, 10)];
  const f = fake({ issues, green: { id: 20, run_attempt: 1, head_sha: 'a'.repeat(40), html_url: 'u' }, failPatch: true });
  await assert.rejects(run(f), /close failed/);
  assert.deepEqual((await run(f)).closed, [1]);
  assert.equal(issues[0].state, 'closed');
  assert.equal(f.posted.length, 1);
});

test('without an open summary the run list is not read', async () => {
  const f = fake({ issues: [{ number: 6, created_at: minutesAgo(90), body: 'A legacy report' }] });
  await run(f);
  assert.deepEqual(f.runReads, []);
});

test('a closed summary gets no mention', async () => {
  const f = fake({ issues: [{ number: 3, created_at: minutesAgo(600), state: 'closed' }] });
  assert.deepEqual((await run(f)).mentioned, []);
  assert.equal(f.posted.length, 0);
});

test('a pull request with the label is never mentioned', async () => {
  const f = fake({ issues: [{ number: 4, created_at: minutesAgo(600), pull_request: {} }] });
  assert.deepEqual((await run(f)).mentioned, []);
});

test('no admin to mention fails before any write', async () => {
  const f = fake({ issues: [{ number: 5, created_at: minutesAgo(600) }], admins: [{ login: 'bot', type: 'Bot', permissions: { admin: true } }] });
  await assert.rejects(run(f), /No repository admin/);
  assert.equal(f.posted.length, 0);
});

test('the Squeal ref warning appears only when the ref is missing', async () => {
  const sha = 'a'.repeat(40);
  const ask = (impl) => squealRefWarning({ github: { request: impl }, owner: 'o', repo: 'r', sha });
  assert.equal((await ask(async (route, args) => { assert.equal(args.ref, `squeal/${sha}`); return {}; })).warning, undefined);
  const missing = await ask(async () => { throw Object.assign(new Error('x'), { status: 404 }); });
  assert.equal(missing.state, 'missing');
  assert.ok(missing.warning.includes(`refs/squeal/${sha}`));
  assert.equal((await ask(async () => { throw Object.assign(new Error('x'), { status: 500 }); })).state, 'unknown');
  assert.equal((await squealRefWarning({ github: {}, owner: 'o', repo: 'r', sha: 'nope' })).state, 'invalid');
});

// The merge group publishes the ref beside the merge, so the push run looks again before it warns.
test('the Squeal ref check waits for a late ref and warns only after its bound', async () => {
  const sha = 'b'.repeat(40);
  const clock = () => {
    let t = 0;
    const slept = [];
    return { slept, now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } };
  };
  const notFound = () => { throw Object.assign(new Error('x'), { status: 404 }); };
  let calls = 0;
  const late = clock();
  const found = await squealRefWarning({ github: { request: async () => { calls += 1; if (calls < 4) notFound(); return {}; } },
    owner: 'o', repo: 'r', sha, waitMs: 600_000, everyMs: 15_000, ...late });
  assert.deepEqual(found, { state: 'present' });
  assert.deepEqual(late.slept, [15_000, 15_000, 15_000]);
  const never = clock();
  const missing = await squealRefWarning({ github: { request: async () => notFound() }, owner: 'o', repo: 'r', sha, waitMs: 40_000, everyMs: 15_000, ...never });
  assert.equal(missing.state, 'missing');
  assert.deepEqual(never.slept, [15_000, 15_000, 10_000], 'the last sleep ends at the bound');
  assert.match(missing.warning, /does not exist 40 seconds after this check started/);
  const broken = clock();
  assert.equal((await squealRefWarning({ github: { request: async () => { throw Object.assign(new Error('x'), { status: 500 }); } }, owner: 'o', repo: 'r', sha, waitMs: 600_000, ...broken })).state, 'unknown');
  assert.deepEqual(broken.slept, [], 'an unreadable ref is reported at once');
});

test('closing a green summary notifies eligible open red PRs once with repair link and update-branch command', async () => {
  const greenSha = 'a'.repeat(40);
  const green = { id: 20, run_attempt: 1, head_sha: greenSha, created_at: minutesAgo(10), html_url: 'https://github.com/o/r/actions/runs/20' };
  const pr = (number, sha, overrides = {}) => ({
    number, state: 'open', draft: false, locked: false, base: { ref: 'main' }, head: { sha }, comments: [], ...overrides,
  });
  const prRun = (id, sha, conclusion, createdMinutesAgo, event = 'pull_request') => ({
    id, event, status: 'completed', conclusion, head_sha: sha, created_at: minutesAgo(createdMinutesAgo), html_url: `https://github.com/o/r/actions/runs/${id}`,
  });
  const pulls = [
    pr(101, '1'.repeat(40), { comments: [{ user: { login: 'random-user' }, body: recoveryMarkerFor(green) }] }), // spoofed marker ignored
    pr(102, '2'.repeat(40)), // green PR -> skip
    pr(103, '3'.repeat(40), { draft: true }), // draft PR -> skip
    pr(104, '4'.repeat(40)), // failed AFTER green started -> skip
    pr(105, '5'.repeat(40)), // stale PR failed 24h ago -> skip
    pr(106, '6'.repeat(40), { locked: true }), // locked PR -> skip
    pr(107, '7'.repeat(40)), // unrelated PR failure (complexity only) -> skip
  ];
  const prRuns = {
    ['1'.repeat(40)]: [prRun(15, '1'.repeat(40), 'failure', 40)],
    ['2'.repeat(40)]: [prRun(16, '2'.repeat(40), 'success', 35)],
    ['4'.repeat(40)]: [prRun(25, '4'.repeat(40), 'failure', 5)],
    ['5'.repeat(40)]: [prRun(5, '5'.repeat(40), 'failure', 24 * 60)],
    ['7'.repeat(40)]: [prRun(17, '7'.repeat(40), 'failure', 30)],
  };
  const runJobs = {
    10: [{ name: 'Vitest shard 3/8', conclusion: 'failure' }, { name: 'Unit, build, E2E, and package', conclusion: 'failure' }],
    11: [{ name: 'Vitest shard 3/8', conclusion: 'failure' }, { name: 'Unit, build, E2E, and package', conclusion: 'failure' }],
    15: [{ name: 'Vitest shard 5/8', conclusion: 'failure' }, { name: 'Unit, build, E2E, and package', conclusion: 'failure' }],
    17: [{ name: 'Check function complexity', conclusion: 'failure' }, { name: 'Unit, build, E2E, and package', conclusion: 'failure' }],
  };
  const commitPulls = [{ number: 99, merged_at: minutesAgo(11), merge_commit_sha: greenSha, base: { ref: 'main' }, body: 'Closes o/r#1', html_url: 'https://github.com/o/r/pull/99' }];
  const issues = [summary(1, 10)];
  const f = fake({ issues, green, pulls, prRuns, runJobs, commitPulls });
  const first = await run(f);
  assert.deepEqual(first.closed, [1]);
  assert.deepEqual(first.notified, [101]);
  const prComment = f.posted.find((p) => p.issue_number === 101);
  assert.ok(prComment, 'eligible red PR receives a recovery comment');
  assert.ok(prComment.body.includes(recoveryMarkerFor(green)));
  assert.ok(prComment.body.includes('o/r#99'));
  assert.ok(prComment.body.includes('gh api -X PUT repos/o/r/pulls/101/update-branch'));
  assert.ok(prComment.body.includes('git fetch origin main && git rebase origin/main'));
  // Re-opening another summary for the same green recovery never duplicates PR 101's comment.
  issues.push(summary(2, 11));
  const second = await run(f);
  assert.deepEqual(second.closed, [2]);
  assert.deepEqual(second.notified, []);
  assert.equal(f.posted.filter((p) => p.issue_number === 101).length, 1);
});

test('partial recovery notification failure retries idempotently without spamming or dropping PRs', async () => {
  const green = { id: 20, run_attempt: 1, head_sha: 'c'.repeat(40), created_at: minutesAgo(10), html_url: 'https://github.com/o/r/actions/runs/20' };
  const pulls = [
    { number: 201, state: 'open', draft: false, locked: false, base: { ref: 'main' }, head: { sha: 'd'.repeat(40) }, comments: [] },
    { number: 202, state: 'open', draft: false, locked: false, base: { ref: 'main' }, head: { sha: 'e'.repeat(40) }, comments: [] },
  ];
  const prRuns = {
    ['d'.repeat(40)]: [{ id: 15, event: 'pull_request', status: 'completed', conclusion: 'failure', head_sha: 'd'.repeat(40), created_at: minutesAgo(30), html_url: 'https://github.com/o/r/actions/runs/15' }],
    ['e'.repeat(40)]: [{ id: 16, event: 'pull_request', status: 'completed', conclusion: 'failure', head_sha: 'e'.repeat(40), created_at: minutesAgo(25), html_url: 'https://github.com/o/r/actions/runs/16' }],
  };
  let failOnce = true;
  const issues = [summary(1, 10), summary(9, 30)]; // summary 9 stays red past 60 min
  const f = fake({
    issues, green, pulls, prRuns,
    failPrComment: (args) => {
      if (args.issue_number === 202 && failOnce) { failOnce = false; return true; }
      return false;
    },
  });
  await assert.rejects(run(f), /comment failed/);
  assert.equal(issues[0].state, undefined, 'summary stays open until transient notification error clears');
  assert.ok(f.posted.some((p) => p.issue_number === 9 && p.body.includes(MARKER)), 'unrelated red summary still escalates');
  assert.equal(f.posted.filter((p) => p.issue_number === 201).length, 1);
  const retry = await run(f);
  assert.deepEqual(retry.closed, [1]);
  assert.deepEqual(retry.notified, [202]);
  assert.equal(f.posted.filter((p) => p.issue_number === 201).length, 1, 'no duplicate on retry');
  assert.equal(f.posted.filter((p) => p.issue_number === 202).length, 1);
});

test('recovery notifications enforce the bounded cap and fall back when no repair PR is found', async () => {
  const green = { id: 20, run_attempt: 1, head_sha: 'f'.repeat(40), created_at: minutesAgo(10), html_url: 'https://github.com/o/r/actions/runs/20' };
  const pulls = [301, 302, 303].map((n) => ({
    number: n, state: 'open', draft: false, locked: false, base: { ref: 'main' }, head: { sha: String(n).padEnd(40, '0') }, comments: [],
  }));
  const prRuns = Object.fromEntries(pulls.map((p, idx) => [
    p.head.sha,
    [{ id: 10 + idx, event: 'pull_request', status: 'completed', conclusion: 'failure', head_sha: p.head.sha, created_at: minutesAgo(30), html_url: `https://github.com/o/r/actions/runs/${10 + idx}` }],
  ]));
  const unrelatedMerge = [{ number: 88, merged_at: minutesAgo(11), merge_commit_sha: green.head_sha, base: { ref: 'main' }, body: 'Unrelated feature', html_url: 'https://github.com/o/r/pull/88' }];
  const f = fake({ issues: [summary(1, 10)], green, pulls, prRuns, commitPulls: unrelatedMerge });
  const batch1 = await run(f, { maxNotify: 2 });
  assert.deepEqual(batch1.notified, [301, 302]);
  assert.deepEqual(batch1.closed, [], 'summary stays open while eligible PRs remain beyond maxNotify');
  const body = f.posted.find((p) => p.issue_number === 301).body;
  assert.match(body, /Main CI on `main` is green again after \[run 20 attempt 1\]/);
  assert.ok(!body.includes('repaired by'), 'falls back cleanly without a repair PR link');
  const batch2 = await run(f, { maxNotify: 2 });
  assert.deepEqual(batch2.notified, [303]);
  assert.deepEqual(batch2.closed, [1], 'summary closes once remaining PRs are notified');

  const fLocked = fake({
    issues: [summary(1, 10)], green, pulls: pulls.slice(0, 2).map((p) => ({ ...p, comments: [] })), prRuns,
    failPrComment: (args) => (args.issue_number === 301 ? 403 : false),
  });
  const after403 = await run(fLocked);
  assert.deepEqual(after403.closed, [1], 'permanent per-PR 403 does not block closing the summary');
  assert.deepEqual(after403.notified, [302]);

  const fRateLimit = fake({
    issues: [summary(1, 10)], green, pulls: pulls.slice(0, 1).map((p) => ({ ...p, comments: [] })), prRuns,
    failPrComment: () => Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 403, response: { headers: { 'retry-after': '60' } } }),
  });
  await assert.rejects(run(fRateLimit), /secondary rate limit/i);
  assert.equal(fRateLimit.posted.length, 0);

  // Auto-closed summary (Closed at merge by repair PR) and rerun run_started_at still trigger one notification.
  const rerunGreen = { id: 10, run_attempt: 2, head_sha: '9'.repeat(40), created_at: minutesAgo(90), run_started_at: minutesAgo(10), html_url: 'https://github.com/o/r/actions/runs/10' };
  const closedAtMerge = { ...summary(8, 10, 1), state: 'closed', closed_at: minutesAgo(15) };
  const fClosed = fake({ issues: [closedAtMerge], green: rerunGreen, pulls: pulls.slice(0, 1).map((p) => ({ ...p, comments: [] })), prRuns });
  assert.deepEqual((await run(fClosed)).notified, [301]);
  assert.deepEqual((await run(fClosed)).notified, [], 'GREEN_MARKER prevents repeat notification on auto-closed summary');
});

test('the escalation workflow is scheduled, default-branch only and holds least-privilege permissions', () => {
  const wf = workflow('main-ci-escalation.yml');
  assert.ok(wf.on.schedule.length > 0);
  assert.ok('workflow_dispatch' in wf.on);
  assert.deepEqual(wf.permissions, {});
  const job = wf.jobs.escalate;
  assert.deepEqual(job.permissions, { actions: 'read', contents: 'read', issues: 'write', 'pull-requests': 'read' });
  assert.match(job.if, /default_branch/);
  assert.equal(wf.concurrency['cancel-in-progress'], false);
  assert.equal(job.steps.find((s) => s.uses?.startsWith('actions/checkout@')).with.ref, '${{ github.sha }}');
});

test('the Squeal ref check runs on main pushes only, reads only, and is not required', () => {
  const { jobs } = workflow('ci.yml');
  const job = jobs['squeal-ref-check'];
  assert.equal(job.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
  assert.deepEqual(job.permissions, { contents: 'read' });
  // It waits up to 10 minutes for the ref, inside the job's own timeout.
  assert.match(job.steps.find((s) => s.id === 'check').with.script, /waitMs: 10 \* 60_000/);
  assert.ok(job['timeout-minutes'] > 10);
  assert.equal(job['continue-on-error'], undefined);
  // A warning-only job never turns the push run red: each step continues on error instead.
  const work = job.steps.filter((s) => s.id);
  assert.deepEqual(work.map((s) => s.id), ['checkout', 'check']);
  for (const s of work) assert.equal(s['continue-on-error'], true, s.name);
  // A suppressed failure still warns: the last step runs on any outcome but success.
  const last = job.steps.at(-1);
  assert.match(last.if, /^always\(\)/);
  assert.match(last.if, /steps\.checkout\.outcome != 'success'/);
  assert.match(last.if, /steps\.check\.outcome != 'success'/);
  assert.match(last.run, /::warning::/);
  const needs = (id) => [].concat(jobs[id].needs ?? []);
  for (const id of Object.keys(jobs)) assert.ok(!needs(id).includes('squeal-ref-check'), `${id} must not need it`);
});
