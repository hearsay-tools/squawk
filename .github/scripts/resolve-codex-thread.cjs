'use strict';
// Resolves a review thread that the Codex connector opened, after Codex answered 👍 to
// the fixed question on the current head (docs/sdlc/ci.md § Review apps). Codex cannot
// resolve its own thread, and the `Protect main` ruleset blocks the merge until it is
// resolved. Only a task with merge authority runs it:
//
//   node .github/scripts/resolve-codex-thread.cjs --question
//   node .github/scripts/resolve-codex-thread.cjs --pr <number> --thread <id> [--repo <owner/name>]
//
// `--question` prints the exact question on stdout and standalone-reply guidance on
// stderr. Post stdout verbatim as its own reply in the thread. The second form prints
//   RESOLVED <thread>  the thread is resolved: dispatch PR Readiness (exit 0)
//   REFUSED <thread>   a condition does not hold: the owner resolves it (exit 1)
// An error exits 2. It resolves only when every condition holds:
//   - Codex wrote the thread's first comment;
//   - the thread is unresolved;
//   - after the current head was pushed (its first check suite, or a later force-push to
//     it), another author asked QUESTION in the thread, and no force-push to another
//     commit came after that push;
//   - Codex's first reply after that question confirms the fix: a bare 👍, or a first
//     line (after an optional heading) "Yes … addressed|resolved|fixed" with no hedge;
//   - the head did not move during the check.
const { parseArgs } = require('node:util');
const { ghReader, splitRepo, graphqlClient } = require('./review-apps.cjs');

// A longer question that sets an answer format makes Codex re-review the PR instead of
// answering. Its review receipt says "Didn't find any major issues" even when the
// finding is not fixed, so a receipt never counts (live probe, hearsay-tools/squawk#4734).
// Codex answers the plain question with a bare 👍 or with a free-text confirmation whose
// first line, after an optional heading, starts with "Yes": "## Answer / **Yes, this is
// addressed in the current PR head, `<sha>`.**", "## Yes — addressed", "Yes—this is
// addressed in commit `<sha>`." (17 replies sampled on 2026-12-03).
const QUESTION = '@codex, is this addressed?';
const ASKED = /^@codex,?\s+is this addressed\??$/i;
const RECEIPT = '<!-- codex-review-receipt:v1 -->';
const CODEX_LOGIN = 'chatgpt-codex-connector';
const THUMBS_UP = '👍';
// A confirmation states a finished fix, in the forms Codex uses: "Yes, this is addressed",
// "Yes—this finding is resolved", "Yes, this has been fixed", or a bare "Yes — addressed".
// A future or conditional form ("will be", "going to be", "it'll be") never says "is
// addressed", so it does not count. A hedge (negation, limit, uncertainty) refuses too.
const AFFIRMED = /\b(?:is|are|was|were|been)\s+(?:(?:now|fully)\s+)*(?:addressed|resolved|fixed)\b|^yes\W+(?:addressed|resolved|fixed)\W*$/i;
const HEDGE = new RegExp(String.raw`\b(?:not|no|partial|partially|but|however|except|only|unless|although|still|`
  + String.raw`will|would|should|could|can|may|might|must|shall|going|once|if|after|when|next|soon|later|pending|planned|expected|likely|probably|appears|seems)\b|n['’]t\b|['’]ll\b`, 'i');

