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

/** A second proof for a commit no ref contains: a ref that already holds its changes. */
export type ContentWitness = (sha: string) => Promise<RefWitness | null>;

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
}

/** The witnesses that keep each of `shas`, and the entries nothing keeps. An entry is unkept when
 * no ref contains it and `content` finds no ref that holds its changes, or when its witness ref was
 * read at another tip for an earlier entry: no single state of that ref keeps both. */
export async function branchKeepers(raw: RefGit, shas: Iterable<string>, options: KeeperOptions): Promise<{ witnesses: RefWitness[]; kept: string[]; unkept: string[] }> {
  const run = stored(raw);
  const refs = new Map<string, string>();
  const kept: string[] = [];
  const unkept: string[] = [];
  let tipKept = options.tipKept;
  for (const sha of new Set(shas)) {
    if (sha !== options.tip && tipKept && (await run(['merge-base', '--is-ancestor', sha, options.tip])).ok) continue;
    const witness = await retainingRef(run, sha, new Set([options.branchRef])) ?? await options.content?.(sha) ?? null;
    if (!witness || (refs.has(witness.ref) && refs.get(witness.ref) !== witness.sha)) {
      unkept.push(sha);
      if (!options.all) break;
      continue;
    }
    refs.set(witness.ref, witness.sha);
    kept.push(sha);
    if (sha === options.tip) tipKept = true;
  }
  return { witnesses: [...refs].map(([ref, sha]) => ({ ref, sha })), kept, unkept };
}

/** At most this many refs are tried as content witnesses. */
export const CONTENT_CANDIDATES = 8;
/** At most this many `git diff-tree` calls in one proof; past it, entries stay unkept. */
export const CONTENT_CALLS = 32;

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
 * add, and a submodule pointer is a path too). Git compares trees only: no merge, so no merge driver
 * or attribute can drop a change, and no `diff.ignoreSubmodules` or `submodule.*.ignore` setting
 * hides one. A
 * candidate that changed one of those paths again, or a spent call budget, proves nothing, and the
 * entry stays unkept. */
export function contentWitness(raw: RefGit, baseline: string, candidates: readonly RefWitness[]): ContentWitness {
  const run = stored(raw);
  let calls = 0;
  const changedPaths = async (from: string, to: string) => {
    // Plumbing with every option explicit, so no diff or submodule config hides a changed path.
    const res = await run(['diff-tree', '-r', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', from, to]);
    return res.ok ? res.stdout.split('\0').filter(Boolean) : null;
  };
  return async (sha) => {
    if (++calls > CONTENT_CALLS) return null;
    const changed = await changedPaths(baseline, sha);
    if (!changed) return null;
    for (const candidate of candidates) {
      if (++calls > CONTENT_CALLS) return null;
      const differs = await changedPaths(candidate.sha, sha);
      if (differs && !differs.some(path => changed.includes(path))) return candidate;
    }
    return null;
  };
}
