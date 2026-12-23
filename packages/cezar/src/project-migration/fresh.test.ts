import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MOVED_PROJECTS_DIR, projectMovedMarker, projectMoveMarked } from '../project-paths.ts';
import { markFreshProject } from './fresh.ts';

let base: string;
let root: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'cez-fresh-')));
  root = join(base, 'project');
});
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore' });
const ownRepository = () => { git('init', '-q', root); };
/** `root` as a linked worktree of a second repository, so its Git common directory is outside it. */
const linkedWorktree = () => {
  const main = join(base, 'main');
  git('init', '-q', main);
  git('-C', main, '-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'first');
  git('-C', main, 'worktree', 'add', '-q', '--force', '-b', 'linked', root);
};
const commonDir = () => realpathSync(execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).trim());

it('leaves a deleted project deleted when it is marked again', () => {
  ownRepository();
  markFreshProject(root);
  expect(projectMoveMarked(root)).toBe(true);
  rmSync(root, { recursive: true });
  markFreshProject(root);
  expect(existsSync(root)).toBe(false);
});

it('leaves a project without its Git directory unmarked', () => {
  ownRepository();
  markFreshProject(root);
  rmSync(join(root, '.git'), { recursive: true });
  markFreshProject(root);
  expect(existsSync(join(root, '.git'))).toBe(false);
});

it('restores a lost marker while the repository exists', () => {
  ownRepository();
  markFreshProject(root);
  rmSync(join(root, '.git', MOVED_PROJECTS_DIR), { recursive: true });
  markFreshProject(root);
  expect(projectMoveMarked(root)).toBe(true);
});

it.each([
  { first: 'a repository', second: 'a repository', create: ownRepository, recreate: ownRepository },
  { first: 'a repository', second: 'a linked worktree', create: ownRepository, recreate: linkedWorktree },
  { first: 'a linked worktree', second: 'a repository', create: linkedWorktree, recreate: ownRepository },
])('marks $second created where $first was deleted', ({ create, recreate }) => {
  create();
  markFreshProject(root);
  rmSync(root, { recursive: true });
  recreate();
  expect(projectMoveMarked(root)).toBe(false);
  expect(() => { markFreshProject(root); }).not.toThrow();
  expect(projectMoveMarked(root)).toBe(true);
  expect(dirname(dirname(projectMovedMarker(root)!.path))).toBe(commonDir());
});

it('refuses a symlink in place of the marker directory', () => {
  ownRepository();
  const target = join(base, 'elsewhere');
  mkdirSync(target);
  symlinkSync(target, join(root, '.git', MOVED_PROJECTS_DIR));
  expect(() => { markFreshProject(root); }).toThrow('is not a directory');
});
