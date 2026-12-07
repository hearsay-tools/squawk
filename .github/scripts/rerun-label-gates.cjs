'use strict';

// Trusted CI control-plane helper: when a maintainer adds a label that approves
// a failed CI gate (`baseline-growth` or `test-budget`), re-run failed jobs on
// the PR head's latest `pull_request_target` CI run. See docs/sdlc/ci.md.
const { setTimeout: delay } = require('node:timers/promises');

const CI_WORKFLOW = 'ci.yml';
const PR_CI_EVENTS = new Set(['pull_request', 'pull_request_target']);
const DEFAULT_WAIT_MS = 20 * 60 * 1000;
const DEFAULT_POLL_MS = 30 * 1000;
const MAX_JOB_PAGES = 5;

const AUTO_MERGE_LABEL = 'auto-merge';
const AUTO_MERGE_GATE = Object.freeze({
  job: 'Check baseline growth and test budget',
  step: 'Check auto-merge qualification',
});
const RERUNNABLE_CONCLUSIONS = new Set(['success', 'failure']);

const LABEL_GATES = Object.freeze({
  'baseline-growth': Object.freeze([
    Object.freeze({ job: 'Check baseline growth and test budget', step: 'Reject baseline growth' }),
    Object.freeze({ job: 'Check function complexity', step: 'Reject function complexity growth' }),
  ]),
  'test-budget': Object.freeze([
    Object.freeze({ job: 'Check baseline growth and test budget', step: 'Check the test line budget' }),
  ]),
});

const newestRun = runs => runs.reduce((latest, run) => (!latest || run.id > latest.id ? run : latest), null);

function matchesPull(run, pr) {
  const prs = run.pull_requests ?? [];
  if (prs.length > 0) return prs.some(item => item.number === pr.number);
  // Fork pull_request_target runs can omit pull_requests; match by head branch and repo when present.
  if (run.head_branch && pr.head?.ref && run.head_branch !== pr.head.ref) return false;
  if (run.head_repository?.full_name && pr.head?.repo?.full_name && run.head_repository.full_name !== pr.head.repo.full_name) return false;
  return true;
}

function matchingFailures(jobs, gates) {
  return gates.filter(gate => jobs.some(job =>
    job.name === gate.job
    && job.status === 'completed'
    && job.conclusion === 'failure'
    && (job.steps ?? []).some(step => step.name === gate.step && step.conclusion === 'failure')));
}

function hasPendingGate(jobs, gates) {
  return gates.some(gate => {
    const job = jobs.find(item => item.name === gate.job);
    return !job || job.status !== 'completed';
  });
}

async function listAttemptJobs(github, repo, runId, attempt) {
  const jobs = [];
  for (let page = 1; page <= MAX_JOB_PAGES; page++) {
    const { data } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
      ...repo, run_id: runId, attempt_number: attempt, per_page: 100, page,
    });
    const batch = data?.jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100 || (Number.isSafeInteger(data?.total_count) && jobs.length >= data.total_count)) break;
  }
  return jobs;
}

async function latestCiRun(github, repo, pr) {
  const matching = [];
  for (const event of PR_CI_EVENTS) {
    const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
      ...repo, workflow_id: CI_WORKFLOW, event, head_sha: pr.head.sha, per_page: 20,
    });
    for (const run of data?.workflow_runs ?? []) {
      if (PR_CI_EVENTS.has(run.event) && (!run.head_sha || run.head_sha === pr.head.sha) && matchesPull(run, pr)) {
        matching.push(run);
      }
    }
  }
  return newestRun(matching);
}

async function readRun(github, repo, runId) {
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', { ...repo, run_id: runId });
  return data;
}

async function checkPullState(github, repo, pullNumber, label, expectedHead) {
  const { data: pr } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...repo, pull_number: pullNumber });
  if (pr.state !== 'open') return { skip: { action: 'skip', reason: 'pr-not-open' } };
  if (!(pr.labels ?? []).some(item => item.name === label)) return { skip: { action: 'skip', reason: 'label-removed' } };
  if (expectedHead && pr.head.sha !== expectedHead) return { skip: { action: 'skip', reason: 'head-changed', headSha: pr.head.sha } };
  return { pr };
}

async function triggerRerun(github, repo, run, headSha, matched) {
  try {
    await github.request('POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs', { ...repo, run_id: run.id });
    return { action: 'rerun', runId: run.id, attempt: run.run_attempt, headSha, matched };
  } catch (error) {
    if (error?.status !== 403 && error?.status !== 409) throw error;
    const current = await readRun(github, repo, run.id);
    if (current.status !== 'completed' || current.run_attempt > run.run_attempt) {
      return { action: 'skip', reason: 'already-rerunning', runId: run.id, attempt: current.run_attempt };
    }
    throw error;
  }
}

