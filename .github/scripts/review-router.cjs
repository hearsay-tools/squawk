'use strict';
// Routes fallback AI code reviews in order (Cubic -> Greptile -> Codex) when
// CodeRabbit reports a rate limit on a pull request. CodeRabbit stays on
// auto-review; this router runs only after CodeRabbit finishes with a
// rate-limit neutral check run, or when dispatched manually.

const DEFAULT_POLL_INTERVAL_MS = 20_000;
const DEFAULT_START_TIMEOUT_MS = 3 * 60 * 1000;
// A capped Cubic run can stay in_progress for ~15s before completing neutral;
// require a sustained in_progress duration before treating it as accepted.
const DEFAULT_IN_PROGRESS_CONFIRM_MS = 30_000;
const DEFAULT_FALLBACK_ORDER = ['cubic', 'greptile', 'codex'];

const RATE_LIMIT_TEXT = /rate\s*limit|review\s+limit\s+reached|line\s+limit\s+reached|usage\s+limit|quota\s+exceeded|out\s+of\s+(?:review\s+)?credits|credit\s+limit|upgrade\s+your\s+plan/i;
const SKIPPED_SUCCESS_TITLE = /review\s+not\s+needed/i;
const CODEX_STATE = /codex-review-state:v1 (\{.*?\}) -->/;
const ROUTER_MARKER = /<!--\s*review-router:v1\s+(\{.*?\})\s*-->/;

const PROVIDERS = [
  {
    id: 'cubic',
    name: 'Cubic',
    appSlug: 'cubic-dev-ai',
    botLogin: 'cubic-dev-ai[bot]',
    mention: '@cubic-dev-ai',
    watchesReactions: false,
    acceptCommentPattern: null,
  },
  {
    id: 'greptile',
    name: 'Greptile',
    appSlug: 'greptile-apps',
    botLogin: 'greptile-apps[bot]',
    mention: '@greptileai review',
    watchesReactions: false,
    acceptCommentPattern: null,
  },
  {
    id: 'codex',
    name: 'Codex',
    appSlug: null,
    botLogin: 'chatgpt-codex-connector[bot]',
    mention: '@codex review',
    watchesReactions: true,
    acceptCommentPattern: /codex-review-state:v1/,
  },
];

const PROVIDER_BY_ID = new Map(PROVIDERS.map((provider) => [provider.id, provider]));
const FALLBACK_LOGINS = new Set(PROVIDERS.map((provider) => provider.botLogin));
const FALLBACK_SLUGS = new Set(PROVIDERS.map((provider) => provider.appSlug).filter(Boolean));

function isCodeRabbitRateLimited(checkRun) {
  if (!checkRun || checkRun.app?.slug !== 'coderabbitai') return false;
  if (checkRun.status !== 'completed' || checkRun.conclusion !== 'neutral') return false;
  const text = `${checkRun.output?.title ?? ''}\n${checkRun.output?.summary ?? ''}`;
  return RATE_LIMIT_TEXT.test(text);
}

function providerOrder(configuredOrder = DEFAULT_FALLBACK_ORDER, requestedProvider = 'auto') {
  if (requestedProvider && requestedProvider !== 'auto') {
    const chosen = PROVIDER_BY_ID.get(requestedProvider);
    if (!chosen) throw new Error(`Unknown review provider: ${requestedProvider}`);
    return [chosen];
  }
  const raw = Array.isArray(configuredOrder)
    ? configuredOrder
    : String(configuredOrder || '').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  const ids = raw.length > 0 ? raw : DEFAULT_FALLBACK_ORDER;
  const seen = new Set();
  const ordered = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const provider = PROVIDER_BY_ID.get(id);
    if (!provider) throw new Error(`Unknown review provider in fallback order: ${id}`);
    seen.add(id);
    ordered.push(provider);
  }
  return ordered;
}

