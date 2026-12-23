'use strict';

// Validates a main-CI repair PR and enqueues it at the front of the merge queue
// with GraphQL `enqueuePullRequest(jump: true)` and `expectedHeadOid`
// (docs/sdlc/main-ci-repair.md § Priority merge-queue path; hearsay-tools/squawk#5761).
// Never retries or silently downgrades a denied jump mutation.
const { execFileSync } = require('node:child_process');
const { parseArgs: nodeParseArgs } = require('node:util');
const { sanitize } = require('./failure-diagnostics.cjs');
const { listReviewThreads } = require('./review-threads.cjs');
const {
  CI_PATH,
  VERIFY,
  PROOF_CONCLUSIONS,
  validSha,
  positive,
  reader,
  readCiRuns,
  readCiJobs,
  successfulJobs,
  newest,
} = require('./queue-ci-proof.cjs');

const AUTHORITY_DENIED = 'AUTHORITY_DENIED';
const ENQUEUE_FAILED = 'ENQUEUE_FAILED';
const VALIDATION_FAILED = 'VALIDATION_FAILED';
const DEFAULT_REPO = 'hearsay-tools/squawk';
const MAX_REFERENCED_ISSUES = 20;
const NATIVE_PR_EVENTS = ['pull_request', 'pull_request_target'];
const SUMMARY_MARKER_RE = /<!-- cez-main-ci-attempt:v1:([\w.-]+\/[\w.-]+):(\d+):(\d+) -->/;
const AUTHORITY_ERROR_RE = /\b(?:forbidden|permission|not accessible|not authorized|admin|jump|ruleset|bypass|protected)\b/i;

const PR_AND_QUEUE_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    mergeQueue(branch: "main") { id }
    pullRequest(number: $number) {
      id
      number
      state
      isDraft
      baseRefName
      baseRepository { nameWithOwner }
      headRefName
      headRefOid
      headRepository { nameWithOwner }
      isInMergeQueue
      mergeQueueEntry { id position state jump }
      body
    }
  }
}`;

const ENQUEUE_MUTATION = `mutation($pullRequestId: ID!, $expectedHeadOid: GitObjectID!, $jump: Boolean!) {
  enqueuePullRequest(input: { pullRequestId: $pullRequestId, expectedHeadOid: $expectedHeadOid, jump: $jump }) {
    mergeQueueEntry { id position state jump }
  }
}`;

class RepairQueueError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RepairQueueError';
    this.code = code;
  }
}

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseRepairIssueRefs(body, owner, repo) {
  const text = String(body ?? '');
  const full = escapeRe(`${owner}/${repo}`);
  const pattern = new RegExp(
    `(?:(?<![\\w.-])${full}#(\\d+)|https:\\/\\/github\\.com\\/${full}\\/issues\\/(\\d+)|(?<![\\w./-])#(\\d+))`,
    'gi',
  );
  const refs = [];
  const seen = new Set();
  for (const match of text.matchAll(pattern)) {
    const num = Number(match[1] ?? match[2] ?? match[3]);
    if (!positive(num) || seen.has(num)) continue;
    seen.add(num);
    refs.push(num);
    if (refs.length >= MAX_REFERENCED_ISSUES) break;
  }
  return refs;
}

function hasMainCiFailureLabel(issue) {
  return (issue?.labels ?? []).some((label) => (label?.name ?? label) === 'main-ci-failure');
}

function isValidRepairIssue(issue, owner, repo) {
  if (!issue || issue.pull_request || issue.state !== 'open' || !hasMainCiFailureLabel(issue)) return false;
  const marker = SUMMARY_MARKER_RE.exec(String(issue.body ?? ''));
  if (!marker) return true;
  return marker[1].toLowerCase() === `${owner}/${repo}`.toLowerCase();
}

