'use strict';
// Puts each review thread of one pull request into a group, to measure how many threads
// need a person (docs/sdlc/ci.md § Review thread groups). It only reads GitHub:
//
//   node .github/scripts/classify-review-threads.cjs --pr <number> [--repo <owner/name>]
//
// JSON goes to stdout, a short summary to stderr. Exit 0: classified. Exit 2: an error,
// with no JSON. A thread whose evidence is incomplete never gets one of the first three:
//   verified-fix           an agent named a fix commit that is on the head and comes after
//                          the reviewed commit, and the app has no open objection
//   deferred-small         an agent left the finding undone, and the app rated it low
//   invalid                an agent declined the finding, and the app agreed
//   human-or-unknown       a person or an app that is not listed below takes part
//   insufficient-evidence  everything else
// The agent note that marks an agent reply is text, not proof of identity. Do not let a
// command that changes GitHub trust these groups.
const { parseArgs } = require('node:util');
const { listReviewThreads } = require('./review-threads.cjs');
const { splitRepo, graphqlClient } = require('./review-apps.cjs');

const BUCKETS = ['verified-fix', 'deferred-small', 'invalid', 'human-or-unknown', 'insufficient-evidence'];
// The review apps that review-apps.cjs tracks, by their GitHub login.
const CODERABBIT = 'coderabbitai';
const APPS = new Set([CODERABBIT, 'cubic-dev-ai', 'greptile-apps', 'chatgpt-codex-connector']);

