import type { Home } from '../home/home.ts';
/**
 * Server-owned branch classification and cleanup policy. Reclassify before deletion:
 * active/other are protected; merged/empty allow bulk; not-landed/orphan require one typed
 * confirmation. Forge failure leaves ancestry evidence with unknown PR state.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import type { BranchClass, BranchPrState, RepoBranchCountsResponse, RepoBranchEntry, RepoBranchesResponse } from '@open-mercato/cezar-contract';
import { git } from './repo-branch-git.ts';
import { isSafeGitRef } from '../git-refs.ts';
import { withWorktreeMutation, type WorktreeGitResult } from '../git-worktree-lock.ts';
import { branchesInUse, ownedCleanupProtection, parseShortstat, retainingRef } from '../git-worktree.ts';
import { loadConfig } from '../config.ts';
import type { BranchOwner } from '../runs/branch-owners.ts';
import type { RunStatus } from '../runs/store.ts';
import type { RunQueries } from '../runs/ports.ts';
import type { RunManager } from '../workflows/run.ts';
import { refNumberFromUrl } from '@open-mercato/cezar-contract/run-search';
import { getBranches, getRepoInfo, type LogEntryWithParents } from '../core/git.ts';
import type { BranchForge, BranchPrChecks, ForgePr } from './repo-branch-forge.ts';
import { isAutosaveMessage } from '../autosave-commit.ts';

export { projectBranchForge, type BranchForge, type ForgePr } from './repo-branch-forge.ts';

const TASK_PREFIX = 'cez/';
const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'failed', 'cancelled']);
const FULL_SHA = /^[0-9a-f]{40}$/;

// ---- classification ------------------------------------------------------------------------

export interface ClassifyInput {
  /** Repository top level (`RepoInfo.root`). */
  root: string;
  /** Every run that owns a branch (`store.queries.listBranchOwners`): the few fields read here. */
  runs: readonly BranchOwner[];
  /** The run manager's liveness — a run can be live while its record still says `done`. */
  isActive: (runId: string) => boolean;
  /** `config.baseBranch`, when the repo sets one. */
  configuredBase?: string | undefined;
  /** The main checkout's branch (`RepoInfo.branch`). */
  currentBranch: string;
  /** Whether the repo has a remote at all; without one the forge is not asked. */
  hasRemote: boolean;
  forge: BranchForge;
  /** Claims the runs owning a branch for the length of its delete, or returns null when one is in
   *  use (`RunManager.claimForBranchCleanup`). Absent, a delete trusts the classification alone. */
  claimRuns?: (runIds: readonly string[]) => (() => void) | null;
}

/** The project a classification reads: its root, its runs and the run manager's liveness. */
export interface ClassifyProject {
  root: string;
  home: Home;
  store: { readonly queries: Pick<RunQueries, 'listBranchOwners'> };
  manager: Pick<RunManager, 'isActive' | 'claimForBranchCleanup'>;
}

/** What the branch classifier reads for one project, or null outside a repository. */
export async function classifyInputFor(project: ClassifyProject, forge: BranchForge): Promise<ClassifyInput | null> {
  const info = await getRepoInfo(project.root);
  if (!info) return null;
  const config = await loadConfig(project.root, project.home);
  return {
    root: info.root,
    runs: project.store.queries.listBranchOwners(),
    isActive: (id) => project.manager.isActive(id),
    configuredBase: config.baseBranch,
    currentBranch: info.branch,
    hasRemote: Boolean(info.remote),
    forge,
    claimRuns: (ids) => project.manager.claimForBranchCleanup(ids),
  };
}

export interface Classification {
  payload: RepoBranchesResponse;
  /** The base as a commit, or null when it did not resolve (everything is then "not on base"). */
  baseSha: string | null;
  /** The fully qualified ref `baseSha` was read from, or null for a pinned sha — what a delete
   *  verifies is unchanged in the same ref transaction. */
  baseFullRef: string | null;
  /** Branch name → tip sha at classification time. */
  tips: Map<string, string>;
  /** Receipt-owned branches whose receipt no longer keeps them in use (`releasedReceiptBranches`). */
  released: ReadonlyMap<string, ReleasedBranch>;
}

/** `symbolic`: the ref is an alias (`git symbolic-ref`) for another, so its name is not what a
 *  delete would remove. */
interface HeadRow { name: string; sha: string; at: string; subject: string; symbolic: boolean }

async function localHeads(root: string): Promise<HeadRow[]> {
  const res = await git(root, [
    'for-each-ref',
    'refs/heads',
    '--format=%(refname:lstrip=2)%00%(objectname)%00%(committerdate:iso-strict)%00%(symref)%00%(subject)',
  ]);
  if (!res.ok) return [];
  return res.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name = '', sha = '', at = '', symref = '', ...rest] = line.split('\0');
      return { name, sha, at, subject: rest.join('\0'), symbolic: symref !== '' };
    })
    .filter((row) => row.name && row.sha);
}

/** Commits on each branch that the base cannot reach (`ahead`) and on the base that the branch
 *  cannot reach (`behind`). One `for-each-ref` on git ≥ 2.41 (`%(ahead-behind:…)`); a
 *  `rev-list --left-right --count` per branch otherwise. */
type Counts = { ahead: number; behind: number };

async function aheadCounts(root: string, heads: HeadRow[], baseSha: string | null): Promise<Map<string, Counts>> {
  const out = new Map<string, Counts>();
  if (baseSha) {
    const batch = await git(root, ['for-each-ref', 'refs/heads', `--format=%(refname:lstrip=2)%00%(ahead-behind:${baseSha})`]);
    if (batch.ok) {
      for (const line of batch.stdout.split('\n')) {
        const [name, counts = ''] = line.split('\0');
        const [ahead, behind] = counts.split(' ').map((part) => (part === '' ? Number.NaN : Number(part)));
        if (name && Number.isFinite(ahead) && Number.isFinite(behind)) out.set(name, { ahead: ahead as number, behind: behind as number });
      }
    }
  }
  await Promise.all(
    heads
      .filter((head) => !out.has(head.name))
      .map(async (head) => out.set(head.name, await revListCounts(root, head.sha, baseSha))),
  );
  return out;
}

/** One branch's counts from `rev-list`. Without a base, everything on the branch is ahead. An
 *  unreadable count is never "0" — an ahead of 0 would read as merged and become bulk-deletable. */
