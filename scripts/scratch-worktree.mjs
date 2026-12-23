#!/usr/bin/env node
// Create or remove a detached scratch git worktree outside the Squeal-watched checkout
// with its own pnpm install (`--frozen-lockfile --ignore-scripts`) so workspace resolution
// checks pass and `node_modules/` stays ignored by Git (docs/sdlc/ci.md#scratch-worktree).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { shellWord } from './restack-after-squash.mjs';

const USAGE = [
  'Usage:',
  '  node scripts/scratch-worktree.mjs [<rev>] [--dir <path>] [--no-install] [--json]',
  '  node scripts/scratch-worktree.mjs --remove <path>',
  '',
  'Creates a detached git worktree under /tmp (outside the Squeal-watched checkout) and',
  'runs `pnpm install --frozen-lockfile --ignore-scripts` so workspace resolution passes',
  'without symlinking node_modules or editing .git/info/exclude.',
].join('\n');

const GIT_LOCATION_VARS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX',
];

export class Refusal extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

function defaultRun(cwd) {
  const env = { ...process.env };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  return (cmd, args, options = {}) => {
    const useShell = process.platform === 'win32' && cmd === 'pnpm';
    const command = useShell ? 'pnpm.cmd' : cmd;
    const result = spawnSync(command, args, {
      cwd: options.cwd ?? cwd,
      env,
      shell: useShell,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error?.code === 'ENOENT') refuse(`${cmd} is not installed or not on PATH.`);
    if (result.error) throw result.error;
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

function defaultBaseDir() {
  return process.platform !== 'win32' && fs.existsSync('/tmp') ? '/tmp' : os.tmpdir();
}

function resolveReal(target) {
  try { return fs.realpathSync(target); } catch {
    const abs = path.resolve(target);
    try { return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { return abs; }
  }
}

/** Parse `git worktree list --porcelain` into ordered `{ path, bare }` entries. */
export function parseWorktreeList(text) {
  const entries = [];
  let current = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), bare: false };
      entries.push(current);
    } else if (line === 'bare' && current) {
      current.bare = true;
    } else if (line === '') {
      current = null;
    }
  }
  return entries;
}

/** Parse CLI arguments for `scripts/scratch-worktree.mjs`. */
export function parseScratchArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      remove: { type: 'string' },
      'no-install': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return { help: true };
  if (values.remove !== undefined) {
    if (positionals.length > 0 || values.dir !== undefined || values['no-install']) {
      refuse('--remove cannot be combined with <rev>, --dir, or --no-install.');
    }
    if (!values.remove.trim()) refuse('--remove requires a worktree path.');
    return { mode: 'remove', dir: values.remove, json: Boolean(values.json) };
  }
  if (positionals.length > 1) refuse('Supply at most one revision (<rev>).');
  const rev = positionals[0] ?? 'HEAD';
  if (!rev.trim() || rev.startsWith('-')) refuse(`Invalid revision: ${rev}`);
  if (values.dir !== undefined && !values.dir.trim()) refuse('--dir requires a non-empty path.');
  return {
    mode: 'create',
    rev,
    dir: values.dir,
    install: !values['no-install'],
    json: Boolean(values.json),
  };
}

function prepareTargetDir(dir, baseDir, cwd) {
  if (!dir) return fs.mkdtempSync(path.join(baseDir, 'squawk-scratch-'));
  const resolved = path.resolve(cwd, dir);
  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) refuse(`Target path exists and is not a directory: ${resolved}`);
    if (fs.readdirSync(resolved).length > 0) refuse(`Target directory is not empty: ${resolved}`);
    return resolved;
  }
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