function parseRouterMarker(comment) {
  const match = ROUTER_MARKER.exec(comment?.body ?? '');
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function parseRouterMarkers(comments, routerLogin) {
  const markers = [];
  for (const comment of comments) {
    if (routerLogin && comment?.user?.login !== routerLogin) continue;
    const marker = parseRouterMarker(comment);
    if (marker) markers.push(marker);
  }
  return markers;
}

function formatTriggerComment(provider, headSha) {
  const marker = JSON.stringify({ provider: provider.id, head: headSha });
  return `${provider.mention}\n<!-- review-router:v1 ${marker} -->`;
}

function attemptedProvidersForHead(comments, headSha, routerLogin) {
  const markers = parseRouterMarkers(comments, routerLogin);
  return new Set(markers.filter((marker) => marker?.head === headSha).map((marker) => marker.provider));
}

function findAlreadyRoutedReason({ comments, reviews, checkRuns, headSha, force, routerLogin, order = PROVIDERS }) {
  if (force) return null;
  const attempted = attemptedProvidersForHead(comments, headSha, routerLogin);
  if (order.length > 0 && order.every((provider) => attempted.has(provider.id))) {
    return `already attempted all fallback providers on head ${headSha.slice(0, 9)}`;
  }
  const reviewedBy = reviews.find(
    (review) => FALLBACK_LOGINS.has(review?.user?.login) && review.commit_id === headSha,
  );
  if (reviewedBy) {
    return `fallback reviewer ${reviewedBy.user.login} already reviewed head ${headSha.slice(0, 9)}`;
  }
  const activeRun = checkRuns.find(
    (run) =>
      FALLBACK_SLUGS.has(run?.app?.slug) &&
      (run.status === 'in_progress' ||
        (run.status === 'completed' &&
          (run.conclusion === 'action_required' ||
            (run.conclusion === 'success' && !SKIPPED_SUCCESS_TITLE.test(run.output?.title ?? ''))))),
  );
  if (activeRun) {
    return `fallback reviewer ${activeRun.app.slug} already ran on head ${headSha.slice(0, 9)}`;
  }
  return null;
}

function classifyProviderCheckRun(run, { observedInProgressMs = Infinity, inProgressConfirmMs = DEFAULT_IN_PROGRESS_CONFIRM_MS } = {}) {
  if (run.status === 'in_progress') {
    return observedInProgressMs >= inProgressConfirmMs
      ? { outcome: 'accepted', detail: 'check run in progress' }
      : null;
  }
  if (run.status !== 'completed') return null;
  const label = run.output?.title || run.conclusion || 'completed';
  if (run.conclusion === 'neutral' || run.conclusion === 'skipped') {
    return { outcome: 'rate_limited', detail: label };
  }
  if (run.conclusion === 'success' && SKIPPED_SUCCESS_TITLE.test(run.output?.title ?? '')) {
    return { outcome: 'rate_limited', detail: label };
  }
  if (run.conclusion === 'success' || run.conclusion === 'action_required') {
    return { outcome: 'accepted', detail: label };
  }
  return { outcome: 'failed', detail: label };
}

function runSignature(run) {
  return `${run.status ?? ''}:${run.conclusion ?? ''}:${run.completed_at ?? ''}`;
}

function commentSignature(comment) {
  return `${comment.updated_at ?? comment.created_at ?? ''}:${comment.body ?? ''}`;
}

function commentMatchesHead(body, headSha) {
  const match = CODEX_STATE.exec(body ?? '');
  if (!match) return false;
  if (!headSha) return true;
  try {
    const state = JSON.parse(match[1]);
    return state?.code_review?.commit_sha === headSha;
  } catch {
    return false;
  }
}

function classifyFreshComment(provider, comments, before, headSha) {
  const fresh = comments.find(
    (comment) =>
      comment?.user?.login === provider.botLogin &&
      before.commentSignatures.get(comment.id) !== commentSignature(comment),
  );
  if (!fresh) return null;
  if (RATE_LIMIT_TEXT.test(fresh.body ?? '')) {
    return { outcome: 'rate_limited', detail: 'provider posted a rate-limit comment' };
  }
  if (provider.acceptCommentPattern?.test(fresh.body ?? '') && commentMatchesHead(fresh.body, headSha)) {
    return { outcome: 'accepted', detail: 'provider updated review state comment' };
  }
  return null;
}

function inspectProviderSignals({
  provider,
  headSha,
  checkRuns,
  comments,
  reviews,
  reactions = [],
  before,
  inProgressSince = new Map(),
  nowMs = Date.now(),
  inProgressConfirmMs = DEFAULT_IN_PROGRESS_CONFIRM_MS,
}) {
  if (provider.appSlug) {
    const freshRuns = checkRuns
      .filter((run) => run?.app?.slug === provider.appSlug)
      .filter((run) => before.runSignatures.get(run.id) !== runSignature(run));
    for (const run of freshRuns) {
      if (run.status === 'in_progress' && !inProgressSince.has(run.id)) {
        inProgressSince.set(run.id, nowMs);
      }
      const observedInProgressMs = inProgressSince.has(run.id) ? nowMs - inProgressSince.get(run.id) : 0;
      const verdict = classifyProviderCheckRun(run, { observedInProgressMs, inProgressConfirmMs });
      if (verdict) return verdict;
    }
  }

  if (provider.watchesReactions) {
    const freshEyes = reactions.find(
      (reaction) =>
        reaction?.user?.login === provider.botLogin &&
        reaction.content === 'eyes' &&
        !before.reactionIds.has(reaction.id),
    );
    if (freshEyes) {
      return { outcome: 'accepted', detail: 'provider reacted with eyes' };
    }
  }

  const commentVerdict = classifyFreshComment(provider, comments, before, headSha);
  if (commentVerdict) return commentVerdict;

  const freshReview = reviews.find(
    (review) =>
      review?.user?.login === provider.botLogin &&
      !before.reviewIds.has(review.id) &&
      (!headSha || review.commit_id === headSha),
  );
  if (freshReview) {
    return { outcome: 'accepted', detail: 'provider submitted a review' };
  }
  return null;
}

async function listCheckRuns(readGithub, owner, repo, ref) {
  return readGithub.paginate(readGithub.rest.checks.listForRef, {
    owner,
    repo,
    ref,
    per_page: 100,
  });
}

async function listComments(readGithub, owner, repo, pullNumber, since) {
  const params = { owner, repo, issue_number: pullNumber, per_page: 100 };
  if (since) params.since = since;
  return readGithub.paginate(readGithub.rest.issues.listComments, params);
}

async function listReviews(readGithub, owner, repo, pullNumber) {
  return readGithub.paginate(readGithub.rest.pulls.listReviews, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  });
}

