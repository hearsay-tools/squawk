const test = require('node:test');
const assert = require('node:assert/strict');
const {parseArgs, diagnose, recoveryNotice, main, ghRequest, readPage, ANNOTATION_LIMIT} = require('./ci-recovery.cjs');

const repo = 'hearsay-tools/squawk';
const now = Date.parse('2026-11-11T21:10:00Z');
const head = 'abc123';
const gate = (name, conclusion = 'success', id = 1) => ({id, name, status: 'completed', conclusion, created_at: '2026-11-11T20:10:00Z'});
const healthyJobs = () => [gate('Review preflight', 'success', 1), gate('Unit, build, E2E, and package', 'success', 2)];

const updatedAt = '2026-11-11T20:50:00Z';

function fake({runs = [], jobs = [], peers = [], recent = [], annotations = {}, logs = {}, updated = updatedAt}) {
  const calls = [];
  const request = endpoint => {
    calls.push(endpoint);
    if (endpoint === `/repos/${repo}/pulls/7`) return {head: {sha: head, ref: 'feature', repo: {full_name: repo}}, updated_at: updated};
    if (endpoint.startsWith(`/repos/${repo}/actions/workflows/ci.yml/runs?`)) {
      const params = new URL(`https://api.github.com${endpoint}`).searchParams;
      const event = params.get('event');
      assert.ok(event === 'pull_request' || event === 'pull_request_target', endpoint);
      const source = params.has('head_sha') ? runs : recent;
      return {workflow_runs: source.filter(r => r.event === event)};
    }
    if (endpoint.startsWith(`/repos/${repo}/actions/runs?`)) return {workflow_runs: peers};
    if (/\/attempts\/\d+\/jobs/.test(endpoint)) return {jobs};
    const annotated = endpoint.match(/check-runs\/(\d+)\/annotations$/);
    if (annotated) return annotations[annotated[1]] ?? [];
    const logged = endpoint.match(/actions\/jobs\/(\d+)\/logs$/);
    if (logged) return logs[logged[1]] ?? '';
    throw new Error(`unexpected ${endpoint}`);
  };
  return {request, calls};
}

const run = (fields = {}) => ({id: 43093501386, run_attempt: 1, event: 'pull_request', status: 'completed', conclusion: 'failure', created_at: '2026-11-11T20:07:18Z', ...fields});
const offline = () => { throw new Error('curl: (6) Could not resolve host'); };
const diagnosed = ({page = offline, ...fixture}) => diagnose({repo, pr: 7}, {request: fake(fixture).request, page, now});
// The markup GitHub's run page used for a startup_failure annotation on 2026-12-07.
const runPage = (...messages) => `<div role="region" aria-label="Annotations">${messages.map(message =>
  `<annotation-message class="d-flex"><div class="ml-1"><a href="/w"><strong>Error</strong></a><div class="color-fg-muted">
  <div data-target="annotation-message.annotationContainer" class="text-small text-mono annotation--contracted">
    <div>${message}</div>
  </div><button type="button">Show more</button></div></div></annotation-message>`).join('')}</div>`;
const RESTRICTED = 'GitHub restricts `pull_request_target` on public repositories by default. To allow the event trigger, configure an Actions policy. Learn more: <a href="https://gh.io/x" class="link-gray">https://gh.io/x</a>';
const BROWNOUT = 'Workflows are being blocked due to a scheduled brownout of the default `pull_request_target` protection for affected public repositories. If you need these workflows to run, ask an administrator to explicitly allow `pull_request_target` in an applicable Actions event policy.';

test('parseArgs requires a PR number and defaults the repository', () => {
  assert.deepEqual(parseArgs(['--pr', '7']), {pr: 7, repo});
  assert.deepEqual(parseArgs(['--pr', '7', '--repo', 'a/b']), {pr: 7, repo: 'a/b'});
  assert.throws(() => parseArgs([]), /--pr/);
  assert.throws(() => parseArgs(['--pr', '7', '--repo', 'a b']), /OWNER\/REPO/);
});

