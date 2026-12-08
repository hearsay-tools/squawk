// Read-only diagnosis of a PR's native CI run for the recovery cases a failed-jobs
// rerun cannot fix: a missing run, a stale event, an abandoned job, a startup failure
// and a job stuck in the queue.
// It runs on the agent's host, so it still works while GitHub Actions is degraded.
// See docs/sdlc/ci.md § Re-running a failed job.
const {execFileSync} = require('node:child_process');
const {parseArgs: nodeParseArgs} = require('node:util');

const QUEUED_BOUND_MS = 15 * 60 * 1000;
// Peer runs within this distance of the failed run's creation, before or after it.
const PEER_WINDOW_MS = 60 * 60 * 1000;
// A PR with no run, or a stale run, waits this long for another PR's run before a close and reopen.
const DELIVERY_BOUND_MS = 60 * 60 * 1000;
const ABANDONED = /was never created \(abandoned\)/;
// The errors CI's PR checks raise when the event's head or base no longer matches the PR.
const STALE_INPUT = /\bPR changed\b|pull request changed (after|during)|PR head or base changed|PR merge input moved/;
const GATES = new Set(['Review preflight', 'Unit, build, E2E, and package']);
const PR_CI_EVENTS = new Set(['pull_request', 'pull_request_target']);
// No GitHub API returns the cause of a startup_failure: the run has no job and no check run.
// Only the run's web page shows it, in its Annotations.
const ANNOTATION = /annotationContainer"[^>]*>\s*<div>([\s\S]*?)<\/div>/g;
const ANNOTATION_LIMIT = 500;
const POLICY = /\bActions (?:event )?policy\b/i;
const ENTITIES = {amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'"};

function parseArgs(argv) {
  const {values} = nodeParseArgs({args: argv, options: {pr: {type: 'string'}, repo: {type: 'string'}, help: {type: 'boolean'}}});
  if (values.help) return {help: true};
  if (!/^\d+$/.test(values.pr ?? '')) throw new Error('Supply --pr <number>');
  if (values.repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(values.repo)) throw new Error('--repo must be OWNER/REPO');
  return {pr: Number(values.pr), repo: values.repo ?? 'hearsay-tools/squawk'};
}

const ageMs = (timestamp, now) => now - Date.parse(timestamp);
const minutes = ms => Math.floor(ms / 60_000);

function latestRun(runs) {
  return [...runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
}

function stuckJobs(run, jobs, now) {
  const queued = jobs.filter(job => job.status === 'queued' && ageMs(job.created_at, now) > QUEUED_BOUND_MS);
  if (queued.length || jobs.length || run.status !== 'queued' || ageMs(run.created_at, now) <= QUEUED_BOUND_MS) return queued;
  return [{name: 'The whole run', created_at: run.created_at}];
}

function peerStartup(peers, headSha) {
  const others = peers.filter(run => run.head_sha !== headSha && run.status === 'completed');
  return {failed: others.filter(run => run.conclusion === 'startup_failure').length, total: others.length};
}

function abandonedNeeds(gateJobs, annotationsOf) {
  return gateJobs.flatMap(job => annotationsOf(job).filter(note => ABANDONED.test(note.message)).map(note => note.message.split(' was never created')[0]));
}

// Whether GitHub delivers PR events now: another PR's CI run created after this PR's last update.
function delivery(options, pr, request, now) {
  const since = pr.updated_at;
  const recent = [...PR_CI_EVENTS].flatMap(event =>
    (request(`/repos/${options.repo}/actions/workflows/ci.yml/runs?event=${event}&per_page=20`).workflow_runs ?? [])
      .filter(run => PR_CI_EVENTS.has(run.event)));
  const samePr = run => run.head_sha === pr.head.sha || (run.head_branch === pr.head.ref && run.head_repository?.full_name === pr.head.repo?.full_name);
  const later = recent.filter(run => !samePr(run) && Date.parse(run.created_at) > Date.parse(since));
  const waited = ageMs(since, now);
  const base = {since, minutes: minutes(waited)};
  const peer = [...later].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
  if (peer) return {state: 'delivered', ...base, peerRunId: peer.id, peerCreatedAt: peer.created_at};
  return {state: waited > DELIVERY_BOUND_MS ? 'quiet' : 'lagging', ...base};
}

// A shell step's echoed source starts with this colour code; it is not output.
const ECHOED = '\u001b[36;1m';

function staleInLog(log) {
  const line = log.split('\n').find(text => !text.includes(ECHOED) && STALE_INPUT.test(text));
  return line?.replace(/^\S+Z\s/, '').trim();
}

// The patch guard reports with core.info, so its stale message is only in the job log.
function jobStaleMessage(job, annotationsOf, logOf) {
  const note = annotationsOf(job).find(candidate => STALE_INPUT.test(candidate.message));
  return note ? note.message : staleInLog(logOf(job));
}

// Gates fail whenever a job they need failed, so only the other failed jobs count.
function staleInput(run, jobs, annotationsOf, logOf) {
  if (run.conclusion !== 'failure') return undefined;
  const failed = jobs.filter(job => job.conclusion === 'failure' && !GATES.has(job.name));
  const found = failed.map(job => ({job, message: jobStaleMessage(job, annotationsOf, logOf)}));
  const message = found.find(entry => entry.message)?.message;
  if (!message) return undefined;
  return {message, others: found.filter(entry => !entry.message).map(entry => entry.job.name)};
}

function pageAnnotation(html) {
  const notes = [...html.matchAll(ANNOTATION)].map(([, inner]) => inner.replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, name) => ENTITIES[name]).replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!notes.length) return undefined;
  const text = notes.join(' | ');
  return text.length > ANNOTATION_LIMIT ? `${text.slice(0, ANNOTATION_LIMIT - 1)}…` : text;
}

