'use strict';

// Behaviour of the merge-queue flake reporter (docs/sdlc/ci.md § Flake reports from the merge
// queue; hearsay-tools/cezarion#3291) against a fake GitHub API.
const assert = require('node:assert/strict');
const test = require('node:test');
const { reportQueueFlakes, MARK } = require('./report-queue-flakes.cjs');
const { harness, vitestJob, browserJob, listArchive, earlierRun, SHA } = require('./fixtures/queue-flake-harness.cjs');

const MANAGER = 'packages/cezar/src/runs/manager.test.ts';
const BOARD = 'packages/web/src/board.test.tsx';
const SPEC = 'packages/web/e2e/activity.e2e.ts';
const KEY = 'hearsay-tools/squawk:501:1';

test('a shard that passed only on its rerun files one flake-report issue that names its files', async () => {
  const h = harness();
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 0, escalated: 0 });
  assert.equal(h.state.issues.length, 1);
  const [issue] = h.state.issues;
  assert.deepEqual(issue.labels, ['flake-report'], 'no main-ci-failure label: the repair automation never takes it');
  assert.equal(issue.title, 'Flaky test in the merge queue: manager.test.ts');
  for (const text of [MARK.report, MARK.occurrence(KEY), MARK.file(MANAGER), `\`${MANAGER}\``,
    '[Vitest shard 2/8](https://github.com/hearsay-tools/squawk/actions/runs/501/job/102)',
    `https://github.com/hearsay-tools/squawk/commit/${SHA}`, 'hearsay-tools/squawk#3300', '`flaky-test`']) {
    assert.ok(issue.body.includes(text), text);
  }
  assert.ok(h.fetches.length === 1 && h.fetches[0][0].startsWith('https://blob.example/'));
});

test('one merge group with several flaked shards files one issue that names every file', async () => {
  const h = harness({
    jobs: [vitestJob(1, 'skipped'), vitestJob(2), browserJob(3), vitestJob(4, 'failure')],
    artifacts: {
      'failed-test-files-vitest-shard-2': listArchive([MANAGER, BOARD]),
      'failed-test-files-cockpit-browser-shard-3': listArchive([SPEC]),
      'failed-test-files-vitest-shard-4': listArchive(['packages/web/src/never.test.ts']),
    },
  });
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 2, reported: 1, removals: 1, escalated: 0 });
  const [issue] = h.state.issues;
  assert.equal(issue.title, 'Flaky test in the merge queue: manager.test.ts and 2 more');
  for (const name of [MANAGER, BOARD, SPEC]) assert.ok(issue.body.includes(MARK.file(name)), name);
  assert.ok(issue.body.includes('Cockpit browser E2E shard 3/8'));
  assert.ok(!issue.body.includes('never.test.ts'), 'a shard that failed its rerun too is a removal, not a flake');
});

test('the eighth shard of each suite reports, and a run from before eight shards still reports', async () => {
  const h = harness({
    jobs: [vitestJob(8), browserJob(8), { ...vitestJob(3), id: 303, name: 'Vitest shard 3/4' }],
    artifacts: {
      'failed-test-files-vitest-shard-8': listArchive([MANAGER]),
      'failed-test-files-cockpit-browser-shard-8': listArchive([SPEC]),
      'failed-test-files-vitest-shard-3': listArchive([BOARD]),
    },
  });
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 3, reported: 1, removals: 0, escalated: 0 });
  const [issue] = h.state.issues;
  for (const name of [MANAGER, SPEC, BOARD]) assert.ok(issue.body.includes(MARK.file(name)), name);
  for (const shard of ['Vitest shard 8/8', 'Cockpit browser E2E shard 8/8', 'Vitest shard 3/4']) assert.ok(issue.body.includes(shard), shard);
});

test('a later merge group that flakes on a reported file comments on that issue', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 0, escalated: 0 });
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.comments.length, 1);
  assert.equal(h.state.comments[0].issue_number, 1);
  assert.ok(h.state.comments[0].body.includes(MARK.occurrence('hearsay-tools/squawk:502:1')));
  assert.ok(h.state.comments[0].body.includes(`\`${MANAGER}\``));
});

