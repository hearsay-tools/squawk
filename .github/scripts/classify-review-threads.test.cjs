'use strict';
// classify-review-threads.cjs: which group each review thread of a pull request gets.
// Every group that says a thread needs no person has a test for each condition it needs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { classifyPullRequest, stance } = require('./classify-review-threads.cjs');

const sha = (digit) => digit.repeat(40);
// The pull request's commits: BEFORE <- REVIEWED <- FIX <- HEAD.
const [BEFORE, REVIEWED, FIX, HEAD] = ['1', '2', 'a', 'b'].map(sha);
const COMMITS = [[BEFORE, sha('0')], [REVIEWED, BEFORE], [FIX, REVIEWED], [HEAD, FIX]];
const RABBIT = { __typename: 'Bot', login: 'coderabbitai' };
const GREPTILE = { __typename: 'Bot', login: 'greptile-apps' };
const OWNER = { __typename: 'User', login: 'wjarka' };
// GitHub names an app `coderabbitai` as a comment author and `coderabbitai[bot]` elsewhere.
const asUser = (app) => ({ __typename: 'User', login: `${app.login}[bot]` });
const MINOR = '<!-- v1 -->\n\n**<picture><img src="x/amber-16.svg"></picture> Minor** · **Quick win**\n\nA finding.';
const MAJOR = MINOR.replace('Minor', 'Major');
const note = (text, login = 'wjarka') => `> [!NOTE]\n> 🤖 **Claude Opus 5.6 responding on behalf of ${login}**\n\n${text}`;
const FIXED = note(`Fixed in \`${FIX.slice(0, 9)}\`. The check runs first now.`);

let serial = 0;
const comment = (author, body, more = {}) => ({
  id: `c${++serial}`, author, body, url: 'https://github.test/c', createdAt: '2026-12-01T10:00:00Z',
  originalCommit: { oid: REVIEWED }, reactions: [], ...more,
});
const reacted = (content, app) => ({ reactions: [{ content, user: asUser(app) }] });
const ROCKET = reacted('ROCKET', RABBIT);
function thread(comments, { resolvedBy = null, hasNextPage = false } = {}) {
  return { id: `t${++serial}`, isResolved: resolvedBy !== null, resolvedBy, path: 'a.ts',
    comments: { pageInfo: { hasNextPage }, nodes: comments } };
}

/** A GitHub fake for one pull request. It records each query. */
function fakeGithub({ threads, commits = COMMITS, totalCount = commits.length, heads = [HEAD, HEAD] }) {
  const queries = [], left = [...heads];
  const reactions = new Map(threads.flatMap((item) => item.comments.nodes.map((node) => [node.id, node.reactions])));
  const head = () => (left.length > 1 ? left.shift() : left[0]);
  const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false, endCursor: null } });
  async function graphql(query) {
    queries.push(query);
    if (query.includes('reviewThreads')) return { repository: { pullRequest: { reviewThreads: page(threads) } } };
    if (query.includes('nodes(ids')) {
      const ids = JSON.parse(/ids: (\[.*\])/.exec(query)[1]);
      return { nodes: ids.map((id) => ({ id, reactions: { nodes: reactions.get(id) } })) };
    }
    if (!query.includes('commits(')) return { repository: { pullRequest: { headRefOid: head() } } };
    return { repository: { pullRequest: { headRefOid: head(), commits: { totalCount,
      ...page(commits.map(([oid, ...parents]) => ({ commit: { oid, parents: { nodes: parents.map((parent) => ({ oid: parent })) } } }))) } } } };
  }
  return { queries, graphql };
}
const classify = (fixture) => classifyPullRequest({ github: fakeGithub(fixture), owner: 'o', repo: 'r', pullNumber: 7, now: 0 });
async function one(comments, options, fixture = {}) {
  const { threads } = await classify({ threads: [thread(comments, options)], ...fixture });
  return threads[0];
}
const bucket = async (...args) => (await one(...args)).bucket;

test('verified-fix: the named commit is on the head, after the reviewed commit, and the app has no objection', async () => {
  const fixed = await one([comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)]);
  assert.equal(fixed.bucket, 'verified-fix');
  assert.deepEqual(fixed.fixCommits, [FIX]);
  assert.equal(fixed.appResponse, 'no-objection');
  assert.equal(await bucket([comment(GREPTILE, MINOR), comment(OWNER, FIXED)]), 'verified-fix');
});

