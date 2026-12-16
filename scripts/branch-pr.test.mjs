import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { PR_READ_MS, PR_REPO, pushedBranch, readOpenPullRequest } from './branch-pr.mjs';

function fixtureRepo(t, branch = 'topic') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-pr-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout ?? '';
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.name', 'Test'],
    ['config', 'user.email', 'test@example.invalid'],
    ['commit', '--allow-empty', '-m', 'base'],
    ['switch', '-c', branch],
  ]) git(...args);
  return { cwd, git };
}

const prItem = ({ number = 7, headRefName = 'topic', isCrossRepository = false, body = '', labels = [] } = {}) => ({
  number,
  headRefName,
  isCrossRepository,
  body,
  labels: labels.map(name => ({ name })),
});

const mockGh = (prs = [], { expectedBranch, code = 0, err = '' } = {}) => {
  const calls = [];
  const run = async (cmd, args, options) => {
    calls.push({ cmd, args, options });
    assert.deepEqual([cmd, ...args.slice(0, 3), ...args.slice(4, 8)], ['gh', 'pr', 'list', '--head', '--state', 'open', '--repo', PR_REPO]);
    if (expectedBranch !== undefined) assert.equal(args[3], expectedBranch);
    assert.equal(options?.timeout, PR_READ_MS, 'the PR read is bounded to 30 s');
    const out = typeof prs === 'string' ? prs : JSON.stringify(Array.isArray(prs) ? prs : [prs]);
    return { code, out, err };
  };
  return { calls, run };
};

test('PR_REPO and PR_READ_MS pin the repository and 30 s bound', () => {
  assert.equal(PR_REPO, 'hearsay-tools/squawk');
  assert.equal(PR_READ_MS, 30_000);
});

test('readOpenPullRequest returns none when the branch has no open same-repository PR', async t => {
  const repo = fixtureRepo(t);
  for (const prs of [
    [],
    [prItem({ headRefName: 'other' })],
    [prItem({ headRefName: 'topic', isCrossRepository: true })],
  ]) {
    const gh = mockGh(prs, { expectedBranch: 'topic' });
    assert.deepEqual(await readOpenPullRequest({ git: repo.git, run: gh.run }), { none: true });
  }
});

test('readOpenPullRequest ignores a fork PR listed first and returns the same-repository PR', async t => {
  const repo = fixtureRepo(t);
  const fork = prItem({ number: 9, headRefName: 'topic', isCrossRepository: true, body: 'fork body' });
  const own = prItem({ number: 7, headRefName: 'topic', isCrossRepository: false, body: 'own body', labels: ['baseline-growth'] });
  const gh = mockGh([fork, own], { expectedBranch: 'topic' });
  assert.deepEqual(await readOpenPullRequest({ git: repo.git, run: gh.run }), { pr: own });
});

test('readOpenPullRequest looks up a numeric branch name via --head, never as a PR number', async t => {
  const repo = fixtureRepo(t, '1234');
  const own = prItem({ number: 5235, headRefName: '1234', isCrossRepository: false, body: 'numeric branch' });
  const gh = mockGh([own], { expectedBranch: '1234' });
  const result = await readOpenPullRequest({ git: repo.git, run: gh.run });
  assert.deepEqual(result, { pr: own });
  assert.deepEqual(gh.calls[0].args.slice(0, 8), ['pr', 'list', '--head', '1234', '--state', 'open', '--repo', 'hearsay-tools/squawk']);
});

test('pushedBranch and readOpenPullRequest use the @{push} target under push.default=upstream', async t => {
  const repo = fixtureRepo(t, 'topic');
  assert.equal(pushedBranch({ git: repo.git }, 'topic'), 'topic');
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-pr-remote-'));
  t.after(() => fs.rmSync(remote, { recursive: true, force: true }));
  repo.git('init', '--bare', '-q', remote);
  for (const args of [
    ['remote', 'add', 'origin', remote],
    ['push', '-q', 'origin', 'topic:renamed'],
    ['branch', '-u', 'origin/renamed'],
    ['config', 'push.default', 'upstream'],
  ]) repo.git(...args);
  assert.equal(pushedBranch({ git: repo.git }, 'topic'), 'renamed');
  const own = prItem({ number: 42, headRefName: 'renamed', isCrossRepository: false });
  const gh = mockGh([own], { expectedBranch: 'renamed' });
  assert.deepEqual(await readOpenPullRequest({ git: repo.git, run: gh.run }), { pr: own });
});

test('readOpenPullRequest reports gh failures, invalid responses, the 30 s bound and detached HEAD', async t => {
  const repo = fixtureRepo(t);
  const check = async (run, expected) => {
    const result = await readOpenPullRequest({ git: repo.git, run });
    assert.match(result.failed ?? '', expected);
  };
  await check(mockGh('not json').run, /^`gh pr list --head topic --state open` printed no JSON$/);
  await check(mockGh('{}').run, /^`gh pr list --head topic --state open` printed no list$/);
  await check(mockGh('[{"headRefName":"topic","isCrossRepository":false}]').run, /^`gh pr list --head topic --state open` printed no labels$/);
  await check(mockGh([], { code: 1, err: 'HTTP 502: Bad Gateway' }).run, /^`gh pr list --head topic --state open` exited 1: HTTP 502: Bad Gateway$/);
  await check(async () => ({ code: 1, signal: 'SIGTERM', killed: true, out: '', err: '' }), /^`gh pr list --head topic --state open` was stopped at the 30 s bound$/);
  await check(async () => ({ code: 1, signal: 'SIGKILL', killed: false, out: '', err: '' }), /^`gh pr list --head topic --state open` exited SIGKILL: no output$/);
  repo.git('switch', '--detach');
  await check(async () => assert.fail('detached HEAD reads no PR'), /^HEAD is detached, so no branch names the PR$/);
});

test('readOpenPullRequest always includes headRefName and isCrossRepository for custom fields', async t => {
  const repo = fixtureRepo(t);
  const pr = { number: 12, url: 'https://github.com/hearsay-tools/squawk/pull/12', headRefName: 'topic', isCrossRepository: false };
  const gh = mockGh([pr], { expectedBranch: 'topic' });
  const result = await readOpenPullRequest({ git: repo.git, run: gh.run }, { fields: ['number', 'url'] });
  assert.deepEqual(result, { pr });
  const jsonIndex = gh.calls[0].args.indexOf('--json');
  assert.equal(gh.calls[0].args[jsonIndex + 1], 'number,url,headRefName,isCrossRepository');
});
