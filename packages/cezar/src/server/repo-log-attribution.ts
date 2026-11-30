/**
 * Task attribution of base-branch commits for the Git view's log (issue 08 §B5). Moved verbatim
 * out of the branch classifier.
 */
import { refNumberFromUrl } from '@open-mercato/cezar-contract/run-search';
import type { LogEntryWithParents } from '../core/git.ts';
import type { BranchOwner } from '../runs/branch-owners.ts';
import { git } from './repo-branch-git.ts';
import { runBranch } from './repo-branches.ts';

export interface LogSource { runId: string; title: string; prNumber: number | null }

const MERGE_PR = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/;
const MERGE_BRANCH = /^Merge (?:remote-tracking )?branch '([^']+)'/;
const SQUASH_PR = /\(#(\d+)\)\s*$/;

/**
 * Best-effort task attribution for base-branch commits (issue 08 §B5). A merge commit maps its
 * second parent to a run by `branch` (through any ref still pointing at it, else the branch its
 * subject names); a squash commit maps its trailing `(#123)` to a run by `pullRequestUrl`.
 * Commits nothing maps stay unattributed — `null` in the returned list, never a guess.
 */
export async function attributeLog(
  root: string,
  entries: readonly LogEntryWithParents[],
  runs: readonly BranchOwner[],
): Promise<Array<LogSource | null>> {
  if (runs.length === 0) return entries.map(() => null);
  const byBranch = new Map<string, BranchOwner>();
  const byPr = new Map<number, BranchOwner>();
  for (const run of runs) {
    const branch = runBranch(run);
    if (branch) byBranch.set(branch, run);
    const n = run.pullRequestUrl ? refNumberFromUrl(run.pullRequestUrl) : null;
    if (n !== null) byPr.set(n, run);
  }
  // One scan, shared by every entry: the entries are attributed concurrently, so the cache holds
  // the PROMISE — a map published before it was filled let later merge rows read it empty.
  let tips: Promise<Map<string, string[]>> | undefined;
  const refsAt = async (sha: string): Promise<string[]> => {
    tips ??= git(root, ['for-each-ref', '--format=%(objectname) %(refname:lstrip=2)', 'refs/heads', 'refs/remotes']).then((res) => {
      const map = new Map<string, string[]>();
      for (const line of res.stdout.split('\n')) {
        const [objectname, ref = ''] = line.split(' ');
        if (objectname && ref) map.set(objectname, [...(map.get(objectname) ?? []), ref.replace(/^[^/]+\/(?=cez\/)/, '')]);
      }
      return map;
    });
    return (await tips).get(sha) ?? [];
  };
  const source = (run: BranchOwner, prNumber: number | null): LogSource => ({
    runId: run.id,
    title: run.title ?? run.id,
    prNumber: prNumber ?? (run.pullRequestUrl ? refNumberFromUrl(run.pullRequestUrl) : null),
  });
  return Promise.all(
    entries.map(async (entry) => {
      const mergePr = MERGE_PR.exec(entry.subject);
      const prNumber = mergePr ? Number(mergePr[1]) : null;
      if (entry.parents.length >= 2) {
        // What the merge itself recorded comes first — the PR a task opened, then the branch the
        // subject names. A ref at the second parent is only a fallback: a later task branched at
        // that tip points there too, without having produced any of the work.
        if (prNumber !== null && byPr.has(prNumber)) return source(byPr.get(prNumber) as BranchOwner, prNumber);
        const named = mergePr?.[2] ?? MERGE_BRANCH.exec(entry.subject)?.[1];
        const run = named ? byBranch.get(named.replace(/^origin\//, '')) : undefined;
        if (run) return source(run, prNumber);
        for (const ref of await refsAt(entry.parents[1] as string)) {
          const atTip = byBranch.get(ref);
          if (atTip) return source(atTip, prNumber);
        }
        return null;
      }
      const squash = SQUASH_PR.exec(entry.subject);
      if (squash) {
        const run = byPr.get(Number(squash[1]));
        if (run) return source(run, Number(squash[1]));
      }
      return null;
    }),
  );
}