test('a repeat with a reported and a new file comments for one and files the other', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  h.state.artifacts['failed-test-files-vitest-shard-2'] = listArchive([MANAGER, BOARD]);
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 2, removals: 0, escalated: 0 });
  assert.equal(h.state.comments.length, 1);
  assert.ok(!h.state.comments[0].body.includes(BOARD));
  assert.equal(h.state.issues.length, 2);
  assert.ok(h.state.issues[1].body.includes(MARK.file(BOARD)) && !h.state.issues[1].body.includes(MARK.file(MANAGER)));
});

test('a closed report, or one a person wrote, does not take the repeat', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.issues[0].state = 'closed';
  h.state.issues.push({ number: 2, state: 'open', user: { login: 'someone' }, labels: ['flake-report'], updated_at: '2026-11-12T01:30:00Z', body: `${MARK.report}\n${MARK.file(MANAGER)}` });
  h.state.run.id = 502;
  await reportQueueFlakes(h.options());
  assert.equal(h.state.comments.length, 0);
  assert.equal(h.state.issues.length, 3);
});

test('a retry of the same run attempt writes nothing twice, after a lost create response too', async () => {
  const h = harness();
  h.state.loseCreate = true;
  await assert.rejects(reportQueueFlakes(h.options()));
  assert.equal(h.state.issues.length, 1);
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 0, escalated: 0 });
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 0, escalated: 0 });
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.comments.length, 1);
});

// Each attempt overwrites the shard's artifact under the same name, and the artifact API names
// no attempt. Only an artifact created while the flaked job ran belongs to that attempt.
test('a replay of an earlier attempt never quotes a later attempt\'s files', async () => {
  const h = harness();
  const second = structuredClone(h.state.jobs);
  second[0].started_at = '2026-11-12T02:05:00Z';
  second[0].completed_at = '2026-11-12T02:40:00Z';
  h.state.run.run_attempt = 2;
  h.state.jobs = second;
  h.state.artifacts['failed-test-files-vitest-shard-2'] = listArchive([BOARD]);
  h.state.artifactTimes['failed-test-files-vitest-shard-2'] = '2026-11-12T02:20:00Z';
  await reportQueueFlakes(h.options());
  assert.ok(h.state.issues[0].body.includes(MARK.file(BOARD)));
  h.state.run.run_attempt = 1;
  h.state.jobs = harness().state.jobs;
  await reportQueueFlakes(h.options());
  assert.equal(h.state.issues.length, 2);
  const replay = h.state.issues[1].body;
  assert.ok(replay.includes(MARK.occurrence(KEY)));
  assert.ok(!replay.includes(BOARD), 'the second attempt\'s file stays out of the first attempt\'s report');
  assert.match(replay, /No failed-file list from this run attempt/);
});

test('a replay after the commented report closed writes nothing again', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  await reportQueueFlakes(h.options());
  h.state.issues[0].state = 'closed';
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 0, escalated: 0 });
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.comments.length, 1);
});

test('a replay that lost the artifact after its attempt commented files no nameless duplicate', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  await reportQueueFlakes(h.options());
  delete h.state.artifacts['failed-test-files-vitest-shard-2'];
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 0, escalated: 0 });
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.comments.length, 1);
});

test('a replay after a comment landed and the new report failed files only the report', async () => {
  const h = harness();
  await reportQueueFlakes(h.options());
  h.state.run.id = 502;
  h.state.artifacts['failed-test-files-vitest-shard-2'] = listArchive([MANAGER, BOARD]);
  h.state.failCreate = true;
  await assert.rejects(reportQueueFlakes(h.options()));
  assert.equal(h.state.comments.length, 1);
  h.state.failCreate = false;
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 0, escalated: 0 });
  assert.equal(h.state.comments.length, 1);
  assert.equal(h.state.issues.length, 2);
  assert.ok(h.state.issues[1].body.includes(MARK.file(BOARD)) && !h.state.issues[1].body.includes(MARK.file(MANAGER)));
});

test('a name that is not a test file in the merge group\'s tree is dropped', async () => {
  const h = harness({
    artifacts: { 'failed-test-files-vitest-shard-2': listArchive([MANAGER, 'packages/cezar/src/gone.test.ts', 'README.md', 'src/`x`.test.ts']) },
  });
  await reportQueueFlakes(h.options());
  const { body } = h.state.issues[0];
  assert.ok(body.includes(MARK.file(MANAGER)));
  for (const dropped of ['gone.test.ts', 'README.md', '`x`']) assert.ok(!body.includes(dropped), dropped);
  assert.match(body, /3 names dropped/);
});

