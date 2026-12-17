'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  AUTO_MERGE_LABEL,
  hasAutoMergeLabel,
  runAutoMergeCheck,
  checkPullRequest,
  checkQueuePullRequest,
} = require('./auto-merge-check.cjs');

const CHECK_SCRIPT = path.resolve(__dirname, '../../.ai/skills/auto-merge/check.mjs');
const COMPOSES_BODY = '## Merge danger & rollback\n\n- **Tier:** Composes — isolated fix.\n';
const EXTENDS_BODY = '## Merge danger & rollback\n\n- **Tier:** Extends — adds non-breaking option.\n';

function makeRepo(t, filesToAdd = [{ path: 'packages/cezar/src/sample.ts', content: 'export const x = 2;\n' }]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-merge-check-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const checkout = path.join(root, 'checkout');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (cwd, message) => {
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message, '--allow-empty');
    return git(cwd, 'rev-parse', 'HEAD');
  };

  fs.mkdirSync(origin);
  git(origin, 'init', '--bare', '-q');
  fs.mkdirSync(work);
  git(work, 'init', '-b', 'main', '-q');
  git(work, 'remote', 'add', 'origin', origin);
  const seed = path.join(work, 'packages/cezar/src/sample.ts');
  fs.mkdirSync(path.dirname(seed), { recursive: true });
  fs.writeFileSync(seed, 'export const x = 1;\n');
  const base = commit(work, 'base');
  git(work, 'push', '-q', 'origin', 'main');

  git(work, 'checkout', '-qb', 'feature');
  for (const item of filesToAdd) {
    const file = path.join(work, item.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, item.content);
  }
  const head = commit(work, 'change');
  git(work, 'push', '-q', 'origin', `HEAD:refs/heads/feature`);

  // Checkout at base (depth 1) like CI pr-label-gates / queue-admission.
  fs.mkdirSync(checkout);
  git(checkout, 'init', '-q');
  git(checkout, 'remote', 'add', 'origin', origin);
  git(checkout, 'fetch', '--no-tags', '--depth=1', 'origin', base);
  git(checkout, 'checkout', '-q', 'FETCH_HEAD');
  git(checkout, 'fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main');

  return { origin, work, checkout, base, head };
}

function fakeContext(pr) {
  const logs = [];
  const failures = [];
  const summaries = [];
  return {
    github: {
      rest: {
        pulls: {
          get: async () => ({ data: structuredClone(pr) }),
        },
      },
    },
    context: {
      eventName: 'pull_request',
      repo: { owner: 'hearsay-tools', repo: 'squawk' },
      sha: pr.head.sha,
      payload: {
        pull_request: {
          number: pr.number,
          head: { sha: pr.head.sha },
          base: { sha: pr.base.sha, ref: pr.base.ref },
        },
      },
    },
    core: {
      info: msg => logs.push(msg),
      setFailed: msg => failures.push(msg),
      summary: {
        addRaw(text) { summaries.push(text); return this; },
        write: async () => {},
      },
    },
    logs,
    failures,
    summaries,
  };
}

test('hasAutoMergeLabel matches string and object labels safely', () => {
  assert.equal(AUTO_MERGE_LABEL, 'auto-merge');
  assert.equal(hasAutoMergeLabel([{ name: 'auto-merge' }]), true);
  assert.equal(hasAutoMergeLabel(['auto-merge']), true);
  assert.equal(hasAutoMergeLabel([{ name: 'area-ci' }]), false);
  assert.equal(hasAutoMergeLabel([]), false);
  assert.equal(hasAutoMergeLabel(null), false);
  assert.equal(hasAutoMergeLabel(undefined), false);
});

