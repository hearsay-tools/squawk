'use strict';
// The pre-PR review label and banner helper (hearsay-tools/squawk#4394).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { REVIEW_LABEL, BANNER_START, BANNER_END, USAGE, bannerBody, preserveBannerBody, parse, run } = require('./pre-pr-review.cjs');

// A gh double: records each call and answers `pr view` from `pull`.
function fakeGh(pull = { body: 'Closes #1', labels: [] }) {
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'repo') throw new Error('unexpected gh repo fallback call');
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(pull);
    return '';
  };
  return { calls, gh };
}
const apiCalls = calls => calls.filter(({ args }) => args[0] === 'api');
const edits = calls => calls.filter(({ args }) => args[0] === 'pr' && args[1] === 'edit');

test('open adds the pre-pr-review label, writes the open banner, and sets no commit status', () => {
  const { calls, gh } = fakeGh();
  const logs = [];
  const result = run({ action: 'open', pr: 7, repo: 'o/r', gh, log: line => logs.push(line) });
  assert.deepEqual(result, { label: 'added', banner: 'written' });
  const apis = apiCalls(calls);
  assert.equal(apis.length, 1);
  assert.deepEqual(apis[0].args, ['api', '-X', 'POST', 'repos/o/r/issues/7/labels', '-f', `labels[]=${REVIEW_LABEL}`]);
  assert.equal(calls.some(({ args }) => args.some(arg => String(arg).includes('/statuses/'))), false, 'no commit status');
  const [edit] = edits(calls);
  assert.deepEqual(edit.args, ['pr', 'edit', '7', '--repo', 'o/r', '--body-file', '-']);
  assert.ok(edit.input.startsWith(`${BANNER_START}\n`));
  assert.match(edit.input, /Review open/);
  assert.ok(edit.input.endsWith(`${BANNER_END}\n\nCloses #1`));
  const labelIndex = calls.indexOf(apis[0]);
  const editIndex = calls.indexOf(edit);
  assert.ok(labelIndex < editIndex, 'label blocks the PR before the body edit');
});

test('blocked adds the label when missing, skips adding when present, and writes the blocked banner', () => {
  const fresh = fakeGh();
  assert.deepEqual(run({ action: 'blocked', pr: 7, repo: 'o/r', gh: fresh.gh, log: () => {} }), { label: 'added', banner: 'written' });
  assert.deepEqual(apiCalls(fresh.calls)[0].args, ['api', '-X', 'POST', 'repos/o/r/issues/7/labels', '-f', `labels[]=${REVIEW_LABEL}`]);
  assert.match(edits(fresh.calls)[0].input, /scored 5 or more/);

  const alreadyOpen = fakeGh({ body: bannerBody('Closes #1', 'open'), labels: [{ name: REVIEW_LABEL }] });
  assert.deepEqual(run({ action: 'blocked', pr: 7, repo: 'o/r', gh: alreadyOpen.gh, log: () => {} }),
    { label: 'unchanged', banner: 'written' });
  assert.equal(apiCalls(alreadyOpen.calls).length, 0, 'label already present');
  assert.match(edits(alreadyOpen.calls)[0].input, /scored 5 or more/);
  assert.doesNotMatch(edits(alreadyOpen.calls)[0].input, /Review open/);
});

test('clean removes the banner before removing the label, and sets no commit status', () => {
  const { calls, gh } = fakeGh({ body: bannerBody('Body\n\nmore', 'blocked'), labels: [{ name: 'bug' }, { name: REVIEW_LABEL }] });
  assert.deepEqual(run({ action: 'clean', pr: 7, repo: 'o/r', gh, log: () => {} }), { label: 'removed', banner: 'removed' });
  const [edit] = edits(calls);
  const [del] = apiCalls(calls);
  assert.equal(edit.input, 'Body\n\nmore');
  assert.deepEqual(del.args, ['api', '-X', 'DELETE', `repos/o/r/issues/7/labels/${REVIEW_LABEL}`]);
  assert.ok(calls.indexOf(edit) < calls.indexOf(del), 'banner clears before label removal wakes readiness');
});

