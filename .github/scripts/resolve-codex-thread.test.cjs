'use strict';
// resolve-codex-thread.cjs: a Codex thread is resolved only after Codex answers a bare 👍
// to the fixed question on the current head; every other thread stays for the owner.
const test = require('node:test');
const assert = require('node:assert/strict');
const { QUESTION, THREAD_QUERY, RESOLVE_MUTATION, decideResolution, resolveCodexThread } = require('./resolve-codex-thread.cjs');

const REPO = 'hearsay-tools/squawk';
const PR = 4651;
const THREAD = 'PRRT_test';
const HEAD = 'a'.repeat(40);
const PUSHED = '2026-12-03T10:00:00Z';
const at = (minutes) => new Date(Date.parse(PUSHED) + minutes * 60_000).toISOString();

const codex = (body, minutes) => ({ author: { __typename: 'Bot', login: 'chatgpt-codex-connector' }, createdAt: at(minutes), body, url: `https://example.test/codex-${minutes}` });
const human = (body, minutes, login = 'wjarka') => ({ author: { __typename: 'User', login }, createdAt: at(minutes), body, url: `https://example.test/${login}-${minutes}` });
const coderabbit = (body, minutes) => ({ author: { __typename: 'Bot', login: 'coderabbitai' }, createdAt: at(minutes), body, url: 'https://example.test/cr' });
const FINDING = codex('**P2** Distinguish missing worktrees', -30);

function thread(comments, { isResolved = false, number = PR, repo = REPO, forcePushes = [] } = {}) {
  return { id: THREAD, isResolved,
    pullRequest: { number, repository: { nameWithOwner: repo }, timelineItems: { filteredCount: forcePushes.length, nodes: forcePushes } },
    comments: { pageInfo: { hasNextPage: false }, nodes: comments } };
}
const forcePush = (oid, minutes) => ({ createdAt: at(minutes), afterCommit: oid ? { oid } : null });
const suites = [{ created_at: at(5) }, { created_at: PUSHED }];
const decide = (comments, options) => decideResolution({ thread: thread(comments, options), pullNumber: PR, fullName: REPO, head: HEAD, suites });

test('a Codex thread with a single 👍 after the question on the current head may be resolved', () => {
  const decision = decide([FINDING, human('Fixed in the head.', 1), human(QUESTION, 2), codex('👍\n\n [View task →](https://chatgpt.com/s/x)', 3)]);
  assert.equal(decision.outcome, 'resolve');
  assert.equal(decision.reply.url, 'https://example.test/codex-3');
});

const RECEIPT = "<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues. :tada:\n\n**Reviewed commit:** `bbac6df3a0`";

test('a review receipt is not a confirmation, though it says no major issues or starts with 👍', () => {
  for (const body of [RECEIPT, `👍\n${RECEIPT}`]) {
    const decision = decide([FINDING, human(QUESTION, 2), codex(body, 3)]);
    assert.equal(decision.outcome, 'refused');
    assert.match(decision.reason, /review receipt is not a confirmation/);
    assert.equal(decision.reply.url, 'https://example.test/codex-3');
  }
});

test('a force-push back to the head dates its push: A, B, force-push to A does not reuse the answer on B', () => {
  const confirmed = [FINDING, human(QUESTION, 2), codex('👍', 3)];
  assert.match(decide(confirmed, { forcePushes: [forcePush(HEAD, 4)] }).reason, /no one asked the question after the head was pushed/);
  assert.equal(decide(confirmed, { forcePushes: [forcePush(HEAD, 1)] }).outcome, 'resolve');
});

test('a head pushed before a later force-push to another commit is refused: A, force-push to B, fast-forward to A', () => {
  const confirmed = [FINDING, human(QUESTION, 2), codex('👍', 3)];
  for (const away of [forcePush('b'.repeat(40), 1), forcePush(null, 1)]) {
    assert.match(decide(confirmed, { forcePushes: [away] }).reason, /later force-push to another commit/);
  }
  assert.match(decide(confirmed, { forcePushes: [forcePush('b'.repeat(40), 1), forcePush(HEAD, -1)] }).reason, /later force-push to another commit/);
});

