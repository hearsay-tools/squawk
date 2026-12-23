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
const MAX_OPEN_PRS = 100;
const MAX_INSPECTED_PRS = 50;
const MAX_RECOVERY_COMMENTS = 20;
const PR_CI_EVENTS = new Set(['pull_request', 'pull_request_target']);
const NON_RETRYABLE_STATUSES = new Set([403, 404, 410, 422]);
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

async function discoverRepairPr({ github, owner, repo, green }) {
  if (!SHA_RE.test(green?.head_sha ?? '')) return null;
  try {
    const { data } = await github.request('GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls', {
      owner, repo, commit_sha: green.head_sha, per_page: 10,
    });
    const merged = (Array.isArray(data) ? data : []).filter((p) => p?.merged_at && p.base?.ref === 'main');
    return merged.find((p) => p.merge_commit_sha === green.head_sha) ?? merged[0] ?? null;
  } catch {
    return null;
  }
}

async function latestPrCiRun({ github, owner, repo, headSha }) {
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
    owner, repo, workflow_id: 'ci.yml', head_sha: headSha, per_page: 20,
  });
  const matching = (data?.workflow_runs ?? []).filter((r) => PR_CI_EVENTS.has(r.event) && r.head_sha === headSha);
  return matching.reduce((latest, run) => (!latest || run.id > latest.id ? run : latest), null);
}

function inRedWindow(run, earliestSummaryMs, green) {
  if (!run || run.status !== 'completed' || run.conclusion !== 'failure') return false;
  const runMs = Date.parse(run.created_at);
  const greenMs = Date.parse(green.created_at);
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

async function notifyOnePullRequest({ github, owner, repo, pr, green, prRun, marker, getRepairPr, log }) {
  const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner, repo, issue_number: pr.number, per_page: 100,
  });
  if (comments.some((c) => String(c.body).includes(marker))) return false;
  const repairPr = await getRepairPr();
  const body = formatRecoveryComment({ owner, repo, prNumber: pr.number, green, prRun, repairPr, marker });
  await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner, repo, issue_number: pr.number, body,
  });
  log(`Notified open PR #${pr.number}: main CI recovered in run ${green.id}.`);
  return true;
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

  let repairPrPromise = null;
  const getRepairPr = () => {
    if (!repairPrPromise) repairPrPromise = discoverRepairPr({ github, owner, repo, green });
    return repairPrPromise;
  };

  const notified = [];
  let retryableError = null;
  for (const pr of candidates) {
    if (notified.length >= maxNotify) {
      log(`Reached recovery notification cap (${maxNotify}); skipping remaining open PRs.`);
      break;
    }
    const prRun = await latestPrCiRun({ github, owner, repo, headSha: pr.head.sha });
    if (!inRedWindow(prRun, earliestSummaryMs, green)) continue;
    try {
      const posted = await notifyOnePullRequest({ github, owner, repo, pr, green, prRun, marker, getRepairPr, log });
      if (posted) notified.push(pr.number);
    } catch (error) {
      if (NON_RETRYABLE_STATUSES.has(error?.status)) {
        log(`Skipped recovery comment on PR #${pr.number} (HTTP ${error.status}).`);
        continue;
      }
      retryableError ??= error;
    }
  }
  if (retryableError) throw retryableError;
  return notified;
}

// Main is repaired once a later CI push run on main passed. Eligible open red PRs are notified
// before the summary closes so a transient notification error retries cleanly without losing
// the trigger; durable markers prevent duplicate comments. Only a person closes `do-not-close`.
const protectedIssue = (issue) => (issue.labels ?? []).some((label) => (label.name ?? label) === 'do-not-close');
async function closeGreenSummaries({ github, owner, repo, issues, maxInspect, maxNotify, log }) {
  const summaries = issues.filter((i) => !i.pull_request && summaryAttempt(i) && !protectedIssue(i));
  if (summaries.length === 0) return { closed: [], notified: [] };
  const { data } = await github.request('GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs', {
    owner, repo, workflow_id: 'ci.yml', branch: 'main', event: 'push', status: 'success', exclude_pull_requests: true, per_page: 1,
  });
  const green = data.workflow_runs?.[0];
  if (!green) return { closed: [], notified: [] };
  const toClose = summaries.filter((issue) => {
    const { id, attempt } = summaryAttempt(issue);
    return green.id > id || (green.id === id && green.run_attempt > attempt);
  });
  if (toClose.length === 0) return { closed: [], notified: [] };

  const notified = await notifyRecoveredPullRequests({
    github, owner, repo, green, summaries: toClose, maxInspect, maxNotify, log,
  });

  const closed = [];
  for (const issue of toClose) {
    // A close that failed after its comment retries without a second comment.
    const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, per_page: 100 });
    if (!comments.some((c) => String(c.body).includes(GREEN_MARKER))) {
      const body = `Main CI passed after this attempt: [run ${green.id} attempt ${green.run_attempt}](${green.html_url}) at commit ${green.head_sha}. This summary closes. Its linked reports stay open for their causes.\n\n${GREEN_MARKER}`;
      await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, body });
    }
    await github.request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issue.number, state: 'closed', state_reason: 'completed' });
    closed.push(issue.number);
    log(`Closed #${issue.number}: main CI passed in run ${green.id}.`);
  }
  return { closed, notified };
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
  const { closed, notified } = await closeGreenSummaries({ github, owner, repo, issues: listed, maxInspect, maxNotify, log });
  const issues = listed.filter((i) => !closed.includes(i.number));
  const due = issues.filter((i) => !i.pull_request && now - Date.parse(i.created_at) >= AFTER_MS);
  const result = { open: issues.length, due: due.length, closed, notified, mentioned: [] };
  if (due.length === 0) return result;
  // Read the owners before any write: with none, fail visibly and let the next run retry.
  const admins = await repositoryAdmins({ github, owner, repo });
  if (admins.length === 0) throw new Error('No repository admin to mention.');
  for (const issue of due) {
    const comments = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, per_page: 100 });
    if (comments.some((c) => String(c.body).includes(MARKER))) continue;
    const body = `${admins.map((a) => `@${a}`).join(' ')} This main CI failure summary has been open for 60 minutes. The repair automation may be stopped or waiting for a decision.\n\n${MARKER}`;
    await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { owner, repo, issue_number: issue.number, body });
    result.mentioned.push(issue.number);
    log(`Mentioned the owner on #${issue.number}.`);
  }
  return result;
}

module.exports = {
  escalateMainCiFailures,
  notifyRecoveredPullRequests,
  recoveryMarkerFor,
  MARKER,
  AFTER_MS,
  RED_WINDOW_LEAD_MS,
  MAX_INSPECTED_PRS,
  MAX_RECOVERY_COMMENTS,
};