test('without usable names the report is filed without names and says why', async () => {
  const cases = [
    ['no artifact', {}, /No failed-file list from this run attempt/],
    ['a malformed artifact', { 'failed-test-files-vitest-shard-2': Buffer.from('not a zip') }, /failed-file list was malformed/],
    ['an empty list', { 'failed-test-files-vitest-shard-2': listArchive([]) }, /failed-file list is empty: its failure named no test file\. Read the job log\./],
    ['only foreign names', { 'failed-test-files-vitest-shard-2': listArchive(['packages/cezar/src/gone.test.ts']) }, /1 name dropped/],
  ];
  for (const [label, artifacts, note] of cases) {
    const h = harness({ artifacts });
    assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 0, escalated: 0 }, label);
    const [issue] = h.state.issues;
    assert.equal(issue.title, 'Flaky merge-queue shard without test names: Vitest shard 2/8', label);
    assert.match(issue.body, note, label);
    assert.ok(!issue.body.includes('cez-flake-file'), label);
  }
});

test('an expired artifact or an oversized tree also files the report without names', async () => {
  const gone = harness();
  gone.state.blobs['failed-test-files-vitest-shard-2'] = null;
  await reportQueueFlakes(gone.options());
  assert.match(gone.state.issues[0].body, /No failed-file list from this run attempt/);
  const big = harness();
  big.state.truncated = true;
  await reportQueueFlakes(big.options());
  assert.match(big.state.issues[0].body, /tree was too large/);
  assert.ok(!big.state.issues[0].body.includes('cez-flake-file'));
});

test('a report names at most 50 files and says how many it left out', async () => {
  const names = Array.from({ length: 60 }, (_, i) => `packages/cezar/src/f${String(i).padStart(2, '0')}.test.ts`);
  const h = harness({ artifacts: { 'failed-test-files-vitest-shard-2': listArchive(names) }, tree: names });
  await reportQueueFlakes(h.options());
  assert.equal((h.state.issues[0].body.match(/cez-flake-file/g) ?? []).length, 50);
  assert.match(h.state.issues[0].body, /10 more names left out/);
});

test('with a label missing the job fails visibly before it writes anything', async () => {
  for (const missing of ['flake-report', 'flaky-test']) {
    const h = harness();
    h.state.labels = h.state.labels.filter((label) => label !== missing);
    await assert.rejects(reportQueueFlakes(h.options()), (error) => error.visible === true && error.message.includes(`\`${missing}\``));
    assert.equal(h.writes().length, 0, missing);
  }
});

test('a merge group without a flake or a removal reads no label, artifact or issue and writes nothing', async () => {
  for (const jobs of [[vitestJob(1, 'skipped'), browserJob(1, 'skipped')], []]) {
    const h = harness({ jobs });
    assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 0, reported: 0, removals: 0, escalated: 0 });
    assert.deepEqual(h.calls.map(([route]) => route), ['GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs']);
  }
});

test('only a completed merge-group CI run of this repository is read', async () => {
  const patches = [
    { event: 'push' }, { event: 'pull_request_target' }, { name: 'Nightly' }, { path: '.github/workflows/nightly.yml' },
    { head_repository: { full_name: 'attacker/squawk' } }, { status: 'in_progress' }, { head_branch: 'main' },
  ];
  for (const patch of patches) {
    const h = harness();
    Object.assign(h.state.run, patch);
    assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 0, reported: 0, removals: 0, escalated: 0 }, JSON.stringify(patch));
    assert.equal(h.calls.length, 0, JSON.stringify(patch));
  }
  const h = harness();
  h.state.run.head_sha = 'not-a-sha';
  await assert.rejects(reportQueueFlakes(h.options()), /Invalid merge-group run/);
});

test('a job name or a step name outside the CI shards is not read as a flake', async () => {
  const forged = { ...vitestJob(2), name: 'Vitest shard 2/8 extra' };
  const renamed = vitestJob(3);
  renamed.steps[3].name = 'Rerun something else';
  const h = harness({ jobs: [forged, renamed] });
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 0, reported: 0, removals: 0, escalated: 0 });
});

// A test file whose shard fails its rerun removes the queue entry. At 2 distinct pull requests
// within 24 hours the reporter makes sure a report names the file and has `flaky-test`.
const BOT_USER = { login: 'github-actions[bot]', type: 'Bot' };
const ROUTES = {
  label: 'POST /repos/{owner}/{repo}/issues/{issue_number}/labels',
  comment: 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
  issue: 'POST /repos/{owner}/{repo}/issues',
  labelRead: 'GET /repos/{owner}/{repo}/labels/{name}',
};
const SUMMARY = { flakes: 0, reported: 0, removals: 1 };