function rollbackWorktree(run, target, createdByUs) {
  try { run('git', ['worktree', 'remove', '--force', target]); } catch { /* best-effort cleanup */ }
  if (createdByUs) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function isRegisteredWorktree(run, target) {
  const listRes = run('git', ['worktree', 'list', '--porcelain']);
  if (listRes.status !== 0) return false;
  const resolved = resolveReal(target);
  return parseWorktreeList(listRes.stdout).some(entry => resolveReal(entry.path) === resolved);
}

/** Create a detached scratch worktree and install dependencies inside it. */
export function createScratchWorktree({
  cwd = process.cwd(),
  rev = 'HEAD',
  dir,
  install = true,
  baseDir = defaultBaseDir(),
  run = defaultRun(cwd),
} = {}) {
  const commitRes = run('git', ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]);
  if (commitRes.status !== 0) refuse(`Unknown revision ${rev}: ${(commitRes.stderr || commitRes.stdout).trim()}`);
  const commit = commitRes.stdout.trim();
  if (dir && isRegisteredWorktree(run, path.resolve(cwd, dir))) {
    refuse(`Target path is already a registered git worktree: ${path.resolve(cwd, dir)}`);
  }
  const target = prepareTargetDir(dir, baseDir, cwd);
  const createdByUs = !dir;
  let addRes;
  try {
    addRes = run('git', ['worktree', 'add', '--detach', target, commit]);
  } catch (error) {
    rollbackWorktree(run, target, createdByUs);
    throw error;
  }
  if (addRes.status !== 0) {
    rollbackWorktree(run, target, createdByUs);
    refuse(`git worktree add failed: ${(addRes.stderr || addRes.stdout).trim()}`);
  }
  if (install) {
    let installRes;
    try {
      installRes = run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { cwd: target });
    } catch (error) {
      rollbackWorktree(run, target, createdByUs);
      throw error;
    }
    if (installRes.status !== 0) {
      rollbackWorktree(run, target, createdByUs);
      refuse(`pnpm install failed: ${(installRes.stderr || installRes.stdout).trim()}`);
    }
  }
  const cleanupCommand = `git worktree remove --force ${shellWord(target)}`;
  return { path: target, commit, installed: install, cleanupCommand };
}

/** Remove a registered linked scratch worktree safely. */
export function removeScratchWorktree({ cwd = process.cwd(), dir, run = defaultRun(cwd) } = {}) {
  const topRes = run('git', ['rev-parse', '--show-toplevel']);
  if (topRes.status !== 0) refuse(`Not inside a Git repository: ${(topRes.stderr || topRes.stdout).trim()}`);
  const listRes = run('git', ['worktree', 'list', '--porcelain']);
  if (listRes.status !== 0) refuse(`git worktree list failed: ${(listRes.stderr || listRes.stdout).trim()}`);
  const entries = parseWorktreeList(listRes.stdout);
  const currentRoot = resolveReal(topRes.stdout.trim());
  const mainRoot = entries[0] ? resolveReal(entries[0].path) : currentRoot;
  const target = resolveReal(path.resolve(cwd, dir));
  if (target === mainRoot) refuse(`Refusing to remove the main worktree: ${target}`);
  if (target === currentRoot) refuse(`Refusing to remove the current worktree: ${target}`);
  const match = entries.slice(1).find(entry => resolveReal(entry.path) === target);
  if (!match) refuse(`Path is not a registered linked worktree: ${target}`);
  const rmRes = run('git', ['worktree', 'remove', '--force', match.path]);
  if (rmRes.status !== 0) refuse(`git worktree remove failed: ${(rmRes.stderr || rmRes.stdout).trim()}`);
  return { removed: match.path };
}

export function main(argv, { cwd = process.cwd(), run, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text) } = {}) {
  try {
    const parsed = parseScratchArgs(argv);
    if (parsed.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    if (parsed.mode === 'remove') {
      const result = removeScratchWorktree({ cwd, dir: parsed.dir, ...(run ? { run } : {}) });
      stdout(parsed.json ? `${JSON.stringify(result)}\n` : `Removed scratch worktree: ${result.removed}\n`);
      return 0;
    }
    const result = createScratchWorktree({
      cwd,
      rev: parsed.rev,
      dir: parsed.dir,
      install: parsed.install,
      ...(run ? { run } : {}),
    });
    stdout(parsed.json
      ? `${JSON.stringify(result)}\n`
      : `Scratch worktree: ${result.path}\nCommit: ${result.commit}\nDependencies: ${result.installed ? 'installed (pnpm install --frozen-lockfile --ignore-scripts)' : 'skipped (--no-install)'}\nCleanup: ${result.cleanupCommand}\n`);
    return 0;
  } catch (error) {
    stderr(`scratch-worktree: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof Refusal ? 1 : 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