test('a fix claim without head-movement evidence is insufficient', async () => {
  const claim = (oid) => [comment(RABBIT, MINOR), comment(OWNER, note(`Fixed in ${oid}.`), ROCKET)];
  for (const [name, comments, fixture] of [
    ['a commit from before the review', claim(BEFORE)],
    ['the reviewed commit itself', claim(REVIEWED)],
    ['a commit that is not in the pull request', claim(sha('c'))],
    ['one good commit and one unknown commit', [comment(RABBIT, MINOR), comment(OWNER, note(`Fixed in ${FIX} and ${sha('c')}.`), ROCKET)]],
    ['no commit', [comment(RABBIT, MINOR), comment(OWNER, note('Fixed in the parser.'), ROCKET)]],
    ['a short name that two commits share', [comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)],
      { commits: [...COMMITS.slice(0, 3), [`${'a'.repeat(39)}b`, FIX], [HEAD, `${'a'.repeat(39)}b`]] }],
    ['a reviewed commit that a force-push removed', [comment(RABBIT, MINOR, { originalCommit: { oid: sha('d') } }), comment(OWNER, FIXED, ROCKET)]],
    ['no reviewed commit', [comment(RABBIT, MINOR, { originalCommit: null }), comment(OWNER, FIXED, ROCKET)]],
    ['a commit list that GitHub cut', [comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)], { totalCount: 300 }],
  ]) assert.equal(await bucket(comments, {}, fixture), 'insufficient-evidence', name);
});

test('a later app reply blocks verified-fix unless the app resolved the thread', async () => {
  const comments = () => [comment(RABBIT, MINOR), comment(OWNER, FIXED), comment(RABBIT, 'One part of the finding remains.')];
  assert.equal(await bucket(comments(), { resolvedBy: OWNER }), 'insufficient-evidence');
  assert.equal(await bucket(comments()), 'insufficient-evidence');
  assert.equal(await bucket(comments(), { resolvedBy: asUser(RABBIT) }), 'verified-fix');
  assert.equal(await bucket(comments(), { resolvedBy: asUser(GREPTILE) }), 'insufficient-evidence');
});

test('CodeRabbit has not read a fix reply until it reacts, and only its own reaction counts', async () => {
  const silent = await one([comment(RABBIT, MINOR), comment(OWNER, FIXED)]);
  assert.equal(silent.bucket, 'insufficient-evidence');
  assert.equal(silent.appResponse, 'none');
  const foreign = { reactions: [{ content: 'ROCKET', user: OWNER }] };
  assert.equal(await bucket([comment(RABBIT, MINOR), comment(OWNER, FIXED, foreign)]), 'insufficient-evidence');
  assert.equal(await bucket([comment(RABBIT, MINOR), comment(OWNER, FIXED)], { resolvedBy: asUser(RABBIT) }), 'verified-fix');
  assert.equal((await one([comment(GREPTILE, MINOR), comment(OWNER, FIXED, reacted('THUMBS_UP', GREPTILE))])).appResponse, 'receipt');
});

test('deferred-small: the finding is left undone and the app rated it low', async () => {
  const deferred = (app, body) => bucket([comment(app, body), comment(OWNER, note('Correct, and not changed. It is listed in the body.'))]);
  assert.equal(await deferred(RABBIT, MINOR), 'deferred-small');
  assert.equal(await deferred(RABBIT, MAJOR), 'insufficient-evidence');
  assert.equal(await deferred(RABBIT, 'A finding.\n\nA Minor word after the first line is no rating.'), 'insufficient-evidence');
  for (const [rating, expected] of [['P1', 'insufficient-evidence'], ['P2', 'deferred-small'], ['P3', 'deferred-small']]) {
    assert.equal(await deferred(GREPTILE, `<a href=""><img alt="${rating}" src="x"></a> **Title**`), expected, `Greptile ${rating}`);
    assert.equal(await deferred({ __typename: 'Bot', login: 'cubic-dev-ai' }, `<!-- cubic:v=1 -->\n${rating}: Ids`), expected, `Cubic ${rating}`);
    assert.equal(await deferred({ __typename: 'Bot', login: 'chatgpt-codex-connector' },
      `**<sub><sub>![${rating} Badge](https://img.test/${rating})</sub></sub>  Title**`), expected, `Codex ${rating}`);
  }
});