test('clean on a PR without the label or banner writes nothing', () => {
  const { calls, gh } = fakeGh({ body: 'Plain', labels: [{ name: 'bug' }] });
  assert.deepEqual(run({ action: 'clean', pr: 7, repo: 'o/r', gh, log: () => {} }), { label: 'unchanged', banner: 'unchanged' });
  assert.equal(apiCalls(calls).length, 0);
  assert.equal(edits(calls).length, 0);
  assert.equal(bannerBody(null, 'clean'), '');
  assert.equal(bannerBody(`x ${BANNER_START} unterminated`, 'clean'), `x ${BANNER_START} unterminated`);
});

test('bannerBody replaces open with blocked and removes repeated banners on clean', () => {
  const opened = bannerBody('Body\n\nmore', 'open');
  const blocked = bannerBody(opened, 'blocked');
  assert.equal(blocked.split(BANNER_START).length, 2, 'one banner only');
  assert.match(blocked, /scored 5 or more/);
  assert.doesNotMatch(blocked, /Review open/);
  assert.equal(bannerBody(blocked, 'clean'), 'Body\n\nmore');
  assert.equal(bannerBody(bannerBody(opened, 'open'), 'clean'), 'Body\n\nmore');
});

test('body preserves an active open or blocked banner and does not touch labels', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-pr-review-body-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const bodyFile = path.join(tmpDir, 'body.md');
  fs.writeFileSync(bodyFile, '## Summary\n\nUpdated body.\n', 'utf8');

  for (const kind of ['open', 'blocked']) {
    const { calls, gh } = fakeGh({ body: bannerBody('Old body', kind), labels: [{ name: REVIEW_LABEL }] });
    const logs = [];
    const result = run({ action: 'body', pr: 7, repo: 'o/r', file: bodyFile, gh, log: line => logs.push(line) });
    assert.deepEqual(result, { label: 'unchanged', banner: 'preserved', body: 'updated' });
    assert.equal(apiCalls(calls).length, 0, 'body never mutates labels');
    const [edit] = edits(calls);
    assert.deepEqual(edit.args, ['pr', 'edit', '7', '--repo', 'o/r', '--body-file', '-']);
    assert.equal(edit.input, bannerBody('## Summary\n\nUpdated body.\n', kind));
    assert.equal(bannerBody(edit.input, 'clean'), '## Summary\n\nUpdated body.\n');
    assert.deepEqual(logs, ['PR #7 body updated (banner preserved).']);
  }
});

test('body writes plainly when no banner is present and strips stale banners from the input file', () => {
  const { calls, gh } = fakeGh({ body: 'Old body', labels: [] });
  const logs = [];
  const result = run({
    action: 'body', pr: 7, repo: 'o/r', file: 'ignored',
    readFile: () => '## Summary\n\nPlain body.\n', gh, log: line => logs.push(line),
  });
  assert.deepEqual(result, { label: 'unchanged', banner: 'unchanged', body: 'updated' });
  assert.equal(apiCalls(calls).length, 0);
  assert.equal(edits(calls)[0].input, '## Summary\n\nPlain body.\n');
  assert.deepEqual(logs, ['PR #7 body updated.']);

  assert.equal(preserveBannerBody('Plain live body', bannerBody('New draft', 'open')), 'New draft');
  assert.equal(preserveBannerBody(bannerBody('Old', 'blocked'), bannerBody('New draft', 'open')), bannerBody('New draft', 'blocked'));
  assert.equal(preserveBannerBody(`${BANNER_START}\r\n> open\r\n${BANNER_END}\r\n\r\nOld`, 'New'), `${BANNER_START}\r\n> open\r\n${BANNER_END}\n\nNew`);
});

test('body skips gh pr edit when the rendered body is unchanged and warns if label exists without banner', () => {
  const same = fakeGh({ body: bannerBody('Same body', 'open'), labels: [{ name: REVIEW_LABEL }] });
  const sameRes = run({ action: 'body', pr: 7, repo: 'o/r', file: 'x', readFile: () => 'Same body', gh: same.gh, log: () => {} });
  assert.deepEqual(sameRes, { label: 'unchanged', banner: 'preserved', body: 'unchanged' });
  assert.equal(edits(same.calls).length, 0);

  const missingBanner = fakeGh({ body: 'Old without banner', labels: [{ name: REVIEW_LABEL }] });
  const logs = [];
  const res = run({ action: 'body', pr: 7, repo: 'o/r', file: 'x', readFile: () => 'New body', gh: missingBanner.gh, log: line => logs.push(line) });
  assert.deepEqual(res, { label: 'unchanged', banner: 'unchanged', body: 'updated' });
  assert.equal(edits(missingBanner.calls)[0].input, 'New body');
  assert.match(logs[0], /warning: pre-pr-review label is set without a banner/);
});

