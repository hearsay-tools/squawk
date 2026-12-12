'use strict';
// Says whether a review app can still post on a pull request's head
// (docs/sdlc/ci.md § Review apps). A `pr` wait does not wake on reviews, so an agent
// runs this instead of a blind timer:
//
//   node .github/scripts/review-apps.cjs --pr <number> [--repo <owner/name>]
//
// It prints one verdict line, then one line per review app and the thread count:
//   SETTLED <head>  no app is reviewing the head and no thread is unresolved: stop
//                   watching for reviews (exit 0)
//   PENDING <head>  an app can still post on the head: run it again in 5 minutes (exit 1)
//   THREADS <head>  a review thread is unresolved: answer it; the owner resolves it,
//                   or resolve-codex-thread.cjs resolves a Codex thread (exit 1)
// An error exits 2. Each app reads its state from the signals it leaves on GitHub.
// Adding or removing a review app also updates review-router.cjs, review-router.yml, and docs/sdlc/ci.md.
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { listReviewThreads } = require('./review-threads.cjs');
const { PROVIDERS, parseRouterMarker } = require('./review-router.cjs');

// An app shows its first signal seconds after a push or the PR opening.
const START_GRACE_MS = 2 * 60 * 1000;
// A review that still shows as running after this long is stuck, not running.
const STALL_MS = 60 * 60 * 1000;

const reviewing = (reason) => ({ reviewing: true, reason });
const settled = (reason) => ({ reviewing: false, reason });
const latest = (items, field) => items.reduce((last, item) => (!last || Date.parse(item[field]) > Date.parse(last[field]) ? item : last), null);
const ageMs = (now, iso) => now - Date.parse(iso);

// Check-suite review apps (CodeRabbit, Cubic, Greptile). GitHub opens a check
// suite on the head; the suite is in progress while the app reviews and completes
// when it is done. A `neutral` conclusion is a skip (rate limited, line limit
// reached, or not reviewable).
function suiteReviewApp({ name, slug, neutralReason }) {
  return {
    name,
    state({ suites, now }) {
      const suite = latest(suites.filter((item) => item?.app?.slug === slug), 'created_at');
      if (!suite) return settled('no check suite on this head');
      if (suite.status === 'completed') {
        return settled(suite.conclusion === 'neutral'
          ? neutralReason
          : `finished reviewing this head (${suite.conclusion})`);
      }
      const age = ageMs(now, suite.created_at);
      if (suite.latest_check_runs_count === 0 && age > START_GRACE_MS) return settled('never started on this head');
      if (age > STALL_MS) return settled('stuck: its check suite has not completed in an hour');
      return reviewing('is reviewing this head');
    },
  };
}

const CODERABBIT = suiteReviewApp({
  name: 'CodeRabbit',
  slug: 'coderabbitai',
  neutralReason: 'skipped this head (rate limited or not reviewable); Review Router may request a fallback',
});

const FALLBACK_SUITE_APPS = PROVIDERS
  .filter((provider) => provider.appSlug)
  .map((provider) => suiteReviewApp({
    name: provider.name,
    slug: provider.appSlug,
    neutralReason: 'skipped this head (rate limited or not reviewable)',
  }));

