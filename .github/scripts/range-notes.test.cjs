const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { rangeNotes, dirtyPaths } = require('./range-notes.cjs');

function fixtureRepo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cez-range-notes-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (files = {}) => {
    for (const [file, text] of Object.entries(files)) write(file, text);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  return { dir, git, write, commit };
}

const notesFor = (repo, mergeBase, head, options = {}) => rangeNotes({
  cwd: repo.dir, gate: 'demo-gate', base: 'origin/main', mergeBase, head, headIsWorkingTree: true,
  reads: (file) => file.endsWith('.md'), env: { GITHUB_ACTIONS: '' }, ...options,
});

test('the summary names the range and its commit count', (t) => {
  const repo = fixtureRepo(t);
  const base = repo.commit({ 'a.md': 'one\n' });
  repo.commit({ 'a.md': 'two\n' });
  const one = repo.commit({ 'a.md': 'three\n' });
  const { summary, notes } = notesFor(repo, base, one);
  assert.equal(summary, `demo-gate: checked ${base.slice(0, 12)}..${one.slice(0, 12)} (2 commits).`);
  assert.deepEqual(notes, []);
  assert.match(notesFor(repo, repo.git('rev-parse', 'HEAD~1'), one).summary, /\(1 commit\)\.$/);
});

test('an empty range adds a note that nothing was checked and how to name a base', (t) => {
  const repo = fixtureRepo(t);
  const head = repo.commit({ 'a.md': 'one\n' });
  const { summary, notes } = notesFor(repo, head, head);
  assert.match(summary, /\(0 commits\)\.$/);
  assert.deepEqual(notes, [`note: ${head.slice(0, 12)}..${head.slice(0, 12)} holds 0 commits, so demo-gate checked nothing.`
    + ' When the commits to check are already on origin/main, pass --base <ref> with the commit before them, such as the phase start SHA.']);
});

test('dirty paths hold modified, staged, untracked and renamed files, both rename paths, with spaces kept', (t) => {
  const repo = fixtureRepo(t);
  repo.commit({ 'kept.md': 'one\n', 'old name.md': 'moved\n', 'code.ts': 'x\n' });
  repo.write('kept.md', 'edited\n');
  fs.mkdirSync(path.join(repo.dir, 'docs'));
  repo.git('mv', 'old name.md', 'docs/new name.md');
  repo.write('deep/dir/new.md', 'untracked\n');
  repo.write('code.ts', 'y\n');
  repo.git('add', 'code.ts');
  assert.deepEqual(dirtyPaths((args) => execFileSync('git', args, { cwd: repo.dir, encoding: 'utf8' })).sort(), ['code.ts', 'deep/dir/new.md', 'docs/new name.md', 'kept.md', 'old name.md']);
});

test('the warning lists only the files the gate reads, at most five, and the rest as a count', (t) => {
  const repo = fixtureRepo(t);
  const base = repo.commit({ 'seed.md': 'seed\n' });
  const head = repo.commit({ 'seed.md': 'next\n' });
  repo.write('code.ts', 'not read by this gate\n');
  assert.deepEqual(notesFor(repo, base, head).notes, [], 'a dirty file the gate does not read gives no warning');
  repo.write('one.md', 'untracked\n');
  assert.deepEqual(notesFor(repo, base, head).notes, ['warning: 1 file with uncommitted or untracked changes was not checked:'
    + ' one.md. demo-gate reads commits only: commit them and run it again.']);
  for (let i = 2; i <= 7; i++) repo.write(`n${i}.md`, 'untracked\n');
  const [warning] = notesFor(repo, base, head).notes;
  assert.match(warning, /^warning: 7 files with uncommitted or untracked changes were not checked: (?:[\w.]+\.md, ){4}[\w.]+\.md and 2 more\. /);
});

test('the warning stays off when the gate did not judge HEAD or runs in GitHub Actions', (t) => {
  const repo = fixtureRepo(t);
  const base = repo.commit({ 'seed.md': 'seed\n' });
  const head = repo.commit({ 'seed.md': 'next\n' });
  repo.write('seed.md', 'dirty\n');
  assert.equal(notesFor(repo, base, head).notes.length, 1);
  assert.deepEqual(notesFor(repo, base, head, { headIsWorkingTree: false }).notes, []);
  assert.deepEqual(notesFor(repo, base, head, { env: { GITHUB_ACTIONS: 'true' } }).notes, []);
});

test('a rename out of the files the gate reads still warns, naming the source path', (t) => {
  const repo = fixtureRepo(t);
  const base = repo.commit({ 'seed.md': 'seed\n' });
  const head = repo.commit({ 'seed.md': 'next\n' });
  repo.git('mv', 'seed.md', 'seed.txt');
  const [warning] = notesFor(repo, base, head).notes;
  assert.match(warning, /^warning: 1 file with uncommitted or untracked changes was not checked: seed\.md\. /);
});