async function listReactions(readGithub, owner, repo, pullNumber) {
  return readGithub.paginate(readGithub.rest.reactions.listForIssue, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  });
}

async function findPullNumberForCheckRun(readGithub, owner, repo, checkRun) {
  const associated = checkRun.pull_requests ?? [];
  const sameRepo = associated.find((pr) => pr?.base?.ref === 'main' && Number.isSafeInteger(pr.number));
  if (sameRepo) return sameRepo.number;
  if (associated.length > 0 && Number.isSafeInteger(associated[0]?.number)) {
    return associated[0].number;
  }
  const { data: pulls } = await readGithub.rest.repos.listPullRequestsAssociatedWithCommit({
    owner,
    repo,
    commit_sha: checkRun.head_sha,
    per_page: 10,
  });
  const match = (pulls ?? []).find(
    (pr) => pr?.state === 'open' && pr.base?.ref === 'main' && pr.head?.sha === checkRun.head_sha,
  );
  return match?.number ?? null;
}

async function extractPullTarget({ readGithub, owner, repo, eventName, payload, inputs }) {
  if (eventName === 'workflow_dispatch') {
    const pullNumber = Number(inputs?.pr_number);
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) {
      throw new Error(`Invalid pr_number input: ${inputs?.pr_number}`);
    }
    return { pullNumber, expectedHeadSha: null };
  }
  if (eventName !== 'check_run') return { skip: `unsupported event ${eventName}` };
  const checkRun = payload?.check_run;
  if (!isCodeRabbitRateLimited(checkRun)) {
    return { skip: 'check run is not a CodeRabbit rate-limit skip' };
  }
  const pullNumber = await findPullNumberForCheckRun(readGithub, owner, repo, checkRun);
  if (!pullNumber) {
    return { skip: `no open pull request found for commit ${String(checkRun.head_sha).slice(0, 9)}` };
  }
  return { pullNumber, expectedHeadSha: checkRun.head_sha };
}