// The annotation on a startup-failed run's page, or why it could not be read.
function runAnnotation(url, page) {
  try {
    const text = pageAnnotation(page(url));
    return text ? {text, policy: POLICY.test(text)} : {unread: 'the page shows no annotation'};
  } catch (error) {
    return {unread: String(error.message ?? error).split('\n')[0]};
  }
}

function memoize(read) {
  const cache = new Map();
  return job => {
    if (!cache.has(job.id)) cache.set(job.id, read(job));
    return cache.get(job.id);
  };
}

function diagnose(options, {request, page = readPage, now = Date.now()}) {
  const pr = request(`/repos/${options.repo}/pulls/${options.pr}`);
  const runs = [...PR_CI_EVENTS].flatMap(event =>
    (request(`/repos/${options.repo}/actions/workflows/ci.yml/runs?event=${event}&head_sha=${pr.head.sha}&per_page=20`).workflow_runs ?? [])
      .filter(run => PR_CI_EVENTS.has(run.event)));
  const run = latestRun(runs);
  const base = {repo: options.repo, pr: options.pr, headSha: pr.head.sha};
  if (!run) return {...base, kind: 'no-run', delivery: delivery(options, pr, request, now)};
  const at = {...base, runId: run.id, attempt: run.run_attempt};
  if (run.conclusion === 'startup_failure') {
    const url = run.html_url ?? `https://github.com/${options.repo}/actions/runs/${run.id}`;
    const annotation = runAnnotation(url, page);
    if (annotation.policy) return {...at, kind: 'startup-policy', url, annotation: annotation.text};
    const stamp = offset => new Date(Date.parse(run.created_at) + offset).toISOString().replace(/\.\d+Z$/, 'Z');
    const peers = request(`/repos/${options.repo}/actions/runs?event=${run.event}&created=${stamp(-PEER_WINDOW_MS)}..${stamp(PEER_WINDOW_MS)}&per_page=100`).workflow_runs;
    return {...at, kind: 'startup-failure', url, ...annotation, peers: peerStartup(peers, pr.head.sha)};
  }
  const jobs = request(`/repos/${options.repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`).jobs;
  const stuck = stuckJobs(run, jobs, now);
  if (stuck.length) return {...at, kind: 'queued', jobs: stuck.map(job => ({name: job.name, minutes: minutes(ageMs(job.created_at, now))}))};
  const annotationsOf = memoize(job => request(`/repos/${options.repo}/check-runs/${job.id}/annotations`));
  const stale = staleInput(run, jobs, annotationsOf, job => request(`/repos/${options.repo}/actions/jobs/${job.id}/logs`));
  if (stale) return {...at, kind: 'stale-input', ...stale, delivery: delivery(options, pr, request, now)};
  // Both gates run with `if: always()`, so a completed run without one never created it.
  const absent = run.status === 'completed' ? [...GATES].filter(name => !jobs.some(job => job.name === name)) : [];
  const gates = jobs.filter(job => GATES.has(job.name) && job.conclusion === 'failure');
  const needs = [...absent, ...abandonedNeeds(gates, annotationsOf)];
  if (needs.length) return {...at, kind: 'abandoned', needs: [...new Set(needs)]};
  return {...at, kind: 'other', status: run.status, conclusion: run.conclusion};
}

