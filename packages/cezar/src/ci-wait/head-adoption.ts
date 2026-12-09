import { runGit } from '../git-command.ts';

const SHA_RE = /^[0-9a-f]{40}$/i;
const GIT_TIMEOUT_MS = 5_000;
const PUSH_RECORD_TTL_MS = 5 * 60_000;

/**
 * In-memory record of PR numbers pushed via cockpit routes (`branchPushed`) so safe head adoption
 * recognizes cockpit-initiated pushes even if a worktree check races or runs remotely.
 */
const pushedPrs = new Map<string, number>();

function pushKey(repository: string, prNumber: number): string {
  return `${repository.toLowerCase()}#${prNumber}`;
}

export function recordBranchPushed(repository: string, prNumbers: readonly number[], now = Date.now()): void {
  for (const num of prNumbers) {
    if (Number.isInteger(num) && num > 0) pushedPrs.set(pushKey(repository, num), now);
  }
}

export function wasBranchPushed(repository: string, prNumber: number, now = Date.now()): boolean {
  const key = pushKey(repository, prNumber);
  const at = pushedPrs.get(key);
  if (at === undefined) return false;
  if (now - at > PUSH_RECORD_TTL_MS) {
    pushedPrs.delete(key);
    return false;
  }
  return true;
}

export function clearRecordedBranchPushes(): void {
  pushedPrs.clear();
}

/** Check `git merge-base --is-ancestor <remoteHeadSha> HEAD` in `worktreeDir` using argv (never shell). */
export async function isGitAncestor(
  worktreeDir: string,
  remoteHeadSha: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!worktreeDir || !SHA_RE.test(remoteHeadSha)) return false;
  try {
    await runGit(['merge-base', '--is-ancestor', remoteHeadSha, 'HEAD'], {
      cwd: worktreeDir,
      timeout: GIT_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

export interface HeadAdoptionCheckInput {
  repository: string;
  prNumber: number;
  remoteHeadSha: string;
  prHeadRefName?: string | undefined;
  isCrossRepository?: boolean | undefined;
  runBranch?: string | undefined;
  worktreeDir?: string | undefined;
  now?: number;
  signal?: AbortSignal;
  isAncestor?: (worktreeDir: string, sha: string, signal?: AbortSignal) => Promise<boolean>;
}

/**
 * Safe head adoption (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §4, Decision D7):
 * silently adopt a new remote `headSha` only when BOTH hold:
 * 1. The PR is not a cross-repository fork PR and its head ref equals the run's own branch.
 * 2. `git merge-base --is-ancestor <remote> HEAD` succeeds in the task worktree, OR a push was
 *    recorded via `branchPushed`.
 */
export async function canAdoptRemoteHead(input: HeadAdoptionCheckInput): Promise<boolean> {
  if (input.isCrossRepository === true) return false;
  if (!input.runBranch || !input.prHeadRefName || input.prHeadRefName !== input.runBranch) return false;
  // When a local task worktree exists, always prove commit ancestry so an unrelated remote push
  // within the TTL window is never silently adopted; fall back to `branchPushed` only without a worktree.
  if (input.worktreeDir) {
    const check = input.isAncestor ?? isGitAncestor;
    return check(input.worktreeDir, input.remoteHeadSha, input.signal);
  }
  return wasBranchPushed(input.repository, input.prNumber, input.now);
}