test('an abandoned need named by the gate notice gets a full rerun, not Re-run failed jobs', () => {
  const diagnosis = diagnosed({runs: [run({id: 42670804913})], jobs: [gate('Review preflight', 'success', 1), gate('Unit, build, E2E, and package', 'failure', 2)],
    annotations: {2: [{message: 'Review preflight was never created (abandoned). Re-run failed jobs cannot recreate it: run a full rerun (gh run rerun 42670804913) or push a new head.'}]}});
  assert.equal(diagnosis.kind, 'abandoned');
  assert.equal(recoveryNotice(diagnosis), [
    'Run 42670804913 attempt 1: Review preflight was never created (abandoned). "Re-run failed jobs" cannot recreate it.',
    'Recovery: a full rerun, without --failed: gh run rerun 42670804913 --repo hearsay-tools/squawk. If that attempt fails the same way, push a new head.',
  ].join('\n'));
});

test('a completed run without a gate job never created it', () => {
  const diagnosis = diagnosed({runs: [run()], jobs: [gate('Unit, build, E2E, and package', 'failure', 2)]});
  assert.deepEqual(diagnosis.needs, ['Review preflight']);
  assert.doesNotMatch(recoveryNotice(diagnosis), /gh run rerun \d+ --failed/);
});

test('a job queued past the bound gets close and reopen, never an empty commit', () => {
  const queued = {id: 3, name: 'Unit, build, E2E, and package', status: 'queued', conclusion: null, created_at: '2026-11-11T20:33:40Z'};
  const diagnosis = diagnosed({runs: [run()], jobs: [gate('Review preflight', 'success', 1), queued]});
  assert.deepEqual(diagnosis.jobs, [{name: 'Unit, build, E2E, and package', minutes: 36}]);
  assert.equal(recoveryNotice(diagnosis), [
    'Run 43093501386 attempt 1: Unit, build, E2E, and package (queued 36 min). A job normally starts within seconds; the bound is 15 min. GitHub cannot retry a run that ends with queued jobs.',
    'Recovery: close and reopen the PR for a fresh native run on the same head: gh pr close 7 --repo hearsay-tools/squawk && gh pr reopen 7 --repo hearsay-tools/squawk. Push a new head only if the new run also stays queued. Do not push an empty commit.',
  ].join('\n'));
});

test('a job queued within the bound is not stuck', () => {
  const queued = {id: 3, name: 'Typecheck', status: 'queued', conclusion: null, created_at: '2026-11-11T21:00:00Z'};
  const diagnosis = diagnosed({runs: [run({status: 'in_progress', conclusion: null})], jobs: [queued]});
  assert.equal(diagnosis.kind, 'other');
  assert.equal(recoveryNotice(diagnosis), 'Run 43093501386 attempt 1 is in_progress: no abandoned, stale-input, startup-failed or stuck-queued job.\nWait for the run to complete.');
});

test('a run queued past the bound with no jobs is stuck as a whole', () => {
  const diagnosis = diagnosed({runs: [run({status: 'queued', conclusion: null, created_at: '2026-11-11T20:49:23Z'})], jobs: []});
  assert.deepEqual(diagnosis.jobs, [{name: 'The whole run', minutes: 20}]);
});

