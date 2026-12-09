'use strict';

// Escalates a test file that removed 2 distinct pull requests from the merge queue within 24
// hours (docs/sdlc/ci.md § Flake reports from the merge queue, Repeat removals). A shard whose
// rerun failed too removes its entry, and nothing else reports it. The count is stateless: one
// request lists the failed merge-group runs of the last 24 hours, and the failed-file artifacts
// of those runs name the files. The reporter then makes sure a bot `flake-report` issue names
// the file and has the `flaky-test` label, once.
const path = require('node:path');
const {
  LABEL, CONFIRM_LABEL, BOT, MARK, NOTES, REMOVAL_MARKED, eligible, validateRun, queuedPr, findShards,
  readShardNames, keepTreeNames, listReports, ours,
} = require('./queue-flake-reader.cjs');

const WINDOW_MS = 24 * 60 * 60 * 1000;
const THRESHOLD = 2;
const MAX_RUNS = 50;
const MAX_ARTIFACTS = 100;
const MAX_SHOWN = 5;
const JOBS = 'GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs';
const COMMENTS = 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments';

const repoUrl = (base) => `https://github.com/${base.owner}/${base.repo}`;
const hasLabel = (issue, name) => (issue.labels ?? []).some((label) => (typeof label === 'string' ? label : label?.name) === name);
const unreadable = (shard) => shard.notes.includes(NOTES.absent) || shard.notes.includes(NOTES.malformed);

async function readRemovals({ github, base, run, shards, fetchImpl }) {
  for (const shard of shards) await readShardNames({ github, base, run, flake: shard, fetchImpl });
}

// The test files the removed shards of an earlier run named, or null when the run does not
// count. A run whose shards would pass the download budget is not read, and ends the lookback.
async function removedNames({ github, base, other, fetchImpl, log, budget }) {
  const jobs = await github.paginate(JOBS, { ...base, run_id: other.id, attempt_number: other.run_attempt, per_page: 100 });
  const shards = findShards(jobs, 'failure');
  if (shards.length > budget.left) {
    budget.exhausted = true;
    return null;
  }
  budget.left -= shards.length;
  await readRemovals({ github, base, run: other, shards, fetchImpl });
  if (shards.some(unreadable)) {
    log(`Run ${other.id}: a removed shard has no readable failed-file list, so the run is not counted.`);
    return null;
  }
  return shards.length ? new Set(shards.flatMap((shard) => shard.names)) : null;
}

// Created in the 24 hours up to `run`: a run created after it is not part of its count.
function inWindow(other, run) {
  const created = Date.parse(other.created_at);
  return created >= Date.parse(run.created_at) - WINDOW_MS && created <= Date.parse(run.created_at);
}

// A run counts when it is a merge-group CI run of this repository inside the window, queued
// another pull request than `run` did.
function countable(other, run, base) {
  try {
    if (!eligible(other, base.owner, base.repo)) return false;
    validateRun(other);
  } catch {
    return false;
  }
  const pr = queuedPr(other);
  return other.id !== run.id && inWindow(other, run) && pr !== undefined && pr !== queuedPr(run);
}

const iso = (ms) => new Date(ms).toISOString();

// One request, no pagination: the failed merge-group runs created in the 24 hours up to `run`.
// Yields the removals of each run newest first, so a caller that has enough can stop reading.
async function* earlierRemovals({ github, base, run, fetchImpl, log }) {
  const until = Date.parse(run.created_at);
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/ci.yml/runs', {
    ...base, event: 'merge_group', status: 'failure', created: `${iso(until - WINDOW_MS)}..${iso(until)}`, per_page: MAX_RUNS,
  });
  const runs = data.workflow_runs ?? [];
  if (runs.length >= MAX_RUNS) log(`The lookback returned ${MAX_RUNS} runs: the count is capped at ${MAX_RUNS} runs.`);
  const budget = { left: MAX_ARTIFACTS, exhausted: false };
  for (const other of runs.filter((item) => countable(item, run, base))) {
    const names = await removedNames({ github, base, other, fetchImpl, log, budget });
    if (budget.exhausted) return log(`The lookback read ${MAX_ARTIFACTS} artifacts: the count stops at run ${other.id}.`);
    if (names) yield { run: other, pr: queuedPr(other), names };
  }
}