function removalHarness(...earlier) {
  const h = harness({ jobs: [vitestJob(2, 'failure')] });
  h.state.history.push(...earlier);
  return h;
}
const reportFor = (...files) => ({
  number: 1, state: 'open', user: BOT_USER, labels: ['flake-report'], updated_at: '2026-11-12T01:30:00Z',
  body: [MARK.report, ...files.map(MARK.file)].join('\n'),
});
const routesOf = (h) => h.writes().map(([route]) => route);
const labelWrites = (h) => routesOf(h).filter((route) => route === ROUTES.label).length;

test('a removal with no earlier removal in 24 hours writes nothing and reads no label', async () => {
  const h = removalHarness();
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
  assert.ok(!h.calls.some(([route]) => route === ROUTES.labelRead));
  const lookback = h.calls.filter(([route]) => route.endsWith('/workflows/ci.yml/runs'));
  assert.equal(lookback.length, 1);
  assert.equal(lookback[0][1].created, '2026-11-11T01:00:00.000Z..2026-11-12T01:00:00.000Z');
  assert.ok(h.messages.some((message) => message.includes(MANAGER) && message.includes('1 distinct')));
});

test('the same pull request removed twice within 24 hours counts once', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3300 }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
});

test('a removal older than 24 hours, or on another file, or of a run that is not ours, counts for nothing', async () => {
  const foreign = earlierRun({ id: 482, pr: 3298 });
  foreign.run.head_repository = { full_name: 'attacker/squawk' };
  const h = removalHarness(
    earlierRun({ id: 480, pr: 3299, hours: 25 }), earlierRun({ id: 481, pr: 3297, names: [BOARD] }), foreign,
    { ...earlierRun({ id: 483, pr: 3296 }), run: { ...earlierRun({ id: 483, pr: 3296 }).run, run_attempt: 0 } },
  );
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
});

test('2 distinct pull requests within 24 hours add the label, then comment on the open report that names the file', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.issues.push(reportFor(MANAGER));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.deepEqual(routesOf(h), [ROUTES.label, ROUTES.comment]);
  assert.equal(h.state.issues.length, 1);
  assert.deepEqual(h.state.issues[0].labels, ['flake-report', 'flaky-test']);
  const [comment] = h.state.comments;
  for (const text of [MARK.occurrence(KEY), MARK.escalated, MARK.file(MANAGER), MARK.removal(3300), MARK.removal(3299),
    'hearsay-tools/squawk#3300', 'hearsay-tools/squawk#3299', '/actions/runs/480/attempts/1', '/actions/runs/501/attempts/1',
    'within 24 hours', 'The reporter added the `flaky-test` label', 'removes the label']) {
    assert.ok(comment.body.includes(text), text);
  }
});

test('2 distinct pull requests with no open report file one report, add the label with a separate call, then comment', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.deepEqual(routesOf(h), [ROUTES.issue, ROUTES.label, ROUTES.comment]);
  const [issue] = h.state.issues;
  assert.equal(issue.title, 'Test removed 2 PRs from the merge queue: manager.test.ts');
  assert.deepEqual(h.writes()[0][1].labels, ['flake-report']);
  assert.deepEqual(h.writes()[1][1].labels, ['flaky-test']);
  assert.deepEqual(issue.labels, ['flake-report', 'flaky-test']);
  for (const text of [MARK.report, MARK.occurrence(KEY), MARK.file(MANAGER), 'docs/sdlc/ci.md']) assert.ok(issue.body.includes(text), text);
  assert.ok(!issue.body.includes(MARK.escalated));
  assert.ok(h.state.comments[0].body.includes(MARK.escalated));
});

test('files that escalate together without a report share one new report', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299, names: [MANAGER, BOARD] }));
  h.state.artifacts['failed-test-files-vitest-shard-2'] = listArchive([MANAGER, BOARD]);
  await reportQueueFlakes(h.options());
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.issues[0].title, 'Test removed 2 PRs from the merge queue: manager.test.ts and 1 more');
  assert.equal(h.state.comments.length, 1);
});

