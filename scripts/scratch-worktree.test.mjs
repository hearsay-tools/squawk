import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createScratchWorktree, main, parseScratchArgs, parseWorktreeList, removeScratchWorktree } from './scratch-worktree.mjs';

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-wt-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  git('add', '--all');
  git('commit', '-qm', 'init');
  return { dir, git, head: git('rev-parse', 'HEAD') };
}

test('parseScratchArgs handles create, remove, help, and invalid flag combinations', () => {
  assert.deepEqual(parseScratchArgs([]), { mode: 'create', rev: 'HEAD', dir: undefined, install: true, json: false });
  assert.deepEqual(parseScratchArgs(['origin/main', '--dir', '/tmp/a', '--no-install', '--json']), {
    mode: 'create', rev: 'origin/main', dir: '/tmp/a', install: false, json: true,
  });
  assert.deepEqual(parseScratchArgs(['--remove', '/tmp/a']), { mode: 'remove', dir: '/tmp/a', json: false });
  assert.deepEqual(parseScratchArgs(['--help']), { help: true });
  assert.throws(() => parseScratchArgs(['a', 'b']), /at most one revision/);
  assert.throws(() => parseScratchArgs(['--remove', '/tmp/a', 'HEAD']), /cannot be combined/);
  assert.throws(() => parseScratchArgs(['--remove', '']), /requires a worktree path/);
  assert.throws(() => parseScratchArgs(['--dir', '']), /non-empty path/);
});

test('parseWorktreeList reads worktree paths and bare markers', () => {
  const entries = parseWorktreeList('worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /tmp/scratch\nHEAD abc\ndetached\n');
  assert.deepEqual(entries, [
    { path: '/repo', bare: false },
    { path: '/tmp/scratch', bare: false },
  ]);
});

test('createScratchWorktree creates a detached worktree, invokes pnpm install with argv, and removeScratchWorktree cleans it up', (t) => {
  const repo = makeRepo(t);
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-wt-base-'));
  t.after(() => fs.rmSync(scratchRoot, { recursive: true, force: true }));
  const calls = [];
  const run = (cmd, args, options = {}) => {
    calls.push([cmd, args, options.cwd]);
    if (cmd === 'pnpm') return { status: 0, stdout: 'Done\n', stderr: '' };
    const out = execFileSync(cmd, args, { cwd: options.cwd ?? repo.dir, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout: out, stderr: '' };
  };
  const created = createScratchWorktree({ cwd: repo.dir, rev: 'HEAD', baseDir: scratchRoot, run });
  assert.equal(created.commit, repo.head);
  assert.equal(created.installed, true);
  assert.equal(fs.existsSync(path.join(created.path, 'README.md')), true);
  assert.match(created.cleanupCommand, /^git worktree remove --force /);
  assert.deepEqual(calls.find(c => c[0] === 'pnpm'), ['pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], created.path]);
  // Removing the main worktree is refused; removing the linked scratch worktree succeeds.
  assert.throws(() => removeScratchWorktree({ cwd: repo.dir, dir: repo.dir }), /Refusing to remove the main worktree/);
  assert.throws(() => removeScratchWorktree({ cwd: repo.dir, dir: scratchRoot }), /not a registered linked worktree/);
  const removed = removeScratchWorktree({ cwd: repo.dir, dir: created.path });
  assert.equal(fs.existsSync(created.path), false);
  assert.equal(fs.realpathSync(path.dirname(removed.removed)), fs.realpathSync(scratchRoot));
});

test('createScratchWorktree cleans up the worktree when pnpm install fails or throws', (t) => {
  const repo = makeRepo(t);
  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-wt-fail-'));
  t.after(() => fs.rmSync(scratchRoot, { recursive: true, force: true }));
  const run = mode => (cmd, args, options = {}) => {
    if (cmd === 'pnpm') {
      if (mode === 'throw') throw new Error('pnpm is not installed or not on PATH.');
      return { status: 1, stdout: '', stderr: 'lockfile mismatch' };
    }
    const out = execFileSync(cmd, args, { cwd: options.cwd ?? repo.dir, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout: out, stderr: '' };
  };
  assert.throws(() => createScratchWorktree({ cwd: repo.dir, baseDir: scratchRoot, run: run('nonzero') }), /pnpm install failed: lockfile mismatch/);
  assert.deepEqual(fs.readdirSync(scratchRoot), []);
  assert.equal(parseWorktreeList(repo.git('worktree', 'list', '--porcelain')).length, 1);
  assert.throws(() => createScratchWorktree({ cwd: repo.dir, baseDir: scratchRoot, run: run('throw') }), /pnpm is not installed/);
  assert.deepEqual(fs.readdirSync(scratchRoot), []);
  assert.equal(parseWorktreeList(repo.git('worktree', 'list', '--porcelain')).length, 1);
  // Partial `git worktree add` failure (e.g. post-checkout hook fails after registration) removes the registration.
  const partialAdd = (cmd, args, options = {}) => {
    const out = execFileSync(cmd, args, { cwd: options.cwd ?? repo.dir, encoding: 'utf8', stdio: 'pipe' });
    if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'add') return { status: 1, stdout: out, stderr: 'post-checkout failed' };
    return { status: 0, stdout: out, stderr: '' };
  };
  assert.throws(() => createScratchWorktree({ cwd: repo.dir, baseDir: scratchRoot, install: false, run: partialAdd }), /git worktree add failed: post-checkout failed/);
  assert.equal(parseWorktreeList(repo.git('worktree', 'list', '--porcelain')).length, 1);
  // Pre-existing registered worktree path (even if missing on disk) is refused without removing its registration.
  const existing = path.join(scratchRoot, 'preexisting');
  repo.git('worktree', 'add', '--detach', existing, 'HEAD');
  fs.rmSync(existing, { recursive: true, force: true });
  assert.throws(() => createScratchWorktree({ cwd: repo.dir, dir: existing, install: false }), /already a registered git worktree/);
  assert.equal(parseWorktreeList(repo.git('worktree', 'list', '--porcelain')).length, 2);
  repo.git('worktree', 'remove', '--force', existing);
});

test('main supports --no-install, --json, and --remove end to end', (t) => {
  const repo = makeRepo(t);
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-wt-cli-')), 'wt with space');
  t.after(() => fs.rmSync(path.dirname(target), { recursive: true, force: true }));
  let out = '';
  let err = '';
  const code = main(['HEAD', '--dir', target, '--no-install', '--json'], {
    cwd: repo.dir,
    stdout: s => { out += s; },
    stderr: s => { err += s; },
  });
  assert.equal(code, 0, err);
  const parsed = JSON.parse(out);
  assert.equal(parsed.commit, repo.head);
  assert.equal(parsed.installed, false);
  assert.match(parsed.cleanupCommand, /git worktree remove --force '.*wt with space'/);
  out = '';
  assert.equal(main(['--remove', target], { cwd: repo.dir, stdout: s => { out += s; }, stderr: s => { err += s; } }), 0, err);
  assert.match(out, /Removed scratch worktree:/);
  assert.equal(fs.existsSync(target), false);
});