// The Codex connector reviews when a PR opens, turns ready or gets an `@codex review`
// comment. A repository setting also makes it review each push. It reacts 👀 on the PR
// while a review runs. Its summary comment carries the review state as
// `codex-review-state:v1 {json}`.
const CODEX_LOGIN = 'chatgpt-codex-connector[bot]';
const CODEX_STATE = /codex-review-state:v1 (\{.*?\}) -->/;
const CODEX_REQUEST = /@codex\s+(?:security\s+)?review\b/i;
function codexState(comment) {
  try { return JSON.parse(CODEX_STATE.exec(comment.body)[1]); } catch { throw new Error('Malformed Codex review state'); }
}
// The last time something could start a Codex review: the PR opening, the push of the
// head (its first check suite), a ready-for-review event or an `@codex review` comment.
const firstTime = (times) => Math.min(...times.map((time) => Date.parse(time)).filter(Number.isFinite));
function codexTrigger({ pull, suites, comments, events }) {
  // A workflow can open a later suite on the same head; only the first one marks the push.
  const pushed = firstTime(suites.map((suite) => suite?.created_at));
  const times = [pull.createdAt, ...(Number.isFinite(pushed) ? [new Date(pushed).toISOString()] : []),
    ...events.filter((event) => event?.event === 'ready_for_review').map((event) => event.created_at),
    ...comments.filter((item) => item?.user?.login !== CODEX_LOGIN && CODEX_REQUEST.test(item?.body ?? '')).map((item) => item.created_at)];
  return Math.max(...times.map((time) => Date.parse(time)).filter(Number.isFinite));
}
const CODEX = {
  name: 'Codex connector',
  state({ pull, suites, comments, reactions, events, now }) {
    const watching = latest(reactions.filter((item) => item?.user?.login === CODEX_LOGIN && item.content === 'eyes'), 'created_at');
    if (watching && ageMs(now, watching.created_at) < STALL_MS) return reviewing('is reviewing');
    const comment = latest(comments.filter((item) => item?.user?.login === CODEX_LOGIN && CODEX_STATE.test(item.body ?? '')), 'updated_at');
    const trigger = codexTrigger({ pull, suites, comments, events });
    const answered = comment ? Date.parse(comment.updated_at) : -Infinity;
    if (trigger > answered && now - trigger < START_GRACE_MS) {
      return reviewing('may still start: the head was pushed, or the PR opened, turned ready or asked for a review, under 2 minutes ago');
    }
    if (!comment) return settled('posted no review on this PR');
    const state = codexState(comment);
    const reviews = [state.code_review, state.security_review].filter((review) => review?.status);
    if (reviews.some((review) => review.status !== 'completed') && ageMs(now, comment.updated_at) < STALL_MS) return reviewing('is reviewing');
    const sha = state.code_review?.commit_sha;
    if (sha === pull.head) return settled('finished reviewing this head');
    return settled(`reviewed ${sha ? sha.slice(0, 9) : 'an earlier head'}; it started no review of this head`);
  },
};

