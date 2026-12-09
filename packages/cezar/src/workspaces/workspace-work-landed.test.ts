// hearsay-tools/squawk#4659: a worker's commits count as landed when another ref holds their
// changes, though no ref contains their SHAs: a cherry-pick, a squash merge, a squash of the
// parent's branch, or an amend whose new tip another branch keeps. hearsay-tools/squawk#5192: also
// a squash a later commit edited again, a pre-amend or pre-rebase entry a kept entry replaced, and a
// worktree left on another local branch. Work nothing holds still refuses.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOwnedWorkspace } from './workspace.ts';
import { fixture, git, roots, WORKSPACE_TEST_TIMEOUT_MS } from './workspace-fixture.testkit.ts';
import { removeOwnedWorkspace } from './workspace-removal.ts';
import { describeWork, reflogSteps, workspaceWork } from './workspace-work.ts';

/** An explicit destroy proves landed commits by content; the family-end sweep does not. */
const EXPLICIT = { landedContent: true };
const branchExists = (root: string, branch: string) => git(root, 'for-each-ref', '--format=%(refname)', `refs/heads/${branch}`) !== '';

async function commitFiles(path: string, files: Record<string, string>, message: string) {
  for (const [name, text] of Object.entries(files)) await writeFile(join(path, name), text);
  git(path, 'add', ...Object.keys(files));
  git(path, 'commit', '-qm', message);
  return git(path, 'rev-parse', 'HEAD');
}

/** A checkout of a new branch `name` at `at`, outside the fixture's worktrees. */
async function integration(root: string, name: string, at: string) {
  const path = await mkdtemp(join(tmpdir(), 'cez-integration-'));
  roots.push(path);
  git(root, 'worktree', 'add', '-q', '-b', name, join(path, 'checkout'), at);
  return join(path, 'checkout');
}

/** A worker with two commits of new files, forked from `base` (the fixture's first commit by default). */
async function workerWithCommits(base?: 'second') {
  const { root, first, second } = await fixture();
  const workspace = await createOwnedWorkspace(root, randomUUID(), base === 'second' ? second : first);
  await commitFiles(workspace.path, { 'one.txt': 'one' }, 'worker one');
  await commitFiles(workspace.path, { 'two.txt': 'two' }, 'worker two');
  return { root, first, second, workspace };
}

async function expectDestroyed(root: string, workspace: Awaited<ReturnType<typeof workerWithCommits>>['workspace']) {
  expect(await workspaceWork(root, workspace)).toBeUndefined();
  expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'complete', remaining: [] });
  expect(existsSync(workspace.path)).toBe(false);
  expect(branchExists(root, workspace.branch)).toBe(false);
}

