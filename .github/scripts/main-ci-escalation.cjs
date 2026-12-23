'use strict';

// Closes an open `main-ci-failure` summary once a later main CI run passed, notifies
// open PRs that failed during the red window with the branch-update command, and
// mentions the repository's admins once on a summary that has been open for 60 minutes
// (docs/sdlc/main-ci-repair.md § Closing and escalation; hearsay-tools/cezarion#3293,
// hearsay-tools/squawk#5761).
// Each marker comment is the durable record: a later run finds it and writes nothing.
const MARKER = '<!-- cez-main-ci-escalation:v1 -->';
const AFTER_MS = 60 * 60 * 1000;
const GREEN_MARKER = '<!-- cez-main-ci-green:v1 -->';
const RECOVERY_MARKER_PREFIX = '<!-- cez-main-ci-recovered:v1:';
const RED_WINDOW_LEAD_MS = 6 * 60 * 60 * 1000;
const RECENT_CLOSED_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RECENT_CLOSED_SUMMARIES = 20;
const MAX_OPEN_PRS = 100;
const MAX_INSPECTED_PRS = 50;
const MAX_RECOVERY_COMMENTS = 20;
const PR_CI_EVENTS = new Set(['pull_request', 'pull_request_target']);
const BOT_COMMENT_LOGINS = new Set(['github-actions[bot]']);
const NON_RETRYABLE_STATUSES = new Set([403, 404, 410, 422]);
const AGGREGATE_GATE_JOBS = new Set(['Unit, build, E2E, and package', 'Review preflight']);
const FAILED_JOB_CONCLUSIONS = new Set(['failure', 'timed_out']);
const RATE_LIMIT_RE = /\b(?:rate limit|secondary rate|abuse detection|too many requests)\b/i;
const SHARD_SUFFIX_RE = /\s+\d+\/\d+$/;
const SHA_RE = /^[a-f0-9]{40}$/;

async function repositoryAdmins({ github, owner, repo }) {
  const collaborators = await github.paginate('GET /repos/{owner}/{repo}/collaborators', { owner, repo, permission: 'admin', per_page: 100 });
  return collaborators.filter((c) => c.permissions?.admin && c.type === 'User' && /^[\w-]+$/.test(c.login)).map((c) => c.login).sort();
}

// The run attempt a summary repairs, from the reporter's marker (main-ci-summary.cjs).
// A legacy individual report has none.
function summaryAttempt(issue) {
  const match = /<!-- cez-main-ci-attempt:v1:[\w.-]+\/[\w.-]+:(\d+):(\d+) -->/.exec(issue.body || '');
  return match && { id: Number(match[1]), attempt: Number(match[2]) };
}

function recoveryMarkerFor(green) {
  const key = SHA_RE.test(green?.head_sha ?? '') ? green.head_sha : `run-${green?.id ?? 'unknown'}`;
  return `${RECOVERY_MARKER_PREFIX}${key} -->`;
}

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function referencesAnySummary(prBody, owner, repo, summaryNumbers) {
  const text = String(prBody ?? '');
  const full = escapeRe(`${owner}/${repo}`);
  return summaryNumbers.some((num) => new RegExp(
    `(?:(?<![\\w.-])${full}#${num}|https:\\/\\/github\\.com\\/${full}\\/issues\\/${num}|(?<![\\w./-])#${num})(?!\\d)`,
    'i',
  ).test(text));
}

async function discoverRepairPr({ github, owner, repo, green, summaryNumbers = [] }) {
  if (!SHA_RE.test(green?.head_sha ?? '')) return null;
  try {
    const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls', {
      owner, repo, commit_sha: green.head_sha, per_page: 10,
    });
    const merged = (Array.isArray(data) ? data : []).filter((p) => p?.merged_at && p.base?.ref === 'main');
    const candidate = merged.find((p) => p.merge_commit_sha === green.head_sha) ?? merged[0] ?? null;
    if (!candidate) return null;
    if (summaryNumbers.length > 0 && !referencesAnySummary(candidate.body, owner, repo, summaryNumbers)) return null;
    return candidate;
  } catch {
    return null;
  }
}

async function latestPrCiRun({ github, owner, repo, headSha }) {
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
    owner, repo, workflow_id: 'ci.yml', head_sha: headSha, event: 'pull_request', per_page: 20,
  });
  const matching = (data?.workflow_runs ?? []).filter((r) => PR_CI_EVENTS.has(r.event) && r.head_sha === headSha);
  return matching.reduce((latest, run) => (!latest || run.id > latest.id ? run : latest), null);
}