function requirePrEligible(pr, fullName, pullNumber, expectedHeadOid) {
  if (!pr || pr.number !== pullNumber) {
    throw new RepairQueueError(VALIDATION_FAILED, `Pull request ${fullName}#${pullNumber} was not found.`);
  }
  if (pr.state !== 'OPEN') {
    throw new RepairQueueError(VALIDATION_FAILED, `Pull request ${fullName}#${pullNumber} is not open (${pr.state}).`);
  }
  if (pr.isDraft) {
    throw new RepairQueueError(VALIDATION_FAILED, `Pull request ${fullName}#${pullNumber} is a draft.`);
  }
  if (pr.baseRefName !== 'main' || pr.baseRepository?.nameWithOwner?.toLowerCase() !== fullName.toLowerCase()) {
    throw new RepairQueueError(
      VALIDATION_FAILED,
      `Pull request ${fullName}#${pullNumber} has base "${pr.baseRefName}", expected "main" on ${fullName}.`,
    );
  }
  if (pr.headRefOid !== expectedHeadOid) {
    throw new RepairQueueError(
      VALIDATION_FAILED,
      `Pull request ${fullName}#${pullNumber} head ${pr.headRefOid} does not match expected head ${expectedHeadOid}.`,
    );
  }
}

async function findVerifiedRepairIssue({ read, owner, repo, prBody, explicitIssue }) {
  const refs = parseRepairIssueRefs(prBody, owner, repo);
  if (explicitIssue !== undefined && !refs.includes(explicitIssue)) {
    throw new RepairQueueError(
      VALIDATION_FAILED,
      `Pull request body does not reference specified repair issue ${owner}/${repo}#${explicitIssue}.`,
    );
  }
  const candidates = explicitIssue !== undefined ? [explicitIssue] : refs;
  for (const issueNumber of candidates) {
    try {
      const issue = await read('GET /repos/{owner}/{repo}/issues/{issue_number}', { issue_number: issueNumber });
      if (isValidRepairIssue(issue, owner, repo)) return issueNumber;
    } catch (error) {
      if (error?.status === 404) continue;
      throw error;
    }
  }
  throw new RepairQueueError(
    VALIDATION_FAILED,
    `Pull request does not reference an open main-ci-failure summary issue on ${owner}/${repo}.`,
  );
}

function matchesPullAssociation(run, fullName, pr, expectedHeadOid) {
  if (run.pull_requests?.some(
    (item) => item.number === pr.number && item.head?.sha === expectedHeadOid && item.base?.ref === 'main',
  )) return true;
  const headRepo = pr.headRepository?.nameWithOwner;
  return run.event === 'pull_request' && Boolean(headRepo) && headRepo.toLowerCase() !== fullName.toLowerCase()
    && Array.isArray(run.pull_requests) && run.pull_requests.length === 0;
}

function matchesRunRepo(run, fullName, pr) {
  const repoMatches = run.repository?.full_name?.toLowerCase() === fullName.toLowerCase();
  const headRepo = pr.headRepository?.nameWithOwner;
  const headMatches = !headRepo || run.head_repository?.full_name?.toLowerCase() === headRepo.toLowerCase();
  return repoMatches && headMatches;
}

function matchesPullRun(run, fullName, workflowId, pr, expectedHeadOid) {
  const identityOk = positive(run?.id) && positive(run.run_attempt)
    && run.workflow_id === workflowId && run.path === CI_PATH;
  const refOk = NATIVE_PR_EVENTS.includes(run?.event)
    && run?.head_sha === expectedHeadOid && run?.head_branch === pr.headRefName;
  const doneOk = run?.status === 'completed' && PROOF_CONCLUSIONS.includes(run?.conclusion);
  return identityOk && refOk && doneOk
    && matchesRunRepo(run, fullName, pr)
    && matchesPullAssociation(run, fullName, pr, expectedHeadOid);
}