function reopen({pr, repo}) {
  return `gh pr close ${pr} --repo ${repo} && gh pr reopen ${pr} --repo ${repo}`;
}

function deliveryCause({state, since, minutes: waited, peerRunId, peerCreatedAt}) {
  if (state === 'delivered') return `Run ${peerRunId} for another PR was created at ${peerCreatedAt}, after this PR's last update at ${since}: GitHub delivers events.`;
  if (state === 'quiet') return `No CI run for another PR was created in the ${waited} min since this PR's last update at ${since}, so no peer shows whether GitHub delivers events.`;
  return `No CI run for another PR was created after this PR's last update at ${since} (${waited} min ago): GitHub is delivering events late.`;
}

function deliveryRecovery(d, alternative = '') {
  if (d.delivery.state === 'lagging') return `Recovery: wait. Do not close and reopen the PR: that cancels the late run and leaves cancelled and failed checks. Run this script again after another PR's run starts, or after ${minutes(DELIVERY_BOUND_MS)} min.`;
  return `Recovery: close and reopen the PR once: ${reopen(d)}${alternative}`;
}

const NOTICES = {
  'no-run': d => [`PR #${d.pr} head ${d.headSha} has no native CI run. ${deliveryCause(d.delivery)}${d.delivery.state === 'delivered' ? ' This PR\'s event was dropped.' : ''}`, deliveryRecovery(d)],
  'stale-input': d => [`Run ${d.runId} attempt ${d.attempt} failed because the PR's head or base moved after its event: ${d.message}`,
    `${d.others.length ? `${d.others.join(', ')} also failed without a stale-input error: read ${d.others.length > 1 ? 'their logs' : 'its log'}. A code defect needs a fix pushed, which also starts a new event.` : 'This is not a code defect.'} A rerun replays the same event and fails the same way. ${deliveryCause(d.delivery)}`,
    deliveryRecovery(d, ', or push a new head. Either starts a new event.')],
  abandoned: d => [`Run ${d.runId} attempt ${d.attempt}: ${d.needs.join(', ')} was never created (abandoned). "Re-run failed jobs" cannot recreate it.`,
    `Recovery: a full rerun, without --failed: gh run rerun ${d.runId} --repo ${d.repo}. If that attempt fails the same way, push a new head.`],
  queued: d => [`Run ${d.runId} attempt ${d.attempt}: ${d.jobs.map(job => `${job.name} (queued ${job.minutes} min)`).join(', ')}. A job normally starts within seconds; the bound is ${minutes(QUEUED_BOUND_MS)} min. GitHub cannot retry a run that ends with queued jobs.`,
    `Recovery: close and reopen the PR for a fresh native run on the same head: ${reopen(d)}. Push a new head only if the new run also stays queued. Do not push an empty commit.`],
  'startup-failure': startupNotice,
  'startup-policy': d => [`Run ${d.runId} ended startup_failure with 0 jobs. Its annotation on ${d.url}: "${d.annotation}"`,
    'A GitHub Actions policy blocks the run\'s trigger. A repository or organization admin must change the Actions policy; ask the owner. Do not close and reopen the PR, push or wait for other PRs: every run fails the same way until the policy changes.'],
  other: d => d.conclusion === 'success' ? [`Run ${d.runId} attempt ${d.attempt} succeeded. Nothing to recover.`] : [`Run ${d.runId} attempt ${d.attempt} is ${d.conclusion ?? d.status}: no abandoned, stale-input, startup-failed or stuck-queued job.`,
    d.status === 'completed' ? `Recovery: read the failing job's log. A flaky failure uses Re-run failed jobs: gh run rerun ${d.runId} --failed --repo ${d.repo}` : 'Wait for the run to complete.'],
};