// file -> the time (ms) the latest closed bot report that names it was closed, or 0. Closing a
// report means the test is fixed: a removal from a run created before that does not count again.
async function closeTimes({ github, base, run, names }) {
  const closed = (await listReports(github, base, { state: 'closed', since: iso(Date.parse(run.created_at) - WINDOW_MS) })).filter(ours);
  return new Map(names.map((name) => [name, Math.max(0, ...closed.filter((item) => item.body.includes(MARK.file(name))).map((item) => Date.parse(item.closed_at) || 0))]));
}

// file -> (pull request number -> the run that removed it). The same pull request counts once.
// Reading stops once every file of `run` has THRESHOLD pull requests.
async function countRemovals({ github, base, run, pr, names, fetchImpl, log }) {
  const closedAt = await closeTimes({ github, base, run, names });
  const counts = new Map(names.map((name) => [name, new Map()]));
  const add = (from, number, found) => {
    for (const name of found) {
      if (counts.has(name) && !counts.get(name).has(number) && Date.parse(from.created_at) >= closedAt.get(name)) counts.get(name).set(number, from);
    }
  };
  add(run, pr, names);
  for await (const earlier of earlierRemovals({ github, base, run, fetchImpl, log })) {
    add(earlier.run, earlier.pr, earlier.names);
    if ([...counts.values()].every((prs) => prs.size >= THRESHOLD)) break;
  }
  return counts;
}

// At most MAX_SHOWN pull requests for a file: a long list must not pass GitHub's body limit.
function removalLines(base, files) {
  return [...files].map(([name, prs]) => {
    const removed = [...prs].slice(0, MAX_SHOWN).map(([pr, run]) => `${base.owner}/${base.repo}#${pr} ([run ${run.id}](${repoUrl(base)}/actions/runs/${run.id}/attempts/${run.run_attempt}))`);
    const more = prs.size > MAX_SHOWN ? ` and ${prs.size - MAX_SHOWN} more` : '';
    return `- \`${name}\`: removed ${removed.join(' and ')}${more}`;
  });
}

function markers(key, files) {
  const prs = new Set([...files.values()].flatMap((removed) => [...removed.keys()]));
  return [MARK.occurrence(key), ...[...files.keys()].map(MARK.file), ...[...prs].map(MARK.removal)];
}

function escalationBody({ base, key, files, first, labelAdded }) {
  const label = labelAdded ? `The reporter added the \`${CONFIRM_LABEL}\` label.` : `This report has the \`${CONFIRM_LABEL}\` label.`;
  return [
    ...markers(key, files), ...(first ? [MARK.escalated] : []), '',
    first
      ? 'Test files this report names removed 2 distinct pull requests from the merge queue within 24 hours. In each removal the shard failed its first run and its whole-shard rerun.'
      : 'Test files this report names removed more pull requests from the merge queue.',
    '', ...removalLines(base, files),
    ...(first ? ['', `${label} A person who disagrees removes the label. The reporter does not add it again.`] : []),
  ].join('\n');
}

async function createReport({ github, base, key, files }) {
  const names = [...files.keys()];
  const title = `Test removed 2 PRs from the merge queue: ${path.posix.basename(names[0])}${names.length > 1 ? ` and ${names.length - 1} more` : ''}`;
  const body = [
    MARK.report, ...markers(key, files), '',
    'Each test file below removed 2 distinct pull requests from the merge queue within 24 hours: its shard failed the first run and the whole-shard rerun, so the queue dropped the entry. See `docs/sdlc/ci.md` § Flake reports from the merge queue.', '',
    ...removalLines(base, files), '',
    '### What to do', '',
    `The reporter adds the \`${CONFIRM_LABEL}\` label to this report: a Squawk automation then starts a task to fix or quarantine the test. If you disagree, remove the label. The reporter does not add it again. Close the issue when the test is fixed or quarantined.`,
  ].join('\n');
  const { data } = await github.request('POST /repos/{owner}/{repo}/issues', { ...base, title, body, labels: [LABEL] });
  return data;
}