test('invalid: the agent says no change is needed and the app agrees', async () => {
  const declined = (answer, options) => bucket([comment(GREPTILE, MINOR),
    comment(OWNER, note('No change needed: tracking is already on.'), reacted('THUMBS_UP', GREPTILE)),
    ...(answer ? [comment(GREPTILE, answer)] : [])], options);
  assert.equal(await declined("You're right. I withdraw this finding."), 'invalid');
  assert.equal(await declined(null, { resolvedBy: asUser(GREPTILE) }), 'invalid');
  assert.equal(await declined(null), 'insufficient-evidence');
  assert.equal(await declined(null, { resolvedBy: OWNER }), 'insufficient-evidence');
  assert.equal(await declined("You're right about the first case, but the finding remains."), 'insufficient-evidence');
  assert.equal(await declined("You're right. The script remains as a shim. I’m withdrawing the finding."), 'invalid');
  for (const refusal of ['I will not withdraw this finding.', 'I cannot withdraw this finding because the bug is reproducible.',
    'I can’t withdraw this.', 'I will withdraw this once a test covers it.', 'If a test covers it, I withdraw the finding.',
    'You asked me to withdraw this. The bug is reproducible.', "You're right about the default, but the bug is reproducible."]) {
    assert.equal(await declined(refusal), 'insufficient-evidence', refusal);
  }
  for (const agreement of ['You are right. This path never runs.', 'You are correct. The caller holds the lock.', 'I agree.', '@wjarka Agreed!',
    'I agree that no change is needed.', 'Agreed, this is not a bug.', 'This was a false positive.', 'My finding was incorrect.', 'My earlier comment is wrong.',
    'I retract this finding.', 'I was wrong about the lock.', 'Your explanation is valid. I withdraw this finding.']) {
    assert.equal(await declined(agreement), 'invalid', agreement);
  }
  // An app that tolerates a real problem does not say that its finding is wrong.
  for (const tolerated of ['Agreed. The accessibility gap is valid and documented.', 'I agree this is a real bug.', 'I agree with the trade-off.',
    'Understood. The rule intentionally accepts this false positive to avoid more machinery.', 'This is intentional.', 'Acknowledged.', 'Understood.',
    'This is not a false positive.', 'My finding was not incorrect.', 'I agree that no change is needed here, but the caller has the same bug.',
    'You are right that it is documented. The finding is valid.']) {
    assert.equal(await declined(tolerated), 'insufficient-evidence', tolerated);
  }
  const folded = (text) => `<details>\nAnalysis <details>inner</details> of what remains\n</details>\n\n${text}\n\n<details>It still holds.</details>`;
  assert.equal(await declined(folded('I withdraw this finding.')), 'invalid');
  assert.equal(await declined(folded('Noted.')), 'insufficient-evidence');
  assert.equal(await declined('Understood. I’m not marking the finding as addressed.', { resolvedBy: asUser(GREPTILE) }), 'insufficient-evidence');
});

test('human-or-unknown: a person or an unknown app takes part', async () => {
  const copilot = { __typename: 'Bot', login: 'copilot-pull-request-reviewer' };
  for (const [name, comments] of [
    ['a person opened it', [comment(OWNER, 'Please rename this.')]],
    ['Copilot opened it', [comment(copilot, MINOR), comment(OWNER, FIXED, ROCKET)]],
    ['a person with an app name opened it', [comment({ __typename: 'User', login: 'coderabbitai' }, MINOR)]],
    ['a reply has no agent note', [comment(RABBIT, MINOR), comment(OWNER, `Fixed in ${FIX}.`, ROCKET)]],
    ['a person wrote before the agent', [comment(RABBIT, MINOR), comment(OWNER, 'Is this real?'), comment(OWNER, FIXED, ROCKET)]],
    ['the note names another account', [comment(RABBIT, MINOR), comment(OWNER, note(`Fixed in ${FIX}.`, 'someone'), ROCKET)]],
    ['another app replied', [comment(RABBIT, MINOR), comment(GREPTILE, 'Same here.'), comment(OWNER, FIXED, ROCKET)]],
  ]) assert.equal(await bucket(comments), 'human-or-unknown', name);
});

