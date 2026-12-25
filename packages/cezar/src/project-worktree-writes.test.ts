import './built-in-wait-kinds.testkit.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { autosaveCommit } from './autosave-commit.ts';
import { collectChanges, commitAll, createOrSwitchBranch, pushCurrentBranch } from './server/git-changes.ts';
import { runGroupedCommand } from './workflows/grouped-command.ts';
import { runWorktreeSetup } from './worktree-setup.ts';
import { withWorktreeFiles } from './worktree-manifest.ts';

let root: string, worktree: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fallback-worktree-'));
  worktree = join(root, '.ai/cezar/worktrees/task');
  mkdirSync(worktree, { recursive: true });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
const refusal = /\.ai\/cezar.*binary that migrated/;
const git = (...args: string[]) => execFileSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).trim();

it('skips autosave once and refuses explicit Git writes while Changes remains readable without staging', async () => {
  git('init', '-q', '-b', 'main');
  writeFileSync(join(worktree, 'tracked'), 'original');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(join(worktree, 'tracked'), 'changed');
  writeFileSync(join(worktree, 'untracked'), 'untracked');
  const status = git('status', '--porcelain');
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
  expect(await autosaveCommit(worktree, 'run finalize')).toBe('skipped');
  expect(info).toHaveBeenCalledTimes(1);
  expect(info.mock.calls[0]?.[0]).toMatch(/skipped 1.*\.ai\/cezar/);
  for (const result of [await commitAll(worktree, 'unsafe', async () => ({ ok: true, env: undefined })), await createOrSwitchBranch(worktree, 'unsafe'), await pushCurrentBranch(worktree, async () => ({ ok: true, env: undefined }))]) {
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(refusal) });
  }
  const changes = await collectChanges(worktree, 'HEAD');
  expect(changes.ok && changes.changes.files.map(file => file.path).sort()).toEqual(['tracked', 'untracked']);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('status', '--porcelain')).toBe(status);
  expect(readFileSync(join(worktree, 'tracked'), 'utf8')).toBe('changed');
});

it('refuses setup, workflow checks and provisioned files before executing a writer', async () => {
  const command = 'touch must-not-exist';
  const common = { cwd: worktree, env: process.env, setInterrupt: () => undefined };
  const result = await runWorktreeSetup({ ...common, plan: { kind: 'commands', commands: [command], timeoutSeconds: 1 },
    isCancelled: () => false, onCommandResult: () => { throw new Error('must not run'); } });
  expect(result).toMatchObject({ status: 'invalid', issue: expect.stringMatching(refusal) });
  expect(await runGroupedCommand({ ...common, command, keep: 'head', cap: 100 })).toMatchObject({ spawnError: expect.stringMatching(refusal) });
  await expect(withWorktreeFiles(worktree, 'skills', {}, false, async () => { throw new Error('must not provision'); })).rejects.toThrow(refusal);
  expect(existsSync(join(worktree, 'must-not-exist'))).toBe(false);
});