test('a force-push to another commit within a minute of the head push has no known order and counts as reuse', () => {
  const confirmed = [FINDING, human(QUESTION, 2), codex('👍', 3)];
  // Same second: force-push to the head, then to its ancestor B; both read 10:00:00Z.
  assert.match(decide(confirmed, { forcePushes: [forcePush(HEAD, 0), forcePush('b'.repeat(40), 0)] }).reason, /later force-push to another commit/);
  // A check suite that opened late, after a force-push away from the head.
  assert.match(decide(confirmed, { forcePushes: [forcePush('b'.repeat(40), -0.5)] }).reason, /later force-push to another commit/);
  assert.equal(decide(confirmed, { forcePushes: [forcePush('b'.repeat(40), -1.5)] }).outcome, 'resolve');
});

test('force-pushes to other commits before the head was pushed do not matter: a normal rebase', () => {
  const confirmed = [FINDING, human(QUESTION, 2), codex('👍', 3)];
  assert.equal(decide(confirmed, { forcePushes: [forcePush('b'.repeat(40), -20), forcePush(HEAD, 0)] }).outcome, 'resolve');
});

test('any answer but a bare 👍 is refused and hands back the reply', () => {
  for (const body of ['👎\nThe 409 path still marks the worktree unavailable.', '## Yes — addressed\nThe current head contains the fix.',
    '👍 mostly, but -1 is still wrong', '👍\nThe issue still exists for -1.', '👍\n\n [View task →](https://example.test/x)']) {
    const decision = decide([FINDING, human(QUESTION, 2), codex(body, 3)]);
    assert.equal(decision.outcome, 'refused', body);
    assert.match(decision.reason, /did not answer with a bare 👍/);
  }
});

test('the question matches only the fixed text, with or without the comma', () => {
  assert.equal(QUESTION, '@codex, is this addressed?');
  assert.equal(decide([FINDING, human('  @Codex is this addressed?\n', 2), codex('👍', 3)]).outcome, 'resolve');
  assert.match(decide([FINDING]).reason, /no one asked the question/);
  for (const body of ['@codex review', '@codex is this addressed? If not, fix it.', 'Is this addressed?']) {
    assert.match(decide([FINDING, human(body, 2), codex('👍', 3)]).reason, /no one asked the question/, body);
  }
});

test('a question asked before the latest push does not count, nor does its 👍', () => {
  const decision = decide([FINDING, human(QUESTION, -10), codex('👍', -9)]);
  assert.match(decision.reason, /no one asked the question after the head was pushed/);
});

test('only Codex replies after the latest question count', () => {
  assert.match(decide([FINDING, human(QUESTION, 2)]).reason, /has not answered the question yet/);
  assert.match(decide([FINDING, human(QUESTION, 1), codex('👎\nmissing', 2), human(QUESTION, 4)]).reason, /has not answered the question yet/);
  assert.equal(decide([FINDING, human(QUESTION, 1), codex('👎\nmissing', 2), human(QUESTION, 4), codex('👍', 5)]).outcome, 'resolve');
});

test('a Codex-like reply from another author is not an answer', () => {
  const impostor = { ...human('👍', 3, 'chatgpt-codex-connector'), author: { __typename: 'User', login: 'chatgpt-codex-connector' } };
  assert.match(decide([FINDING, human(QUESTION, 2), impostor]).reason, /has not answered the question yet/);
});

test('human and CodeRabbit threads stay owner-resolved, whatever Codex answers', () => {
  assert.match(decide([human('Please rename this.', -30), human(QUESTION, 2), codex('👍', 3)]).reason, /Codex did not open this thread/);
  assert.match(decide([coderabbit('Potential issue', -30), human(QUESTION, 2), codex('👍', 3)]).reason, /Codex did not open this thread/);
  const impostor = { ...FINDING, author: { __typename: 'User', login: 'chatgpt-codex-connector' } };
  assert.match(decide([impostor, human(QUESTION, 2), codex('👍', 3)]).reason, /Codex did not open this thread/);
});

