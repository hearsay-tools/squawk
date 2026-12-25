'use strict';

// What the merge-queue flake reporter and the removal escalation share: the CI shard jobs, the
// failed-file artifact read as untrusted bytes, the merge group's tree check, and the markers
// that make a rerun of the reporter write nothing twice (docs/sdlc/ci.md § Flake reports from
// the merge queue). Nothing here writes to disk or runs what it reads.
const { readList, parseNames, MAX_ARCHIVE_BYTES } = require('./queue-flake-artifact.cjs');

const LABEL = 'flake-report';
const CONFIRM_LABEL = 'flaky-test';
const BOT = 'github-actions[bot]';
const MAX_NAMES = 50;
// The jobs API reports a failed `continue-on-error` step as `success`, so the first test step's
// own conclusion cannot show its failure. ci.yml runs the rerun step only when the first step's
// outcome is `failure`, so a rerun step that concluded `success` is the flake.
const SHARD_KINDS = [
  {
    job: 'vitest', firstId: 'record', rerunId: 'rerun', title: 'Vitest shard',
    first: 'Run server and cockpit unit suites with Squeal recording',
    rerun: 'Rerun server and cockpit unit suites with Squeal recording',
    artifact: 'failed-test-files-vitest-shard-',
  },
  {
    job: 'cockpit-browser', firstId: 'e2e', rerunId: 'e2e-rerun', title: 'Cockpit browser E2E shard',
    first: 'Run cockpit browser E2E', rerun: 'Rerun cockpit browser E2E',
    artifact: 'failed-test-files-cockpit-browser-shard-',
  },
].map((kind) => ({ ...kind, pattern: new RegExp(`^${kind.title} (\\d{1,2})/(\\d{1,2})$`) }));
const MARK = {
  report: '<!-- cez-flake-report:v1 -->',
  occurrence: (key) => `<!-- cez-flake-occurrence:v1:${key} -->`,
  file: (name) => `<!-- cez-flake-file:v1:${name} -->`,
  shard: (flake) => `<!-- cez-flake-shard:v1:${flake.kind.job}:${flake.shard} -->`,
  escalated: '<!-- cez-flake-escalated:v1 -->',
  removal: (pr) => `<!-- cez-flake-removal:v1:${pr} -->`,
};
const REMOVAL_MARKED = /<!-- cez-flake-removal:v1:\d+ -->/;
const NOTES = {
  absent: 'No failed-file list from this run attempt is available.',
  malformed: 'The failed-file list was malformed.',
  empty: 'The first run\'s failed-file list is empty: its failure named no test file. Read the job log.',
  tree: 'The merge group\'s tree was too large to check the names against.',
  dropped: (count) => `${count} ${count === 1 ? 'name' : 'names'} dropped: not a test file in the merge group's tree.`,
  omitted: (count) => `${count} more names left out.`,
};

const visible = (message) => Object.assign(new Error(message), { visible: true });
const gone = () => Object.assign(new Error('Artifact gone'), { code: 'gone' });

function assertValidRepo(owner, repo) {
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) throw new Error('Invalid repository');
}

// A merge-group CI run of this repository, in any state.
function groupRun(run, owner, repo) {
  return run?.name === 'CI' && run.path === '.github/workflows/ci.yml'
    && run.event === 'merge_group' && run.head_repository?.full_name === `${owner}/${repo}`
    && /^gh-readonly-queue\//.test(run.head_branch ?? '');
}

const eligible = (run, owner, repo) => run?.status === 'completed' && groupRun(run, owner, repo);

function validateRun(run) {
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1
      || !/^[a-f0-9]{40}$/.test(run.head_sha) || !Number.isFinite(Date.parse(run.created_at))) {
    throw new Error('Invalid merge-group run metadata');
  }
}

const QUEUE_BRANCH = /^gh-readonly-queue\/.+\/pr-(\d+)-([0-9a-f]{40})$/;
// The pull request number a merge-group run queued, or undefined.
const queuedPr = (run) => QUEUE_BRANCH.exec(run.head_branch ?? '')?.[1];
// The commit a merge group was built on, or undefined: the head of the group before it in the
// queue, or of the base branch.
const groupBase = (run) => QUEUE_BRANCH.exec(run.head_branch ?? '')?.[2];

function shardOf(job) {
  for (const kind of SHARD_KINDS) {
    const match = kind.pattern.exec(job.name ?? '');
    if (match) return { kind, shard: Number(match[1]), total: Number(match[2]) };
  }
  return null;
}