describe('worker destroy recognizes landed content', { timeout: WORKSPACE_TEST_TIMEOUT_MS }, () => {
  it('completes when another branch cherry-picked every worker commit', async () => {
    const { root, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', 'parent');
    git(path, 'cherry-pick', `${workspace.branch}~1`, workspace.branch);
    await expectDestroyed(root, workspace);
  });

  it('completes when a branch holding the baseline squash-merged the worker branch', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    await expectDestroyed(root, workspace);
  });

  it('completes when the remote default branch holds a squash of the parent branch the worker forked from', async () => {
    const { root, first, workspace } = await workerWithCommits('second');
    // The parent's PR squash-merged the parent and worker changes, then its branch was deleted.
    const squash = git(root, 'commit-tree', `${workspace.branch}^{tree}`, '-p', first, '-m', 'parent (#1)');
    git(root, 'update-ref', 'refs/remotes/origin/main', squash);
    git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git(root, 'worktree', 'remove', '--force', join(root, 'parent'));
    git(root, 'branch', '-D', 'parent');
    await expectDestroyed(root, workspace);
  });

  it('completes when the amended tip is kept and the pre-amend tip in the reflog has the same changes', async () => {
    const { root, workspace } = await workerWithCommits();
    git(workspace.path, 'commit', '-q', '--amend', '-m', 'worker two, reworded');
    git(root, 'branch', 'keeper', workspace.branch);
    await expectDestroyed(root, workspace);
  });

  it('refuses, naming the reflog-only commit, when the amend dropped changes nothing else holds', async () => {
    const { root, workspace } = await workerWithCommits();
    const before = git(workspace.path, 'rev-parse', 'HEAD');
    git(workspace.path, 'rm', '-q', 'two.txt');
    git(workspace.path, 'commit', '-q', '--amend', '--allow-empty', '-m', 'worker two, emptied');
    git(root, 'branch', 'keeper', workspace.branch);
    const work = await workspaceWork(root, workspace);
    expect(work).toEqual({ uncommittedFiles: 0, commits: 1, unreached: [{ sha: before, reflogOnly: true }] });
    const result = await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT);
    expect(result).toMatchObject({ state: 'incomplete', work, error: describeWork(workspace.ownerRunId, work!) });
    expect(result.error).toContain(`${before.slice(0, 9)} (reflog only)`);
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses when only the first worker commit landed, and names only the commit whose changes nothing holds', async () => {
    const { root, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', 'parent');
    git(path, 'cherry-pick', `${workspace.branch}~1`);
    expect(await workspaceWork(root, workspace)).toEqual({ uncommittedFiles: 0, commits: 1,
      unreached: [{ sha: git(root, 'rev-parse', workspace.branch), reflogOnly: false }] });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete', remaining: ['worktree', 'branch'] });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses when the landed changes conflict with the worker changes', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    await commitFiles(path, { 'one.txt': 'other', 'two.txt': 'two' }, 'different content');
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0, commits: 2 });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('keeps the branch when the content witness moves before the delete', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    // The witness ref is read in the proof; it is reset past the squash before the ref transaction,
    // so no commit it reaches holds the worker changes any more.
    const moved = async () => { git(path, 'reset', '-q', '--hard', 'HEAD~1'); };
    const result = await removeOwnedWorkspace(root, workspace, undefined, moved, undefined, EXPLICIT);
    expect(result.state).toBe('incomplete');
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('keeps the exact-commit rule for a removal that does not ask for the content proof (the family-end sweep)', async () => {
    const { root, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', 'parent');
    git(path, 'cherry-pick', `${workspace.branch}~1`, workspace.branch);
    expect(await removeOwnedWorkspace(root, workspace)).toMatchObject({ state: 'incomplete', work: { uncommittedFiles: 0, commits: 2 } });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses when a merge driver would discard the worker change: the proof compares trees and never merges', async () => {
    const { root, first, workspace } = await workerWithCommits();
    // A merge with this driver keeps the candidate's side of every file.
    git(root, 'config', 'merge.ours.driver', 'true');
    await writeFile(join(root, '.git', 'info', 'attributes'), '* merge=ours\n');
    const path = await integration(root, 'integration', first);
    await commitFiles(path, { 'one.txt': 'other', 'two.txt': 'two' }, 'conflicting content');
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0, commits: 2 });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('completes when the candidate changed a file again after the squash landed (hearsay-tools/squawk#5192)', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    await commitFiles(path, { 'one.txt': 'one, edited later' }, 'later edit');
    await expectDestroyed(root, workspace);
  });

  it('refuses when no commit in the candidate history ever held the worker changes', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    await commitFiles(path, { 'one.txt': 'other', 'two.txt': 'two' }, 'different content');
    await commitFiles(path, { 'one.txt': 'other again' }, 'later edit');
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0, commits: 2 });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('completes when an amend rewrote a file and the amended tip squash-landed: the pre-amend entry is superseded', async () => {
    const { root, first, workspace } = await workerWithCommits();
    await commitFiles(workspace.path, { 'two.txt': 'two, fixed in review' }, 'worker two');
    git(workspace.path, 'commit', '-q', '--amend', '-m', 'worker two, amended');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    await expectDestroyed(root, workspace);
  });

  it('completes when a rebase resolved a conflict by hand and the rebased tip squash-landed', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    await commitFiles(path, { 'two.txt': 'two from integration' }, 'integration edit');
    expect(() => git(workspace.path, 'rebase', '-q', 'integration')).toThrow();
    await writeFile(join(workspace.path, 'two.txt'), 'two, merged by hand');
    git(workspace.path, 'add', 'two.txt');
    git(workspace.path, '-c', 'core.editor=true', 'rebase', '--continue');
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    await expectDestroyed(root, workspace);
  });

  it('refuses a new commit after the amend that nothing holds, though the pre-amend entry is superseded', async () => {
    const { root, first, workspace } = await workerWithCommits();
    git(workspace.path, 'commit', '-q', '--amend', '-m', 'worker two, amended');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    const unlanded = await commitFiles(workspace.path, { 'three.txt': 'three' }, 'worker three');
    expect(await workspaceWork(root, workspace)).toEqual({ uncommittedFiles: 0, commits: 1, unreached: [{ sha: unlanded, reflogOnly: false }] });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses a commit a reset abandoned, though a later kept commit changed the same files', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const abandoned = await commitFiles(workspace.path, { 'two.txt': 'two, abandoned' }, 'abandoned');
    git(workspace.path, 'reset', '-q', '--hard', 'HEAD~1');
    await commitFiles(workspace.path, { 'two.txt': 'two, kept' }, 'kept');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    expect(await workspaceWork(root, workspace)).toEqual({ uncommittedFiles: 0, commits: 1, unreached: [{ sha: abandoned, reflogOnly: true }] });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses an amended entry that a later restore and reset abandoned, though its rewrite is kept', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const amended = await commitFiles(workspace.path, { 'two.txt': 'two, first try' }, 'try');
    await writeFile(join(workspace.path, 'two.txt'), 'two, amended try');
    git(workspace.path, 'commit', '-q', '-a', '--amend', '-m', 'try, amended');
    git(root, 'branch', 'keeper', workspace.branch);
    git(workspace.path, 'reset', '-q', '--hard', amended);
    git(workspace.path, 'reset', '-q', '--hard', 'HEAD~1');
    await commitFiles(workspace.path, { 'two.txt': 'two, another try' }, 'another try');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    expect(await workspaceWork(root, workspace)).toMatchObject({ commits: 1, unreached: [{ sha: amended, reflogOnly: true }] });
  });

  it('refuses a reset-abandoned entry though an ancestor of the kept tip changed the same path', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const old = await commitFiles(workspace.path, { 'g.txt': 'old attempt' }, 'old attempt');
    git(workspace.path, 'reset', '-q', '--hard', 'HEAD~1');
    await commitFiles(workspace.path, { 'g.txt': 'new attempt' }, 'new attempt');
    git(workspace.path, 'rm', '-q', 'g.txt');
    await commitFiles(workspace.path, { 'f.txt': 'final' }, 'final');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    expect(await workspaceWork(root, workspace)).toMatchObject({ commits: 1, unreached: [{ sha: old, reflogOnly: true }] });
  });

  it('refuses a pre-amend entry whose own amend dropped its path, though an older entry changed that path', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const before = await commitFiles(workspace.path, { 'f.txt': 'p' }, 'p');
    const edited = await commitFiles(workspace.path, { 'f.txt': 'a' }, 'a');
    git(workspace.path, 'rm', '-q', 'f.txt');
    git(workspace.path, 'commit', '-q', '--amend', '-m', 'b drops f');
    const amended = git(workspace.path, 'rev-parse', 'HEAD');
    git(workspace.path, 'reset', '-q', '--hard', before);
    git(workspace.path, 'reset', '-q', '--hard', amended);
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    expect(await workspaceWork(root, workspace)).toMatchObject({ commits: 1, unreached: [{ sha: edited, reflogOnly: true }] });
  });

  it('completes when a commit was followed by one that edited its file again, then rebased and squash-landed', async () => {
    const { root, first, workspace } = await workerWithCommits();
    await commitFiles(workspace.path, { 'two.txt': 'two, edited' }, 'edit');
    await commitFiles(workspace.path, { 'two.txt': 'two, edited again' }, 'edit again');
    const path = await integration(root, 'integration', first);
    await commitFiles(path, { 'other.txt': 'other' }, 'integration moves on');
    git(workspace.path, 'rebase', '-q', 'integration');
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    await expectDestroyed(root, workspace);
  });

  it('refuses a commit whose file the next commit dropped, though that next commit landed', async () => {
    const { root, first, workspace } = await workerWithCommits();
    await commitFiles(workspace.path, { 'feature.txt': 'feature' }, 'feature');
    git(workspace.path, 'rm', '-q', 'feature.txt');
    await commitFiles(workspace.path, { 'g.txt': 'g' }, 'drop feature');
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    git(workspace.path, 'reset', '-q', '--hard', first);
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0, commits: 1 });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('reads the reflog message after the last tab, so a committer name cannot make a reset a rewrite', () => {
    const [a, b] = ['a', 'b'].map(ch => ch.repeat(40)) as [string, string];
    const line = `${a} ${b} A\trebase (finish): x <a@b> 1 +0000\treset: moving to HEAD~1\n`;
    expect(reflogSteps({ sha: b, log: { content: Buffer.from(line) } }).get(a)).toEqual({ next: b, rewrite: false });
  });

  it('refuses a worktree on another local branch that holds uncommitted changes', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    git(workspace.path, 'switch', '-q', '-c', `${workspace.branch}-docs`);
    await writeFile(join(workspace.path, 'draft.txt'), 'draft');
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete', work: { uncommittedFiles: 1, commits: 0 } });
    expect(existsSync(join(workspace.path, 'draft.txt'))).toBe(true);
  });

  it('completes when the worktree HEAD is on another local branch, and keeps that branch with its commits', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    git(workspace.path, 'switch', '-q', '-c', `${workspace.branch}-docs`);
    const docs = await commitFiles(workspace.path, { 'docs.txt': 'docs' }, 'docs only on the extra branch');
    await expectDestroyed(root, workspace);
    expect(git(root, 'rev-parse', `${workspace.branch}-docs`)).toBe(docs);
  });

  it('still refuses a worktree whose HEAD names a local branch that does not exist', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    git(workspace.path, 'symbolic-ref', 'HEAD', 'refs/heads/elsewhere');
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete', remaining: ['worktree', 'branch'] });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('still refuses a worktree whose HEAD is detached off its task branch', async () => {
    const { root, first, workspace } = await workerWithCommits();
    const path = await integration(root, 'integration', first);
    git(path, 'merge', '-q', '--squash', workspace.branch);
    git(path, 'commit', '-qm', 'squash');
    git(workspace.path, 'switch', '-q', '--detach', 'HEAD~1');
    const result = await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT);
    expect(result).toMatchObject({ state: 'incomplete' });
    expect(result.error).toContain('detached');
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses a worker commit that only moves a submodule pointer, though Git config hides submodule changes', async () => {
    const { root, first, workspace } = await workerWithCommits();
    git(workspace.path, 'reset', '-q', '--hard', first);
    git(workspace.path, 'update-index', '--add', '--cacheinfo', `160000,${first},vendored`);
    await mkdir(join(workspace.path, 'vendored'), { recursive: true });
    git(workspace.path, 'commit', '-qm', 'pin vendored');
    git(root, 'config', 'diff.ignoreSubmodules', 'all');
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0 });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });

  it('refuses when a replace ref shows the stranded worker tip as the baseline', async () => {
    const { root, first, workspace } = await workerWithCommits();
    git(root, 'worktree', 'remove', '--force', workspace.path);
    git(root, 'replace', git(root, 'rev-parse', workspace.branch), first);
    expect(await workspaceWork(root, workspace)).toMatchObject({ uncommittedFiles: 0, commits: 2 });
    expect(await removeOwnedWorkspace(root, workspace, undefined, undefined, undefined, EXPLICIT)).toMatchObject({ state: 'incomplete' });
    expect(branchExists(root, workspace.branch)).toBe(true);
  });
});

