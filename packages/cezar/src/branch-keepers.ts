/** Which refs keep a branch's commits before a delete drops them: one rule for the task-branch
 * sweep, the orphan prune, the Git view of released worker branches and worker destroy
 * (hearsay-tools/squawk#3646, hearsay-tools/squawk#911, hearsay-tools/squawk#4659). Each witness
 * is a ref at the tip it was read at; a delete verifies every witness in the same ref transaction,
 * so a witness that moves keeps the branch. */

/** A Git call in the repository root that reports failure instead of throwing. */
export type RefGit = (args: string[]) => Promise<{ ok: boolean; stdout: string }>;

/** A ref and the tip it was read at. */
export interface RefWitness { ref: string; sha: string }

/** Every proof reads the objects as stored: a `refs/replace` entry could otherwise show a commit or
 * tree as another one, and the ref transaction does not verify replacements (hearsay-tools/squawk#4659). */
function stored(run: RefGit): RefGit {
  return args => run(['--no-replace-objects', ...args]);
}

/** A branch or remote-tracking ref other than `excluded` that contains `sha`; null when none does.
 * Never an alias (origin/HEAD, a symbolic branch): it may point at the very branch being deleted,
 * and a `--no-deref` verify of its name protects nothing it points at. */
export async function retainingRef(raw: RefGit, sha: string, excluded: ReadonlySet<string>): Promise<RefWitness | null> {
  const run = stored(raw);
  const res = await run(['for-each-ref', '--contains', sha, '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes']);
  if (!res.ok) return null;
  for (const line of res.stdout.split('\n')) {
    const [ref, tip, symref] = line.split('\0');
    if (ref && tip && !symref && !excluded.has(ref)) return { ref, sha: tip };
  }
  return null;
}

/** Exact reachability for the sweep only. Worker destroy needs ordered content and
 * supersession proofs and continues to use branchKeepers. */
export interface ReflogQuery { branchRef: string; tip: string; entries: string[] }

type Reach = { witness: RefWitness; tips: bigint };

/** A child precedes all its parents in topo order. Propagate the first containing
 * ref and one bit per queried tip, discarding the frontier as we go. If a tip
 * reaches an entry it needs no witness, otherwise the first ref cannot be self. */
function propagate(frontier: Map<string, Reach>, sha: string, from: Reach): void {
  const prior = frontier.get(sha);
  if (!prior) { frontier.set(sha, from); return; }
  const witness = prior.witness.ref < from.witness.ref ? prior.witness : from.witness;
  frontier.set(sha, { witness, tips: prior.tips | from.tips });
}

async function indexReachability(run: RefGit, refs: string, bits: ReadonlyMap<string, bigint>, wanted: ReadonlySet<string>) {
  const frontier = new Map<string, Reach>();
  const tips = new Map<string, string>();
  for (const line of refs.split('\n')) {
    const [ref, sha, symref] = line.split('\0');
    if (!ref || !sha || symref !== '') continue;
    if (tips.has(ref) && tips.get(ref) !== sha) return null;
    tips.set(ref, sha);
    propagate(frontier, sha, { witness: { ref, sha }, tips: bits.get(sha) ?? 0n });
  }
  const found = new Map<string, Reach>();
  // Keep each result below the Git runner's buffer even in long histories. Most
  // sweeps only need the newest page. A changed page order can miss edges but
  // never adds an edge: every parent still comes from its exact child object.
  const pageSize = 65_536;
  for (let skip = 0; found.size < wanted.size; skip += pageSize) {
    const history = await run(['rev-list', '--parents', '--topo-order', '--branches', '--remotes',
      `--max-count=${pageSize}`, `--skip=${skip}`]);
    if (!history.ok) return null;
    const lines = history.stdout.trimEnd().split('\n');
    for (const line of lines) {
      const [sha, ...parents] = line.split(' ');
      if (!sha) continue;
      const reach = frontier.get(sha);
      if (!reach) continue;
      frontier.delete(sha);
      if (wanted.has(sha)) found.set(sha, reach);
      for (const parent of parents) propagate(frontier, parent, reach);
      if (found.size === wanted.size) break;
    }
    if (lines.length < pageSize || !frontier.size) break;
  }
  return { tips, found };
}

/** One snapshot and a paged walk for all nontrivial reflogs. Never consume partial
 * output on failure. Only the exact snapshotted tips can start a proof, even
 * when a ref moves before rev-list. The delete transaction verifies them again. */