test('a startup_failure whose run page names an Actions policy asks for an admin, not a retry', () => {
  const failed = run({conclusion: 'startup_failure', html_url: 'https://github.com/hearsay-tools/squawk/actions/runs/43093501386'});
  for (const message of [RESTRICTED, BROWNOUT]) {
    const pages = [];
    const diagnosis = diagnosed({runs: [failed], peers: [{head_sha: 'other', status: 'completed', conclusion: 'startup_failure'}], page: url => { pages.push(url); return runPage(message); }});
    assert.deepEqual(pages, ['https://github.com/hearsay-tools/squawk/actions/runs/43093501386']);
    assert.equal(diagnosis.kind, 'startup-policy');
    const notice = recoveryNotice(diagnosis);
    assert.match(notice, /^Run 43093501386 ended startup_failure with 0 jobs\. Its annotation on https:\/\/github\.com\/hearsay-tools\/squawk\/actions\/runs\/43093501386: "/);
    assert.match(notice, /A repository or organization admin must change the Actions policy; ask the owner\. Do not close and reopen the PR/);
    assert.doesNotMatch(notice, /GitHub-side|gh pr close|<a /);
  }
  assert.match(recoveryNotice(diagnosed({runs: [failed], page: () => runPage(RESTRICTED)})), /configure an Actions policy\. Learn more: https:\/\/gh\.io\/x"/);
});

test('a startup_failure with another annotation quotes it, bounded, and keeps one close and reopen', () => {
  const failed = run({conclusion: 'startup_failure'});
  const diagnosis = diagnosed({runs: [failed], page: () => runPage('Invalid workflow file: .github/workflows/ci.yml#L12 &quot;jobs&quot; is required', 'x'.repeat(600))});
  assert.equal(diagnosis.kind, 'startup-failure');
  assert.equal(diagnosis.text.length, ANNOTATION_LIMIT);
  const notice = recoveryNotice(diagnosis);
  assert.match(notice, /Its annotation on https:\/\/github\.com\/hearsay-tools\/squawk\/actions\/runs\/43093501386: "Invalid workflow file: \.github\/workflows\/ci\.yml#L12 "jobs" is required \| x+…"/);
  assert.match(notice, /Recovery: act on the annotation\. A workflow file error needs a fix pushed\. Otherwise close and reopen this PR once: gh pr close 7/);
});

test('a startup_failure whose page cannot be read sends the agent to the page, and peers never prove an outage', () => {
  const failed = run({conclusion: 'startup_failure', head_sha: head});
  const peer = (conclusion, sha = 'other') => ({head_sha: sha, status: 'completed', conclusion});
  const shared = diagnosed({runs: [failed], peers: [peer('startup_failure'), peer('success'), peer('startup_failure', head)]});
  assert.deepEqual(shared.peers, {failed: 1, total: 2});
  const notice = recoveryNotice(shared);
  assert.match(notice, /Its annotation could not be read \(curl: \(6\) Could not resolve host\)\. 1 of 2 other PR runs within 1 h of it also ended startup_failure: the cause is shared by every PR, such as an Actions policy or a GitHub incident/);
  assert.match(notice, /Recovery: read the Annotations on https:\/\/github\.com\/hearsay-tools\/squawk\/actions\/runs\/43093501386 first\. An Actions policy message needs an admin/);
  assert.doesNotMatch(notice, /GitHub-side|Do not change the PR/);
  assert.match(recoveryNotice(diagnosed({runs: [failed], peers: [peer('success')], page: () => '<html></html>'})), /could not be read \(the page shows no annotation\)\. None of 1 other PR runs within 1 h of it ended startup_failure: the cause is in this PR or a repository setting/);
  assert.match(recoveryNotice(diagnosed({runs: [failed], peers: []})), /No other PR ran within 1 h of it\./);
});

test('readPage fetches the run page with a bounded curl', () => {
  const calls = [];
  assert.equal(readPage('https://github.com/o/r/actions/runs/1', (file, args) => { calls.push([file, ...args]); return 'html'; }), 'html');
  assert.deepEqual(calls, [['curl', '-sSfL', '--max-time', '20', 'https://github.com/o/r/actions/runs/1']]);
});

test('the peer query covers the hour around the failed run for both PR CI events, however late the diagnosis runs', () => {
  for (const event of ['pull_request', 'pull_request_target']) {
    const peers = `/repos/${repo}/actions/runs?event=${event}&created=2026-11-11T19:07:18Z..2026-11-11T21:07:18Z&per_page=100`;
    for (const at of [now, now + 7 * 24 * 60 * 60 * 1000]) {
      const {request, calls} = fake({runs: [run({event, conclusion: 'startup_failure'})]});
      const diagnosis = diagnose({repo, pr: 7}, {request, page: offline, now: at});
      assert.ok(calls.includes(peers), calls.join('\n'));
      assert.equal(diagnosis.runId, 43093501386);
    }
  }
  const nonPr = diagnosed({runs: [run({event: 'workflow_dispatch'}), run({event: 'push'})]});
  assert.equal(nonPr.kind, 'no-run');
});

test('an ordinary failure keeps Re-run failed jobs, and the latest run decides', () => {
  const older = run({id: 1, created_at: '2026-11-11T19:00:00Z', conclusion: 'startup_failure'});
  const diagnosis = diagnosed({runs: [older, run()], jobs: [gate('Review preflight', 'failure', 1), gate('Unit, build, E2E, and package', 'failure', 2)]});
  assert.equal(diagnosis.kind, 'other');
  assert.match(recoveryNotice(diagnosis), /gh run rerun 43093501386 --failed --repo hearsay-tools\/squawk/);
});

const peerRun = (created_at, head_sha = 'other', head_branch = 'elsewhere', event = 'pull_request') => ({id: 99, event, head_sha, head_branch, head_repository: {full_name: repo}, created_at});
const reopenOnce = /close and reopen the PR once: gh pr close 7 --repo hearsay-tools\/squawk && gh pr reopen 7 --repo hearsay-tools\/squawk/;
const waitNotice = /Recovery: wait\. Do not close and reopen the PR: that cancels the late run/;

test('a head without a native run waits while no other PR run was created after its last update', () => {
  const diagnosis = diagnosed({runs: [], recent: [peerRun('2026-11-11T20:40:00Z'), peerRun('2026-11-11T21:00:00Z', head)]});
  assert.deepEqual(diagnosis.delivery, {state: 'lagging', since: updatedAt, minutes: 20});
  const notice = recoveryNotice(diagnosis);
  assert.match(notice, /^PR #7 head abc123 has no native CI run\./);
  assert.match(notice, /No CI run for another PR was created after this PR's last update at 2026-11-11T20:50:00Z \(20 min ago\): GitHub is delivering events late\./);
  assert.match(notice, waitNotice);
  assert.doesNotMatch(notice, /gh pr close/);
});

test('a head without a native run gets one close and reopen once another PR run starts after its update', () => {
  const diagnosis = diagnosed({runs: [], recent: [peerRun('2026-11-11T20:40:00Z'), peerRun('2026-11-11T20:55:00Z')]});
  assert.deepEqual(diagnosis.delivery, {state: 'delivered', since: updatedAt, minutes: 20, peerRunId: 99, peerCreatedAt: '2026-11-11T20:55:00Z'});
  assert.match(recoveryNotice(diagnosis), /Run 99 for another PR was created at 2026-11-11T20:55:00Z, after this PR's last update at 2026-11-11T20:50:00Z: GitHub delivers events\. This PR's event was dropped\./);
  assert.match(recoveryNotice(diagnosis), reopenOnce);
});

test('a late run on an older head of the same PR does not show delivery', () => {
  const diagnosis = diagnosed({runs: [], recent: [peerRun('2026-11-11T20:55:00Z', 'older', 'feature')]});
  assert.equal(diagnosis.delivery.state, 'lagging');
  assert.match(recoveryNotice(diagnosis), waitNotice);
});

test('a quiet repository gets one close and reopen after the delivery bound', () => {
  const diagnosis = diagnosed({runs: [], recent: [], updated: '2026-11-11T20:09:00Z'});
  assert.deepEqual(diagnosis.delivery, {state: 'quiet', since: '2026-11-11T20:09:00Z', minutes: 61});
  assert.match(recoveryNotice(diagnosis), /No CI run for another PR was created in the 61 min since this PR's last update at 2026-11-11T20:09:00Z/);
  assert.match(recoveryNotice(diagnosis), reopenOnce);
  assert.equal(diagnosed({runs: [], recent: [], updated: '2026-11-11T20:10:00Z'}).delivery.state, 'lagging');
});

const stale = message => ({runs: [run()], jobs: [gate('Check baseline growth and test budget', 'failure', 5), gate('Review preflight', 'failure', 1), gate('Unit, build, E2E, and package', 'failure', 2)],
  annotations: {5: [{message}], 2: [{message: 'Review preflight was never created (abandoned).'}]}});

test('a run that failed on a moved head or base is stale input: a new event, never a rerun', () => {
  for (const message of ['Unhandled error: Error: PR changed; rerun CI for the current head/base', 'The pull request changed after this run started. Re-run CI for the current head.',
    'PR head or base changed during the patch check; run CI for the current revision.', 'Unhandled error: Error: PR merge input moved']) {
    const diagnosis = diagnosed({...stale(message), recent: [peerRun('2026-11-11T20:55:00Z')]});
    assert.equal(diagnosis.kind, 'stale-input', message);
    assert.equal(diagnosis.message, message);
    const notice = recoveryNotice(diagnosis);
    assert.match(notice, /^Run 43093501386 attempt 1 failed because the PR's head or base moved after its event: /);
    assert.match(notice, /This is not a code defect\. A rerun replays the same event and fails the same way\./);
    assert.match(notice, reopenOnce);
    assert.match(notice, /or push a new head/);
    assert.doesNotMatch(notice, /gh run rerun|was dropped/);
  }
});

test('the patch guard writes its stale message to the log, not an annotation', () => {
  const echoed = '\u001b[36;1m    echo "::error::The pull request changed after this run started. Re-run CI for the current head." >&2\u001b[0m';
  const fixture = {runs: [run()], recent: [peerRun('2026-11-11T20:55:00Z')], jobs: [gate('Classify PR shape', 'failure', 6), gate('Review preflight', 'failure', 1), gate('Unit, build, E2E, and package', 'failure', 2)],
    logs: {6: `2026-11-11T20:08:00.0Z ${echoed}\n2026-11-11T20:08:01.0Z PR head or base changed during the patch check; run CI for the current revision.\n`}};
  const diagnosis = diagnosed(fixture);
  assert.equal(diagnosis.kind, 'stale-input');
  assert.equal(diagnosis.message, 'PR head or base changed during the patch check; run CI for the current revision.');
  const warned = diagnosed({...fixture, annotations: {6: [{message: 'Node.js 20 actions are deprecated.'}]}});
  assert.equal(warned.kind, 'stale-input');
  assert.equal(warned.message, diagnosis.message);
  const echoOnly = diagnosed({...fixture, logs: {6: `2026-11-11T20:08:00.0Z ${echoed}\nreal failure\n`}});
  assert.equal(echoOnly.kind, 'other');
});

test('a real failure beside a stale-input error is named and keeps a fix', () => {
  const fixture = stale('Unhandled error: Error: PR changed; rerun CI for the current head/base');
  const diagnosis = diagnosed({...fixture, recent: [peerRun('2026-11-11T20:55:00Z')], jobs: [...fixture.jobs, gate('Typecheck', 'failure', 8)], annotations: {...fixture.annotations, 8: [{message: 'TS2322: Type string is not assignable'}]}});
  assert.equal(diagnosis.kind, 'stale-input');
  assert.deepEqual(diagnosis.others, ['Typecheck']);
  const notice = recoveryNotice(diagnosis);
  assert.doesNotMatch(notice, /This is not a code defect/);
  assert.match(notice, /Typecheck also failed without a stale-input error: read its log\. A code defect needs a fix pushed, which also starts a new event\./);
});

test('a stale-input run waits while GitHub delivers events late', () => {
  const notice = recoveryNotice(diagnosed({...stale('Unhandled error: Error: PR changed; rerun CI for the current head/base'), recent: []}));
  assert.match(notice, waitNotice);
  assert.doesNotMatch(notice, /gh pr close|gh run rerun/);
});

test('a successful run needs no recovery', () => {
  assert.equal(recoveryNotice(diagnosed({runs: [run({conclusion: 'success'})], jobs: healthyJobs()})), 'Run 43093501386 attempt 1 succeeded. Nothing to recover.');
});

test('main prints the notice and reports a failed lookup', () => {
  const out = [];
  const err = [];
  assert.equal(main(['--pr', '7'], {request: fake({runs: [run()], jobs: healthyJobs()}).request, out: line => out.push(line), err: line => err.push(line)}), 0);
  assert.match(out[0], /no abandoned, stale-input, startup-failed or stuck-queued job/);
  assert.equal(main(['--pr', '7'], {request: () => { throw new Error('gh failed'); }, out: line => out.push(line), err: line => err.push(line)}), 1);
  assert.deepEqual(err, ['ci-recovery: gh failed']);
});

test('a job log uses the escape-sequence flag only when gh refuses without it', () => {
  const refusing = [];
  const newer = (file, args) => {
    refusing.push(args);
    if (!args.includes('--allow-escape-sequences')) throw Object.assign(new Error('Command failed'), {stderr: 'the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway\n'});
    return 'log';
  };
  assert.equal(ghRequest('/repos/a/b/actions/jobs/1/logs', newer), 'log');
  assert.deepEqual(refusing, [['api', '/repos/a/b/actions/jobs/1/logs'], ['api', '--allow-escape-sequences', '/repos/a/b/actions/jobs/1/logs']]);
  const older = [];
  assert.equal(ghRequest('/repos/a/b/actions/jobs/1/logs', (file, args) => { older.push(args); return 'log'; }), 'log');
  assert.deepEqual(older, [['api', '/repos/a/b/actions/jobs/1/logs']]);
  assert.throws(() => ghRequest('/repos/a/b/actions/jobs/1/logs', () => { throw Object.assign(new Error('HTTP 404'), {stderr: 'Not Found'}); }), /HTTP 404/);
  assert.deepEqual(ghRequest('/repos/a/b/pulls/1', () => '{"number":1}'), {number: 1});
});