describe('reflogSteps', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(ch => ch.repeat(40)) as [string, string, string];
  const log = (...lines: string[]) => ({ sha: c, log: { content: Buffer.from(lines.map(l => `${l}\n`).join('')) } });
  const step = (message: string) => reflogSteps(log(`${a} ${b} p <a@b> 1 +0000\t${message}`)).get(a);
  it.each([
    ['commit (amend): reworded'],
    ['rebase (finish): refs/heads/w onto c'],
    ['rebase -i (finish): refs/heads/w onto c'],
    ['pull --rebase (finish): refs/heads/w onto c'],
    ['pull -q --rebase . main (finish): refs/heads/w onto c'],
    ['pull --rebase https://example.com/r.git main (finish): refs/heads/w onto c'],
    ['pull --rebase git@example.com:o/r.git main (finish): refs/heads/w onto c'],
  ])('reads %s as a rewrite', (message) => { expect(step(message)).toEqual({ next: b, rewrite: true }); });
  it.each([
    ['commit: w1'],
    ['reset: moving to HEAD~1'],
    ['pull --no-rebase origin main: Merge made by the \'ort\' strategy.'],
    ['merge main: Fast-forward'],
  ])('reads %s as another move', (message) => { expect(step(message)).toEqual({ next: b, rewrite: false }); });
  it('keeps only the last move away from an entry, and skips creation and no-op lines', () => {
    const steps = reflogSteps(log(`${'0'.repeat(40)} ${a} p <a@b> 1 +0000\tbranch: Created from HEAD`,
      `${a} ${b} p <a@b> 2 +0000\tcommit (amend): w`, `${b} ${a} p <a@b> 3 +0000\treset: moving to a`,
      `${a} ${c} p <a@b> 4 +0000\treset: moving to c`, `${c} ${c} p <a@b> 5 +0000\treset: moving to HEAD`));
    expect(Object.fromEntries(steps)).toEqual({ [a]: { next: c, rewrite: false }, [b]: { next: a, rewrite: false } });
  });
});