function validatePullRequest(pull, { owner, repo, expectedHeadSha }) {
  if (pull.state !== 'open') return `PR #${pull.number} is ${pull.state}`;
  if (pull.draft) return `PR #${pull.number} is a draft`;
  if (pull.base?.ref !== 'main') return `PR #${pull.number} targets ${pull.base?.ref}, not main`;
  if (pull.head?.repo?.full_name !== `${owner}/${repo}`) return `PR #${pull.number} is from a fork`;
  if (expectedHeadSha && pull.head?.sha !== expectedHeadSha) {
    return `PR #${pull.number} head moved past ${expectedHeadSha.slice(0, 9)}`;
  }
  return null;
}

async function resolvePullRequest(params) {
  const target = await extractPullTarget(params);
  if (target.skip) return target;
  const { readGithub, owner, repo } = params;
  const { data: pull } = await readGithub.rest.pulls.get({ owner, repo, pull_number: target.pullNumber });
  const skip = validatePullRequest(pull, { owner, repo, expectedHeadSha: target.expectedHeadSha });
  return skip ? { skip } : { pull };
}

async function snapshotProviderState(readGithub, owner, repo, pullNumber, headSha, provider) {
  const [runs, comments, reviews, reactions] = await Promise.all([
    provider.appSlug ? listCheckRuns(readGithub, owner, repo, headSha) : [],
    listComments(readGithub, owner, repo, pullNumber),
    listReviews(readGithub, owner, repo, pullNumber),
    provider.watchesReactions ? listReactions(readGithub, owner, repo, pullNumber) : [],
  ]);
  return {
    runSignatures: new Map(
      runs.filter((run) => run?.app?.slug === provider.appSlug).map((run) => [run.id, runSignature(run)]),
    ),
    commentSignatures: new Map(
      comments.filter((c) => c?.user?.login === provider.botLogin).map((c) => [c.id, commentSignature(c)]),
    ),
    reviewIds: new Set(reviews.filter((r) => r?.user?.login === provider.botLogin).map((r) => r.id)),
    reactionIds: new Set(
      reactions.filter((r) => r?.user?.login === provider.botLogin && r.content === 'eyes').map((r) => r.id),
    ),
  };
}

async function pollProviderOnce({
  readGithub, owner, repo, pullNumber, headSha, provider, before, since, inProgressSince, nowMs, inProgressConfirmMs,
}) {
  const checkRuns = provider.appSlug ? await listCheckRuns(readGithub, owner, repo, headSha) : [];
  const runVerdict = inspectProviderSignals({
    provider, headSha, checkRuns, comments: [], reviews: [], reactions: [], before, inProgressSince, nowMs, inProgressConfirmMs,
  });
  if (runVerdict) return runVerdict;

  const [comments, reviews, reactions] = await Promise.all([
    listComments(readGithub, owner, repo, pullNumber, since),
    listReviews(readGithub, owner, repo, pullNumber),
    provider.watchesReactions ? listReactions(readGithub, owner, repo, pullNumber) : [],
  ]);
  return inspectProviderSignals({
    provider, headSha, checkRuns: [], comments, reviews, reactions, before, inProgressSince, nowMs, inProgressConfirmMs,
  });
}

async function tryProvider({
  readGithub,
  commentGithub,
  owner,
  repo,
  pullNumber,
  headSha,
  provider,
  pollIntervalMs,
  startTimeoutMs,
  inProgressConfirmMs,
  sleep,
  now,
  log,
}) {
  const before = await snapshotProviderState(readGithub, owner, repo, pullNumber, headSha, provider);
  const startedAt = now();
  const since = new Date(Math.max(0, startedAt - 5_000)).toISOString();
  const inProgressSince = new Map();
  log(`Requesting ${provider.name} review on PR #${pullNumber} (${headSha.slice(0, 9)})`);
  await commentGithub.rest.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body: formatTriggerComment(provider, headSha),
  });

  const deadline = startedAt + startTimeoutMs;
  while (now() < deadline) {
    const remaining = deadline - now();
    await sleep(Math.min(pollIntervalMs, remaining));
    const verdict = await pollProviderOnce({
      readGithub, owner, repo, pullNumber, headSha, provider, before, since, inProgressSince, nowMs: now(), inProgressConfirmMs,
    });
    if (verdict) {
      log(`${provider.name}: ${verdict.outcome} (${verdict.detail})`);
      return { provider: provider.id, ...verdict };
    }
  }

  const detail = `no review signal within ${Math.round(startTimeoutMs / 1000)}s`;
  log(`${provider.name}: timed_out (${detail})`);
  return { provider: provider.id, outcome: 'timed_out', detail };
}