const THREAD_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      id isResolved
      pullRequest {
        number repository { nameWithOwner }
        timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], last: 100) {
          filteredCount
          nodes { ... on HeadRefForcePushedEvent { createdAt afterCommit { oid } } }
        }
      }
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { author { __typename login } createdAt body url }
      }
    }
  }
}`;
const RESOLVE_MUTATION = `mutation($id: ID!) {
  resolveReviewThread(input: { threadId: $id }) { thread { id isResolved } }
}`;

const isCodex = (comment) => comment?.author?.__typename === 'Bot' && comment.author.login === CODEX_LOGIN;
// Codex appends a link to its task under an answer: `[View task →](https://chatgpt.com/…)`.
const TASK_LINK = /^\[View task →\]\(https:\/\/chatgpt\.com\/[^\s)]*\)$/;
const answerLines = (body) => String(body ?? '').split('\n').map((line) => line.trim()).filter((line) => line && !TASK_LINK.test(line));
const plain = (line = '') => line.replace(/^[#>*_\s]+/, '').replace(/[*_\s]+$/, '');

/** Whether Codex's reply confirms the fix: a bare 👍, or a first "Yes … addressed" line. */
function confirms(body) {
  const lines = answerLines(body);
  if (lines.length === 1 && lines[0] === THUMBS_UP) return true;
  const [first, second] = lines;
  const answer = /^#/.test(first ?? '') && !/^yes\b/i.test(plain(first)) ? plain(second) : plain(first);
  return /^yes\b/i.test(answer) && AFFIRMED.test(answer) && !HEDGE.test(answer);
}
const refuse = (reason, reply = null) => ({ outcome: 'refused', reason, reply });

/**
 * When the head was pushed: its first check suite, as review-apps.cjs reads it, or the
 * latest force-push to the head when that is later. A head that was pushed again after
 * a force-push to another commit keeps its first suite, and a fast-forward back to it
 * leaves no event (A, force-push to B, fast-forward to A): its push time is unknown,
 * so `reused` is true and no answer counts. So is a force-push to another commit up to
 * ORDER_MARGIN_MS before that time.
 */
// GitHub dates events to the second, and a check suite can open seconds after its push,
// so a force-push to another commit this close to the head's push time has no known
// order: it counts as reuse.
const ORDER_MARGIN_MS = 60 * 1000;
function headPush(head, suites, forcePushes) {
  const times = suites.map((suite) => Date.parse(suite?.created_at)).filter(Number.isFinite);
  if (times.length === 0) return null;
  const toHead = forcePushes.filter((push) => push?.afterCommit?.oid === head).map((push) => Date.parse(push.createdAt));
  const at = Math.max(Math.min(...times), ...toHead.filter(Number.isFinite));
  const reused = forcePushes.some((push) => push?.afterCommit?.oid !== head && !(Date.parse(push?.createdAt) < at - ORDER_MARGIN_MS));
  return { at, reused };
}

/** The latest QUESTION that another author asked after `since`, or null. */
function lastQuestion(comments, since) {
  const asked = comments.filter((comment) => !isCodex(comment) && Date.parse(comment.createdAt) > since
    && ASKED.test(String(comment.body ?? '').trim()));
  return asked.at(-1) ?? null;
}

/** Whether the thread may be resolved. Pure: `thread` is the THREAD_QUERY node. */
function decideResolution({ thread, pullNumber, fullName, head, suites }) {
  if (thread.pullRequest?.number !== pullNumber || thread.pullRequest?.repository?.nameWithOwner !== fullName) {
    return refuse(`the thread is not on ${fullName}#${pullNumber}`);
  }
  if (thread.isResolved) return refuse('the thread is already resolved');
  const comments = thread.comments.nodes;
  if (!isCodex(comments[0])) return refuse('Codex did not open this thread: only its author or the owner resolves it');
  const pushed = headPush(head, suites, thread.pullRequest.timelineItems.nodes);
  if (pushed === null) return refuse('the head has no check suite yet, so its push time is unknown: run it again in a minute');
  if (pushed.reused) return refuse('the head was pushed before a later force-push to another commit, so its push time is unknown: push a new commit and ask again');
  const question = lastQuestion(comments, pushed.at);
  if (!question) return refuse('no one asked the question after the head was pushed: post the --question text in the thread');
  const reply = comments.find((comment) => isCodex(comment) && Date.parse(comment.createdAt) > Date.parse(question.createdAt));
  if (!reply) return refuse('Codex has not answered the question yet: check again in a minute');
  if (String(reply.body).includes(RECEIPT)) {
    return refuse('Codex re-reviewed the PR instead of answering; a review receipt is not a confirmation: check the finding against your fix', reply);
  }
  if (confirms(reply.body)) return { outcome: 'resolve', reason: 'Codex confirmed the fix on the current head', reply };
  return refuse('Codex did not confirm the fix (a bare 👍, or a first line "Yes … addressed" with no hedge): read its reply and act on it; the owner resolves the thread', reply);
}

async function readThread(github, threadId) {
  const data = await github.graphql(THREAD_QUERY, { id: threadId });
  const thread = data?.node;
  if (typeof thread?.isResolved !== 'boolean' || !Array.isArray(thread.comments?.nodes)) throw new Error('Not a review thread');
  if (thread.comments.pageInfo?.hasNextPage !== false) throw new Error('The thread has more than 100 comments');
  const pushes = thread.pullRequest?.timelineItems;
  if (!Array.isArray(pushes?.nodes) || pushes.filteredCount !== pushes.nodes.length) throw new Error('Incomplete force-push history');
  return thread;
}

/** Reads the PR and the thread, decides, and resolves the thread when every condition holds. */
async function resolveCodexThread({ github, read, fullName, pullNumber, threadId }) {
  const before = await read.pull();
  const [suites, thread] = await Promise.all([read.suites(before.head), readThread(github, threadId)]);
  const decision = decideResolution({ thread, pullNumber, fullName, head: before.head, suites });
  if (decision.outcome !== 'resolve') return { ...decision, head: before.head };
  const after = await read.pull();
  if (after.head !== before.head) return { ...refuse(`the head moved from ${before.head} to ${after.head} during the check: ask again on the new head`), head: after.head };
  const result = await github.graphql(RESOLVE_MUTATION, { id: threadId });
  if (result?.resolveReviewThread?.thread?.isResolved !== true) throw new Error('GitHub did not resolve the thread');
  return { outcome: 'resolved', reason: decision.reason, reply: decision.reply, head: before.head };
}

function report(result, { threadId, fullName, pullNumber }) {
  console.log(`${result.outcome.toUpperCase()} ${threadId}`);
  console.log(`- head ${result.head}: ${result.reason}`);
  if (result.reply) console.log(`- Codex's answer: ${result.reply.url}`);
  if (result.outcome === 'resolved') {
    console.log(`Record the answer's link. Then run: gh workflow run pr-readiness.yml --repo ${fullName} -f pr_number=${pullNumber}`);
  }
}

async function main() {
  try {
    const { values } = parseArgs({ options: { pr: { type: 'string' }, thread: { type: 'string' }, repo: { type: 'string' }, question: { type: 'boolean' } } });
    if (values.question) {
      console.log(QUESTION);
      console.error('Post the question verbatim as its own standalone reply in the review thread. Keep the fix explanation in a separate reply.');
      return;
    }
    const pullNumber = Number(values.pr);
    if (!Number.isSafeInteger(pullNumber) || pullNumber <= 0) throw new Error('pass --pr <number>');
    if (!values.thread) throw new Error('pass --thread <id>');
    const { fullName } = splitRepo(values);
    const context = { threadId: values.thread, fullName, pullNumber };
    const result = await resolveCodexThread({ ...context, github: graphqlClient(), read: ghReader(fullName, pullNumber) });
    report(result, context);
    process.exit(result.outcome === 'resolved' ? 0 : 1);
  } catch (error) {
    console.log('ERROR');
    console.log(`- ${String(error.stderr || error.message).trim().split('\n')[0]}`);
    process.exit(2);
  }
}

if (require.main === module) main();

module.exports = { QUESTION, THREAD_QUERY, RESOLVE_MUTATION, confirms, decideResolution, resolveCodexThread };