async function revListCounts(root: string, tip: string, baseSha: string | null): Promise<Counts> {
  const unreadable = { ahead: Number.POSITIVE_INFINITY, behind: Number.POSITIVE_INFINITY };
  if (!baseSha) {
    const res = await git(root, ['rev-list', '--count', tip]);
    const n = res.ok && res.stdout.trim() !== '' ? Number(res.stdout.trim()) : Number.NaN;
    return Number.isFinite(n) ? { ahead: n, behind: 0 } : unreadable;
  }
  const res = await git(root, ['rev-list', '--left-right', '--count', `${baseSha}...${tip}`]);
  const [behind, ahead] = res.ok ? res.stdout.trim().split(/\s+/).map(Number) : [];
  return Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead: ahead as number, behind: behind as number } : unreadable;
}

/** Whether a worktree uses a branch, by git's own `branch -D` guard; every branch when the
 *  registrations cannot be read. */
async function checkedOutBranches(root: string): Promise<(name: string) => boolean> {
  const inUse = await branchesInUse((args) => git(root, args));
  return inUse ? (name) => inUse.has(name) : () => true;
}

/** The branch a run owns: its recorded `branch`, or `cez/<id8>` for an old worktree run — the
 *  store's `branch` column already says which (`encodeRunRow`). */
function runBranch(run: BranchOwner): string | undefined {
  return run.branch;
}

/** A receipt-owned branch its receipt no longer keeps in use (hearsay-tools/squawk#911), and the
 *  refs that keep the commits its reflog recorded. */
type ReleasedBranch = { orphan: boolean; witnesses: Array<{ ref: string; sha: string }>; reflog: string };

/**
 * The receipt-owned branches whose receipt no longer keeps them in use: every run that owns one is
 * a worker of an ended family, or no run owns it (an orphan receipt), and every commit its reflog
 * recorded is under its tip or on another ref. Those classify like any task branch, except that an
 * orphan's landed branch stays in use: only the owned-workspace removal deletes it, after it reads
 * the run store again. Deleting a branch drops its reflog, so a reflog commit nothing else keeps
 * leaves the branch protected.
 */
async function releasedReceiptBranches(root: string, protection: { branches: ReadonlySet<string> },
  runsByBranch: ReadonlyMap<string, BranchOwner[]>, heads: readonly HeadRow[]): Promise<Map<string, ReleasedBranch>> {
  const released = new Map<string, ReleasedBranch>();
  await Promise.all(heads.map(async (head) => {
    if (head.symbolic || !protection.branches.has(head.name)) return;
    const owners = runsByBranch.get(head.name) ?? [];
    if (!owners.every((run) => run.endedWorker)) return;
    const proof = await reflogWitnesses(root, head.name, head.sha);
    if (proof) released.set(head.name, { orphan: owners.length === 0, ...proof });
  }));
  return released;
}

/** One `verify` line per ref: git refuses two updates of one ref in a transaction. Null when one ref
 *  was read at two tips, so no single state of it keeps every commit. */
function verifiedRefs(refs: ReadonlyArray<{ ref: string; sha: string }>): string[] | null {
  const tips = new Map<string, string>();
  for (const { ref, sha } of refs) {
    if (tips.has(ref) && tips.get(ref) !== sha) return null;
    tips.set(ref, sha);
  }
  return [...tips].map(([ref, sha]) => `verify ${ref} ${sha}`);
}

/** The `verify` lines of one branch delete: `refs`, and a released receipt-owned branch's reflog
 *  witnesses once its reflog is still the one its proof read, read last before the transaction.
 *  Null when that reflog changed or could not be read, or a ref would be verified at two tips. */
async function deleteVerifies(run: (args: string[]) => Promise<WorktreeGitResult>, name: string,
  proven: ReleasedBranch | undefined, refs: ReadonlyArray<{ ref: string; sha: string }>): Promise<string[] | null> {
  if (proven) {
    const last = await readReflog(run, name);
    if (!last.ok || last.stdout !== proven.reflog) return null;
  }
  return verifiedRefs([...refs, ...(proven?.witnesses ?? [])]);
}

/** An orphan receipt's landed branch stays in use: the owned-workspace removal deletes it. */
function keepOrphanLandedBranches(drafts: Draft[], released: ReadonlyMap<string, ReleasedBranch>): void {
  for (const d of drafts) if (released.get(d.head.name)?.orphan && (d.cls === 'merged' || d.cls === 'empty')) d.cls = 'active';
}

/** The reflog of `branch` as read, and for each entry not under `tip` another branch or
 *  remote-tracking ref that contains it; null when one has none, or when one ref is seen at two tips. */
async function reflogWitnesses(root: string, branch: string, tip: string): Promise<Pick<ReleasedBranch, 'witnesses' | 'reflog'> | null> {
  const log = await readReflog((args) => git(root, args), branch);
  if (!log.ok) return null;
  const refs = new Map<string, string>();
  for (const sha of new Set(log.stdout.split('\n').filter(Boolean))) {
    if (sha === tip || (await git(root, ['merge-base', '--is-ancestor', sha, tip])).ok) continue;
    const witness = await retainingRef((args) => git(root, args), sha, new Set([`refs/heads/${branch}`]));
    if (!witness || (refs.has(witness.ref) && refs.get(witness.ref) !== witness.sha)) return null;
    refs.set(witness.ref, witness.sha);
  }
  return { reflog: log.stdout, witnesses: [...refs].map(([ref, sha]) => ({ ref, sha })) };
}

function readReflog(run: (args: string[]) => Promise<WorktreeGitResult>, branch: string): Promise<WorktreeGitResult> {
  return run(['reflog', 'show', '--format=%H', `refs/heads/${branch}`]);
}

function isFinished(run: BranchOwner): boolean {
  return FINISHED.has(run.status) || run.archived === true || run.endedWorker === true;
}

function creationSha(sha: string, subject: string): string | null {
  return sha && subject.startsWith('branch: Created from ') ? sha : null;
}

/** Refs per bulk reflog read: keeps the argument list far under any platform's limit. */
const REFLOG_CHUNK = 256;

/**
 * Where each run forked: a pinned sha, or the branch's creation entry in its reflog. Only an entry
 * git wrote as a creation counts: once older entries expire, the oldest SURVIVING one can be a task
 * commit, and reading that as the fork point would call committed work "empty".
 *
 * One `git log -g` per chunk of branches, never one per branch (hearsay-tools/cezarion#2029). git
 * walks every named reflog and prints each entry once, in date order, so entries are matched by
 * their `refs/heads/<name>@{n}` selector, and the oldest is the highest `n`. A ref with no reflog
 * prints nothing: no fork point. A chunk that fails (a branch deleted since it was listed) is read
 * again one branch at a time, and a single branch that still fails has no fork point.
 */
