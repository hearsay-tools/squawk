/**
 * Landing proof for work a squash merge took under another name: a PR pushed from another branch
 * name, a PR whose head went on past the branch, and Squawk autosave commits left on top of the
 * merged head. Each proof needs a merged PR into this base whose merge commit is on the base.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { autosaveMessage, isAutosaveMessage } from '../autosave-commit.ts';
import type { RunRecord } from '../runs/store.ts';
import { classifyBranches, deleteBranches, INCOMPLETE_PR_LOOKUP, type ClassifyInput } from './repo-branches.ts';
import { commit, fakeForge, git, mergedPr, owners, runRecord, taskBranch } from './repo-branches.testkit.ts';

describe('landing proof by the work a merged PR holds', () => {
  let root: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cez-work-tip-'));
    await git(root, 'init', '-q', '-b', 'main');
    await commit(root, 'base.txt', 'base');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const input = (forge: ClassifyInput['forge'], runs: readonly RunRecord[] = []): ClassifyInput => ({
    root,
    runs: owners(runs),
    isActive: () => false,
    currentBranch: 'main',
    hasRemote: true,
    forge,
  });

  const rowsOf = async (forge: ClassifyInput['forge'], runs: readonly RunRecord[] = []) => {
    const { payload } = await classifyBranches(input(forge, runs));
    return { payload, row: (name: string) => payload.branches.find((b) => b.name === name) };
  };

  /** Commits on `branch`, then checks `main` out again. */
  async function onBranch(branch: string, ...messages: string[]): Promise<string> {
    await git(root, 'checkout', '-q', branch);
    for (const [i, message] of messages.entries()) await commit(root, `${branch.replace('/', '-')}-extra-${i}.md`, message);
    const tip = await git(root, 'rev-parse', 'HEAD');
    await git(root, 'checkout', '-q', 'main');
    return tip;
  }

  it('proves a branch landed through a merged PR pushed under another head name, and shows that PR', async () => {
    const tip = await taskBranch(root, 'cez/aaaaaaaa', 1);
    const squash = await commit(root, 'squash.txt', 'fix: the thing (#41)');
    const { forge, calls } = fakeForge({ commits: { [tip]: [mergedPr(41, 'fix/the-thing', tip, squash)] } });
    const { row, payload } = await rowsOf(forge, [runRecord('aaaaaaaa-1', 'done')]);
    expect(row('cez/aaaaaaaa')).toMatchObject({ class: 'merged', pr: { number: 41, state: 'merged' } });
    expect(payload.counts).toEqual({ notLanded: 0, cleanup: 1 });
    expect(calls.commits).toEqual([tip]);
    // Bulk-deletable like any merged branch: the delete classifies again and finds the same proof.
    expect(await deleteBranches(input(forge, [runRecord('aaaaaaaa-1', 'done')]), ['cez/aaaaaaaa'])).toMatchObject({ deleted: ['cez/aaaaaaaa'], refused: [] });
  });

  it('reads the work under trailing autosave commits, for the head name and the commit lookup alike', async () => {
    const work = await taskBranch(root, 'cez/aaaaaaaa', 1);
    await onBranch('cez/aaaaaaaa', autosaveMessage('turn end'), autosaveMessage('run finalize'));
    const other = await taskBranch(root, 'cez/bbbbbbbb', 1);
    await onBranch('cez/bbbbbbbb', autosaveMessage('pre-PR'));
    const squash = await commit(root, 'squash.txt', 'Squash both (#9)');
    const { forge, calls } = fakeForge({
      prs: [mergedPr(9, 'cez/aaaaaaaa', work, squash)],
      commits: { [other]: [mergedPr(10, 'feature/b', other, squash)] },
    });
    const { row } = await rowsOf(forge, [runRecord('aaaaaaaa-1', 'done')]);
    expect(row('cez/aaaaaaaa')).toMatchObject({ class: 'merged', ahead: 3 });
    expect(row('cez/bbbbbbbb')).toMatchObject({ class: 'merged', pr: { number: 10 } });
    expect(calls.commits.sort()).toEqual([work, other].sort());
  });

  it('keeps work that is not under autosaves alone: an agent commit with an autosave subject, work after the merge, autosave-only branches', async () => {
    expect(isAutosaveMessage(`${autosaveMessage('turn end')}\n`)).toBe(true);
    expect(isAutosaveMessage(`${autosaveMessage('turn end')}\n\nfixed the parser`)).toBe(false);
    expect(isAutosaveMessage('cezar autosave (lunch)')).toBe(false);
    const look = await taskBranch(root, 'cez/aaaaaaaa', 1);
    await onBranch('cez/aaaaaaaa', `${autosaveMessage('turn end')}\n\nfixed the parser`);
    const after = await taskBranch(root, 'cez/bbbbbbbb', 1);
    await onBranch('cez/bbbbbbbb', 'feat: more work after the merge', autosaveMessage('turn end'));
    // Only autosaves off the base: they are the branch's only copy of its work.
    await git(root, 'branch', 'cez/cccccccc');
    const only = await onBranch('cez/cccccccc', autosaveMessage('turn end'));
    const base = await git(root, 'rev-parse', 'main');
    const squash = await commit(root, 'squash.txt', 'Squash (#9)');
    const { forge } = fakeForge({
      prs: [mergedPr(9, 'cez/aaaaaaaa', look, squash), mergedPr(10, 'cez/bbbbbbbb', after, squash), mergedPr(11, 'cez/cccccccc', base, squash)],
    });
    const { row } = await rowsOf(forge, [runRecord('aaaaaaaa-1', 'done'), runRecord('bbbbbbbb-1', 'done'), runRecord('cccccccc-1', 'done')]);
    expect(row('cez/aaaaaaaa')?.class).toBe('not-landed');
    expect(row('cez/bbbbbbbb')?.class).toBe('not-landed');
    expect(row('cez/cccccccc')).toMatchObject({ class: 'not-landed', lastCommit: { sha: only } });
  });

  it('accepts a merged PR whose head contains the work, never one whose head does not or is not here', async () => {
    const inside = await taskBranch(root, 'cez/aaaaaaaa', 1);
    // A later PR carried this branch's commits and more: its head contains the branch tip.
    await git(root, 'checkout', '-q', '-b', 'feature/later', 'cez/aaaaaaaa');
    const later = await commit(root, 'later.txt', 'more work in the later PR');
    await git(root, 'checkout', '-q', 'main');
    const beside = await taskBranch(root, 'cez/bbbbbbbb', 1);
    const missing = await taskBranch(root, 'cez/cccccccc', 1);
    const squash = await commit(root, 'squash.txt', 'Squash the later PR (#12)');
    const { forge } = fakeForge({
      commits: {
        [inside]: [mergedPr(12, 'feature/later', later, squash)],
        [beside]: [mergedPr(12, 'feature/later', later, squash)],
        [missing]: [mergedPr(13, 'feature/gone', 'f'.repeat(40), squash)],
      },
    });
    const { row } = await rowsOf(forge);
    expect(row('cez/aaaaaaaa')).toMatchObject({ class: 'merged', pr: { number: 12 } });
    expect(row('cez/bbbbbbbb')?.class).toBe('orphan');
    expect(row('cez/cccccccc')?.class).toBe('orphan');
  });

  it('keeps a branch outside cez/* to the exact tip its run\'s recorded PR merged', async () => {
    const tip = await taskBranch(root, 'feature/x', 1);
    await git(root, 'checkout', '-q', '-b', 'feature/x-later', 'feature/x');
    const later = await commit(root, 'later.txt', 'later work');
    await git(root, 'checkout', '-q', 'main');
    const squash = await commit(root, 'squash.txt', 'Squash (#20)');
    const runs = [runRecord('aaaaaaaa-1', 'done', { pullRequestUrl: 'https://github.com/acme/demo/pull/20' })];
    const inside = await rowsOf(fakeForge({ states: { 20: 'merged' }, prs: [mergedPr(20, 'feature/x', later, squash)] }).forge, runs);
    expect(inside.row('feature/x')?.class).toBe('other');
    const exact = await rowsOf(fakeForge({ states: { 20: 'merged' }, prs: [mergedPr(20, 'feature/x', tip, squash)] }).forge, runs);
    expect(exact.row('feature/x')?.class).toBe('merged');
  });

  it('needs the PR to target this base with its merge commit on the base, as a head-name proof does', async () => {
    const tip = await taskBranch(root, 'cez/aaaaaaaa', 1);
    const other = await taskBranch(root, 'cez/bbbbbbbb', 1);
    const notOnBase = await taskBranch(root, 'cez/release1', 1);
    const squash = await commit(root, 'squash.txt', 'Squash (#14)');
    const { forge } = fakeForge({
      commits: {
        [tip]: [{ ...mergedPr(14, 'fix/a', tip, squash), baseRefName: 'release' }],
        [other]: [mergedPr(15, 'fix/b', other, notOnBase)],
      },
    });
    const { row } = await rowsOf(forge);
    expect(row('cez/aaaaaaaa')?.class).toBe('orphan');
    expect(row('cez/bbbbbbbb')?.class).toBe('orphan');
  });

  it('keeps the branch when the commit lookup fails or answers in part', async () => {
    const tip = await taskBranch(root, 'cez/aaaaaaaa', 1);
    const runs = [runRecord('aaaaaaaa-1', 'done')];
    const down = await rowsOf(fakeForge({ commitsAvailable: false }).forge, runs);
    expect(down.payload.prStateKnown).toBe(false);
    expect(down.row('cez/aaaaaaaa')?.class).toBe('not-landed');
    const partial = await rowsOf(fakeForge({ commitsIncomplete: [tip] }).forge, runs);
    expect(partial.payload.prStateKnown).toBe(true);
    expect(partial.row('cez/aaaaaaaa')).toMatchObject({ class: 'not-landed', keptReason: INCOMPLETE_PR_LOOKUP });
  });
});