async function inspectCompletedRun({ github, repo, run, pr, gates }) {
  const latest = await latestCiRun(github, repo, pr);
  if (!latest || latest.id !== run.id) return { action: 'skip', reason: 'run-superseded', runId: run.id };
  if (run.conclusion === 'success') return { action: 'skip', reason: 'run-already-passed', runId: run.id, attempt: run.run_attempt };
  if (run.conclusion !== 'failure') return { action: 'skip', reason: 'run-not-failed', runId: run.id, attempt: run.run_attempt, conclusion: run.conclusion };
  const jobs = await listAttemptJobs(github, repo, run.id, run.run_attempt);
  const matched = matchingFailures(jobs, gates);
  if (matched.length === 0) return { action: 'skip', reason: 'no-matching-failed-gate', runId: run.id, attempt: run.run_attempt };
  return triggerRerun(github, repo, run, pr.head.sha, matched);
}

async function triggerJobRerun(github, repo, run, jobId, headSha, matched) {
  try {
    await github.request('POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun', { ...repo, job_id: jobId });
    return { action: 'rerun-job', runId: run.id, jobId, attempt: run.run_attempt, headSha, matched };
  } catch (error) {
    if (error?.status !== 403 && error?.status !== 409) throw error;
    const current = await readRun(github, repo, run.id);
    if (current.status !== 'completed' || current.run_attempt > run.run_attempt) {
      return { action: 'skip', reason: 'already-rerunning', runId: run.id, attempt: current.run_attempt };
    }
    throw error;
  }
}

async function checkAutoMergePullState(github, repo, pullNumber, wantLabel, expectedHead) {
  const { data: pr } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...repo, pull_number: pullNumber });
  if (pr.state !== 'open') return { skip: { action: 'skip', reason: 'pr-not-open' } };
  const hasLabel = (pr.labels ?? []).some(item => item.name === AUTO_MERGE_LABEL);
  if (wantLabel && !hasLabel) return { skip: { action: 'skip', reason: 'label-removed' } };
  if (!wantLabel && hasLabel) return { skip: { action: 'skip', reason: 'label-restored' } };
  if (expectedHead && pr.head.sha !== expectedHead) return { skip: { action: 'skip', reason: 'head-changed', headSha: pr.head.sha } };
  return { pr };
}

async function inspectCompletedAutoMergeRun({ github, repo, run, pr, wantLabel }) {
  const latest = await latestCiRun(github, repo, pr);
  if (!latest || latest.id !== run.id) return { action: 'skip', reason: 'run-superseded', runId: run.id };
  if (!RERUNNABLE_CONCLUSIONS.has(run.conclusion)) {
    return { action: 'skip', reason: 'run-not-rerunnable', runId: run.id, attempt: run.run_attempt, conclusion: run.conclusion };
  }
  const jobs = await listAttemptJobs(github, repo, run.id, run.run_attempt);
  const gateJob = jobs.find(item => item.name === AUTO_MERGE_GATE.job);
  if (!gateJob || !Number.isSafeInteger(gateJob.id) || gateJob.id < 1) {
    return { action: 'skip', reason: 'missing-gate-job', runId: run.id, attempt: run.run_attempt };
  }
  if (!wantLabel && matchingFailures(jobs, [AUTO_MERGE_GATE]).length === 0) {
    return { action: 'skip', reason: 'no-matching-failed-gate', runId: run.id, attempt: run.run_attempt };
  }
  return triggerJobRerun(github, repo, run, gateJob.id, pr.head.sha, [AUTO_MERGE_GATE]);
}

async function inspectActiveAutoMergeRun({ github, repo, run, wantLabel, log }) {
  const jobs = await listAttemptJobs(github, repo, run.id, run.run_attempt);
  const gateJob = jobs.find(item => item.name === AUTO_MERGE_GATE.job);
  if (!gateJob || gateJob.status === 'queued') {
    return { skip: { action: 'skip', reason: 'gate-not-started-yet', runId: run.id, attempt: run.run_attempt } };
  }
  if (!wantLabel && gateJob.status === 'completed' && matchingFailures(jobs, [AUTO_MERGE_GATE]).length === 0) {
    return { skip: { action: 'skip', reason: 'gate-already-passed', runId: run.id, attempt: run.run_attempt } };
  }
  log(`CI run ${run.id} attempt ${run.run_attempt} is ${run.status}; waiting for completion before re-running ${AUTO_MERGE_GATE.job}.`);
  return { done: gateJob.status === 'completed' };
}