export async function forkPoints(
  root: string,
  wanted: ReadonlyArray<{ run: BranchOwner; branch: string }>,
  chunkSize = REFLOG_CHUNK,
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const walk: Array<{ run: BranchOwner; branch: string }> = [];
  for (const item of wanted) {
    if (item.run.baseBranch && FULL_SHA.test(item.run.baseBranch)) out.set(item.branch, item.run.baseBranch);
    else walk.push(item);
  }
  const chunks: Array<typeof walk> = [];
  for (let i = 0; i < walk.length; i += chunkSize) chunks.push(walk.slice(i, i + chunkSize));
  await Promise.all(chunks.map(async (chunk) => {
    const res = await git(root, ['log', '-g', '--format=%gD%x1f%H%x1f%gs', ...chunk.map((item) => `refs/heads/${item.branch}`), '--']);
    if (!res.ok && chunk.length > 1) {
      for (const [branch, fork] of await forkPoints(root, chunk, 1)) out.set(branch, fork);
      return;
    }
    const oldest = new Map<string, { n: number; sha: string; subject: string }>();
    for (const line of res.stdout.split('\n')) {
      const [selector = '', sha = '', ...rest] = line.split('\x1f');
      // `@{` cannot appear in a ref name, so the last one starts the selector's index. The index
      // form is git's default; only an explicit `--date` prints a date there.
      const at = selector.lastIndexOf('@{');
      const n = Number(selector.slice(at + 2, -1));
      if (at < 0 || !selector.startsWith('refs/heads/') || !Number.isInteger(n)) continue;
      const branch = selector.slice('refs/heads/'.length, at);
      const seen = oldest.get(branch);
      if (!seen || n > seen.n) oldest.set(branch, { n, sha, subject: rest.join('\x1f') });
    }
    for (const { branch } of chunk) {
      const entry = oldest.get(branch);
      out.set(branch, entry ? creationSha(entry.sha, entry.subject) : null);
    }
  }));
  return out;
}

/** A resolved base: the name shown, the fully qualified ref a delete verifies (null for a pinned
 *  sha or no base), its commit, and the branch name a merged PR must target (null when no PR can
 *  target it: a sha, a detached checkout, no base). */
interface ResolvedBase { ref: string; fullRef: string | null; sha: string | null; prBase: string | null }

/**
 * The base as a FULLY QUALIFIED ref and its commit. `freshestBaseRef`'s rule (origin/<base> when
 * the local branch is behind it), but never through an unqualified name: git resolves `main` to a
 * tag `refs/tags/main` before `refs/heads/main`, and a tag at an unlanded tip would make its work
 * read as merged — bulk-deletable. A pinned sha stays a sha.
 */
async function resolveBase(root: string, base: string): Promise<ResolvedBase> {
  const at = async (ref: string) => {
    const res = await git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    return res.ok ? res.stdout.trim() || null : null;
  };
  const none = { ref: base, fullRef: null, sha: null, prBase: null };
  if (FULL_SHA.test(base)) return { ...none, sha: await at(base) };
  // A detached main checkout with no configured base: `RepoInfo.branch` is the literal `HEAD`, which
  // names no branch. The base is then the checkout's commit, and a delete verifies HEAD still holds
  // it (`--no-deref`: a HEAD switched back onto a branch is symbolic again, and refuses).
  if (base === 'HEAD') {
    const sha = (await git(root, ['symbolic-ref', '-q', 'HEAD'])).ok ? null : await at('HEAD');
    return { ...none, ref: 'HEAD', fullRef: sha ? 'HEAD' : null, sha };
  }
  if (!isSafeGitRef(base)) return none;
  const name = base.startsWith('origin/') ? base.slice('origin/'.length) : base;
  // A symbolic base is an alias for some other branch — possibly one about to be deleted — and a
  // `--no-deref` verify of the alias protects nothing it points at. It resolves to nothing, so
  // every branch reads "not on base": the safe direction.
  const direct = async (ref: string) => ((await git(root, ['symbolic-ref', '-q', ref])).ok ? null : at(ref));
  const local = base.startsWith('origin/') ? null : await direct(`refs/heads/${name}`);
  const remote = await direct(`refs/remotes/origin/${name}`);
  // Exits 0 iff local is equal to or ahead of origin — local then carries unpushed base commits.
  if (local && (!remote || (await git(root, ['merge-base', '--is-ancestor', remote, local])).ok)) {
    return { ref: name, fullRef: `refs/heads/${name}`, sha: local, prBase: name };
  }
  if (remote) return { ref: `origin/${name}`, fullRef: `refs/remotes/origin/${name}`, sha: remote, prBase: name };
  if (base === 'origin' || base === 'origin/HEAD') return remoteDefault(root, base, at);
  return none;
}

/**
 * `origin` (or `origin/HEAD`) as a base: what git itself reads it as when a worktree forks from it
 * (`resolveBaseRef`), the branch `refs/remotes/origin/HEAD` points at. The alias is read once and
 * its TARGET is the base, so a delete verifies the concrete ref, never the alias. A ref git would
 * pick before the alias (`refs/origin`, a tag `origin`) makes the name ambiguous: no base, so
 * nothing reads as merged (hearsay-tools/cezarion#2268).
 */