test('parse requires --pr and valid --repo and refuses unknown actions, flags or bad PR numbers', () => {
  assert.deepEqual(parse(['open', '--pr', '7', '--repo', 'o/r']), { action: 'open', pr: 7, repo: 'o/r' });
  assert.deepEqual(parse(['clean', '--pr', '7', '--repo', 'hearsay-tools/squawk']), { action: 'clean', pr: 7, repo: 'hearsay-tools/squawk' });
  assert.deepEqual(parse(['body', '--pr', '7', '--repo', 'o/r', '--file', 'pr.md']), { action: 'body', pr: 7, repo: 'o/r', file: 'pr.md' });
  assert.deepEqual(parse(['body', '--pr', '7', '--file', '-', '--repo', 'o/r']), { action: 'body', pr: 7, repo: 'o/r', file: '-' });
  assert.deepEqual(parse(['--help']), { help: true });
  assert.deepEqual(parse(['body', '-h']), { help: true });
  assert.throws(() => parse(['start', '--pr', '7', '--repo', 'o/r']), /open, clean, blocked or body/);
  assert.throws(() => parse(['open', 'clean', '--pr', '7', '--repo', 'o/r']), /open, clean, blocked or body/);
  assert.throws(() => parse(['open', '--repo', 'o/r']), /--pr/);
  assert.throws(() => parse(['open', '--pr', '0', '--repo', 'o/r']), /--pr/);
  for (const action of ['open', 'clean', 'blocked', 'body']) {
    const args = action === 'body' ? [action, '--pr', '7', '--file', 'pr.md'] : [action, '--pr', '7'];
    assert.throws(() => parse(args), /--repo takes <owner\/name>/, `${action} must require --repo`);
  }
  for (const badRepo of ['', '   ', 'squawk', '/squawk', 'hearsay-tools/', 'a/b/c', 'o/.', 'o/..', '-bad/r', 'o/r?x=1', 'o/r name']) {
    assert.throws(() => parse(['open', '--pr', '7', `--repo=${badRepo}`]), /--repo takes <owner\/name>/, `reject ${JSON.stringify(badRepo)}`);
  }
  assert.throws(() => parse(['body', '--pr', '7', '--repo', 'o/r']), /--file takes a body file path/);
  assert.throws(() => parse(['open', '--pr', '7', '--repo', 'o/r', '--file', 'pr.md']), /--file is only valid with the body action/);
  assert.throws(() => parse(['open', '--pr', '7', '--repo', 'o/r', '--head', 'a'.repeat(40)]), /Unknown option/);
});

test('run rejects missing or invalid repo without invoking gh', () => {
  const { calls, gh } = fakeGh();
  assert.throws(() => run({ action: 'open', pr: 7, repo: null, gh, log: () => {} }), /--repo takes <owner\/name>/);
  assert.throws(() => run({ action: 'body', pr: 7, repo: 'bad', file: 'x', readFile: () => 'x', gh, log: () => {} }), /--repo takes <owner\/name>/);
  assert.equal(calls.length, 0);
});

test('the command prints clean usage on --help and exits 2 with one line on bad arguments', () => {
  const help = spawnSync(process.execPath, [path.join(__dirname, 'pre-pr-review.cjs'), '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout.trim(), USAGE);

  const result = spawnSync(process.execPath, [path.join(__dirname, 'pre-pr-review.cjs'), 'open'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^pre-pr-review: --pr takes a pull request number/);

  const missingRepo = spawnSync(process.execPath, [path.join(__dirname, 'pre-pr-review.cjs'), 'open', '--pr', '7'], { encoding: 'utf8' });
  assert.equal(missingRepo.status, 2);
  assert.match(missingRepo.stderr, /^pre-pr-review: --repo takes <owner\/name>/);
});