const attemptStartMs = (run) => Date.parse(run?.run_started_at || run?.created_at);

function inRedWindow(run, earliestSummaryMs, green) {
  if (!run || run.status !== 'completed' || run.conclusion !== 'failure') return false;
  const runMs = attemptStartMs(run);
  const greenMs = attemptStartMs(green);
  if (Number.isFinite(runMs) && Number.isFinite(greenMs)) {
    if (runMs > greenMs) return false;
  } else if (Number.isSafeInteger(run.id) && Number.isSafeInteger(green.id) && run.id >= green.id) {
    return false;
  }
  if (Number.isFinite(runMs) && Number.isFinite(earliestSummaryMs) && runMs < earliestSummaryMs - RED_WINDOW_LEAD_MS) {
    return false;
  }
  return true;
}

function formatRecoveryComment({ owner, repo, prNumber, green, prRun, repairPr, marker }) {
  const shortMain = SHA_RE.test(green?.head_sha ?? '') ? green.head_sha.slice(0, 12) : String(green?.head_sha ?? 'unknown');
  const shortHead = prRun.head_sha.slice(0, 12);
  const repairClause = repairPr?.number
    ? ` (repaired by [${owner}/${repo}#${repairPr.number}](${repairPr.html_url}))`
    : '';
  const runLabel = prRun.html_url ? `[run ${prRun.id}](${prRun.html_url})` : `run ${prRun.id}`;
  return [
    `Main CI on \`main\` is green again after [run ${green.id} attempt ${green.run_attempt}](${green.html_url}) at commit \`${shortMain}\`${repairClause}.`,
    '',
    `This PR's latest CI run (${runLabel} on \`${shortHead}\`) failed before that recovery. Update this branch from \`main\` to re-run checks on the repaired base:`,
    '',
    '```sh',
    `gh api -X PUT repos/${owner}/${repo}/pulls/${prNumber}/update-branch`,
    '# or locally:',
    'git fetch origin main && git rebase origin/main',
    '```',
    '',
    marker,
  ].join('\n');
}

function isRateLimitError(error) {
  if (error?.status === 429) return true;
  const headers = error?.response?.headers ?? {};
  if (String(headers['x-ratelimit-remaining'] ?? '') === '0') return true;
  if (headers['retry-after'] !== undefined && headers['retry-after'] !== null && headers['retry-after'] !== '') return true;
  return RATE_LIMIT_RE.test(String(error?.message ?? ''));
}

function normalizeJobFamily(name) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed || AGGREGATE_GATE_JOBS.has(trimmed) || /^Require every\b/.test(trimmed)) return null;
  return trimmed.replace(SHARD_SUFFIX_RE, '');
}

async function readFailedJobFamilies({ github, owner, repo, runId, attempt }) {
  if (!Number.isSafeInteger(runId) || runId <= 0) return null;
  try {
    const { data } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs', {
      owner, repo, run_id: runId, attempt_number: attempt || 1, per_page: 100,
    });
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const families = new Set();
    for (const job of jobs) {
      if (!FAILED_JOB_CONCLUSIONS.has(job?.conclusion)) continue;
      const family = normalizeJobFamily(job.name);
      if (family) families.add(family);
    }
    return families;
  } catch (error) {
    if (error?.status === 404 || error?.status === 410) return null;
    throw error;
  }
}

async function collectMainFailureFamilies({ github, owner, repo, summaries }) {
  const combined = new Set();
  for (const issue of summaries) {
    const attempt = summaryAttempt(issue);
    if (!attempt) continue;
    const families = await readFailedJobFamilies({
      github, owner, repo, runId: attempt.id, attempt: attempt.attempt,
    });
    if (families) for (const family of families) combined.add(family);
  }
  return combined;
}

async function matchesMainFailure({ github, owner, repo, prRun, mainFamilies }) {
  if (mainFamilies.size === 0) return true;
  const prFamilies = await readFailedJobFamilies({
    github, owner, repo, runId: prRun.id, attempt: prRun.run_attempt,
  });
  if (prFamilies === null) return true;
  return [...prFamilies].some((family) => mainFamilies.has(family));
}

async function hasRecoveryMarker({ github, owner, repo, prNumber, marker }) {
  const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner, repo, issue_number: prNumber, per_page: 100,
  });
  return comments.some((c) => BOT_COMMENT_LOGINS.has(c.user?.login) && String(c.body).includes(marker));
}