async function rerunAutoMergeGate({ github, target, pullNumber, wantLabel, waitMs, pollMs, now, sleep, log }) {
  const initial = await checkAutoMergePullState(github, target, pullNumber, wantLabel);
  if (initial.skip) return initial.skip;
  let pr = initial.pr;
  const headSha = pr.head.sha;
  let run = await latestCiRun(github, target, pr);
  if (!run) return { action: 'skip', reason: 'no-ci-run', headSha };
  const deadline = now() + waitMs;
  let inspectedAttempt = null;
  for (;;) {
    if (run.status === 'completed') return inspectCompletedAutoMergeRun({ github, repo: target, run, pr, wantLabel });
    if (inspectedAttempt !== run.run_attempt) {
      const active = await inspectActiveAutoMergeRun({ github, repo: target, run, wantLabel, log });
      if (active.skip) return active.skip;
      if (wantLabel || active.done) inspectedAttempt = run.run_attempt;
    }
    const remaining = deadline - now();
    if (remaining <= 0) return { action: 'skip', reason: 'wait-timeout', runId: run.id, attempt: run.run_attempt };
    await sleep(Math.min(pollMs, remaining));
    const live = await checkAutoMergePullState(github, target, pullNumber, wantLabel, headSha);
    if (live.skip) return live.skip;
    pr = live.pr;
    run = await readRun(github, target, run.id);
  }
}

function classifyAutoMergeEvent(action, label, titleChanged) {
  if (action === 'labeled' && label === AUTO_MERGE_LABEL) return { wantLabel: true };
  if (action === 'edited' && titleChanged) return { wantLabel: true };
  if (action === 'unlabeled' && label === AUTO_MERGE_LABEL) return { wantLabel: false };
  return null;
}

async function rerunApprovalLabelGates({ github, target, pullNumber, label, gates, waitMs, pollMs, now, sleep, log }) {
  const initial = await checkPullState(github, target, pullNumber, label);
  if (initial.skip) return initial.skip;
  let pr = initial.pr;
  const headSha = pr.head.sha;
  let run = await latestCiRun(github, target, pr);
  if (!run) return { action: 'skip', reason: 'no-ci-run', headSha };
  const deadline = now() + waitMs;
  let failedAttempt = null;
  for (;;) {
    if (run.status === 'completed') return inspectCompletedRun({ github, repo: target, run, pr, gates });
    if (failedAttempt !== run.run_attempt) {
      const jobs = await listAttemptJobs(github, target, run.id, run.run_attempt);
      const matched = matchingFailures(jobs, gates);
      if (matched.length > 0) {
        failedAttempt = run.run_attempt;
        log(`CI run ${run.id} attempt ${run.run_attempt} is ${run.status} with failed gate(s): ${matched.map(m => m.step).join(', ')}. Waiting for completion.`);
      } else if (!hasPendingGate(jobs, gates)) {
        return { action: 'skip', reason: 'gate-already-passed', runId: run.id, attempt: run.run_attempt };
      } else {
        log(`CI run ${run.id} attempt ${run.run_attempt} is ${run.status}; waiting for label-gated job(s) to finish.`);
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) return { action: 'skip', reason: 'wait-timeout', runId: run.id, attempt: run.run_attempt };
    await sleep(Math.min(pollMs, remaining));
    const live = await checkPullState(github, target, pullNumber, label, headSha);
    if (live.skip) return live.skip;
    pr = live.pr;
    run = await readRun(github, target, run.id);
  }
}

async function rerunLabelGates({
  github, owner, repo, pullNumber, action = 'labeled', label, titleChanged = false,
  waitMs = DEFAULT_WAIT_MS, pollMs = DEFAULT_POLL_MS, now = Date.now, sleep = delay, log = () => {},
}) {
  if (!Number.isSafeInteger(pullNumber) || pullNumber < 1) throw new Error('Invalid PR number');
  const target = { owner, repo };
  const autoMerge = classifyAutoMergeEvent(action, label, titleChanged);
  if (autoMerge) {
    return rerunAutoMergeGate({ github, target, pullNumber, wantLabel: autoMerge.wantLabel, waitMs, pollMs, now, sleep, log });
  }
  const gates = action === 'labeled' ? LABEL_GATES[label] : null;
  if (!gates) return { action: 'skip', reason: action === 'labeled' ? 'unmapped-label' : 'unmapped-event', actionName: action, label };
  return rerunApprovalLabelGates({ github, target, pullNumber, label, gates, waitMs, pollMs, now, sleep, log });
}

module.exports = {
  CI_WORKFLOW, DEFAULT_WAIT_MS, DEFAULT_POLL_MS, LABEL_GATES, AUTO_MERGE_LABEL, AUTO_MERGE_GATE,
  matchesPull, matchingFailures, hasPendingGate, rerunLabelGates,
};