async function verifyNativeCiGate({ read, owner, repo, pr, expectedHeadOid }) {
  const fullName = `${owner}/${repo}`;
  const workflow = await read('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}', { workflow_id: 'ci.yml' });
  if (!positive(workflow?.id) || workflow.path !== CI_PATH || workflow.state !== 'active') {
    throw new RepairQueueError(VALIDATION_FAILED, 'CI workflow is unavailable.');
  }
  const runs = (await Promise.all(
    NATIVE_PR_EVENTS.map((event) => readCiRuns(read, workflow.id, expectedHeadOid, event)),
  )).flat();
  const latest = newest(runs);
  const run = latest && await read('GET /repos/{owner}/{repo}/actions/runs/{run_id}', { run_id: latest.id });
  if (!matchesPullRun(run, fullName, workflow.id, pr, expectedHeadOid)) {
    throw new RepairQueueError(VALIDATION_FAILED, 'Required native PR CI run has not completed for this head.');
  }
  const jobs = await readCiJobs(read, run.id);
  if (!successfulJobs(jobs, [VERIFY])) {
    throw new RepairQueueError(VALIDATION_FAILED, `Required CI gate "${VERIFY}" did not pass on run ${run.id}.`);
  }
  return { runId: run.id, attempt: run.run_attempt };
}

function extractGraphqlErrors(errorOrPayload) {
  const list = Array.isArray(errorOrPayload?.errors) ? errorOrPayload.errors : [];
  return list.slice(0, 5).map((entry) => ({
    type: String(entry?.type ?? ''),
    message: String(entry?.message ?? ''),
  }));
}

function classifyEnqueueError(errorOrPayload) {
  if (errorOrPayload?.status === 403) return AUTHORITY_DENIED;
  const gqlErrors = extractGraphqlErrors(errorOrPayload);
  if (gqlErrors.some((entry) => entry.type === 'FORBIDDEN' || AUTHORITY_ERROR_RE.test(entry.message))) {
    return AUTHORITY_DENIED;
  }
  if (AUTHORITY_ERROR_RE.test(String(errorOrPayload?.message ?? ''))) return AUTHORITY_DENIED;
  return ENQUEUE_FAILED;
}

function sanitizeErrorDetail(errorOrPayload) {
  const gqlMessages = extractGraphqlErrors(errorOrPayload).map((entry) => entry.message).filter(Boolean);
  const raw = gqlMessages.length > 0 ? gqlMessages.join('; ') : String(errorOrPayload?.message ?? 'Unknown GraphQL error');
  return sanitize(raw).split('\n')[0];
}

function enqueueFailure(errorOrPayload, { owner, repo, pullNumber }) {
  const code = classifyEnqueueError(errorOrPayload);
  const detail = sanitizeErrorDetail(errorOrPayload);
  if (code === AUTHORITY_DENIED) {
    return new RepairQueueError(
      AUTHORITY_DENIED,
      `Authority boundary denied priority merge-queue jump for ${owner}/${repo}#${pullNumber}: ${detail}. `
      + 'Passing jump: true requires repository admin (or custom merge-queue jump) permission. '
      + `Ask a repository admin to run this jump command, or enqueue without jumping via: gh pr merge ${pullNumber} --repo ${owner}/${repo}`,
    );
  }
  return new RepairQueueError(ENQUEUE_FAILED, `Failed to enqueue ${owner}/${repo}#${pullNumber} with jump: true: ${detail}`);
}

function validateInputs({ owner, repo, pullNumber, expectedHeadOid, issue }) {
  if (!/^[\w.-]+$/.test(owner ?? '') || !/^[\w.-]+$/.test(repo ?? '')) {
    throw new RepairQueueError(VALIDATION_FAILED, 'Supply valid owner and repo.');
  }
  if (!positive(pullNumber)) throw new RepairQueueError(VALIDATION_FAILED, 'Supply a positive pull request number.');
  if (!validSha(expectedHeadOid)) throw new RepairQueueError(VALIDATION_FAILED, 'Supply a 40-character lowercase hex expectedHeadOid.');
  if (issue !== undefined && !positive(issue)) throw new RepairQueueError(VALIDATION_FAILED, 'Supply a positive repair issue number.');
}