export async function reflogWitnesses(raw: RefGit, queries: readonly ReflogQuery[]): Promise<Map<string, RefWitness[]>> {
  const proofs = new Map<string, RefWitness[]>();
  const bits = new Map<string, bigint>();
  const wanted = new Set<string>();
  for (const { branchRef, tip, entries } of queries) {
    if (!entries.length) { proofs.set(branchRef, []); continue; }
    if (!bits.has(tip)) bits.set(tip, 1n << BigInt(bits.size));
    for (const entry of entries) wanted.add(entry);
  }
  if (!wanted.size) return proofs;
  const run = stored(raw);
  const refs = await run(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes']);
  if (!refs.ok) return proofs;
  const index = await indexReachability(run, refs.stdout, bits, wanted);
  if (!index) return proofs;
  for (const { branchRef, tip, entries } of queries) {
    if (!entries.length || index.tips.get(branchRef) !== tip) continue;
    const witnesses = new Set<RefWitness>();
    const kept = entries.every(sha => {
      const reach = index.found.get(sha);
      if (!reach) return false;
      if (reach.tips & bits.get(tip)!) return true;
      if (reach.witness.ref === branchRef) return false;
      witnesses.add(reach.witness);
      return true;
    });
    if (kept) proofs.set(branchRef, [...witnesses]);
  }
  return proofs;
}

/** A second proof for a commit no ref contains: a ref that already holds its changes. */
export type ContentWitness = (sha: string) => Promise<RefWitness | null>;

/** A third proof for an entry: an entry kept before it, mapped to its witness, that replaced its
 * changes (hearsay-tools/squawk#5192). */
export type SupersedingWitness = (sha: string, kept: ReadonlyMap<string, RefWitness>) => Promise<RefWitness | null>;

export interface KeeperOptions {
  /** The branch's own ref: never its own witness. */
  branchRef: string;
  /** The branch tip. Once it is kept, an entry under it is kept by the same witness. */
  tip: string;
  /** Whether the caller already proved the tip, so entries under it need no witness of their own. */
  tipKept: boolean;
  /** Read every entry instead of stopping at the first one nothing keeps. */
  all?: boolean;
  /** Proves an entry that no ref contains by its content (worker destroy only). */
  content?: ContentWitness;
  /** Proves an entry by an entry kept before it (worker destroy only). Pass entries newest first. */
  superseded?: SupersedingWitness;
}

/** The witnesses that keep each of `shas`, and the entries nothing keeps. An entry is unkept when
 * no ref contains it, `content` finds no ref that holds its changes and `superseded` finds no kept
 * entry that replaced them, or when its witness ref was read at another tip for an earlier entry:
 * no single state of that ref keeps both. */
export async function branchKeepers(raw: RefGit, shas: Iterable<string>, options: KeeperOptions): Promise<{ witnesses: RefWitness[]; kept: string[]; unkept: string[] }> {
  const run = stored(raw);
  const refs = new Map<string, string>();
  const kept: string[] = [];
  const unkept: string[] = [];
  const keptBy = new Map<string, RefWitness>();
  let tipKept = options.tipKept;
  for (const sha of new Set(shas)) {
    if (sha !== options.tip && tipKept && (await run(['merge-base', '--is-ancestor', sha, options.tip])).ok) {
      const tipWitness = keptBy.get(options.tip);
      if (tipWitness) keptBy.set(sha, tipWitness);
      continue;
    }
    const witness = await retainingRef(raw, sha, new Set([options.branchRef])) ?? await options.content?.(sha) ??
      await options.superseded?.(sha, keptBy) ?? null;
    if (!witness || (refs.has(witness.ref) && refs.get(witness.ref) !== witness.sha)) {
      unkept.push(sha);
      if (!options.all) break;
      continue;
    }
    refs.set(witness.ref, witness.sha);
    keptBy.set(sha, witness);
    kept.push(sha);
    if (sha === options.tip) tipKept = true;
  }
  return { witnesses: [...refs].map(([ref, sha]) => ({ ref, sha })), kept, unkept };
}

/** At most this many refs are tried as content witnesses. */
export const CONTENT_CANDIDATES = 8;
/** At most this many Git calls in one proof; past it, entries stay unkept. */
export const CONTENT_CALLS = 64;
/** At most this many commits of each candidate's history are compared with an entry. */
export const CONTENT_HISTORY = 16;
/** An entry that changed more paths than this is compared with candidate tips only: the paths
 * go on the `rev-list` command line. */
export const CONTENT_HISTORY_PATHS = 1000;

/** The refs a content proof tries, in order: each remote's default branch, the local branch of the
 * same name, then the refs that contain `baseline`, newest first (the parent's branch is one).
 * Never `branchRef` and never an alias. */
export async function contentCandidates(raw: RefGit, baseline: string, branchRef: string): Promise<RefWitness[]> {
  const run = stored(raw);
  const found = new Map<string, string>();
  const add = (ref: string | undefined, sha: string | undefined) => {
    if (ref && sha && ref !== branchRef && !found.has(ref) && found.size < CONTENT_CANDIDATES) found.set(ref, sha);
  };
  const remotes = await run(['for-each-ref', '--format=%(symref)', 'refs/remotes/*/HEAD']);
  const defaults = remotes.ok ? remotes.stdout.split('\n').filter(Boolean) : [];
  const names = [...defaults, ...defaults.map(ref => ref.replace(/^refs\/remotes\/[^/]+\//, 'refs/heads/'))];
  if (names.length) {
    const tips = await run(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', ...names]);
    const byRef = new Map(tips.ok ? tips.stdout.split('\n').map(line => line.split('\0')).filter(([, , symref]) => !symref).map(([ref, sha]) => [ref, sha] as const) : []);
    for (const ref of names) add(ref, byRef.get(ref));
  }
  const holding = await run(['for-each-ref', '--contains', baseline, '--sort=-committerdate', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/heads', 'refs/remotes']);
  for (const [ref, sha, symref] of holding.ok ? holding.stdout.split('\n').map(line => line.split('\0')) : []) if (!symref) add(ref, sha);
  return [...found].map(([ref, sha]) => ({ ref, sha }));
}

/** A content proof against `candidates`: a candidate keeps an entry when it holds the entry's own
 * blob and mode at every path the entry changed since `baseline` (renames count as a delete and an
 * add, and a submodule pointer is a path too). Each candidate tip is tried first; then up to
 * `CONTENT_HISTORY` commits of each candidate since `baseline` that changed those paths, so a squash
 * that a later commit edited again still proves its entry (hearsay-tools/squawk#5192): the commit
 * stays reachable from the candidate, which is the witness. Git compares trees only: no merge, so no
 * merge driver or attribute can drop a change, and no `diff.ignoreSubmodules` or
 * `submodule.*.ignore` setting hides one. A spent call budget proves nothing, and the entry stays
 * unkept. */
export function contentWitness(raw: RefGit, baseline: string, candidates: readonly RefWitness[]): ContentWitness {
  const run = stored(raw);
  let calls = 0;
  const spent = () => ++calls > CONTENT_CALLS;
  const changedPaths = async (from: string, to: string) => {
    // Plumbing with every option explicit, so no diff or submodule config hides a changed path.
    const res = await run(['diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', from, to]);
    return res.ok ? res.stdout.split('\0').filter(Boolean) : null;
  };
  /** Whether `commit` holds `sha`'s version of every path in `changed`; null once the budget is spent. */
  const holds = async (commit: string, sha: string, changed: readonly string[]) => {
    if (spent()) return null;
    const differs = await changedPaths(commit, sha);
    return !!differs && !differs.some(path => changed.includes(path));
  };
  const history = async (candidate: RefWitness, changed: readonly string[]) => {
    if (spent()) return null;
    const res = await run(['--literal-pathspecs', 'rev-list', `--max-count=${CONTENT_HISTORY}`, candidate.sha, `^${baseline}`, '--', ...changed]);
    return res.ok ? res.stdout.split('\n').filter(commit => commit && commit !== candidate.sha) : [];
  };
  return async (sha) => {
    if (spent()) return null;
    const changed = await changedPaths(baseline, sha);
    if (!changed) return null;
    for (const candidate of candidates) {
      const held = await holds(candidate.sha, sha, changed);
      if (held === null) return null;
      if (held) return candidate;
    }
    if (!changed.length || changed.length > CONTENT_HISTORY_PATHS) return null;
    for (const candidate of candidates) {
      const commits = await history(candidate, changed);
      if (commits === null) return null;
      for (const commit of commits) {
        const held = await holds(commit, sha, changed);
        if (held === null) return null;
        if (held) return candidate;
      }
    }
    return null;
  };
}

/** How the branch last moved away from a reflog entry: to `next`, by an amend or a rebase
 * (`rewrite`) or by any other move, such as a commit, a fast-forward or a reset. */
export interface ReflogStep { next: string; rewrite: boolean }

/** An entry is superseded when the branch's last move away from it kept its work in a newer entry
 * that is itself kept (newer, as the caller orders them) and that changed, since `baseline`, every
 * path the entry changed (hearsay-tools/squawk#5192): the older versions of those paths are given
 * up, but a move that dropped a path refuses. The move is
 * - an amend or a rebase to `next`, or
 * - any other move to a descendant `next`, such as the next commit.
 * A last move that went anywhere else, such as a reset that abandoned the entry, proves nothing, even
 * when an earlier amend rewrote it. Only the move's own `next` can witness, never another entry with
 * the same paths. A spent call budget proves nothing. */
export function supersedingWitness(raw: RefGit, baseline: string, steps: ReadonlyMap<string, ReflogStep>): SupersedingWitness {
  const run = stored(raw);
  let calls = 0;
  const spent = () => ++calls > CONTENT_CALLS;
  const changed = async (sha: string) => {
    if (spent()) return null;
    const res = await run(['diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', baseline, sha]);
    return res.ok ? new Set(res.stdout.split('\0').filter(Boolean)) : null;
  };
  const replaces = async (sha: string, step: ReflogStep) => {
    if (!step.rewrite && (spent() || !(await run(['merge-base', '--is-ancestor', sha, step.next])).ok)) return false;
    const own = await changed(sha);
    const theirs = own && await changed(step.next);
    return !!theirs && [...own].every(path => theirs.has(path));
  };
  return async (sha, kept) => {
    const step = steps.get(sha);
    const witness = step && kept.get(step.next);
    return witness && await replaces(sha, step) ? witness : null;
  };
}