test('a qualifying Composes or Extends PR with the auto-merge label passes checkPullRequest', async t => {
  const repo = makeRepo(t);
  for (const body of [COMPOSES_BODY, EXTENDS_BODY]) {
    const pr = {
      number: 10,
      title: 'fix: tighten check',
      body,
      labels: [{ name: 'auto-merge' }],
      base: { sha: repo.base, ref: 'main' },
      head: { sha: repo.head },
    };
    const h = fakeContext(pr);
    const res = await checkPullRequest({ github: h.github, context: h.context, core: h.core, cwd: repo.checkout, script: CHECK_SCRIPT });
    assert.equal(res.checked, true);
    assert.equal(res.qualifies, true, res.output);
    assert.deepEqual(h.failures, []);
    assert.match(h.logs.join('\n'), /QUALIFIES/);
    assert.match(h.summaries.join('\n'), /QUALIFIES/);
  }
});

test('a non-qualifying PR with the auto-merge label fails and prints check.mjs reasons', async t => {
  // 11 files exceeds max_files (10), feat title is blocked, and missing Merge danger & rollback fails tier check.
  const elevenFiles = Array.from({ length: 11 }, (_, i) => ({
    path: `packages/cezar/src/file-${i}.ts`,
    content: `export const n = ${i};\n`,
  }));
  const repo = makeRepo(t, elevenFiles);
  const pr = {
    number: 5020,
    title: 'feat: grow past limit',
    body: '## Summary\n\nMissing risk section.\n',
    labels: [{ name: 'auto-merge' }],
    base: { sha: repo.base, ref: 'main' },
    head: { sha: repo.head },
  };
  const h = fakeContext(pr);
  const res = await checkPullRequest({ github: h.github, context: h.context, core: h.core, cwd: repo.checkout, script: CHECK_SCRIPT });
  assert.equal(res.checked, true);
  assert.equal(res.qualifies, false);
  assert.equal(h.failures.length, 1);
  assert.match(h.failures[0], /DOES NOT QUALIFY/);
  assert.match(h.failures[0], /Merge danger & rollback/);
  assert.match(h.failures[0], /Conventional Commit type `feat` is in blocked_types/);
  assert.match(h.failures[0], /11 changed files exceeds max_files \(10\)/);
  assert.match(h.summaries.join('\n'), /11 changed files exceeds max_files \(10\)/);
});

test('a non-qualifying PR without the auto-merge label is not affected', async t => {
  const elevenFiles = Array.from({ length: 11 }, (_, i) => ({
    path: `packages/cezar/src/file-${i}.ts`,
    content: `export const n = ${i};\n`,
  }));
  const repo = makeRepo(t, elevenFiles);
  const pr = {
    number: 5021,
    title: 'feat: large feature without auto-merge',
    labels: [{ name: 'area-ci' }],
    base: { sha: repo.base, ref: 'main' },
    head: { sha: repo.head },
  };
  const h = fakeContext(pr);
  const res = await checkPullRequest({ github: h.github, context: h.context, core: h.core, cwd: repo.checkout, script: CHECK_SCRIPT });
  assert.equal(res.checked, false);
  assert.equal(res.qualifies, true);
  assert.deepEqual(h.failures, []);
  assert.match(h.logs.join('\n'), /skipping/i);
});

test('a dash-prefixed or empty title is passed safely to check.mjs and fails with title reason', t => {
  const repo = makeRepo(t);
  for (const title of ['--paths', '--help', '-h', '--schema', '--', '', null]) {
    const res = runAutoMergeCheck({ cwd: repo.work, script: CHECK_SCRIPT, title, body: COMPOSES_BODY, base: repo.base, head: repo.head });
    assert.equal(res.qualifies, false, String(title));
    assert.match(res.output, /PR title has no Conventional Commit type/);
  }
});