const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved path resolvedBy { __typename login }
          comments(first: 100) {
            pageInfo { hasNextPage }
            nodes { id url createdAt body author { __typename login } originalCommit { oid } }
          }
        }
      }
    }
  }
}`;
const COMMITS_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      commits(first: 100, after: $cursor) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { commit { oid parents(first: 10) { nodes { oid } } } }
      }
    }
  }
}`;
const HEAD_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { headRefOid } }
}`;
// Reactions inside THREADS_QUERY would cost 100 times its rate limit points.
const reactionsQuery = (ids) => `query {
  nodes(ids: ${JSON.stringify(ids)}) {
    ... on PullRequestReviewComment { id reactions(first: 50) { nodes { content user { __typename login } } } }
  }
}`;

// GitHub returns an app as Bot `coderabbitai` for a comment, and as User
// `coderabbitai[bot]` for a reaction or `resolvedBy`. No person can have `[bot]` in a login.
function appLogin(actor) {
  if (actor?.login?.endsWith('[bot]')) return actor.login.slice(0, -'[bot]'.length);
  return actor?.__typename === 'Bot' ? actor.login : null;
}

// The note an agent puts above a comment that it posts with a person's account.
const AGENT_NOTE = /^\s*>\s*\[!NOTE\]\s*\n>\s*🤖[^\n]*\bresponding on behalf of ([\w-]+)[^\n]*(?:\n|$)/;
// resolve-codex-thread.cjs needs this question with nothing around it, so it has no note.
const BARE_QUESTION = /^@codex,?\s+is this addressed\??$/i;
const isBareQuestion = (comment) => BARE_QUESTION.test(comment.body.trim());
const isAgentReply = (comment) => comment.author.__typename === 'User'
  && (isBareQuestion(comment) || AGENT_NOTE.exec(comment.body)?.[1] === comment.author.login);

// An app folds its analysis into <details>; only the text around it is its answer.
// Blocks nest, so the innermost ones go first.
const INNER_DETAILS = /<details>(?:(?!<details>)[\s\S])*?<\/details>/g;
function visible(body) {
  let text = body.replace(/<!--[\s\S]*?-->/g, ''), before;
  do { before = text; text = text.replace(INNER_DETAILS, ''); } while (text !== before);
  return text.trim();
}

const LEAD_IN = String.raw`^(?:(?:confirmed|correct|valid|agreed)\W+(?:and\s+)?)?(?:now\s+)?`;
const SHA = '`?[0-9a-f]{7,40}\\b`?';
const FIX = new RegExp(`${LEAD_IN}(?:fixed|addressed|resolved) in (${SHA}(?:(?:,? and |, )${SHA})*)`, 'i');
const DEFER = /\bnot (?:changed|fixed|addressed)\b|\bleft undone\b|\bout of scope\b|^deferr(?:ed|ing)\b|^moved to\b/i;
const DECLINE = /^no (?:further )?change (?:is )?needed\b|^(?:this )?no longer applies\b|^intentional(?:ly)?\b|^by design\b/i;

/** What an agent reply says about the finding, from its first paragraph. Mixed words give no stance. */
function stance(body) {
  const lead = body.replace(AGENT_NOTE, '').trim().split(/\n\s*\n/)[0];
  const fix = FIX.exec(lead);
  const kinds = [fix && 'fix', DEFER.test(lead) && 'defer', DECLINE.test(lead) && 'decline'].filter(Boolean);
  return {
    kind: kinds.length === 1 ? kinds[0] : null,
    commits: fix ? fix[1].match(/[0-9a-f]{7,40}/gi).map((name) => name.toLowerCase()) : [],
  };
}

/** The app's own rating, from the first line of its finding, or null. */
function severity(body) {
  const [line] = visible(body).split('\n');
  const badge = /(?:\balt="|!\[|^)(P[0-4])\b/.exec(line);
  if (badge) return badge[1];
  return /\b(Critical|Major|Minor|Trivial)\b/.exec(line.replace(/<[^>]*>/g, ''))?.[1] ?? null;
}
const LOW = new Set(['Minor', 'Trivial', 'P2', 'P3']);

function descends(parents, from, ancestor) {
  const seen = new Set(), next = [from];
  while (next.length > 0) {
    const oid = next.pop();
    if (oid === ancestor) return true;
    if (seen.has(oid)) continue;
    seen.add(oid);
    next.push(...(parents.get(oid) ?? []));
  }
  return false;
}

/** The full names of the fix commits, or why they do not prove that the head moved past the review. */
function fixEvidence(names, reviewed, history) {
  const fail = (reason) => ({ reason, commits: [] });
  if (!history.complete) return fail('the commit list of the pull request is incomplete');
  if (!history.parents.has(reviewed)) return fail('the reviewed commit is not in the pull request');
  const commits = [];
  for (const name of names) {
    const found = [...history.parents.keys()].filter((oid) => oid.startsWith(name));
    if (found.length !== 1) return fail(`${name} names ${found.length} commits of the pull request`);
    if (found[0] === reviewed || !descends(history.parents, found[0], reviewed)) return fail(`${name} does not come after the reviewed commit`);
    commits.push(found[0]);
  }
  return { reason: null, commits };
}

const CONCEDES = /\bwithdraw(?:ing|n)?\b|\byou['’]re (?:right|correct)\b/i;
const OBJECTS = /\b(?:finding|issue|concern|part|gap|case)s?\b[^.\n]*\bremains?\b|\b(?:still|however|unaddressed)\b|(?:\bnot|n['’]t) (?:marking|mark|withdraw(?:ing)?)\b/i;

/** How the app that opened the thread answered the last agent reply. */
function appAnswer(thread, app, replyIndex, reactions) {
  const replied = thread.comments.nodes.slice(replyIndex + 1).findLast((item) => appLogin(item.author) === app);
  const text = visible(replied?.body ?? '');
  const resolved = thread.isResolved && appLogin(thread.resolvedBy) === app;
  const contents = reactions.filter((item) => appLogin(item.user) === app).map((item) => item.content);
  // CodeRabbit adds a rocket after it read a reply and has nothing to say. The other
  // apps react within seconds, before they read it, or not at all.
  const read = app === CODERABBIT && contents.includes('ROCKET');
  const response = resolved ? 'resolved' : replied ? 'replied' : read ? 'no-objection' : contents.length > 0 ? 'receipt' : 'none';
  return { response, agrees: !OBJECTS.test(text) && (resolved || CONCEDES.test(text)) };
}

const insufficient = (reason) => ({ bucket: 'insufficient-evidence', reason });
function classifyFix(said, opener, app, answer, history) {
  const evidence = fixEvidence(said.commits, opener.originalCommit?.oid, history);
  if (evidence.reason) return insufficient(evidence.reason);
  if (answer.response === 'replied') return insufficient('the app replied after the fix and did not resolve the thread');
  if (app === CODERABBIT && !['resolved', 'no-objection'].includes(answer.response)) return insufficient('CodeRabbit has not read the fix reply yet');
  return { bucket: 'verified-fix', reason: 'the fix commit is on the head and comes after the reviewed commit', fixCommits: evidence.commits };
}
function classifyDeferral(rating) {
  return LOW.has(rating)
    ? { bucket: 'deferred-small', reason: `left undone, and the app rated it ${rating}` }
    : insufficient(`left undone, and the app rated it ${rating ?? 'in no way this command knows'}`);
}
function classifyDecline(answer) {
  return answer.agrees
    ? { bucket: 'invalid', reason: 'declined, and the app agreed' }
    : insufficient('declined, and the app did not agree');
}

/** Why the comments cannot be judged at all, or null. */
function unjudged(thread) {
  const comments = thread.comments.nodes;
  if (thread.comments.pageInfo.hasNextPage !== false) return insufficient('the thread has more than 100 comments');
  if (comments.length === 0 || comments.some((item) => !item.author?.login)) return insufficient('a comment has no author');
  const app = appLogin(comments[0].author);
  if (!APPS.has(app)) return { bucket: 'human-or-unknown', reason: 'a person or an unknown app opened the thread' };
  const others = comments.slice(1).filter((item) => appLogin(item.author) !== app && !isAgentReply(item));
  return others.length > 0 ? { bucket: 'human-or-unknown', reason: 'a person, another app or a reply without the agent note is in the thread' } : null;
}

/** The index of the last agent reply that can hold a stance, or -1. */
const lastReply = (thread) => thread.comments.nodes.findLastIndex((item, index) => index > 0
  && item.author?.__typename === 'User' && isAgentReply(item) && !isBareQuestion(item));

function classifyThread(thread, { history, reactions }) {
  const blocked = unjudged(thread);
  if (blocked) return blocked;
  const [opener] = thread.comments.nodes;
  const index = lastReply(thread);
  if (index < 0) return insufficient('no agent replied');
  const reply = thread.comments.nodes[index];
  const app = appLogin(opener.author);
  const said = stance(reply.body);
  const answer = appAnswer(thread, app, index, reactions.get(reply.id) ?? []);
  const decide = {
    fix: () => classifyFix(said, opener, app, answer, history),
    defer: () => classifyDeferral(severity(opener.body)),
    decline: () => classifyDecline(answer),
  }[said.kind];
  return { ...(decide ? decide() : insufficient('the last agent reply does not say one clear thing')), appResponse: answer.response };
}

function describeResolver(actor) {
  if (!actor) return null;
  return { login: actor.login, kind: APPS.has(appLogin(actor)) ? 'review-app' : 'account' };
}
function describeThread(thread, context) {
  const comments = thread.comments.nodes;
  const { bucket, reason, fixCommits = [], appResponse = null } = classifyThread(thread, context);
  return {
    id: thread.id, url: comments[0]?.url ?? null, path: thread.path, bucket, reason,
    openedBy: comments[0]?.author?.login ?? null, severity: severity(comments[0]?.body ?? ''),
    appResponse, fixCommits, accountReplies: comments.slice(1).filter((item) => item.author?.__typename === 'User').length,
    isResolved: thread.isResolved, resolvedBy: describeResolver(thread.resolvedBy),
    openedAt: comments[0]?.createdAt ?? null, lastCommentAt: comments.at(-1)?.createdAt ?? null,
  };
}

async function readHead(github, variables) {
  const head = (await github.graphql(HEAD_QUERY, variables))?.repository?.pullRequest?.headRefOid;
  if (typeof head !== 'string') throw new Error('Malformed pull request response');
  return head;
}
/** The head and the parents of each commit. `complete` is false when a commit may be missing. */
async function readHistory(github, variables) {
  const parents = new Map();
  let cursor = null;
  for (;;) {
    const pull = (await github.graphql(COMMITS_QUERY, { ...variables, cursor }))?.repository?.pullRequest;
    const page = pull?.commits;
    if (typeof pull?.headRefOid !== 'string' || !Array.isArray(page?.nodes)) throw new Error('Malformed pull request commits');
    const before = parents.size;
    for (const { commit } of page.nodes) parents.set(commit.oid, commit.parents.nodes.map((parent) => parent.oid));
    if (!page.pageInfo.hasNextPage || parents.size === before) {
      return { head: pull.headRefOid, parents, complete: parents.size === page.totalCount && parents.has(pull.headRefOid) };
    }
    cursor = page.pageInfo.endCursor;
  }
}
async function readReactions(github, ids) {
  const reactions = new Map();
  for (let start = 0; start < ids.length; start += 100) {
    const data = await github.graphql(reactionsQuery(ids.slice(start, start + 100)), {});
    for (const node of data?.nodes ?? []) if (node?.id) reactions.set(node.id, node.reactions.nodes);
  }
  return reactions;
}

/** Classifies every review thread of one pull request. Reads GitHub only. */
async function classifyPullRequest({ github, owner, repo, pullNumber, now = Date.now() }) {
  const variables = { owner, repo, number: pullNumber };
  const history = await readHistory(github, variables);
  const threads = await listReviewThreads({ github, owner, repo, pullNumber, query: THREADS_QUERY });
  const replies = threads.map((thread) => thread.comments.nodes[lastReply(thread)]?.id).filter(Boolean);
  const reactions = await readReactions(github, replies);
  const after = await readHead(github, variables);
  if (after !== history.head) throw new Error(`the head moved from ${history.head} to ${after} during the read: run it again`);
  const classified = threads.map((thread) => describeThread(thread, { history, reactions }));
  const counts = Object.fromEntries(BUCKETS.map((name) => [name, classified.filter((item) => item.bucket === name).length]));
  return { repository: `${owner}/${repo}`, pullRequest: pullNumber, head: history.head, readAt: new Date(now).toISOString(), counts, threads: classified };
}

function summary(result) {
  const total = result.threads.length;
  return [
    `${result.repository}#${result.pullRequest} at ${result.head.slice(0, 12)}: ${total} review thread${total === 1 ? '' : 's'}`,
    ...BUCKETS.map((name) => `  ${name}: ${result.counts[name]}`),
    ...result.threads.map((item) => `- ${item.bucket}: ${item.reason} ${item.url}`),
  ].join('\n');
}

async function main() {
  try {
    const { values } = parseArgs({ options: { pr: { type: 'string' }, repo: { type: 'string' } } });
    const pullNumber = Number(values.pr);
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error('pass --pr <number>');
    const { owner, repo } = splitRepo(values);
    const result = await classifyPullRequest({ github: graphqlClient(), owner, repo, pullNumber });
    console.log(JSON.stringify(result, null, 2));
    console.error(summary(result));
  } catch (error) {
    console.error(`ERROR: ${String(error.stderr || error.message).trim().split('\n')[0]}`);
    process.exitCode = 2;
  }
}

if (require.main === module) main();

module.exports = { classifyPullRequest, stance };
