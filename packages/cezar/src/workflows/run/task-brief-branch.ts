import { AUTOSAVE_SUBJECT_PREFIX } from '../../autosave-commit.ts';
import { git } from '../../git-command.ts';
import { isSafeGitRef } from '../../git-refs.ts';
import type { RunRecord } from '../../runs/store.ts';
import { taskWorkspaceOf } from '../../runs/task-workspace.ts';
import { UNAVAILABLE, type Fact } from './task-facts.ts';

export type BriefBranch =
  /** The task has no branch of its own: it works in its parent's or in the project checkout, or none was made. */
  | { kind: 'shared' } | { kind: 'project' } | { kind: 'none' }
  | { kind: 'deleted'; name: string } | { kind: typeof UNAVAILABLE; name: string }
  | {
    kind: 'present'; name: string; head: string;
    commits: Fact<{ ahead: number; autosaves: number; subjects: string[] }>;
    /** `git diff --shortstat`; empty when nothing changed. */
    diffstat: Fact<string>;
  };

/** Read from the branch ref in the project repository, so a removed worktree changes nothing. */
export async function readBriefBranch(repoRoot: string, run: RunRecord, limits: { subjects: number; ms: number }): Promise<BriefBranch> {
  const workspace = taskWorkspaceOf(run);
  if (workspace.kind !== 'owned') return { kind: workspace.kind };
  const name = workspace.branch ?? run.branch;
  if (name === undefined) return { kind: 'none' };
  const read = (...args: string[]) => git(repoRoot, args, { timeout: limits.ms });
  const ref = `refs/heads/${name}`;
  const refs = await read('for-each-ref', '--format=%(objectname) %(refname)', ref);
  if (!refs.ok) return { kind: UNAVAILABLE, name };
  const head = refs.stdout.split('\n').find(row => row.endsWith(` ${ref}`))?.split(' ', 1)[0];
  if (!head) return { kind: 'deleted', name };

  const base = workspace.baselineSha ?? run.baseBranch;
  if (base === undefined || !isSafeGitRef(base)) return { kind: 'present', name, head, commits: UNAVAILABLE, diffstat: UNAVAILABLE };
  const range = `${base}..${head}`;
  const [ahead, autosaves, subjects, stat] = await Promise.all([
    read('rev-list', '--count', range, '--'),
    read('rev-list', '--count', '--basic-regexp', `--grep=^${AUTOSAVE_SUBJECT_PREFIX}`, range, '--'),
    read('log', `--max-count=${limits.subjects}`, '--format=%h %s', range, '--'),
    read('diff', '--shortstat', '--no-ext-diff', '--no-textconv', `${base}...${head}`, '--'),
  ]);
  return {
    kind: 'present', name, head,
    commits: ahead.ok && autosaves.ok && subjects.ok
      ? { ahead: Number(ahead.stdout), autosaves: Number(autosaves.stdout), subjects: subjects.stdout.split('\n').filter(Boolean) }
      : UNAVAILABLE,
    diffstat: stat.ok ? stat.stdout.trim() : UNAVAILABLE,
  };
}