test('a replay of the same attempt writes nothing twice, after a lost label response too', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.issues.push(reportFor(MANAGER));
  h.state.loseLabel = true;
  await assert.rejects(reportQueueFlakes(h.options()));
  assert.equal(h.state.comments.length, 0);
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(labelWrites(h), 1);
  assert.equal(h.state.comments.length, 1);
  assert.ok(h.state.comments[0].body.includes(MARK.escalated));
});

test('a replay after the label landed and the comment failed adds the comment only', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.issues.push(reportFor(MANAGER));
  h.state.failComment = true;
  await assert.rejects(reportQueueFlakes(h.options()));
  h.state.failComment = false;
  await reportQueueFlakes(h.options());
  await reportQueueFlakes(h.options());
  assert.equal(labelWrites(h), 1);
  assert.equal(h.state.comments.length, 1);
});

test('a replay after the report was created and the later steps failed completes them on that report', async () => {
  for (const failure of ['failLabel', 'failComment', 'loseCreate']) {
    const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
    h.state[failure] = true;
    await assert.rejects(reportQueueFlakes(h.options()), failure);
    if (failure === 'loseCreate') h.state.loseCreate = false;
    h.state[failure] = false;
    assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 }, failure);
    assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 }, failure);
    assert.equal(h.state.issues.length, 1, failure);
    assert.deepEqual(h.state.issues[0].labels, ['flake-report', 'flaky-test'], failure);
    assert.equal(labelWrites(h), failure === 'failLabel' ? 2 : 1, failure); // the failed call counts
    assert.equal(h.state.comments.length, 1, failure);
    assert.equal(routesOf(h).filter((route) => route === ROUTES.issue).length, 1, failure);
  }
});

test('a report that was escalated before, and lost its label since, gets one removal comment and no label', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.issues.push(reportFor(MANAGER));
  await reportQueueFlakes(h.options());
  h.state.issues[0].labels = ['flake-report'];
  h.state.run.id = 502;
  h.state.run.head_branch = `gh-readonly-queue/main/pr-3301-${'b'.repeat(40)}`;
  h.state.history = [earlierRun({ id: 480, pr: 3299 }), earlierRun({ id: 501, pr: 3300, hours: 1 })];
  const before = labelWrites(h);
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.equal(labelWrites(h), before);
  assert.deepEqual(h.state.issues[0].labels, ['flake-report']);
  assert.equal(h.state.comments.length, 2);
  const body = h.state.comments[1].body;
  assert.ok(body.includes(MARK.occurrence('hearsay-tools/squawk:502:1')) && body.includes(MARK.removal(3301)) && !body.includes(MARK.escalated));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.state.comments.length, 2);
});

test('a report a person labelled flaky-test gets the escalation comment and no second label', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.issues.push({ ...reportFor(MANAGER), labels: ['flake-report', 'flaky-test'] });
  await reportQueueFlakes(h.options());
  assert.equal(labelWrites(h), 0);
  assert.ok(h.state.comments[0].body.includes(MARK.escalated));
});

test('an earlier run whose artifact expired or is malformed is not counted', async () => {
  const expired = earlierRun({ id: 480, pr: 3299 });
  expired.expired = true;
  const malformed = earlierRun({ id: 481, pr: 3298 });
  malformed.artifacts['failed-test-files-vitest-shard-2'] = Buffer.from('not a zip');
  for (const entry of [expired, malformed]) {
    const h = removalHarness(entry);
    assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
    assert.equal(h.writes().length, 0);
    assert.ok(h.messages.some((message) => message.includes('not counted')));
  }
});

test('with a label missing an escalation fails visibly before it writes anything', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
  h.state.labels = ['flake-report'];
  await assert.rejects(reportQueueFlakes(h.options()), (error) => error.visible === true && error.message.includes('`flaky-test`'));
  assert.equal(h.writes().length, 0);
});

test('a shard that passed on its rerun in the same run as a removal still files its flake report', async () => {
  const h = harness({
    jobs: [vitestJob(2), vitestJob(3, 'failure')],
    artifacts: { 'failed-test-files-vitest-shard-2': listArchive([MANAGER]), 'failed-test-files-vitest-shard-3': listArchive([BOARD]) },
  });
  h.state.history.push(earlierRun({ id: 480, pr: 3299, names: [BOARD] }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 1, escalated: 1 });
  assert.equal(h.state.issues.length, 2);
  assert.equal(h.state.issues[0].title, 'Flaky test in the merge queue: manager.test.ts');
  assert.deepEqual(h.state.issues[0].labels, ['flake-report']);
  assert.equal(h.state.issues[1].title, 'Test removed 2 PRs from the merge queue: board.test.tsx');
  assert.deepEqual(h.state.issues[1].labels, ['flake-report', 'flaky-test']);
  assert.equal(h.state.comments.length, 1);
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 1, escalated: 0 });
  assert.equal(h.state.issues.length, 2);
});