// Adds the label once, then the comment. A report that already has the escalated marker, which a
// person may have unlabelled since, only gets a removal comment, once per run attempt.
async function escalateReport({ github, base, key, issue, files }) {
  const comments = (await github.paginate(COMMENTS, { ...base, issue_number: issue.number, per_page: 100 }))
    .filter((comment) => comment.user?.login === BOT).map((comment) => comment.body ?? '');
  const escalated = [issue.body ?? '', ...comments].some((text) => text.includes(MARK.escalated));
  if (escalated && comments.some((text) => text.includes(MARK.occurrence(key)) && REMOVAL_MARKED.test(text))) return 0;
  const labelAdded = !escalated && !hasLabel(issue, CONFIRM_LABEL);
  if (labelAdded) await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { ...base, issue_number: issue.number, labels: [CONFIRM_LABEL] });
  const body = escalationBody({ base, key, files, first: !escalated, labelAdded });
  await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...base, issue_number: issue.number, body });
  return 1;
}

// Groups the files by the open report that names them, lowest number first. Files no report
// names go into one new report for the run attempt, which a replay finds through its markers.
function groupByReport(files, open, made) {
  const groups = new Map();
  const left = new Map();
  for (const [name, prs] of files) {
    const issue = open.find((item) => item.body.includes(MARK.file(name))) ?? (made?.body.includes(MARK.file(name)) ? made : undefined);
    if (!issue) left.set(name, prs);
    else groups.set(issue.number, { issue, files: new Map([...(groups.get(issue.number)?.files ?? []), [name, prs]]) });
  }
  return { groups, left };
}

async function escalateFiles({ github, base, run, files, log }) {
  const key = `${base.owner}/${base.repo}:${run.id}:${run.run_attempt}`;
  const recent = (await listReports(github, base, { state: 'all', since: run.created_at })).filter(ours);
  const made = recent.find((item) => item.body.includes(MARK.occurrence(key)) && REMOVAL_MARKED.test(item.body));
  const open = (await listReports(github, base, { state: 'open' })).filter(ours).sort((a, b) => a.number - b.number);
  const { groups, left } = groupByReport(files, open, made);
  if (left.size && made) log(`The report this attempt made does not name ${left.size} escalating file(s): none written.`);
  if (left.size && !made) {
    const issue = await createReport({ github, base, key, files: left });
    groups.set(issue.number, { issue, files: left });
  }
  let escalated = 0;
  for (const group of groups.values()) escalated += await escalateReport({ github, base, key, ...group });
  return escalated;
}

// Reads the names of the removed shards of `run` and counts the pull requests that removed
// each. Returns the number of reports written to.
async function escalateRemovals({ github, base, run, shards, fetchImpl, log, labels }) {
  if (!shards.length) return 0;
  await readRemovals({ github, base, run, shards, fetchImpl });
  await keepTreeNames({ github, base, run, flakes: shards });
  for (const shard of shards) log(`${shard.kind.title} ${shard.shard}/${shard.total} failed its rerun, so the queue removed the entry: ${shard.names.length} test file(s) named.`);
  const pr = queuedPr(run);
  const names = [...new Set(shards.flatMap((shard) => shard.names))];
  if (!pr || !names.length) return 0;
  const counts = await countRemovals({ github, base, run, pr, names, fetchImpl, log });
  for (const [name, prs] of counts) log(`${name}: ${prs.size} distinct pull request(s) removed within 24 hours.`);
  const files = new Map([...counts].filter(([, prs]) => prs.size >= THRESHOLD));
  if (!files.size) return 0;
  await labels();
  return escalateFiles({ github, base, run, files, log });
}

module.exports = { escalateRemovals };