test('a missing author or a cut comment page is insufficient, also under a fix that would pass', async () => {
  const good = () => [comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)];
  assert.equal(await bucket(good(), { hasNextPage: true }), 'insufficient-evidence');
  assert.equal(await bucket([comment(null, MINOR), ...good().slice(1)]), 'insufficient-evidence');
  assert.equal(await bucket([...good(), comment(null, 'Thanks')]), 'insufficient-evidence');
  assert.equal(await bucket([]), 'insufficient-evidence');
  assert.equal(await bucket([comment(RABBIT, MINOR)]), 'insufficient-evidence');
});

test('an unknown app or nobody named as the resolver never leaves a trusted group', async () => {
  const copilot = { __typename: 'User', login: 'copilot-pull-request-reviewer[bot]' };
  for (const [kind, body, expected] of [
    ['fix', FIXED, 'verified-fix'],
    ['defer', note('Left undone here.'), 'deferred-small'],
    ['decline', note('No change needed.'), 'invalid'],
  ]) {
    const comments = () => [comment(RABBIT, MINOR), comment(OWNER, body, ROCKET), comment(RABBIT, 'I withdraw this finding.')].slice(0, kind === 'decline' ? 3 : 2);
    assert.equal(await bucket(comments(), { resolvedBy: copilot }), 'human-or-unknown', kind);
    const unnamed = thread(comments());
    unnamed.isResolved = true;
    assert.equal((await classify({ threads: [unnamed] })).threads[0].bucket, 'insufficient-evidence', kind);
    assert.equal(await bucket(comments(), { resolvedBy: OWNER }), expected, kind);
  }
});

test('the last agent reply decides, and the bare Codex question is not a reply', async () => {
  const undone = () => comment(OWNER, note('Left undone in this pull request.'));
  assert.equal(await bucket([comment(RABBIT, MINOR), undone(), comment(OWNER, FIXED, ROCKET)]), 'verified-fix');
  assert.equal(await bucket([comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET), undone()]), 'deferred-small');
  const codex = { __typename: 'Bot', login: 'chatgpt-codex-connector' };
  assert.equal(await bucket([comment(codex, MINOR), comment(OWNER, FIXED), comment(OWNER, '@codex, is this addressed?')]), 'verified-fix');
  for (const variant of ['@codex is this addressed', '@codex, is this addressed? I doubt it.']) {
    assert.equal(await bucket([comment(codex, MINOR), comment(OWNER, FIXED), comment(OWNER, variant)]), 'human-or-unknown', variant);
  }
});

test('the words of a reply give one stance, or none when they are mixed', () => {
  for (const [text, kind] of [
    [`Fixed in \`${FIX}\`.`, 'fix'], [`Confirmed and fixed in ${FIX}.`, 'fix'], [`Now fixed in ${FIX}, although I left it at first.`, 'fix'],
    ['Not fixed. The finding is correct but small.', 'defer'], ['Deferring this edge case for now.', 'defer'],
    ['Valid, and left undone in this pull request.', 'defer'], ['Moved to o/r#5.', 'defer'],
    ['No change needed here.', 'decline'], ['Intentional: the assertion stays.', 'decline'], ['No longer applies.', 'decline'],
    [`Fixed in ${FIX}. The Windows case is left undone.`, null], ['Intentionally kept, and documented as out of scope.', null],
    ['No change here. The mismatch is real.', null], ['Thanks!', null], ['', null],
    ['This was fixed in an older release.', null],
    [`Fixed in ${FIX}. The error path is still broken.`, null], [`Fixed in ${FIX}.\n\nLeft undone: the Windows case.`, null],
    [`Fixed in ${FIX}. This is only a partial fix.`, null], [`Fixed in ${FIX}.\n\nThe second case is deferred to a follow-up.`, null],
    [`Fixed in ${FIX}. The retry case is not covered yet.`, null], ['No change needed.\n\nThe Windows case is left undone.', null],
    [`Fixed in ${FIX}. \`partial\` is now a valid value.`, 'fix'],
  ]) assert.equal(stance(note(text)).kind, kind, text);
  assert.deepEqual(stance(note(`Fixed in \`${FIX.slice(0, 7)}\` and ${HEAD}: the test fails on ${BEFORE}.`)).commits, [FIX.slice(0, 7), HEAD]);
});

test('a head that moves during the read is an error, and no groups come out', async () => {
  await assert.rejects(classify({ threads: [], heads: [HEAD, FIX] }), /the head moved/);
});