// Closing a report means the test is fixed: only removals after the close count again.
const closed = (issue, closedAt) => ({ ...issue, state: 'closed', closed_at: closedAt, updated_at: closedAt });

test('after a report is closed, removals from before the close do not escalate again', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }), earlierRun({ id: 481, pr: 3300, hours: 1 }));
  h.state.run.id = 502;
  h.state.run.head_branch = `gh-readonly-queue/main/pr-3301-${'b'.repeat(40)}`;
  h.state.issues.push(closed(reportFor(MANAGER), '2026-11-12T00:30:00Z'));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
  assert.ok(h.messages.some((message) => message.includes(MANAGER) && message.includes('1 distinct')));
});

test('after a report is closed, 2 distinct pull requests removed after the close file a new report', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }), earlierRun({ id: 481, pr: 3302, hours: 0.25 }));
  h.state.issues.push(closed(reportFor(MANAGER), '2026-11-12T00:30:00Z'));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.equal(h.state.issues.length, 2);
  assert.equal(h.state.issues[0].state, 'closed');
  assert.deepEqual(h.state.issues[0].labels, ['flake-report']);
  assert.deepEqual(h.state.issues[1].labels, ['flake-report', 'flaky-test']);
  assert.ok(h.state.issues[1].body.includes(MARK.removal(3302)) && !h.state.issues[1].body.includes(MARK.removal(3299)));
  assert.equal(h.state.comments.length, 1);
  assert.equal(h.state.comments[0].issue_number, 2);
});

test('a replay of an attempt whose escalated report was closed since writes nothing', async () => {
  for (const named of ['an open report that names the file', 'no report']) {
    const h = removalHarness(earlierRun({ id: 480, pr: 3299 }));
    if (named !== 'no report') h.state.issues.push(reportFor(MANAGER));
    assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 }, named);
    const written = h.writes().length;
    h.state.issues = h.state.issues.map((issue) => closed(issue, '2026-11-12T01:30:00Z'));
    assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 }, named);
    assert.equal(h.writes().length, written, named);
    assert.equal(h.state.issues.length, 1, named);
  }
});

test('a run created after the current run is not counted', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299, hours: -1 }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
  assert.equal(h.fetches.length, 1, 'only the current run\'s artifact is read');
});

// A group built on a group that failed on the same file contains that group's commit, so its
// failure is no second piece of evidence. `sha(n)` names the head commit of group n.
const sha = (n) => String(n).repeat(40);
const buildOn = (h, base, pr = 3300) => { h.state.run.head_branch = `gh-readonly-queue/main/pr-${pr}-${base}`; };
const unfinished = (entry) => ({ ...entry, run: { ...entry.run, status: 'in_progress', conclusion: null } });
const ended = (entry, conclusion) => ({ ...entry, run: { ...entry.run, conclusion } });
async function countOf(h, expected, label) {
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: expected >= 2 ? 1 : 0 }, label);
  assert.ok(h.messages.some((message) => message.startsWith(`${MANAGER}: ${expected} distinct`)), `${label}: ${h.messages.join(' | ')}`);
  if (expected < 2) assert.equal(h.writes().length, 0, label);
}

// The runs behind hearsay-tools/squawk#5855: hearsay-tools/squawk#5831 was built on the group of
// hearsay-tools/squawk#5834 and failed because of it.
test('a group built on the group that failed on the same file is not a second removal', async () => {
  const CLI = 'packages/cezar/src/plugin/cli.test.ts';
  const first = earlierRun({
    id: 51688027353, pr: 5834, names: [CLI], shards: [7],
    head: 'e0fb028cb239d12552e9ff4559bffbcf147e1bc1', on: '75b5ef605557b3259005136f33b975c39cfef5e2',
  });
  first.run.created_at = '2026-12-24T23:41:06Z';
  const h = harness({ jobs: [vitestJob(7, 'failure')], artifacts: { 'failed-test-files-vitest-shard-7': listArchive([CLI]) }, tree: [CLI] });
  Object.assign(h.state.run, {
    id: 51689198826, created_at: '2026-12-24T23:50:20Z', conclusion: 'failure',
    head_branch: 'gh-readonly-queue/main/pr-5831-e0fb028cb239d12552e9ff4559bffbcf147e1bc1',
  });
  h.state.history.push(first);
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.writes().length, 0);
  assert.ok(h.messages.some((message) => message.startsWith(`${CLI}: 1 distinct`)));
});