async function postRecoveryComment({ github, owner, repo, pr, green, prRun, marker, getRepairPr, log }) {
  const repairPr = await getRepairPr();
  const body = formatRecoveryComment({ owner, repo, prNumber: pr.number, green, prRun, repairPr, marker });
  await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner, repo, issue_number: pr.number, body,
  });
  log(`Notified open PR ${owner}/${repo}#${pr.number}: main CI recovered in run ${green.id}.`);
}

async function notifyRecoveredPullRequests({
  github,
  owner,
  repo,
  green,
  summaries,
  maxInspect = MAX_INSPECTED_PRS,
  maxNotify = MAX_RECOVERY_COMMENTS,
  log = () => {},
}) {
  const summaryTimes = summaries.map((s) => Date.parse(s.created_at)).filter(Number.isFinite);
  const earliestSummaryMs = summaryTimes.length > 0 ? Math.min(...summaryTimes) : NaN;
  const marker = recoveryMarkerFor(green);
  const { data } = await github.request('GET /repos/{owner}/{repo}/pulls', {
    owner, repo, state: 'open', base: 'main', sort: 'updated', direction: 'desc', per_page: MAX_OPEN_PRS, page: 1,
  });
  const candidates = (Array.isArray(data) ? data : [])
    .filter((pr) => !pr.draft && !pr.locked && pr.base?.ref === 'main' && SHA_RE.test(pr.head?.sha ?? ''))
    .slice(0, maxInspect);
  if (candidates.length === 0) return { notified: [], hasMore: false };

  const mainFamilies = await collectMainFailureFamilies({ github, owner, repo, summaries });
  const summaryNumbers = summaries.map((s) => s.number).filter((n) => Number.isSafeInteger(n) && n > 0);
  let repairPrPromise = null;
  const getRepairPr = () => {
    if (!repairPrPromise) repairPrPromise = discoverRepairPr({ github, owner, repo, green, summaryNumbers });
    return repairPrPromise;
  };

  const notified = [];
  let hasMore = false;
  let retryableError = null;
  for (const pr of candidates) {
    const prRun = await latestPrCiRun({ github, owner, repo, headSha: pr.head.sha });
    if (!inRedWindow(prRun, earliestSummaryMs, green)) continue;
    if (!await matchesMainFailure({ github, owner, repo, prRun, mainFamilies })) continue;
    if (await hasRecoveryMarker({ github, owner, repo, prNumber: pr.number, marker })) continue;
    if (notified.length >= maxNotify) {
      hasMore = true;
      log(`Reached recovery notification cap (${maxNotify}); deferring summary closure for remaining open PRs.`);
      break;
    }
    try {
      await postRecoveryComment({ github, owner, repo, pr, green, prRun, marker, getRepairPr, log });
      notified.push(pr.number);
    } catch (error) {
      if (NON_RETRYABLE_STATUSES.has(error?.status) && !isRateLimitError(error)) {
        log(`Skipped recovery comment on PR ${owner}/${repo}#${pr.number} (HTTP ${error.status}).`);
        continue;
      }
      retryableError ??= error;
    }
  }
  if (retryableError) throw retryableError;
  return { notified, hasMore };
}

// Main is repaired once a later CI push run on main passed. Eligible open red PRs are notified
// before the summary is marked with GREEN_MARKER and closed so a transient notification error,
// per-run cap, or a repair PR that auto-closed the summary at merge still triggers recovery
// notifications once; durable markers prevent duplicate comments. Only a person closes `do-not-close`.
const protectedIssue = (issue) => (issue.labels ?? []).some((label) => (label.name ?? label) === 'do-not-close');

async function recentUnmarkedClosedSummaries({ github, owner, repo, now }) {
  const { data } = await github.request('GET /repos/{owner}/{repo}/issues', {
    owner, repo, labels: 'main-ci-failure', state: 'closed', sort: 'created', direction: 'desc', per_page: MAX_RECENT_CLOSED_SUMMARIES, page: 1,
  });
  const recent = (Array.isArray(data) ? data : []).filter((issue) => {
    if (issue.pull_request || !summaryAttempt(issue) || protectedIssue(issue)) return false;
    const closedMs = Date.parse(issue.closed_at || issue.updated_at);
    return Number.isFinite(closedMs) && now - closedMs <= RECENT_CLOSED_WINDOW_MS;
  });
  const pending = [];
  for (const issue of recent) {
    const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner, repo, issue_number: issue.number, per_page: 100,
    });
    if (!comments.some((c) => String(c.body).includes(GREEN_MARKER))) pending.push(issue);
  }
  return pending;
}

