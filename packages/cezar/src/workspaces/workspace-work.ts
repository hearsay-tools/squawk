/** Work an explicit worker destroy would delete (hearsay-tools/squawk#3553): uncommitted changes in
 * the worker directory, and commits on the worker branch, or only in its reflog, that no other
 * branch or remote-tracking ref reaches and whose changes no candidate ref already holds
 * (hearsay-tools/squawk#4659). The same N/C/U split the family-end rule keeps
 * (`.ai/specs/2026-07-18-worktree-retention.md` § Family end). */
import { WORKER_DESTROY_UNREACHED_MAX } from '@open-mercato/cezar-contract/delegation';
import type { WorkerDestroyWork, OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { branchKeepers, contentCandidates, contentWitness, supersedingWitness, type ContentWitness, type RefGit, type ReflogStep, type RefWitness } from '../branch-keepers.ts';
import { countPorcelainEntries } from '../git-worktree.ts';
import { entryExists } from './entry-exists.ts';
import { branchLog, workspaceGit } from './workspace-git.ts';

/** A Git call in the repository root that reports failure instead of throwing. */
export type RepoGit = RefGit;

/** The branch state the work checks read: its tip and its reflog. */
export interface BranchState { sha: string; log: { content: Buffer } }

function reflogLines(branch: BranchState): string[] {
  return branch.log.content.toString('utf8').split('\n').filter(Boolean);
}

function reflogTips(branch: BranchState): string[] {
  return reflogLines(branch).map(entry => entry.split(' ')[1] ?? '').filter(Boolean);
}

/** A reflog message Git writes when an amend or a rebase replaces the branch tip:
 * `commit (amend): …`, `rebase (finish): …`, `rebase -i (finish): …`, and a rebasing pull, which
 * carries its command line, URLs included (`pull -q --rebase https://h/r main (finish): …`). Only a
 * rebase writes `(finish)`. */
const REWRITE = /^(?:commit \(amend\)|(?:pull|rebase)\b.*? \(finish\)):/;
const SHA = /^[0-9a-f]{40,64}$/;

/** For each reflog entry, the branch's last move away from it: the newest reflog line whose old
 * side is the entry and whose new side differs. */
export function reflogSteps(branch: BranchState): Map<string, ReflogStep> {
  const steps = new Map<string, ReflogStep>();
  for (const entry of reflogLines(branch)) {
    // The message follows the last tab: a committer name may hold a tab, a message never does.
    const tab = entry.lastIndexOf('\t');
    const head = tab < 0 ? entry : entry.slice(0, tab), message = tab < 0 ? '' : entry.slice(tab + 1);
    const [old = '', next = ''] = head.split(' ');
    if (SHA.test(old) && SHA.test(next) && !/^0+$/.test(old) && old !== next) steps.set(old, { next, rewrite: REWRITE.test(message) });
  }
  return steps;
}

/** Which proofs a check runs. `content`: an explicit destroy also counts a commit as landed when a
 * candidate ref holds its changes (hearsay-tools/squawk#4659); every other caller needs a ref that
 * contains it. */
export interface LandingProof { content: boolean }

/** Proves the branch tip and each reflog entry that is not the baseline, newest first: a ref other
 * than this branch contains it, or, with `proof.content`, holds its changes since the baseline (the
 * remote default branch, its local branch, or a ref that contains the baseline, such as the parent's
 * branch, at its tip or in its history), or the branch's last move away from it kept its work in
 * a newer kept entry: an amend or a rebase that changed every path it changed, or a move to a
 * descendant (hearsay-tools/squawk#5192). The candidate refs are read only when
 * an entry needs them. */
function proveBranch(git: RefGit, workspace: OwnedWorkerWorkspace, branch: BranchState, all: boolean, landing: LandingProof) {
  const branchRef = `refs/heads/${workspace.branch}`;
  let proof: ContentWitness | undefined;
  const content: ContentWitness = async sha => {
    proof ??= contentWitness(git, workspace.baselineSha, await contentCandidates(git, workspace.baselineSha, branchRef));
    return proof(sha);
  };
  const entries = [branch.sha, ...reflogTips(branch).reverse()].filter(sha => sha !== workspace.baselineSha);
  return branchKeepers(git, entries, { branchRef, tip: branch.sha, tipKept: false, all,
    ...(landing.content ? { content, superseded: supersedingWitness(git, workspace.baselineSha, reflogSteps(branch)) } : {}) });
}

/** For the branch tip and each reflog entry that is not the baseline, a ref that keeps it, other
 * than this branch and never an alias; undefined when one has none, or when one ref is seen at two
 * tips. A tip's ref also keeps every commit under it. */
export async function keepingRefs(git: RepoGit, workspace: OwnedWorkerWorkspace, branch: BranchState, landing: LandingProof): Promise<RefWitness[] | undefined> {
  const proof = await proveBranch(git, workspace, branch, false, landing);
  return proof.unkept.length ? undefined : proof.witnesses;
}

/** The commits the branch tip or its reflog holds that nothing keeps: none when `keepingRefs`
 * keeps each entry, otherwise at least 1, with the first of them named, newest first. */
export async function unlandedCommits(git: RepoGit, workspace: OwnedWorkerWorkspace, branch: BranchState, landing: LandingProof): Promise<Pick<WorkerDestroyWork, 'commits' | 'unreached'>> {
  const proof = await proveBranch(git, workspace, branch, true, landing);
  if (!proof.unkept.length) return { commits: 0 };
  const range = [...proof.unkept, `^${workspace.baselineSha}`, ...proof.kept.map(sha => `^${sha}`), '--not', `--exclude=${workspace.branch}`, '--branches', '--remotes'];
  const counted = await git(['rev-list', '--count', ...range]);
  const listed = await git(['rev-list', `--max-count=${WORKER_DESTROY_UNREACHED_MAX}`, ...range]);
  const unreached: NonNullable<WorkerDestroyWork['unreached']> = [];
  for (const sha of listed.ok ? listed.stdout.split('\n').filter(Boolean) : []) {
    unreached.push({ sha, reflogOnly: !(await git(['merge-base', '--is-ancestor', sha, branch.sha])).ok });
  }
  const commits = counted.ok ? Number(counted.stdout.trim()) : NaN;
  // Unreachable reflog entries or an alias can leave nothing countable; the work is still unproven.
  return { commits: Number.isInteger(commits) && commits > 0 ? commits : 1, ...(unreached.length ? { unreached } : {}) };
}

/** Files with uncommitted changes in a worker directory: staged, modified, deleted or untracked;
 * ignored files do not count. Passes `--no-replace-objects` and `--ignore-submodules=none` so repo
 * config cannot hide dirty or modified submodules. Throws when Git
 * cannot read the directory. */
export async function uncommittedFiles(path: string): Promise<number> {
  const status = await workspaceGit(path, ['--no-replace-objects', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (!status.ok) throw new Error('Owned workspace Git status failed');
  return countPorcelainEntries(status.stdout);
}

/** The work an explicit destroy or reclaim would delete now, or undefined when there is none.
 * With `removeBranch: false` (directory-only reclaim), checks uncommitted files only because the
 * kept branch holds commits (E4 Decision 3). Reads only; the checked removal repeats it under the
 * worktree mutation lock. Throws when Git cannot answer. */
export async function workspaceWork(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  options: { removeBranch?: boolean } = {},
): Promise<WorkerDestroyWork | undefined> {
  const files = await entryExists(workspace.path) ? await uncommittedFiles(workspace.path) : 0;
  if (options.removeBranch === false) {
    return files ? { uncommittedFiles: files, commits: 0 } : undefined;
  }
  const tip = await workspaceGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', `refs/heads/${workspace.branch}^{commit}`]);
  const sha = tip.ok ? tip.stdout.trim() : '';
  const commits = sha ? await unlandedCommits(args => workspaceGit(repoRoot, args), workspace, { sha, log: await branchLog(repoRoot, workspace) }, { content: true }) : { commits: 0 };
  return files || commits.commits ? { uncommittedFiles: files, ...commits } : undefined;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The unreached commits a refusal names: short SHAs, reflog-only ones marked, and how many more. */
function namedCommits(work: WorkerDestroyWork): string {
  const named = (work.unreached ?? []).map(({ sha, reflogOnly }) => `${sha.slice(0, 9)}${reflogOnly ? ' (reflog only)' : ''}`);
  if (!named.length) return '';
  const more = work.commits - named.length;
  return ` (${named.join(', ')}${more > 0 ? ` and ${more} more` : ''})`;
}

/** The refusal that names the work and both ways forward. */
export function describeWork(workerId: string, work: WorkerDestroyWork): string {
  const parts = [
    ...(work.uncommittedFiles ? [count(work.uncommittedFiles, 'uncommitted file', 'uncommitted files')] : []),
    ...(work.commits ? [`${count(work.commits, 'commit', 'commits')} no other branch reaches or holds${namedCommits(work)}`] : []),
  ];
  return `Worker ${workerId.slice(0, 8)} holds work destroy would delete: ${parts.join(' and ')}. ` +
    (work.commits ? 'Fetch first if the commits landed upstream. ' : '') +
    'Land or commit what you need and rerun destroy, or rerun destroy with --discard-work to delete it';
}