test('a head that moves between two commit pages is an error, also when the last head read agrees', async () => {
  const github = fakeGithub({ threads: [], heads: [FIX, HEAD] });
  const paged = { graphql: async (query, variables) => {
    const data = await github.graphql(query, variables);
    const commits = data.repository?.pullRequest?.commits;
    if (commits) {
      const first = variables.cursor === null;
      commits.nodes = first ? commits.nodes.slice(0, 2) : commits.nodes.slice(2);
      commits.pageInfo = { hasNextPage: first, endCursor: first ? 'p2' : null };
    }
    return data;
  } };
  await assert.rejects(classifyPullRequest({ github: paged, owner: 'o', repo: 'r', pullNumber: 7 }), /the head moved/);
});

test('a thread page that GitHub cut is an error', async () => {
  const github = fakeGithub({ threads: [] });
  const cut = { graphql: async (query, variables) => (query.includes('reviewThreads')
    ? { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'x' } } } } }
    : github.graphql(query, variables)) };
  await assert.rejects(classifyPullRequest({ github: cut, owner: 'o', repo: 'r', pullNumber: 7 }), /Incomplete review threads/);
});

test('the result counts every group and says who resolved a thread', async () => {
  const result = await classify({ threads: [
    thread([comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)], { resolvedBy: asUser(RABBIT) }),
    thread([comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)], { resolvedBy: OWNER }),
    thread([comment(OWNER, 'Rename this.')]),
  ] });
  assert.deepEqual(result.counts, { 'verified-fix': 2, 'deferred-small': 0, invalid: 0, 'human-or-unknown': 1, 'insufficient-evidence': 0 });
  assert.deepEqual(result.threads.map((item) => item.resolvedBy), [
    { login: 'coderabbitai[bot]', kind: 'review-app' }, { login: 'wjarka', kind: 'account' }, null]);
  assert.deepEqual([result.head, result.readAt], [HEAD, '1970-01-01T00:00:00.000Z']);
  assert.equal(result.threads[0].accountReplies, 1);
});

test('every request is a query, never a mutation', async () => {
  const github = fakeGithub({ threads: [thread([comment(RABBIT, MINOR), comment(OWNER, FIXED, ROCKET)])] });
  await classifyPullRequest({ github, owner: 'o', repo: 'r', pullNumber: 7 });
  assert.equal(github.queries.length, 4);
  for (const query of github.queries) assert.match(query, /^query\b(?![\s\S]*\bmutation\b)/);
});

// Runs the command with a fake `gh` first on PATH. The fake refuses all but `gh api graphql` queries.
function runCli(t, { args = ['--pr', '7', '--repo', 'o/r'], fail = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'classify-threads-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const argv = process.argv.slice(2);
const query = (argv.find((arg) => arg.startsWith('query=')) ?? '').slice(6);
if (${JSON.stringify(fail)}) { process.stderr.write(${JSON.stringify(fail)}); process.exit(1); }
if (argv[0] !== 'api' || argv[1] !== 'graphql' || !query.startsWith('query')) process.exit(3);
const page = (nodes) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null } });
const opener = { id: 'c1', author: ${JSON.stringify(OWNER)}, body: 'Rename this.', url: 'https://github.test/c1', createdAt: '2026-12-01T10:00:00Z', originalCommit: null };
const thread = { id: 't1', isResolved: false, resolvedBy: null, path: 'a.ts', comments: page([opener]) };
const commit = { commit: { oid: '${HEAD}', parents: { nodes: [] } } };
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: {
  headRefOid: '${HEAD}', commits: page([commit]), reviewThreads: page([thread]) } } } }));
`, { mode: 0o755 });
  return spawnSync(process.execPath, [path.join(__dirname, 'classify-review-threads.cjs'), ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
  });
}

test('the command writes JSON to stdout and the summary to stderr', (t) => {
  const run = runCli(t);
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual([result.repository, result.pullRequest, result.threads[0].bucket], ['o/r', 7, 'human-or-unknown']);
  assert.match(run.stderr, /1 review thread/);
  assert.match(run.stderr, /human-or-unknown: 1\n/);
  assert.match(run.stderr, /https:\/\/github\.test\/c1/);
});

test('a failed read or a bad argument exits 2 with no JSON', (t) => {
  for (const options of [{ fail: 'HTTP 502' }, { args: ['--repo', 'o/r'] }]) {
    const run = runCli(t, options);
    assert.deepEqual([run.status, run.stdout], [2, '']);
    assert.match(run.stderr, /^ERROR: /);
  }
});