async function runFallbackChain({
  order,
  readGithub,
  commentGithub,
  owner,
  repo,
  pullNumber,
  headSha,
  pollIntervalMs,
  startTimeoutMs,
  inProgressConfirmMs,
  sleep,
  now,
  log,
}) {
  const attempts = [];
  for (const provider of order) {
    const { data: livePull } = await readGithub.rest.pulls.get({ owner, repo, pull_number: pullNumber });
    const staleReason = validatePullRequest(livePull, { owner, repo, expectedHeadSha: headSha });
    if (staleReason) {
      log(`Stopping fallback chain: ${staleReason}`);
      return { status: 'stale', pullNumber, headSha, reason: staleReason, attempts };
    }
    const attempt = await tryProvider({
      readGithub, commentGithub, owner, repo, pullNumber, headSha, provider, pollIntervalMs, startTimeoutMs, inProgressConfirmMs, sleep, now, log,
    });
    attempts.push(attempt);
    if (attempt.outcome === 'accepted') {
      return { status: 'routed', pullNumber, headSha, provider: provider.id, attempts };
    }
  }
  log(`No fallback reviewer accepted PR #${pullNumber}`);
  return { status: 'exhausted', pullNumber, headSha, attempts };
}

async function getAuthenticatedLogin(commentGithub) {
  if (!commentGithub.rest.users?.getAuthenticated) return null;
  const { data } = await commentGithub.rest.users.getAuthenticated();
  return data?.login ?? null;
}

async function routeReview(options) {
  const {
    readGithub,
    commentGithub,
    owner,
    repo,
    eventName,
    payload,
    inputs = {},
    fallbackOrder = DEFAULT_FALLBACK_ORDER,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    inProgressConfirmMs = DEFAULT_IN_PROGRESS_CONFIRM_MS,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now(),
    log = () => {},
  } = options;
  if (!commentGithub) {
    const reason = 'REVIEW_ROUTER_TOKEN is not configured; skipping fallback review routing';
    log(reason);
    return { status: 'skipped', reason, attempts: [] };
  }

  const resolved = await resolvePullRequest({ readGithub, owner, repo, eventName, payload, inputs });
  if (resolved.skip) {
    log(`Skipped: ${resolved.skip}`);
    return { status: 'skipped', reason: resolved.skip, attempts: [] };
  }

  const { pull } = resolved;
  const pullNumber = pull.number;
  const headSha = pull.head.sha;
  const force = inputs.force === true || inputs.force === 'true';
  const order = providerOrder(fallbackOrder, inputs.provider || 'auto');

  const [comments, reviews, checkRuns, routerLogin] = await Promise.all([
    listComments(readGithub, owner, repo, pullNumber),
    listReviews(readGithub, owner, repo, pullNumber),
    listCheckRuns(readGithub, owner, repo, headSha),
    getAuthenticatedLogin(commentGithub),
  ]);
  const skipReason = findAlreadyRoutedReason({ comments, reviews, checkRuns, headSha, force, routerLogin, order });
  if (skipReason) {
    log(`Skipped PR #${pullNumber}: ${skipReason}`);
    return { status: 'skipped', pullNumber, headSha, reason: skipReason, attempts: [] };
  }

  const attempted = force ? new Set() : attemptedProvidersForHead(comments, headSha, routerLogin);
  const remainingOrder = order.filter((provider) => !attempted.has(provider.id));
  return runFallbackChain({
    order: remainingOrder, readGithub, commentGithub, owner, repo, pullNumber, headSha, pollIntervalMs, startTimeoutMs, inProgressConfirmMs, sleep, now, log,
  });
}

module.exports = {
  PROVIDERS,
  FALLBACK_SLUGS,
  DEFAULT_FALLBACK_ORDER,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_START_TIMEOUT_MS,
  isCodeRabbitRateLimited,
  providerOrder,
  parseRouterMarker,
  parseRouterMarkers,
  formatTriggerComment,
  findAlreadyRoutedReason,
  classifyProviderCheckRun,
  inspectProviderSignals,
  resolvePullRequest,
  routeReview,
};