async function sendEnqueueMutation({ github, owner, repo, pullNumber, pullRequestId, expectedHeadOid }) {
  let payload;
  try {
    payload = await github.graphql(ENQUEUE_MUTATION, { pullRequestId, expectedHeadOid, jump: true });
  } catch (error) {
    throw enqueueFailure(error, { owner, repo, pullNumber });
  }
  if (payload?.errors?.length) throw enqueueFailure(payload, { owner, repo, pullNumber });
  const entry = payload?.enqueuePullRequest?.mergeQueueEntry;
  if (!entry?.id) {
    throw new RepairQueueError(ENQUEUE_FAILED, `enqueuePullRequest returned no mergeQueueEntry for ${owner}/${repo}#${pullNumber}.`);
  }
  return entry;
}

async function enqueueMainCiRepair({
  github,
  owner,
  repo,
  pullNumber,
  expectedHeadOid,
  issue,
  dryRun = false,
  now = Date.now,
  sleep,
}) {
  validateInputs({ owner, repo, pullNumber, expectedHeadOid, issue });
  const fullName = `${owner}/${repo}`;
  const read = reader(github, owner, repo, now() + 60_000, now, sleep);
  const snapshot = await github.graphql(PR_AND_QUEUE_QUERY, { owner, repo, number: pullNumber });
  const pr = snapshot?.repository?.pullRequest;
  requirePrEligible(pr, fullName, pullNumber, expectedHeadOid);
  if (!snapshot?.repository?.mergeQueue?.id) {
    throw new RepairQueueError(VALIDATION_FAILED, `Merge queue is not enabled on main for ${fullName}.`);
  }
  const repairIssue = await findVerifiedRepairIssue({ read, owner, repo, prBody: pr.body, explicitIssue: issue });
  if (pr.isInMergeQueue && pr.mergeQueueEntry) {
    return { ok: true, status: 'already-queued', pullNumber, headSha: expectedHeadOid, repairIssue, entry: pr.mergeQueueEntry };
  }
  const { runId, attempt } = await verifyNativeCiGate({ read, owner, repo, pr, expectedHeadOid });
  const threads = await listReviewThreads({ github, owner, repo, pullNumber });
  if (threads.some((thread) => !thread.isResolved)) {
    throw new RepairQueueError(VALIDATION_FAILED, `Pull request ${fullName}#${pullNumber} has unresolved review threads.`);
  }
  if (dryRun) {
    return { ok: true, status: 'eligible', pullNumber, headSha: expectedHeadOid, repairIssue, runId, attempt, jump: true };
  }
  const entry = await sendEnqueueMutation({
    github, owner, repo, pullNumber, pullRequestId: pr.id, expectedHeadOid,
  });
  return { ok: true, status: 'enqueued', pullNumber, headSha: expectedHeadOid, repairIssue, runId, attempt, entry };
}

function buildRestEndpoint(route, args) {
  const [method, rawPath] = route.split(' ');
  const used = new Set();
  const pathPart = rawPath.replace(/\{([^}]+)\}/g, (_, key) => {
    used.add(key);
    return encodeURIComponent(String(args[key]));
  });
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args)) {
    if (used.has(key) || key === 'request' || value === undefined) continue;
    params.set(key, String(value));
  }
  const query = params.toString();
  return { method, endpoint: query ? `${pathPart}?${query}` : pathPart };
}

function attachGhErrorDetails(error) {
  const stderr = String(error?.stderr ?? '');
  const stdout = String(error?.stdout ?? '');
  const match = /\bHTTP (\d{3})\b/.exec(`${stderr}\n${error?.message ?? ''}`);
  if (match) error.status = Number(match[1]);
  try {
    const parsed = JSON.parse(stdout);
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) error.errors = parsed.errors;
    if (typeof parsed?.message === 'string' && parsed.message) error.message = parsed.message;
  } catch {
    if (stderr.trim()) error.message = stderr.trim().split('\n')[0];
  }
  return error;
}

const DEFAULT_SUBPROCESS_TIMEOUT_MS = 30_000;
const subprocessTimeout = (args) => {
  const budget = Number(args?.request?.timeout);
  return Number.isFinite(budget) && budget > 0 ? Math.min(DEFAULT_SUBPROCESS_TIMEOUT_MS, Math.max(1000, Math.ceil(budget))) : DEFAULT_SUBPROCESS_TIMEOUT_MS;
};