test('checkQueuePullRequest fetches the queue head, admits qualifying PRs, rejects non-qualifying PRs, and skips unlabeled PRs', t => {
  const okRepo = makeRepo(t);
  const admitted = checkQueuePullRequest({
    cwd: okRepo.checkout,
    script: CHECK_SCRIPT,
    pr: { title: 'fix: small bug', body: COMPOSES_BODY, labels: [{ name: 'auto-merge' }] },
    base: okRepo.base,
    head: okRepo.head,
  });
  assert.equal(admitted.checked, true);
  assert.equal(admitted.qualifies, true);

  const badFiles = Array.from({ length: 12 }, (_, i) => ({
    path: `packages/cezar/src/bad-${i}.ts`,
    content: `export const v = ${i};\n`,
  }));
  const badRepo = makeRepo(t, badFiles);
  assert.throws(
    () => checkQueuePullRequest({
      cwd: badRepo.checkout,
      script: CHECK_SCRIPT,
      pr: { title: 'fix: too many files', body: COMPOSES_BODY, labels: [{ name: 'auto-merge' }] },
      base: badRepo.base,
      head: badRepo.head,
    }),
    error => {
      assert.match(error.message, /DOES NOT QUALIFY/);
      assert.match(error.message, /12 changed files exceeds max_files \(10\)/);
      return true;
    },
  );

  // Without the label, queue check skips cleanly without fetching or running check.mjs.
  const skipped = checkQueuePullRequest({
    cwd: badRepo.checkout,
    script: '/nonexistent/check.mjs',
    pr: { title: 'feat: normal PR', labels: [] },
    base: 'not-a-sha',
    head: 'also-not-a-sha',
  });
  assert.equal(skipped.checked, false);
  assert.equal(skipped.qualifies, true);
});

test('auto-merge check fails closed on missing script, missing sdlc-tools, invalid revisions, never-list files, and invalid queue SHAs', async t => {
  const repo = makeRepo(t, [{ path: '.github/workflows/ci.yml', content: 'name: CI\n' }]);

  const neverPath = runAutoMergeCheck({
    cwd: repo.work,
    script: CHECK_SCRIPT,
    title: 'ci: touch workflow',
    body: COMPOSES_BODY,
    base: repo.base,
    head: repo.head,
  });
  assert.equal(neverPath.qualifies, false);
  assert.match(neverPath.output, /protected: changed overlay protected path\(s\): \.github\/workflows\/ci\.yml/);

  const missingTools = runAutoMergeCheck({
    cwd: repo.work,
    script: CHECK_SCRIPT,
    title: 'fix: valid title',
    body: COMPOSES_BODY,
    base: repo.base,
    head: repo.head,
    sdlcTools: '/nonexistent/sdlc-tools',
  });
  assert.equal(missingTools.qualifies, false);
  assert.match(missingTools.output, /invalid --sdlc-tools directory/);

  const badRev = runAutoMergeCheck({
    cwd: repo.work,
    script: CHECK_SCRIPT,
    title: 'fix: valid title',
    body: COMPOSES_BODY,
    base: '--bad-flag',
    head: repo.head,
  });
  assert.equal(badRev.qualifies, false);
  assert.match(badRev.output, /invalid base or head commit/);

  const missingScript = runAutoMergeCheck({
    cwd: repo.work,
    script: path.join(repo.work, 'does-not-exist.mjs'),
    title: 'fix: valid title',
    body: COMPOSES_BODY,
    base: repo.base,
    head: repo.head,
  });
  assert.equal(missingScript.qualifies, false);

  assert.throws(
    () => checkQueuePullRequest({
      cwd: repo.checkout,
      script: CHECK_SCRIPT,
      pr: { title: 'fix: bad sha', body: COMPOSES_BODY, labels: [{ name: 'auto-merge' }] },
      base: 'not-a-sha',
      head: repo.head,
    }),
    /Invalid queue commits/,
  );

  // Non-PR event exits cleanly without failing.
  const nonPr = await checkPullRequest({
    github: {},
    context: { eventName: 'push', repo: { owner: 'o', repo: 'r' }, payload: {} },
    core: { info: () => {}, setFailed: () => assert.fail('should not fail'), summary: { addRaw() { return this; }, write: async () => {} } },
    cwd: repo.checkout,
    script: CHECK_SCRIPT,
  });
  assert.deepEqual(nonPr, { checked: false, qualifies: true });
});