// Covers the router's 3-minute per-provider start timeout plus polling margin.
const ROUTER_STEP_WINDOW_MS = 4 * 60 * 1000;
// Covers GitHub Actions queue delay between CodeRabbit's neutral completion and the first router comment.
const ROUTER_START_GRACE_MS = 5 * 60 * 1000;
const ACCEPTED_SUITE_CONCLUSIONS = new Set(['success', 'action_required']);
const TRUSTED_ROUTER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PROVIDER_BY_ID = new Map(PROVIDERS.map((provider) => [provider.id, provider]));
function notBefore(doneIso, requestedAt) {
  const doneAt = Date.parse(doneIso ?? '');
  return !Number.isFinite(requestedAt) || !Number.isFinite(doneAt) || doneAt >= requestedAt;
}
function suiteFinishedAfter(suites, slug, requestedAt) {
  const suite = latest(suites.filter((item) => item?.app?.slug === slug), 'created_at');
  return Boolean(suite && suite.status === 'completed' && ACCEPTED_SUITE_CONCLUSIONS.has(suite.conclusion)
    && notBefore(suite.updated_at ?? suite.created_at, requestedAt));
}
function codexFinishedAfter(comments, head, requestedAt) {
  const codex = latest(comments.filter((item) => item?.user?.login === CODEX_LOGIN && CODEX_STATE.test(item.body ?? '')), 'updated_at');
  if (!codex) return false;
  try {
    const state = codexState(codex);
    return state.code_review?.commit_sha === head && state.code_review?.status === 'completed'
      && notBefore(codex.updated_at, requestedAt);
  } catch {
    return false;
  }
}
function requestedProviderFinished({ pull, suites, comments, last }) {
  const provider = PROVIDER_BY_ID.get(last.provider);
  if (!provider) return false;
  const requestedAt = Date.parse(last.created_at ?? '');
  return provider.appSlug
    ? suiteFinishedAfter(suites, provider.appSlug, requestedAt)
    : codexFinishedAfter(comments, pull.head, requestedAt);
}
const ACTIVE_ROUTER_STATUSES = new Set(['queued', 'in_progress', 'waiting', 'pending']);
function activeRouterRun(routerRuns, head, now) {
  return (routerRuns ?? []).find(
    (run) => ACTIVE_ROUTER_STATUSES.has(run?.status) && (!run.head_sha || run.head_sha === head) && ageMs(now, run.created_at) < STALL_MS,
  );
}
const REVIEW_ROUTER = {
  name: 'Review router',
  state({ pull, suites, comments, routerRuns = [], now }) {
    const active = activeRouterRun(routerRuns, pull.head, now);
    if (active) return reviewing(`workflow is ${active.status} on this head`);
    const routed = comments
      .filter((comment) => TRUSTED_ROUTER_ASSOCIATIONS.has(comment?.author_association))
      .map((comment) => ({ comment, marker: parseRouterMarker(comment) }))
      .filter(({ marker }) => marker?.head === pull.head && PROVIDER_BY_ID.has(marker.provider))
      .map(({ comment, marker }) => ({ ...comment, provider: marker.provider }));
    const last = latest(routed, 'created_at');
    if (!last) {
      const crSuite = latest(suites.filter((item) => item?.app?.slug === 'coderabbitai'), 'created_at');
      const crDoneAt = crSuite?.updated_at ?? crSuite?.created_at;
      if (crSuite?.status === 'completed' && crSuite.conclusion === 'neutral' && crDoneAt && ageMs(now, crDoneAt) < ROUTER_START_GRACE_MS) {
        return reviewing('may start fallback routing after CodeRabbit rate limit');
      }
      return settled('did not route this head');
    }
    if (requestedProviderFinished({ pull, suites, comments, last })) {
      return settled('fallback reviewer finished this head');
    }
    if (ageMs(now, last.created_at) < ROUTER_STEP_WINDOW_MS) {
      return reviewing(`is waiting on fallback ${last.provider} or advancing to the next provider`);
    }
    return settled(`timed out after requesting ${last.provider} on this head`);
  },
};

const REVIEW_APPS = [CODERABBIT, ...FALLBACK_SUITE_APPS, CODEX, REVIEW_ROUTER];

/**
 * Each review app's state for the pull request's live head. `read` reads GitHub:
 * `suites(sha)` the head's check suites, `comments()`, `reactions()`, `events()` the
 * PR's issue comments, reactions and events, and optional `routerRuns(sha)` active
 * Review Router workflow runs. `pull` is `{ head, createdAt }`.
 */
async function readReviewApps({ read, pull, now = Date.now() }) {
  const [suites, comments, reactions, events, routerRuns] = await Promise.all([
    read.suites(pull.head), read.comments(), read.reactions(), read.events(),
    read.routerRuns ? read.routerRuns(pull.head) : [],
  ]);
  return REVIEW_APPS.map((app) => ({ name: app.name, ...app.state({ pull, suites, comments, reactions, events, routerRuns, now }) }));
}

/** The verdict for one pull request: 'settled', 'pending' or 'threads', with one line per fact. */
async function decideReviews({ github, read, owner, repo, pullNumber, now = Date.now() }) {
  const pull = await read.pull();
  // Apps first: a review that finishes after this read posted its threads before the
  // thread read below, so a settled app never hides one of its threads.
  const apps = await readReviewApps({ read, pull, now });
  const threads = await listReviewThreads({ github, owner, repo, pullNumber });
  const after = await read.pull();
  if (after.head !== pull.head) throw new Error(`the head moved from ${pull.head} to ${after.head} during the check: run it again`);
  const unresolved = threads.filter((thread) => !thread.isResolved).length;
  const lines = apps.map((app) => `${app.name} ${app.reason}`);
  lines.push(`${unresolved} unresolved review thread${unresolved === 1 ? '' : 's'}`);
  const outcome = unresolved > 0 ? 'threads' : apps.some((app) => app.reviewing) ? 'pending' : 'settled';
  return { outcome, head: pull.head, apps, unresolved, lines };
}