function startupPeers({failed, total}) {
  const window = `within ${minutes(PEER_WINDOW_MS) / 60} h of it`;
  if (failed > 0) return `${failed} of ${total} other PR runs ${window} also ended startup_failure: the cause is shared by every PR, such as an Actions policy or a GitHub incident, not this PR's change.`;
  if (total > 0) return `None of ${total} other PR runs ${window} ended startup_failure: the cause is in this PR or a repository setting.`;
  return `No other PR ran ${window}.`;
}

function startupNotice(d) {
  const cause = d.text
    ? [`Its annotation on ${d.url}: "${d.text}"`, `Recovery: act on the annotation. A workflow file error needs a fix pushed. Otherwise close and reopen this PR once: ${reopen(d)}`]
    : [`Its annotation could not be read (${d.unread}). ${startupPeers(d.peers)}`,
      `Recovery: read the Annotations on ${d.url} first. An Actions policy message needs an admin to change the Actions policy, and a retry fails the same way. Otherwise close and reopen this PR once: ${reopen(d)}`];
  return [`Run ${d.runId} ended startup_failure with 0 jobs. GitHub cannot re-run it.`, ...cause];
}

const recoveryNotice = diagnosis => NOTICES[diagnosis.kind](diagnosis).join('\n');

const REFUSED_ESCAPES = /--allow-escape-sequences/;

// Newer gh refuses a job log's ANSI colour codes without --allow-escape-sequences;
// older gh prints them and has no such flag. Add the flag only after a refusal.
function ghRequest(endpoint, exec = execFileSync) {
  const run = flags => exec('gh', ['api', ...flags, endpoint], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
  if (!endpoint.endsWith('/logs')) return JSON.parse(run([]));
  try {
    return run([]);
  } catch (error) {
    if (!REFUSED_ESCAPES.test(String(error.stderr ?? ''))) throw error;
    return run(['--allow-escape-sequences']);
  }
}

// The run page is public on a public repository; a private one needs a browser session.
function readPage(url, exec = execFileSync) {
  return exec('curl', ['-sSfL', '--max-time', '20', url], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']});
}

function main(argv, {request = ghRequest, page = readPage, out = console.log, err = console.error} = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) { out('Usage: node .github/scripts/ci-recovery.cjs --pr <number> [--repo OWNER/REPO]'); return 0; }
    out(recoveryNotice(diagnose(options, {request, page})));
    return 0;
  } catch (error) {
    err(`ci-recovery: ${error.message}`);
    return 1;
  }
}

module.exports = {QUEUED_BOUND_MS, PEER_WINDOW_MS, DELIVERY_BOUND_MS, ANNOTATION_LIMIT, ghRequest, readPage, parseArgs, diagnose, recoveryNotice, main};
if (require.main === module) process.exitCode = main(process.argv.slice(2));