async function remoteDefault(root: string, base: string, at: (ref: string) => Promise<string | null>): Promise<ResolvedBase> {
  const none = { ref: base, fullRef: null, sha: null, prBase: null };
  if (base === 'origin' && ((await at('refs/origin')) || (await at('refs/tags/origin')))) return none;
  const alias = await git(root, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const target = alias.ok ? alias.stdout.trim() : '';
  const name = target.startsWith('refs/remotes/origin/') ? target.slice('refs/remotes/origin/'.length) : '';
  if (!name || name === 'HEAD' || !isSafeGitRef(name)) return none;
  if ((await git(root, ['symbolic-ref', '-q', target])).ok) return none;
  const sha = await at(target);
  return sha ? { ref: `origin/${name}`, fullRef: target, sha, prBase: name } : none;
}

/** The PR a row SHOWS: one at the branch's current tip first, then an open one, then the newest.
 *  A reused branch keeps its old merged PR in the list; showing that over the open PR carrying the
 *  current work would file the row under "No pull request" and offer a duplicate. Display only —
 *  the `merged` verdict reads every PR on its own terms. */
function pickPr(prs: ForgePr[], tip: string): ForgePr | null {
  const rank = (pr: ForgePr) =>
    (pr.headRefOid === tip ? 4 : 0) + (pr.state === 'open' || pr.state === 'draft' ? 2 : pr.state === 'merged' ? 1 : 0);
  return [...prs].sort((a, b) => rank(b) - rank(a) || b.number - a.number)[0] ?? null;
}

/** Three-dot diff stats by repository, attribute state, base sha and tip sha. The diff pins the
 *  options a checkout's config can change for a commit-to-commit stat (rename detection and its
 *  limit, at git's default of 1000, the algorithm, external and textconv drivers). The attribute
 *  files git reads (`info/attributes`, the root `.gitattributes`, the global attributes file) are
 *  part of the key, and an entry expires after `DIFF_STAT_TTL_MS`, which bounds what no key part
 *  sees, such as a nested `.gitattributes`. Bounded, oldest first out. */
const DIFF_STAT_CACHE_MAX = 5_000;
const DIFF_STAT_TTL_MS = 5 * 60_000;
const diffStatCache = new Map<string, { at: number; value: NonNullable<RepoBranchEntry['diffStat']> }>();
const DIFF_STAT_ARGS = ['diff', '--shortstat', '--find-renames', '-l1000', '--diff-algorithm=myers', '--no-ext-diff', '--no-textconv'];

/** A hash of the attribute files that decide how a path diffs in this checkout. */
async function attributeState(root: string): Promise<string> {
  const [local, global] = await Promise.all([
    git(root, ['rev-parse', '--git-path', 'info/attributes']),
    git(root, ['config', '--path', '--get', 'core.attributesFile']),
  ]);
  const files = [
    local.ok ? resolvePath(root, local.stdout.trim()) : '',
    joinPath(root, '.gitattributes'),
    global.ok ? global.stdout.trim() : joinPath(process.env.XDG_CONFIG_HOME || joinPath(homedir(), '.config'), 'git', 'attributes'),
  ];
  const contents = await Promise.all(files.map((file) => readFile(file, 'utf8').catch(() => '')));
  return createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

/** The diff stat of `<baseSha>...<tip>` in `root`. The attribute state is read once per reader,
 *  that is once per scan, and only when a stat is asked for. */
function diffStatReader(root: string, baseSha: string | null): (tip: string) => Promise<RepoBranchEntry['diffStat']> {
  let state: Promise<string> | undefined;
  return async (tip) => {
    if (!baseSha) return null;
    state ??= attributeState(root);
    const key = `${root}\0${await state}\0${baseSha}\0${tip}`;
    const hit = diffStatCache.get(key);
    if (hit && Date.now() - hit.at < DIFF_STAT_TTL_MS) return hit.value;
    const res = await git(root, [...DIFF_STAT_ARGS, `${baseSha}...${tip}`]);
    if (!res.ok) return null;
    const stat = parseShortstat(res.stdout);
    const value = { additions: stat.adds, deletions: stat.dels };
    diffStatCache.delete(key);
    diffStatCache.set(key, { at: Date.now(), value });
    if (diffStatCache.size > DIFF_STAT_CACHE_MAX) diffStatCache.delete(diffStatCache.keys().next().value as string);
    return value;
  };
}

/** `workTip`: the commit a merged PR must contain, the tip under any trailing autosave commits. */
interface Draft { head: HeadRow; run?: BranchOwner; cls: BranchClass | null; ahead: number; behind: number; workTip: string }

/**
 * The work tip of each row whose tip is an autosave commit: the newest commit under the autosave
 * commits on top of it (first parents, off the base). Squawk's autosaves keep what an agent left
 * uncommitted, so a task whose PR merged before its last turn ended still has them on top of the
 * merged head. A branch with no commit of its own under its autosaves keeps its tip: those
 * autosaves are its only work. One `git log` per chunk of branches.
 */
async function autosaveWorkTips(root: string, rows: Draft[], baseSha: string | null): Promise<void> {
  const tails = baseSha ? rows.filter((d) => isAutosaveMessage(d.head.subject)) : [];
  for (let i = 0; i < tails.length; i += REFLOG_CHUNK) {
    const chunk = tails.slice(i, i + REFLOG_CHUNK);
    const res = await git(root, ['log', '--no-show-signature', '--first-parent', '--format=%H%x1f%P%x1f%B%x1e', ...chunk.map((d) => d.head.sha), '--not', baseSha as string, '--']);
    if (!res.ok) continue;
    const commits = new Map<string, { parents: string[]; autosave: boolean }>();
    for (const entry of res.stdout.split('\x1e')) {
      const [sha = '', parents = '', message = ''] = entry.replace(/^\n/, '').split('\x1f');
      if (sha) commits.set(sha, { parents: parents.split(' ').filter(Boolean), autosave: isAutosaveMessage(message) });
    }
    for (const d of chunk) {
      let at = d.head.sha;
      for (let commit = commits.get(at); commit?.autosave && commit.parents.length === 1; commit = commits.get(at)) at = commit.parents[0] as string;
      if (commits.has(at)) d.workTip = at;
    }
  }
}

const settled = (state: BranchPrState | undefined) => state === 'merged' || state === 'closed';

async function recordedPrs(input: ClassifyInput, taskRows: Draft[]) {
  const created = new Map<number, { url: string; branch: string }>();
  const needList: Draft[] = [];
  for (const d of taskRows) {
    const url = d.run?.pullRequestUrl;
    const n = url ? refNumberFromUrl(url) : null;
    if (url && n !== null) created.set(n, { url, branch: d.head.name });
    else needList.push(d);
  }
  const states = created.size > 0
    ? await input.forge.prStates(input.root, [...created.keys()])
    : { available: true, states: {} as Record<number, BranchPrState> };
  const prByBranch = new Map<string, RepoBranchEntry['pr']>();
  for (const [n, { url, branch }] of created) {
    const state = states.states[n];
    if (state) prByBranch.set(branch, { number: n, url, state });
  }
  return { created, needList, prByBranch, available: states.available };
}

function selectDisplayedPrs(rows: Draft[], byHead: Map<string, ForgePr[]>, prByBranch: Map<string, RepoBranchEntry['pr']>) {
  for (const d of rows) {
    const pr = pickPr(byHead.get(d.head.name) ?? [], d.head.sha);
    const recorded = prByBranch.get(d.head.name);
    // A recorded PR is replaced only by one that is open, or that sits at the current tip.
    if (!pr || (recorded && pr.number !== recorded.number && pr.headRefOid !== d.head.sha && settled(pr.state))) continue;
    prByBranch.set(d.head.name, { number: pr.number, url: pr.url, state: pr.state });
  }
}

/** The PRs that may prove a row landed: those of its head name, and those that contain its work
 *  tip under any head name. */
function candidatePrs(d: Draft, byHead: Map<string, ForgePr[]>, byCommit: ReadonlyMap<string, ForgePr[]>): ForgePr[] {
  const prs = new Map<number, ForgePr>();
  for (const pr of [...(byHead.get(d.head.name) ?? []), ...(byCommit.get(d.workTip) ?? [])]) prs.set(pr.number, pr);
  return [...prs.values()];
}

/** Each branch's merged PRs that prove its work landed: the PR targets `prBase`, its head is the
 *  work tip or, for a task branch, contains it, and its merge commit is on the base as read. A
 *  branch outside `cez/*` needs the exact tip (ADR 0054). */
async function mergedPrBranches(root: string, prBase: string | null, baseSha: string | null, rows: Draft[],
  byHead: Map<string, ForgePr[]>, byCommit: ReadonlyMap<string, ForgePr[]> = new Map()) {
  const merged = new Map<string, ForgePr[]>();
  const isAncestor = (sha: string | null, of: string | null) =>
    !!sha && !!of && FULL_SHA.test(sha) && FULL_SHA.test(of) && git(root, ['merge-base', '--is-ancestor', sha, of]).then((res) => res.ok);
  const checks = new Map<string, Promise<boolean>>();
  const cached = (sha: string | null, of: string | null) => {
    const key = `${sha}\0${of}`;
    if (!checks.has(key)) checks.set(key, Promise.resolve(isAncestor(sha, of)));
    return checks.get(key) as Promise<boolean>;
  };
  await Promise.all(rows.map(async (d) => {
    for (const pr of candidatePrs(d, byHead, byCommit)) {
      if (pr.state !== 'merged' || pr.baseRefName !== prBase) continue;
      const contains = d.head.name.startsWith(TASK_PREFIX) && (await cached(d.workTip, pr.headRefOid));
      if (pr.headRefOid !== d.workTip && !contains) continue;
      if (await cached(pr.mergeCommitOid, baseSha)) merged.set(d.head.name, [...(merged.get(d.head.name) ?? []), pr]);
    }
  }));
  return merged;
}

/** The PRs that contain each pending row's work tip, under any head name, keyed by work tip;
 *  `incomplete` and `available` as the forge answered. */
async function workTipPrs(input: ClassifyInput, pending: Draft[]) {
  const commits = [...new Set(pending.map((d) => d.workTip).filter((sha) => FULL_SHA.test(sha)))];
  const answer = input.forge.prsForCommits && commits.length > 0
    ? await input.forge.prsForCommits(input.root, commits)
    : { available: true, prs: new Map<string, ForgePr[]>(), incomplete: new Set<string>() };
  const incomplete = new Set(pending.filter((d) => answer.incomplete.has(d.workTip)).map((d) => d.head.name));
  return { available: answer.available, byCommit: answer.prs, incomplete };
}

/** PR state for the rows ancestry left open (`pending`) and for the non-task branches that may be
 *  a run's PR branch (`named`). Every head is asked on its own, so evidence never falls off the end
 *  of a list; `incomplete` names each head GitHub did not answer in full. */
async function branchPrState(input: ClassifyInput, drafts: Draft[], pending: Draft[], named: Draft[], prBase: string | null, baseSha: string | null, options?: ClassifyOptions) {
  const displayPrs = options?.diffStats !== false;
  const empty = { prByBranch: new Map<string, RepoBranchEntry['pr']>(), mergedByPr: new Map<string, ForgePr[]>(), incomplete: new Set<string>() as ReadonlySet<string> };
  // No verdict hangs on PR state; a full scan still reads it to show each task branch its PR.
  const nothingToDecide = pending.length === 0 && named.length === 0;
  if (nothingToDecide && !displayPrs) return { ...empty, prStateKnown: true };
  if (!input.hasRemote) return { ...empty, prStateKnown: nothingToDecide };
  const taskRows = displayPrs ? drafts.filter((d) => d.head.name.startsWith(TASK_PREFIX)) : pending;
  const needHeads = taskRows.filter((d) => !d.run?.pullRequestUrl || refNumberFromUrl(d.run.pullRequestUrl) === null);
  const initialHeads = [...needHeads, ...named].map((d) => d.head.name);
  const [recorded, initial, commits] = await Promise.all([
    recordedPrs(input, taskRows),
    initialHeads.length > 0 ? input.forge.prsForHeads(input.root, initialHeads) : Promise.resolve({ available: true, prs: [] as ForgePr[], incomplete: new Set<string>() }),
    workTipPrs(input, pending),
  ]);
  const { created, needList, prByBranch, available } = recorded;
  // Settled recorded PRs need the lookup for both the merge verdict and replacement display.
  // A full scan also refreshes the rows it only displays, so an active task branch whose recorded
  // PR closed shows its new open one.
  const recordedSettled = (displayPrs ? taskRows : pending).filter((d) => created.size > 0 && settled(prByBranch.get(d.head.name)?.state));
  const asked = recordedSettled.map((d) => d.head.name);
  const extra = asked.length > 0
    ? await input.forge.prsForHeads(input.root, asked)
    : { available: true, prs: [] as ForgePr[], incomplete: new Set<string>() };
  const list = {
    available: initial.available && extra.available && commits.available,
    prs: [...initial.prs, ...extra.prs],
    incomplete: new Set([...initial.incomplete, ...extra.incomplete, ...commits.incomplete]),
  };
  const byHead = new Map<string, ForgePr[]>();
  for (const pr of list.prs) byHead.set(pr.headRefName, [...(byHead.get(pr.headRefName) ?? []), pr]);
  selectDisplayedPrs([...needList, ...recordedSettled], byHead, prByBranch);
  const mergedByPr = await mergedPrBranches(input.root, prBase, baseSha, [...pending, ...named], byHead, commits.byCommit);
  return { prByBranch, mergedByPr, incomplete: list.incomplete, prStateKnown: nothingToDecide || (available && list.available) };
}

/** A pending row is merged when a merged PR proves its work landed, and then shows that PR unless
 *  it already shows a merged one. Otherwise it is not-landed, or an orphan without a run. */
function settlePending(pending: Draft[], mergedByPr: Map<string, ForgePr[]>, prByBranch: Map<string, RepoBranchEntry['pr']>): void {
  for (const d of pending) {
    const proof = mergedByPr.get(d.head.name)?.[0];
    d.cls = proof ? 'merged' : d.run ? 'not-landed' : 'orphan';
    if (proof && prByBranch.get(d.head.name)?.state !== 'merged') {
      prByBranch.set(d.head.name, { number: proof.number, url: proof.url, state: proof.state });
    }
  }
}

/** One open-PR listing per full scan, asked beside the classification's own lookups; none for the
 *  counts or a delete, or without a remote. */
function startOpenListing(input: ClassifyInput, options: ClassifyOptions | undefined): Promise<{ prs: readonly ForgePr[] }> | null {
  if (options?.diffStats === false || !input.hasRemote || !input.forge.openPrs) return null;
  return input.forge.openPrs(input.root).catch(() => ({ prs: [] }));
}

const isOpenPr = (pr: RepoBranchEntry['pr']): pr is NonNullable<RepoBranchEntry['pr']> => pr?.state === 'open' || pr?.state === 'draft';

/** What a full scan shows beyond the classes: the open PR of each branch outside `cez/*` that has
 *  none yet, from the open-PR listing, and the CI status of every open or draft PR. Nothing without
 *  a listing (the counts, a delete, no remote). Display only:
 *  a failed listing or checks query leaves rows without a PR or a status, never "failing". */
async function attachDisplayPrs(input: ClassifyInput, drafts: Draft[], prByBranch: Map<string, RepoBranchEntry['pr']>,
  openListing: Promise<{ prs: readonly ForgePr[] }> | null) {
  if (!openListing) return;
  const byHead = new Map<string, ForgePr[]>();
  for (const pr of (await openListing).prs) byHead.set(pr.headRefName, [...(byHead.get(pr.headRefName) ?? []), pr]);
  for (const d of drafts) {
    if (d.head.name.startsWith(TASK_PREFIX) || d.head.symbolic || prByBranch.get(d.head.name)) continue;
    const pr = pickPr((byHead.get(d.head.name) ?? []).filter((candidate) => isOpenPr(candidate)), d.head.sha);
    if (pr) prByBranch.set(d.head.name, { number: pr.number, url: pr.url, state: pr.state });
  }
  const numbers = [...new Set([...prByBranch.values()].filter(isOpenPr).map((pr) => pr.number))];
  if (numbers.length === 0 || !input.forge.prChecks) return;
  const checks = await input.forge.prChecks(input.root, numbers).catch(() => ({} as Record<number, BranchPrChecks>));
  for (const [name, pr] of prByBranch) {
    const glyph = isOpenPr(pr) ? checks[pr.number] : undefined;
    if (pr && glyph) prByBranch.set(name, { ...pr, checks: glyph });
  }
}

/** The same PR, whatever case or trailing slash its URL was recorded with. */
const prKey = (url: string) => url.trim().replace(/\/+$/, '').toLowerCase();

/** What a kept row says when GitHub did not return its PR history in full. */
export const INCOMPLETE_PR_LOOKUP = "Kept: GitHub did not return this branch's full pull request history";

export interface ClassifyOptions {
  /** Compute each not-landed row's diff stat (the default). Off for the counts and for a delete,
   *  which read none. */
  diffStats?: boolean;
}

export async function classifyBranches(input: ClassifyInput, options?: ClassifyOptions): Promise<Classification> {
  const { root } = input;
  const base = input.configuredBase ?? input.currentBranch;
  const { ref: baseRef, fullRef: baseFullRef, sha: baseSha, prBase } = await resolveBase(root, base);

  const [heads, checkedOut, protection] = await Promise.all([
    localHeads(root),
    checkedOutBranches(root),
    ownedCleanupProtection(root),
  ]);
  const ahead = await aheadCounts(root, heads, baseSha);
  const runsByBranch = new Map<string, BranchOwner[]>();
  for (const run of input.runs) {
    const branch = runBranch(run);
    if (!branch) continue;
    runsByBranch.set(branch, [...(runsByBranch.get(branch) ?? []), run]);
  }
  const released = await releasedReceiptBranches(root, protection, runsByBranch, heads);
  const receiptHeld = new Set([...protection.branches].filter((name) => !released.has(name)));
  const liveRun = (run: BranchOwner) => input.isActive(run.id) || !isFinished(run);
  const representative = (runs: BranchOwner[] | undefined): BranchOwner | undefined =>
    runs?.find(liveRun) ?? runs?.slice().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0];

  const drafts: Draft[] = heads.map((head) => {
    const runs = runsByBranch.get(head.name);
    const run = representative(runs);
    const task = head.name.startsWith(TASK_PREFIX);
    const counts = ahead.get(head.name) ?? { ahead: Number.POSITIVE_INFINITY, behind: Number.POSITIVE_INFINITY };
    const inUse =
      head.name === input.currentBranch ||
      head.name === base ||
      checkedOut(head.name) ||
      receiptHeld.has(head.name) ||
      (task && protection.uncertain) ||
      (runs?.some(liveRun) ?? false);
    // A symbolic alias is never a task branch, whatever its name says: deleting it by name would
    // follow it to the branch it points at, which was classified (and protected) on its own.
    const cls: BranchClass | null = inUse ? 'active' : task && !head.symbolic ? null : 'other';
    return { head, ...(run ? { run } : {}), cls, ...counts, workTip: head.sha };
  });

  // Empty before merged: a run whose branch still sits on its fork point never committed.
  const emptyCandidates = drafts.filter((d) => d.cls === null && d.run);
  const forks = await forkPoints(root, emptyCandidates.map((d) => ({ run: d.run as BranchOwner, branch: d.head.name })));
  await Promise.all(
    emptyCandidates
      .map(async (d) => {
        if (forks.get(d.head.name) !== d.head.sha) return;
        if (d.ahead === 0 || (await retainingRef((args) => git(root, args), d.head.sha, new Set([`refs/heads/${d.head.name}`]))) !== null) d.cls = 'empty';
      }),
  );
  for (const d of drafts) if (d.cls === null && d.ahead === 0) d.cls = 'merged';

  // PR state only decides the rows ancestry left open, and the non-task branches a run's PR may
  // have used (hearsay-tools/cezarion#2268); everything else is display.
  const pending = drafts.filter((d) => d.cls === null);
  await autosaveWorkTips(root, pending, baseSha);
  const byPrUrl = new Map<string, BranchOwner>();
  for (const run of input.runs) if (run.pullRequestUrl) byPrUrl.set(prKey(run.pullRequestUrl), run);
  const named = byPrUrl.size > 0 ? drafts.filter((d) => d.cls === 'other' && !d.head.symbolic) : [];
  const openListing = startOpenListing(input, options);
  const { prByBranch, mergedByPr, incomplete, prStateKnown } = await branchPrState(input, drafts, pending, named, prBase, baseSha, options);
  settlePending(pending, mergedByPr, prByBranch);
  keepOrphanLandedBranches(drafts, released);
  // A named branch is cleanable only as the exact merged PR a finished run recorded. Any other
  // branch stays the user's, however merged it looks.
  for (const d of named) {
    const pr = mergedByPr.get(d.head.name)?.find((candidate) => byPrUrl.has(prKey(candidate.url)));
    const run = pr ? byPrUrl.get(prKey(pr.url)) : undefined;
    if (!pr || !run || liveRun(run)) continue;
    d.cls = 'merged';
    d.run = run;
    prByBranch.set(d.head.name, { number: pr.number, url: pr.url, state: pr.state });
  }

  await attachDisplayPrs(input, drafts, prByBranch, openListing);

  const statOf = diffStatReader(root, baseSha);
  const branches: RepoBranchEntry[] = await Promise.all(
    drafts.map(async (d) => {
      const cls = d.cls as BranchClass;
      const stat = options?.diffStats !== false && (cls === 'not-landed' || cls === 'orphan')
        ? await statOf(d.head.sha)
        : null;
      return {
        name: d.head.name,
        class: cls,
        runId: d.run?.id ?? null,
        ...(d.run?.parentRunId ? { parentRunId: d.run.parentRunId } : {}),
        title: d.run ? d.run.title ?? d.run.id : null,
        runStatus: d.run?.status ?? null,
        ahead: Number.isFinite(d.ahead) ? d.ahead : 0,
        behind: Number.isFinite(d.behind) ? d.behind : 0,
        lastCommit: { sha: d.head.sha, subject: d.head.subject, at: d.head.at },
        diffStat: stat,
        pr: prByBranch.get(d.head.name) ?? null,
        ...(incomplete.has(d.head.name) && cls !== 'merged' && cls !== 'empty' ? { keptReason: INCOMPLETE_PR_LOOKUP } : {}),
      };
    }),
  );
  branches.sort((a, b) => (a.lastCommit.at < b.lastCommit.at ? 1 : a.lastCommit.at > b.lastCommit.at ? -1 : a.name.localeCompare(b.name)));

  const count = (...classes: BranchClass[]) => branches.filter((b) => classes.includes(b.class)).length;
  return {
    payload: {
      base: baseRef,
      prStateKnown,
      branches,
      counts: { notLanded: count('not-landed', 'orphan'), cleanup: count('merged', 'empty') },
    },
    baseSha,
    baseFullRef,
    tips: new Map(heads.map((h) => [h.name, h.sha])),
    released,
  };
}

// ---- the cache -----------------------------------------------------------------------------

/** PR state can change with no local ref moving (a merge on GitHub), so the cache also ages out
 *  on the forge's own cadence. */
const BRANCHES_TTL_MS = 60_000;
/** The latest scan per repository. `full` carries diff stats; a `counts` scan does not, so it
 *  answers only the counts route. */
const branchesCache = new Map<string, { key: string; at: number; full: boolean; value: RepoBranchesResponse }>();
/** Per repository: the end of the scan queue, so one scan runs at a time. */
const scanTail = new Map<string, Promise<unknown>>();
/** Scans running or queued, by repository, kind and state key: an equal request joins one. */
const scansInFlight = new Map<string, Promise<RepoBranchesResponse>>();

/** What the answer depends on, hashed: every local and remote-tracking ref, the registered
 *  worktrees, the configured base, and the run fields the classes read. */
async function stateKey(input: ClassifyInput): Promise<string> {
  const [refs, worktrees] = await Promise.all([
    git(input.root, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/remotes']),
    git(input.root, ['worktree', 'list', '--porcelain']),
  ]);
  const runs = input.runs.map((r) => [
    r.id, r.status, r.archived, r.branch, r.baseBranch, r.pullRequestUrl, r.title, r.endedWorker, input.isActive(r.id),
  ]);
  return createHash('sha256')
    .update(JSON.stringify([refs.stdout, worktrees.stdout, input.configuredBase, input.currentBranch, input.hasRemote, runs]))
    .digest('hex');
}

function cachedScan(root: string, key: string, full: boolean): RepoBranchesResponse | null {
  const hit = branchesCache.get(root);
  return hit && hit.key === key && (hit.full || !full) && Date.now() - hit.at < BRANCHES_TTL_MS ? hit.value : null;
}

/**
 * The classification for `key`, from the cache, from an equal scan already running or queued, or
 * from a new scan queued behind the repository's current one. A burst of requests thus runs at
 * most one scan at a time per repository, and equal requests share it (hearsay-tools/cezarion#2029).
 */
async function scan(input: ClassifyInput, full: boolean): Promise<RepoBranchesResponse> {
  const { root } = input;
  const key = await stateKey(input);
  const cached = cachedScan(root, key, full);
  if (cached) return cached;
  const id = (kind: string) => `${root}\0${kind}\0${key}`;
  const joined = scansInFlight.get(id('full')) ?? (full ? undefined : scansInFlight.get(id('counts')));
  if (joined) return joined;
  const run = (scanTail.get(root) ?? Promise.resolve()).then(async () => {
    // The scan ahead of this one may have answered it.
    const ready = cachedScan(root, key, full);
    if (ready) return ready;
    const { payload } = await classifyBranches(input, { diffStats: full });
    // A counts scan never replaces a full answer for the same state.
    if (full || !cachedScan(root, key, true)) branchesCache.set(root, { key, at: Date.now(), full, value: payload });
    return payload;
  });
  const tail = run.catch(() => undefined);
  scanTail.set(root, tail);
  scansInFlight.set(id(full ? 'full' : 'counts'), run);
  void tail.then(() => {
    scansInFlight.delete(id(full ? 'full' : 'counts'));
    if (scanTail.get(root) === tail) scanTail.delete(root);
  });
  return run;
}

/** `GET /repo/branches`: the classification, cached on the refs state. */
export function readRepoBranches(input: ClassifyInput): Promise<RepoBranchesResponse> {
  return scan(input, true);
}

/** `GET /repo/branches/counts`: the classification's counts, with no diff stat per branch, and
 *  the All branches count — `GET /repo`'s names plus every local branch, as the list joins them. */
export async function readRepoBranchCounts(input: ClassifyInput): Promise<RepoBranchCountsResponse> {
  const [{ base, prStateKnown, counts, branches }, switchable] = await Promise.all([scan(input, false), getBranches(input.root)]);
  const names = new Set([...switchable, ...branches.map((entry) => entry.name)]);
  return { base, prStateKnown, counts, allBranches: names.size };
}

/** Drop the cached classification — after any mutation this server makes. */
export function forgetRepoBranches(root: string): void {
  branchesCache.delete(root);
  for (const key of diffStatCache.keys()) if (key.startsWith(`${root}\0`)) diffStatCache.delete(key);
}

// ---- deletion ------------------------------------------------------------------------------

export interface DeleteBranchesResult {
  deleted: string[];
  refused: Array<{ name: string; reason: string }>;
  dropped?: Array<{ sha: string; subject: string }>;
}

const DROPPED_CAP = 100;

type DeleteCandidate = { name: string; tip: string; drops: boolean; runId?: string | null; keptElsewhere?: true };

function deletionVerdicts(
  names: string[], payload: Awaited<ReturnType<typeof classifyBranches>>['payload'],
  tips: Awaited<ReturnType<typeof classifyBranches>>['tips'], confirm?: string,
): { candidates: DeleteCandidate[]; refused: DeleteBranchesResult['refused'] } {
  const byName = new Map(payload.branches.map((b) => [b.name, b]));
  const alone = names.length === 1;
  const refused: DeleteBranchesResult['refused'] = [];
  const candidates: DeleteCandidate[] = [];
  for (const name of names) {
    const entry = byName.get(name);
    const tip = tips.get(name);
    if (!entry || !tip) {
      refused.push({ name, reason: 'no such local branch' });
      continue;
    }
    switch (entry.class) {
      case 'active':
        refused.push({ name, reason: 'in use — a live or reviewable task, a checkout, or the base branch' });
        break;
      case 'other':
        refused.push({ name, reason: `not a Squawk task branch` });
        break;
      case 'not-landed':
      case 'orphan':
        if (!alone) refused.push({ name, reason: `has ${entry.ahead} commit(s) not on ${payload.base} — delete it on its own, with confirmation` });
        else if (confirm !== name) refused.push({ name, reason: 'type the branch name to confirm deleting work that is not on the base' });
        else candidates.push({ name, tip, drops: true });
        break;
      case 'merged':
        candidates.push({ name, tip, drops: false, runId: entry.runId });
        break;
      case 'empty':
        // Ahead of the base yet empty: another ref holds its commits, which must outlive this delete.
        candidates.push({ name, tip, drops: false, ...(entry.ahead > 0 ? { keptElsewhere: true as const } : {}) });
        break;
    }
  }
  return { candidates, refused };
}

function claimDeletionRuns(
  input: ClassifyInput, candidates: DeleteCandidate[], refused: DeleteBranchesResult['refused'],
): Array<() => void> {
  // Claimed before the lock and held through the ref transaction, so no Continue is admitted
  // between the verdict and the delete.
  const releases: Array<() => void> = [];
  // A run's PR branch and its starter share the run: it is claimed once, for both.
  const held = new Set<string>();
  for (const candidate of [...candidates]) {
    if (!input.claimRuns) break;
    // A run's PR branch outside `cez/*` is owned through its PR, not its `branch`.
    const all = [...new Set([
      ...input.runs.filter((run) => runBranch(run) === candidate.name).map((run) => run.id),
      ...(candidate.runId ? [candidate.runId] : []),
    ])];
    const owners = all.filter((id) => !held.has(id));
    const release = all.length > 0 && owners.length === 0 ? () => undefined : input.claimRuns(owners);
    if (release) {
      for (const id of owners) held.add(id);
      releases.push(release);
      continue;
    }
    candidates.splice(candidates.indexOf(candidate), 1);
    refused.push({ name: candidate.name, reason: 'its task is running or being continued — try again once it settles' });
  }
  return releases;
}

/**
 * Delete from fresh classification under mutation and cleanup claims. Verify base and tip
 * atomically; recheck checkout/receipt protection. Retention refs must be outside this request.
 * Unlanded work requires a single exact-name confirmation. Never throw.
 */
export async function deleteBranches(
  input: ClassifyInput,
  requested: string[],
  confirm?: string,
): Promise<DeleteBranchesResult> {
  const names = [...new Set(requested)];
  const { payload, tips, baseSha, baseFullRef, released } = await classifyBranches(input, { diffStats: false });
  const { candidates, refused } = deletionVerdicts(names, payload, tips, confirm);
  const deleted: string[] = [];
  let dropped: DeleteBranchesResult['dropped'];
  const releases = claimDeletionRuns(input, candidates, refused);
  if (candidates.length > 0) {
    try {
      await withWorktreeMutation(input.root, async (lockedGit) => {
        const protection = await ownedCleanupProtection(input.root);
        const checkedOut = await checkedOutBranches(input.root);
        const requestedRefs = new Set(candidates.map((c) => `refs/heads/${c.name}`));
        for (const candidate of candidates) {
          const { name } = candidate;
          if (protection.uncertain || (protection.branches.has(name) && !released.has(name))) {
            refused.push({ name, reason: 'owned by a delegated workspace' });
            continue;
          }
          if (checkedOut(name)) {
            refused.push({ name, reason: 'checked out in a worktree' });
            continue;
          }
          const witness = candidate.keptElsewhere ? await retainingRef((args) => lockedGit(input.root, args), candidate.tip, requestedRefs) : null;
          if (candidate.keptElsewhere && !witness) {
            refused.push({ name, reason: `its commits are not on ${payload.base} and only branches in this request keep them — delete it on its own, with confirmation` });
            continue;
          }
          let commits: Array<{ sha: string; subject: string }> | undefined;
          if (candidate.drops) {
            const log = await lockedGit(input.root, [
              'log', `-${DROPPED_CAP}`, '--format=%H%x1f%s', baseSha ? `${baseSha}..${candidate.tip}` : candidate.tip,
            ]);
            commits = log.stdout.split('\n').filter(Boolean).map((line) => {
              const [sha = '', subject = ''] = line.split('\x1f');
              return { sha, subject };
            });
          }
          // Not `git branch -D`: a squash-merged branch is not an ancestor of the base, and only a
          // ref transaction can make "the base did not move" — and, for an empty branch, "the ref
          // that keeps its commits did not move" — part of the same atomic step.
          // `--no-deref`, and a symbolic ref refused outright: the transaction may only ever remove the
          // exact ref that was classified and named, never one an alias points at.
          if ((await lockedGit(input.root, ['symbolic-ref', '-q', `refs/heads/${name}`])).ok) {
            refused.push({ name, reason: `not a Squawk task branch` });
            continue;
          }
          const verified = await deleteVerifies((args) => lockedGit(input.root, args), name, released.get(name),
            [...(baseFullRef && baseSha ? [{ ref: baseFullRef, sha: baseSha }] : []), ...(witness ? [witness] : [])]);
          if (!verified) {
            refused.push({ name, reason: `it, ${payload.base} or the branch that keeps its commits changed since it was classified — refresh and try again` });
            continue;
          }
          const transaction = [...verified, `delete refs/heads/${name} ${candidate.tip}`].join('\n') + '\n';
          const res = await lockedGit(input.root, ['update-ref', '--no-deref', '--stdin'], undefined, transaction);
          if (!res.ok) {
            refused.push({ name, reason: `it, ${payload.base} or the branch that keeps its commits changed since it was classified — refresh and try again` });
            continue;
          }
          // What `branch -D` also drops; absent for most task branches, so a failure is expected.
          await lockedGit(input.root, ['config', '--remove-section', `branch.${name}`]);
          deleted.push(name);
          if (commits) dropped = commits;
        }
      }, { label: { operation: 'branch-delete' } });
    } catch {
      const done = new Set([...deleted, ...refused.map((r) => r.name)]);
      for (const { name } of candidates) {
        if (!done.has(name)) refused.push({ name, reason: 'the repository is busy — try again' });
      }
    }
    forgetRepoBranches(input.root);
  }
  for (const release of releases) release();
  return { deleted, refused, ...(dropped ? { dropped } : {}) };
}

// ---- log attribution -----------------------------------------------------------------------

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
