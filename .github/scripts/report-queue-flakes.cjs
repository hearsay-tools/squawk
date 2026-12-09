'use strict';

// Files flake reports for merge-queue shards that passed only on their rerun (docs/sdlc/ci.md
// § Flake reports from the merge queue; hearsay-tools/cezarion#3291), then escalates a test file
// that removed 2 distinct PRs from the queue within 24 hours. report-queue-flakes.yml
// runs it from trusted default-branch code after a merge-group CI run. It reads step
// conclusions from the Actions API, the shard's failed-file artifact as untrusted bytes, and
// the merge group's tree through the Git API. It never checks out or runs queued code.
const path = require('node:path');
const {
  LABEL, CONFIRM_LABEL, BOT, SHARD_KINDS, MARK, assertValidRepo, eligible, validateRun, queuedPr, findShards, requireLabels,
  readShardNames, keepTreeNames, listReports, ours,
} = require('./queue-flake-reader.cjs');
const { escalateRemovals } = require('./queue-flake-removals.cjs');

function details(base, run, flakes, names) {
  const repoUrl = `https://github.com/${base.owner}/${base.repo}`;
  const pr = queuedPr(run);
  const rows = flakes.map((flake) => {
    const listed = flake.names.filter((name) => names.has(name));
    const cell = [listed.length ? listed.map((name) => `\`${name}\``).join('<br>') : 'No names.', ...flake.notes].join(' ');
    return `| [${flake.kind.title} ${flake.shard}/${flake.total}](${repoUrl}/actions/runs/${run.id}/job/${flake.jobId}) | ${cell} |`;
  });
  return [
    `- Merge group commit: [\`${run.head_sha.slice(0, 7)}\`](${repoUrl}/commit/${run.head_sha})`,
    ...(pr ? [`- Queued pull request: ${base.owner}/${base.repo}#${pr}`] : []),
    `- CI run: [${run.id}, attempt ${run.run_attempt}](${repoUrl}/actions/runs/${run.id}/attempts/${run.run_attempt})`,
    '',
    '| Shard | Test files that failed in the first run |',
    '| --- | --- |',
    ...rows,
  ];
}

const FILE_MARK = /<!-- cez-flake-file:v1:(\S+) -->/g;
const markedFiles = (text) => [...text.matchAll(FILE_MARK)].map((match) => match[1]);

// What earlier deliveries of this run attempt already wrote, on open and closed reports alike:
// the new report, if any, and every file and shard a comment of the attempt names. A report or
// comment updated after the run started is updated at or after `run.created_at`.
async function recordedWrites({ github, base, run, key }) {
  const recent = (await listReports(github, base, { state: 'all', since: run.created_at })).filter(ours);
  const created = recent.some((item) => item.body.includes(MARK.occurrence(key)));
  const commented = [];
  for (const issue of recent) {
    const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...base, issue_number: issue.number, per_page: 100 });
    commented.push(...comments.filter((comment) => comment.user?.login === BOT && (comment.body ?? '').includes(MARK.occurrence(key))).map((comment) => comment.body));
  }
  return { created, names: new Set(commented.flatMap(markedFiles)), commented: commented.join('\n') };
}

async function addOccurrence({ github, base, run, key, issue, flakes, names }) {
  const shown = flakes.filter((flake) => flake.names.some((name) => names.has(name)));
  const body = [
    MARK.occurrence(key), ...[...names].map(MARK.file), ...shown.map(MARK.shard), '',
    'A later merge group flaked on test files this report names: they failed the first run and passed the whole-shard rerun.', '',
    ...details(base, run, shown, names),
  ].join('\n');
  await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...base, issue_number: issue.number, body });
  return 1;
}