function createGhClient(exec = execFileSync) {
  return {
    async graphql(query, variables, options = {}) {
      try {
        const stdout = exec('gh', ['api', 'graphql', '--input', '-'], {
          input: JSON.stringify({ query, variables }),
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: subprocessTimeout(options),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const parsed = JSON.parse(stdout);
        if (parsed.errors?.length) {
          const err = new Error(parsed.errors.map((e) => e.message).join('; '));
          err.errors = parsed.errors;
          throw err;
        }
        return parsed.data;
      } catch (error) {
        throw attachGhErrorDetails(error);
      }
    },
    async request(route, args = {}) {
      const { method, endpoint } = buildRestEndpoint(route, args);
      try {
        const stdout = exec('gh', ['api', '-X', method, endpoint], {
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          timeout: subprocessTimeout(args),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { data: JSON.parse(stdout) };
      } catch (error) {
        throw attachGhErrorDetails(error);
      }
    },
  };
}

function parseArgs(argv) {
  const { values } = nodeParseArgs({
    args: argv,
    options: {
      pr: { type: 'string' },
      head: { type: 'string' },
      repo: { type: 'string' },
      issue: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return { help: true };
  if (!/^\d+$/.test(values.pr ?? '')) throw new Error('Supply --pr <number>');
  if (!validSha(values.head)) throw new Error('Supply --head <40-char-sha>');
  const repo = values.repo ?? DEFAULT_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('--repo must be OWNER/REPO');
  if (values.issue !== undefined && !/^\d+$/.test(values.issue)) throw new Error('--issue must be a positive number');
  return {
    help: false,
    pr: Number(values.pr),
    head: values.head,
    repo,
    issue: values.issue !== undefined ? Number(values.issue) : undefined,
    dryRun: Boolean(values['dry-run']),
    json: Boolean(values.json),
  };
}

const USAGE = 'Usage: node .github/scripts/main-ci-repair-queue.cjs --pr <number> --head <40-char-sha> [--repo OWNER/REPO] [--issue <number>] [--dry-run] [--json]';

async function main(argv, { github = createGhClient(), out = console.log, err = console.error } = {}) {
  try {
    const options = parseArgs(argv);
    if (options.help) { out(USAGE); return 0; }
    const [owner, repo] = options.repo.split('/');
    const result = await enqueueMainCiRepair({
      github,
      owner,
      repo,
      pullNumber: options.pr,
      expectedHeadOid: options.head,
      issue: options.issue,
      dryRun: options.dryRun,
    });
    if (options.json) {
      out(JSON.stringify(result));
    } else if (result.status === 'eligible') {
      out(`Eligible for priority merge-queue jump: ${options.repo}#${result.pullNumber} at ${result.headSha} (repair issue ${options.repo}#${result.repairIssue}, CI run ${result.runId}).`);
    } else if (result.status === 'already-queued') {
      out(`Already queued: ${options.repo}#${result.pullNumber} (entry ${result.entry.id}, position ${result.entry.position}, jump=${result.entry.jump}).`);
    } else {
      out(`Enqueued at front of merge queue: ${options.repo}#${result.pullNumber} (entry ${result.entry.id}, position ${result.entry.position}, jump=${result.entry.jump}).`);
    }
    return 0;
  } catch (error) {
    err(`main-ci-repair-queue: ${error.message}`);
    return error?.code === AUTHORITY_DENIED ? 3 : 1;
  }
}

module.exports = {
  AUTHORITY_DENIED,
  ENQUEUE_FAILED,
  VALIDATION_FAILED,
  PR_AND_QUEUE_QUERY,
  ENQUEUE_MUTATION,
  RepairQueueError,
  parseRepairIssueRefs,
  isValidRepairIssue,
  classifyEnqueueError,
  enqueueMainCiRepair,
  createGhClient,
  parseArgs,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