// The shard jobs of one attempt whose rerun step concluded `rerun`: `success` is a flake, the
// rerun passed; `failure` is a removal, the queue drops the entry.
function findShards(jobs, rerun) {
  const shards = [];
  for (const job of jobs) {
    const found = shardOf(job);
    if (!found || !Number.isSafeInteger(job.id) || job.id < 1) continue;
    const step = (name) => (job.steps ?? []).find((item) => item.name === name);
    const first = step(found.kind.first);
    if (first && first.conclusion !== 'skipped' && step(found.kind.rerun)?.conclusion === rerun) {
      shards.push({ ...found, jobId: job.id, ran: [Date.parse(job.started_at), Date.parse(job.completed_at)], names: [], dropped: 0, notes: [] });
    }
  }
  return shards;
}

async function requireLabels(github, base) {
  for (const name of [LABEL, CONFIRM_LABEL]) {
    try {
      await github.request('GET /repos/{owner}/{repo}/labels/{name}', { ...base, name });
    } catch (error) {
      if (error?.status === 404) throw visible(`The label \`${name}\` is missing. Create it, then rerun this job.`);
      throw error;
    }
  }
}

async function readCapped(body, limit) {
  const reader = body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw Object.assign(new Error('Archive above its limit'), { code: 'malformed' });
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

// Asks GitHub for the signed URL without forwarding the reporting token to blob storage.
async function downloadArchive(github, args, fetchImpl) {
  let response;
  try {
    response = await github.request('GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}', { ...args, archive_format: 'zip', request: { redirect: 'manual' } });
  } catch (error) {
    if (error?.status === 404 || error?.status === 410) throw gone();
    throw error;
  }
  const location = response.headers?.location;
  if (!location) throw new Error('No artifact download URL');
  const url = new URL(location);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid artifact URL');
  const blob = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
  if (blob.status === 404 || blob.status === 410) throw gone();
  if (!blob.ok || !blob.body) throw new Error('Unavailable artifact');
  return readCapped(blob.body, MAX_ARCHIVE_BYTES);
}

// Every attempt of a run uploads under the same name with `overwrite: true`, and the artifact API
// names no attempt. Only an artifact created while the flaked job ran belongs to this attempt.
async function artifactFor(github, base, run, flake) {
  const name = `${flake.kind.artifact}${flake.shard}`;
  const [started, completed] = flake.ran;
  const artifacts = await github.paginate('GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts', { ...base, run_id: run.id, name, per_page: 100 });
  return artifacts.filter((item) => item.name === name && !item.expired && item.workflow_run?.id === run.id && Number.isSafeInteger(item.id)
    && Date.parse(item.created_at) >= started && Date.parse(item.created_at) <= completed)
    .sort((a, b) => b.id - a.id)[0];
}

async function readShardNames({ github, base, run, flake, fetchImpl }) {
  const artifact = await artifactFor(github, base, run, flake);
  if (!artifact) return flake.notes.push(NOTES.absent);
  if (artifact.size_in_bytes > MAX_ARCHIVE_BYTES) return flake.notes.push(NOTES.malformed);
  let text;
  try {
    text = readList(await downloadArchive(github, { ...base, artifact_id: artifact.id }, fetchImpl));
  } catch (error) {
    if (error.code === 'gone') return flake.notes.push(NOTES.absent);
    if (error.code === 'malformed') return flake.notes.push(NOTES.malformed);
    throw error;
  }
  const { names, dropped } = parseNames(text);
  Object.assign(flake, { names, dropped });
  if (!names.length && !dropped) flake.notes.push(NOTES.empty);
}

// Keeps the names that are regular files in the merge group's tree.
async function keepTreeNames({ github, base, run, flakes }) {
  if (flakes.some((flake) => flake.names.length)) {
    const { data } = await github.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { ...base, tree_sha: run.head_sha, recursive: '1' });
    const files = data.truncated ? null : new Set(data.tree
      .filter((entry) => entry.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')).map((entry) => entry.path));
    for (const flake of flakes) {
      if (!flake.names.length) continue;
      if (!files) {
        flake.notes.push(NOTES.tree);
        flake.names = [];
        continue;
      }
      const kept = flake.names.filter((name) => files.has(name));
      flake.dropped += flake.names.length - kept.length;
      flake.names = kept;
    }
  }
  let room = MAX_NAMES;
  for (const flake of flakes) {
    if (flake.dropped) flake.notes.push(NOTES.dropped(flake.dropped));
    if (flake.names.length > room) flake.notes.push(NOTES.omitted(flake.names.length - room));
    flake.names = flake.names.slice(0, room);
    room -= flake.names.length;
  }
}

const listReports = (github, base, query) => github.paginate('GET /repos/{owner}/{repo}/issues', { ...base, labels: LABEL, creator: BOT, per_page: 100, ...query });
const ours = (item) => item.user?.login === BOT && !item.pull_request && (item.body ?? '').includes(MARK.report);

module.exports = {
  LABEL, CONFIRM_LABEL, BOT, SHARD_KINDS, MARK, NOTES, REMOVAL_MARKED, visible, assertValidRepo, groupRun, eligible, validateRun,
  queuedPr, groupBase, findShards, requireLabels, readShardNames, keepTreeNames, listReports, ours,
};