const NEXT_STEP = {
  settled: 'No review app can post on this head. Stop watching for reviews; run this again after the next push.',
  pending: 'A review can still arrive. Run this again in 5 minutes with a timer wait: a pr wait does not wake on reviews.',
  threads: 'Answer each thread you have not answered. The owner resolves it; with merge authority, resolve a Codex thread with resolve-codex-thread.cjs. An answered thread does not stop a hand-off.',
};

function gh(...args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const ghPages = (path) => JSON.parse(gh('api', '--paginate', '--slurp', path)).flat();
function ghGraphql(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [name, value] of Object.entries(variables)) {
    if (value === null || value === undefined) continue;
    args.push(typeof value === 'number' ? '-F' : '-f', `${name}=${value}`);
  }
  return JSON.parse(gh(...args)).data;
}
const graphqlClient = () => ({ graphql: async (query, variables) => ghGraphql(query, variables) });

/** Reads the review apps' signals through `gh` for one pull request. */
function ghReader(fullName, pullNumber) {
  return {
    async pull() {
      const pull = JSON.parse(gh('pr', 'view', String(pullNumber), '--repo', fullName, '--json', 'headRefOid,createdAt,labels'));
      if (typeof pull?.headRefOid !== 'string' || typeof pull.createdAt !== 'string' || !Array.isArray(pull.labels)) {
        throw new Error('Malformed pull request response');
      }
      return { head: pull.headRefOid, createdAt: pull.createdAt, labels: pull.labels };
    },
    async suites(sha) {
      const pages = JSON.parse(gh('api', '--paginate', '--slurp', `repos/${fullName}/commits/${sha}/check-suites?per_page=100`));
      if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page?.check_suites))) throw new Error('Malformed check suites');
      return pages.flatMap((page) => page.check_suites);
    },
    comments: async () => ghPages(`repos/${fullName}/issues/${pullNumber}/comments?per_page=100`),
    reactions: async () => ghPages(`repos/${fullName}/issues/${pullNumber}/reactions?per_page=100`),
    events: async () => ghPages(`repos/${fullName}/issues/${pullNumber}/events?per_page=100`),
    async routerRuns(sha) {
      let raw;
      try {
        raw = gh('api', `repos/${fullName}/actions/workflows/review-router.yml/runs?head_sha=${sha}&per_page=20`);
      } catch (error) {
        const message = String(error?.stderr || error?.message || '');
        if (/HTTP 404|\b404\b/.test(message)) return [];
        throw error;
      }
      const data = JSON.parse(raw);
      if (!Array.isArray(data?.workflow_runs)) throw new Error('Malformed router workflow runs');
      return data.workflow_runs;
    },
  };
}

function splitRepo(values) {
  const fullName = values.repo ?? gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner');
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) throw new Error(`not an owner/name repository: ${fullName}`);
  return { fullName, owner, repo };
}

async function main() {
  try {
    const { values } = parseArgs({ options: { pr: { type: 'string' }, repo: { type: 'string' } } });
    const pullNumber = Number(values.pr);
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error('pass --pr <number>');
    const { fullName, owner, repo } = splitRepo(values);
    const result = await decideReviews({ github: graphqlClient(), read: ghReader(fullName, pullNumber), owner, repo, pullNumber });
    console.log(`${result.outcome.toUpperCase()} ${result.head}`);
    for (const line of result.lines) console.log(`- ${line}`);
    console.log(NEXT_STEP[result.outcome]);
    process.exit(result.outcome === 'settled' ? 0 : 1);
  } catch (error) {
    console.log('ERROR');
    console.log(`- the check failed: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { REVIEW_APPS, START_GRACE_MS, STALL_MS, ROUTER_STEP_WINDOW_MS, ROUTER_START_GRACE_MS, readReviewApps, decideReviews, ghReader, splitRepo, graphqlClient };