async function fileReport({ github, base, run, key, flakes, left }) {
  const names = [...left];
  const title = names.length
    ? `Flaky test in the merge queue: ${path.posix.basename(names[0])}${names.length > 1 ? ` and ${names.length - 1} more` : ''}`
    : `Flaky merge-queue shard without test names: ${flakes.map((flake) => `${flake.kind.title} ${flake.shard}/${flake.total}`).join(', ')}`;
  const body = [
    MARK.report, MARK.occurrence(key), ...names.map(MARK.file), '',
    'A merge-queue shard failed its first test run and passed its whole-shard rerun, so the queue entry passed. A test that passes only on a rerun is flaky. See `docs/sdlc/ci.md` § Flake reports from the merge queue.', '',
    ...details(base, run, flakes, left), '',
    '### What to do', '',
    `This report starts no task. If the flake is real, add the \`${CONFIRM_LABEL}\` label: a Squawk automation then starts a task to fix or quarantine the test. The reporter also adds \`${CONFIRM_LABEL}\` when one test file removes 2 distinct pull requests from the merge queue within 24 hours. A later merge group that flakes on a file this report names adds a comment here. Close the issue when the test is fixed or quarantined.`,
  ].join('\n');
  await github.request('POST /repos/{owner}/{repo}/issues', { ...base, title, body, labels: [LABEL] });
  return 1;
}

// A file an open report names gets one comment there per run attempt. Every other file, and
// every flaked shard without a name, goes into one new report for the run attempt. Comments
// come first, so a report for the attempt means every write of the attempt is done.
async function writeReports({ github, base, run, flakes }) {
  const key = `${base.owner}/${base.repo}:${run.id}:${run.run_attempt}`;
  const recorded = await recordedWrites({ github, base, run, key });
  if (recorded.created) return 0;
  const open = (await listReports(github, base, { state: 'open' })).filter(ours).sort((a, b) => a.number - b.number);
  const held = new Map();
  const left = new Set();
  for (const name of flakes.flatMap((flake) => flake.names)) {
    if (recorded.names.has(name)) continue;
    const issue = open.find((item) => item.body.includes(MARK.file(name)));
    if (!issue) left.add(name);
    else held.set(issue.number, { issue, names: (held.get(issue.number)?.names ?? new Set()).add(name) });
  }
  let reported = 0;
  for (const { issue, names } of held.values()) reported += await addOccurrence({ github, base, run, key, issue, flakes, names });
  // A shard that lost its names since an earlier delivery commented on it is already reported.
  const fresh = flakes.filter((flake) => flake.names.some((name) => left.has(name))
    || (!flake.names.length && !recorded.commented.includes(MARK.shard(flake))));
  if (fresh.length) reported += await fileReport({ github, base, run, key, flakes: fresh, left });
  return reported;
}

const once = (task) => {
  let pending;
  return () => (pending ??= task());
};

async function reportFlakes({ github, base, run, flakes, fetchImpl, log, labels }) {
  if (!flakes.length) return 0;
  await labels();
  for (const flake of flakes) await readShardNames({ github, base, run, flake, fetchImpl });
  await keepTreeNames({ github, base, run, flakes });
  for (const flake of flakes) log(`${flake.kind.title} ${flake.shard}/${flake.total} passed only on its rerun: ${flake.names.length} test file(s) named.`);
  return writeReports({ github, base, run, flakes });
}

// The workflow's concurrency group is the issue-write lock for these markers. Flakes first,
// then the shards whose rerun failed too, which the queue removes (queue-flake-removals.cjs).
async function reportQueueFlakes({ github, owner, repo, event, log = () => {}, fetchImpl = fetch }) {
  assertValidRepo(owner, repo);
  const run = event.workflow_run;
  const none = { flakes: 0, reported: 0, removals: 0, escalated: 0 };
  if (event.action !== 'completed' || !eligible(run, owner, repo)) return none;
  validateRun(run);
  const base = { owner, repo };
  const jobs = await github.paginate('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', { ...base, run_id: run.id, attempt_number: run.run_attempt, per_page: 100 });
  const flakes = findShards(jobs, 'success');
  const removals = findShards(jobs, 'failure');
  if (!flakes.length && !removals.length) {
    log(`Run ${run.id} attempt ${run.run_attempt}: no shard passed only on its rerun or was removed.`);
    return none;
  }
  const labels = once(() => requireLabels(github, base));
  const common = { github, base, run, fetchImpl, log, labels };
  const reported = await reportFlakes({ ...common, flakes });
  const escalated = await escalateRemovals({ ...common, shards: removals });
  return { flakes: flakes.length, reported, removals: removals.length, escalated };
}

module.exports = { reportQueueFlakes, MARK, SHARD_KINDS, LABEL, CONFIRM_LABEL };