async function closeGreenSummaries({ github, owner, repo, issues, now, maxInspect, maxNotify, log }) {
  const openSummaries = issues.filter((i) => !i.pull_request && summaryAttempt(i) && !protectedIssue(i));
  const closedSummaries = await recentUnmarkedClosedSummaries({ github, owner, repo, now });
  const summaries = [...openSummaries, ...closedSummaries];
  if (summaries.length === 0) return { closed: [], notified: [] };
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
    owner, repo, workflow_id: 'ci.yml', branch: 'main', event: 'push', status: 'success', exclude_pull_requests: true, per_page: 1,
  });
  const green = data.workflow_runs?.[0];
  if (!green) return { closed: [], notified: [] };
  const pending = summaries.filter((issue) => {
    const { id, attempt } = summaryAttempt(issue);
    return green.id > id || (green.id === id && green.run_attempt > attempt);
  });
  if (pending.length === 0) return { closed: [], notified: [], pendingRecovery: [] };
  const pendingRecovery = pending.map((i) => i.number);
  try {
    const { notified, hasMore } = await notifyRecoveredPullRequests({
      github, owner, repo, green, summaries: pending, maxInspect, maxNotify, log,
    });
    if (hasMore) return { closed: [], notified, pendingRecovery };

    const closed = [];
    for (const issue of pending) {
      // A close that failed after its comment retries without a second comment.
      const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, per_page: 100 });
      if (!comments.some((c) => String(c.body).includes(GREEN_MARKER))) {
        const closingNote = issue.state === 'closed'
          ? 'This summary was already closed; open red PRs have been notified.'
          : 'This summary closes. Its linked reports stay open for their causes.';
        const body = `Main CI passed after this attempt: [run ${green.id} attempt ${green.run_attempt}](${green.html_url}) at commit ${green.head_sha}. ${closingNote}\n\n${GREEN_MARKER}`;
        await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, body });
      }
      if (issue.state !== 'closed') {
        await github.request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issue.number, state: 'closed', state_reason: 'completed' });
        closed.push(issue.number);
        log(`Closed ${owner}/${repo}#${issue.number}: main CI passed in run ${green.id}.`);
      }
    }
    return { closed, notified, pendingRecovery: [] };
  } catch (error) {
    error.pendingRecovery = pendingRecovery;
    throw error;
  }
}

async function escalateMainCiFailures({
  github,
  owner,
  repo,
  now = Date.now(),
  maxInspect = MAX_INSPECTED_PRS,
  maxNotify = MAX_RECOVERY_COMMENTS,
  log = () => {},
}) {
  const listed = await github.paginate('GET /repos/{owner}/{repo}/issues', { owner, repo, labels: 'main-ci-failure', state: 'open', per_page: 100 });
  let closed = [];
  let notified = [];
  let pendingRecovery = [];
  let recoveryError = null;
  try {
    ({ closed, notified, pendingRecovery = [] } = await closeGreenSummaries({
      github, owner, repo, issues: listed, now, maxInspect, maxNotify, log,
    }));
  } catch (error) {
    recoveryError = error;
    pendingRecovery = Array.isArray(error?.pendingRecovery) ? error.pendingRecovery : [];
  }
  const issues = listed.filter((i) => !closed.includes(i.number));
  const due = issues.filter((i) => !i.pull_request && !pendingRecovery.includes(i.number) && now - Date.parse(i.created_at) >= AFTER_MS);
  const result = { open: issues.length, due: due.length, closed, notified, mentioned: [] };
  if (due.length > 0) {
    // Read the owners before any write: with none, fail visibly and let the next run retry.
    const admins = await repositoryAdmins({ github, owner, repo });
    if (admins.length === 0) throw new Error('No repository admin to mention.');
    for (const issue of due) {
      const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, per_page: 100 });
      if (comments.some((c) => String(c.body).includes(MARKER))) continue;
      const body = `${admins.map((a) => `@${a}`).join(' ')} This main CI failure summary has been open for 60 minutes. The repair automation may be stopped or waiting for a decision.\n\n${MARKER}`;
      await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, body });
      result.mentioned.push(issue.number);
      log(`Mentioned the owner on ${owner}/${repo}#${issue.number}.`);
    }
  }
  if (recoveryError) throw recoveryError;
  return result;
}

module.exports = {
  escalateMainCiFailures,
  notifyRecoveredPullRequests,
  recoveryMarkerFor,
  normalizeJobFamily,
  isRateLimitError,
  MARKER,
  AFTER_MS,
  RED_WINDOW_LEAD_MS,
  MAX_INSPECTED_PRS,
  MAX_RECOVERY_COMMENTS,
};