test('a chain of three groups that fail on one file counts once, whatever happened in the middle group', async () => {
  const root = earlierRun({ id: 480, pr: 3298, hours: 2, head: sha(1) });
  const middle = (names) => earlierRun({ id: 481, pr: 3299, hours: 1, names, head: sha(2), on: sha(1) });
  for (const [label, entry] of [
    ['the same file', middle([MANAGER])], ['another file', middle([BOARD])],
    ['cancelled', ended(middle([MANAGER]), 'cancelled')], ['no result yet', unfinished(middle([MANAGER]))],
  ]) {
    const h = removalHarness(entry, root);
    buildOn(h, sha(2));
    await countOf(h, 1, label);
  }
});

test('a group that passed ends the chain, so a later failure on the file counts', async () => {
  const h = removalHarness(ended(earlierRun({ id: 481, pr: 3299, hours: 1, head: sha(2), on: sha(1) }), 'success'), earlierRun({ id: 480, pr: 3298, head: sha(1) }));
  buildOn(h, sha(2));
  await countOf(h, 2, 'passed between');
});

test('a group built on a group that failed on another file, or is not in the window, counts', async () => {
  const other = earlierRun({ id: 482, pr: 3297, hours: 3 });
  for (const [label, base] of [
    ['another file', earlierRun({ id: 480, pr: 3299, hours: 1, names: [BOARD], head: sha(1) })],
    ['outside the window', earlierRun({ id: 480, pr: 3299, hours: 25, head: sha(1) })],
    ['not our run', { ...earlierRun({ id: 480, pr: 3299, head: sha(1) }), run: { ...earlierRun({ id: 480, pr: 3299, head: sha(1) }).run, path: '.github/workflows/other.yml' } }],
  ]) {
    const h = removalHarness(base, other);
    buildOn(h, sha(1));
    await countOf(h, 2, label);
  }
});

test('groups built on one group without a result yet count once until it has one', async () => {
  const base = earlierRun({ id: 480, pr: 3298, hours: 2, names: [BOARD], head: sha(1) });
  const sibling = earlierRun({ id: 481, pr: 3299, hours: 1, head: sha(2), on: sha(1) });
  for (const [label, entry, expected] of [['running', unfinished(base), 1], ['failed on another file', base, 2]]) {
    const h = removalHarness(sibling, entry);
    buildOn(h, sha(1));
    await countOf(h, expected, label);
  }
  const h = removalHarness(unfinished(base), earlierRun({ id: 482, pr: 3297, hours: 3 }));
  buildOn(h, sha(1));
  await countOf(h, 2, 'a removal outside the chain still counts');
});

test('a rerun of the first group decides whether the group built on it repeats its failure', async () => {
  const first = earlierRun({ id: 480, pr: 3298, hours: 2, head: sha(1) });
  first.run.run_attempt = 2;
  const outside = earlierRun({ id: 482, pr: 3297, hours: 3 });
  for (const [label, entry, expected] of [['failed again', first, 1], ['passed', ended(first, 'success'), 1]]) {
    const h = removalHarness(entry);
    buildOn(h, sha(1));
    await countOf(h, expected, label);
  }
  const h = removalHarness(ended(first, 'success'), outside);
  buildOn(h, sha(1));
  await countOf(h, 2, 'passed, with another removal');
  assert.ok(h.state.issues[0].body.includes(MARK.removal(3300)) && h.state.issues[0].body.includes(MARK.removal(3297)));
});

test('two groups built on the same commit count as two removals', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299, head: sha(1), on: 'b'.repeat(40) }));
  await countOf(h, 2, 'same base');
});