test('a resolved thread, a thread on another PR and a head with no check suite are refused', () => {
  const confirmed = [FINDING, human(QUESTION, 2), codex('👍', 3)];
  assert.match(decide(confirmed, { isResolved: true }).reason, /already resolved/);
  assert.match(decide(confirmed, { number: PR + 1 }).reason, /not on hearsay-tools\/squawk#4651/);
  assert.match(decide(confirmed, { repo: 'other/repo' }).reason, /not on hearsay-tools\/squawk#4651/);
  const noSuite = decideResolution({ thread: thread(confirmed), pullNumber: PR, fullName: REPO, head: HEAD, suites: [] });
  assert.match(noSuite.reason, /no check suite yet/);
});

function fakes({ comments = [FINDING, human(QUESTION, 2), codex('👍\n\n [View task →](https://chatgpt.com/s/cd_1)', 3)], heads = [HEAD, HEAD], node } = {}) {
  const calls = [];
  const github = {
    async graphql(query, variables) {
      calls.push(query);
      if (query === THREAD_QUERY) { assert.deepEqual(variables, { id: THREAD }); return { node: node ?? thread(comments) }; }
      if (query === RESOLVE_MUTATION) { assert.deepEqual(variables, { id: THREAD }); return { resolveReviewThread: { thread: { id: THREAD, isResolved: true } } }; }
      throw new Error('unexpected query');
    },
  };
  const queue = [...heads];
  const read = { pull: async () => ({ head: queue.length > 1 ? queue.shift() : queue[0] }), suites: async (sha) => { assert.equal(sha, HEAD); return suites; },
  };
  return { github, read, calls };
}
const run = (state) => resolveCodexThread({ github: state.github, read: state.read, fullName: REPO, pullNumber: PR, threadId: THREAD });

test('the confirmed thread is resolved through GitHub once', async () => {
  const state = fakes();
  const result = await run(state);
  assert.equal(result.outcome, 'resolved');
  assert.equal(result.head, HEAD);
  assert.equal(state.calls.filter((query) => query === RESOLVE_MUTATION).length, 1);
});

test('a force-push read with the thread refuses an old answer', async () => {
  const state = fakes({ node: thread([FINDING, human(QUESTION, 2), codex('👍', 3)], { forcePushes: [forcePush('b'.repeat(40), 1)] }) });
  assert.equal((await run(state)).outcome, 'refused');
  assert.equal(state.calls.includes(RESOLVE_MUTATION), false);
});

test('a refused thread is never resolved', async () => {
  const state = fakes({ comments: [FINDING, human(QUESTION, 2), codex('👎\nmissing', 3)] });
  assert.equal((await run(state)).outcome, 'refused');
  assert.equal(state.calls.includes(RESOLVE_MUTATION), false);
});

test('a head that moves during the check is refused without resolving', async () => {
  const state = fakes({ heads: [HEAD, 'c'.repeat(40)] });
  const result = await run(state);
  assert.equal(result.outcome, 'refused');
  assert.match(result.reason, /head moved/);
  assert.equal(state.calls.includes(RESOLVE_MUTATION), false);
});

test('a node that is not a review thread, or a thread with more comments than one page, is an error', async () => {
  await assert.rejects(run(fakes({ node: { id: THREAD } })), /Not a review thread/);
  const long = thread([FINDING]);
  long.comments.pageInfo.hasNextPage = true;
  await assert.rejects(run(fakes({ node: long })), /more than 100 comments/);
  const truncated = thread([FINDING]);
  truncated.pullRequest.timelineItems.filteredCount = 101;
  await assert.rejects(run(fakes({ node: truncated })), /Incomplete force-push history/);
});