test('a repeated failure counts for the pull request it comes from', async () => {
  // Pull request 3300 failed first, 3299 was built on it, and 3300 was queued again.
  const requeued = removalHarness(earlierRun({ id: 481, pr: 3299, hours: 1, head: sha(2), on: sha(1) }), earlierRun({ id: 480, pr: 3300, hours: 2, head: sha(1) }));
  await countOf(requeued, 1, 'the cause is the current pull request');
  // Pull request 3300 failed alone, then again on the group of 3299, which failed alone too.
  const both = removalHarness(earlierRun({ id: 481, pr: 3299, hours: 1, head: sha(2) }), earlierRun({ id: 480, pr: 3300, hours: 2, head: sha(1) }));
  buildOn(both, sha(2));
  await countOf(both, 2, 'an earlier removal of the current pull request');
  const [{ body }] = both.state.issues;
  assert.ok(body.includes('/actions/runs/480/') && body.includes('/actions/runs/481/') && !body.includes('/actions/runs/501/'), body);
});

test('the lookback stops reading earlier runs once every file has 2 pull requests', async () => {
  const h = removalHarness(earlierRun({ id: 480, pr: 3299 }), earlierRun({ id: 481, pr: 3298 }), earlierRun({ id: 482, pr: 3297 }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  assert.equal(h.fetches.length, 2, 'the current run and the first earlier run');
  assert.ok(!h.state.issues[0].body.includes('#3298'));
});

test('the lookback reads at most 100 artifacts of earlier runs and logs the stop', async () => {
  const runs = Array.from({ length: 30 }, (_, index) => earlierRun({ id: 600 + index, pr: 3000 + index, names: [BOARD], shards: [2, 3, 4, 5] }));
  const h = removalHarness(...runs);
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 0 });
  assert.equal(h.fetches.length, 101, 'the current run\'s artifact and 100 earlier ones');
  assert.ok(h.messages.some((message) => message.includes('read 100 artifacts')));
});

test('a chain that uses up the 100 artifacts still counts the current removal', async () => {
  const head = (index) => index.toString(16).padStart(40, '0');
  const chain = Array.from({ length: 30 }, (_, index) => earlierRun({ id: 600 + index, pr: 3000 + index, names: [BOARD], shards: [2, 3, 4, 5], head: head(index), on: head(index + 1) }));
  const h = removalHarness(...chain);
  buildOn(h, head(0));
  await countOf(h, 1, 'long chain');
  assert.equal(h.fetches.length, 101, 'the current run\'s artifact and 100 earlier ones');
  assert.ok(h.messages.some((message) => message.includes('read 100 artifacts')));
});

test('a report of 50 files with 11 removals each stays below the issue body limit', async () => {
  const files = Array.from({ length: 50 }, (_, index) => `packages/web/src/file${index}.test.ts`);
  const runs = Array.from({ length: 11 }, (_, index) => earlierRun({ id: 700 + index, pr: 3200 + index, names: files.slice(0, 49) }));
  const h = harness({ jobs: [vitestJob(2, 'failure')], artifacts: { 'failed-test-files-vitest-shard-2': listArchive(files) }, tree: files });
  h.state.history.push(...runs, earlierRun({ id: 720, pr: 3100, names: files.slice(49) }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { ...SUMMARY, escalated: 1 });
  const [{ body }] = h.state.issues;
  assert.ok(body.length < 65_536, `${body.length} characters`);
  assert.ok(body.includes('- `packages/web/src/file0.test.ts`: removed') && body.includes(' and 7 more'));
  assert.ok(body.includes(MARK.file(files[49])));
});

test('one run that flaked on a file in one shard and removed it in another escalates on the report it filed', async () => {
  const h = harness({
    jobs: [vitestJob(2), vitestJob(3, 'failure')],
    artifacts: { 'failed-test-files-vitest-shard-2': listArchive([MANAGER]), 'failed-test-files-vitest-shard-3': listArchive([MANAGER]) },
  });
  h.state.history.push(earlierRun({ id: 480, pr: 3299 }));
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 1, removals: 1, escalated: 1 });
  assert.equal(h.state.issues.length, 1);
  assert.equal(h.state.issues[0].title, 'Flaky test in the merge queue: manager.test.ts');
  assert.deepEqual(h.state.issues[0].labels, ['flake-report', 'flaky-test']);
  assert.equal(h.state.comments.length, 1);
  assert.ok(h.state.comments[0].body.includes(MARK.escalated) && h.state.comments[0].body.includes(MARK.removal(3299)));
  const written = h.writes().length;
  assert.deepEqual(await reportQueueFlakes(h.options()), { flakes: 1, reported: 0, removals: 1, escalated: 0 });
  assert.equal(h.writes().length, written);
});
