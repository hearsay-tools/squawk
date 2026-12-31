import { productEnv, type RepoHandleDiscovery } from '@hearsay-tools/squawk/plugin';
import { gh, ghInteractive, ghRepository, githubContext, parseOwnerName, projectRepository, runBackgroundGateFailFast, runUngated, type GithubContext, type GithubProject } from './github-cli.ts';

// The repo handle for the per-commit checks query (#525 Phase 2). Memoized per repoRoot — stable
// in practice, and keyed per root rather than globally for multi-project forward-compatibility.
// `null` is a cached permanent negative for malformed identity. Local absence is not cached (#102).
// Network, authentication and timeout failures are deliberately NOT cached: caching them would
// disable glyphs until process restart on one transient failure.
// `gh repo view <remote>` asks GitHub, which follows a rename, so the handle is the repository's current
// name even when `origin` still names the old one (hearsay-tools/cezarion#3326).
type RepoHandle = { owner: string; name: string } | null;
const repoHandleCache = new Map<string, RepoHandle>();
type RepoDiscoveryFlight = {
  controller: AbortController;
  promise: Promise<RepoHandle>;
  owners: number;
};
const repoDiscoveryFlights = new Map<string, RepoDiscoveryFlight>();

/** Each subscriber owns a lease, not the subprocess. Only the last cancellation aborts it.
 * Keep the rejecting promise intact so strict callers retain gh's diagnostic. */
export function sharedRepoHandle(
  repoRoot: string,
  signal: AbortSignal | undefined,
  context: GithubContext,
  onSpawn?: () => void,
): Promise<RepoHandle> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  const memo = repoHandleCache.get(context.key);
  if (memo !== undefined) return Promise.resolve(memo);
  let repository: string;
  try {
    repository = ghRepository(projectRepository(context));
  } catch (error) {
    return Promise.reject(error);
  }
  let flight = repoDiscoveryFlights.get(context.key);
  if (!flight) {
    const controller = new AbortController();
    const created: RepoDiscoveryFlight = {
      controller, owners: 0,
      promise: ghInteractive(
        repoRoot,
        ['repo', 'view', repository, '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
        15_000,
        controller.signal,
        context,
        onSpawn,
      ).then(parseOwnerName),
    };
    created.promise = created.promise.then(handle => {
      // A disposed owner may complete late; it must not overwrite a replacement discovery.
      if (!controller.signal.aborted && repoDiscoveryFlights.get(context.key) === created) {
        repoHandleCache.set(context.key, handle);
      }
      return handle;
    }).finally(() => {
      if (repoDiscoveryFlights.get(context.key) === created) repoDiscoveryFlights.delete(context.key);
    });
    flight = created;
    repoDiscoveryFlights.set(context.key, flight);
  }
  const owned = flight;
  owned.owners++;
  return new Promise((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      signal?.removeEventListener('abort', cancel);
      if (--owned.owners === 0 && repoDiscoveryFlights.get(context.key) === owned) {
        repoDiscoveryFlights.delete(context.key);
        owned.controller.abort();
      }
      return true;
    };
    const cancel = () => { if (release()) reject(signal?.reason); };
    signal?.addEventListener('abort', cancel, { once: true });
    owned.promise.then(
      handle => { if (release()) resolve(handle); },
      error => { if (release()) reject(error); },
    );
  });
}

/** Test-only: drop the memoized repo handles. */
export function __clearRepoHandleCacheForTests(): void {
  repoHandleCache.clear();
  canonicalNames.clear();
  for (const flight of repoDiscoveryFlights.values()) flight.controller.abort();
  repoDiscoveryFlights.clear();
}

/** Drop this root's memoized names after a read that named them failed or was redirected: the
 *  repository may have been renamed since, and the next lookup asks GitHub again. */
export function forgetRepoHandle(project: GithubProject): void {
  forgetHandleOf(githubContext(project));
}

function forgetHandleOf({ key }: GithubContext): void {
  repoHandleCache.delete(key);
  for (const name of canonicalNames.keys()) if (name.startsWith(`${key}\n`)) canonicalNames.delete(name);
}

const sameName = (a: NonNullable<RepoHandle>, b: NonNullable<RepoHandle>): boolean => a.owner === b.owner && a.name === b.name;

/**
 * The repository's name after a read that asked for `asked`. `answered` is the name in each response.
 * GitHub answers an old name with the renamed repository, so such a read is the only sign of a rename
 * (hearsay-tools/squawk#6127). An answer with `asked` can predate a rename that another read found
 * meanwhile. `null` when the responses do not settle the name.
 */
export function repoHandleAfterRead(context: GithubContext, asked: NonNullable<RepoHandle>, answered: readonly RepoHandle[]): RepoHandle {
  const names = answered.filter(name => name !== null);
  if (names.length === 0 || names.length < answered.length) return null;
  const known = repoHandleCache.get(context.key);
  const renamed = names.find(name => !sameName(name, asked));
  if (!renamed) return known ?? null;
  const newer = known && !sameName(known, asked) ? [...names, known] : names;
  const settled = newer.every(name => sameName(name, asked) || sameName(name, renamed));
  // Without a memo the name was dropped during this read, and the next lookup asks GitHub.
  if (known) forgetHandleOf(context);
  if (known && settled) repoHandleCache.set(context.key, renamed);
  return settled ? renamed : null;
}

const REPOSITORY_NAME_MISS_RE = /HTTP 404|HTTP 422|Not Found|Validation Failed|Could not resolve to a Repository/i;
const PERMANENT_REPO_FAILURE_RE = /not a git repository|no git remotes found|none of the git remotes configured for this repository point to a known GitHub host/i;

function ghErrorText(error: Error): string {
  const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
  return `${error.message}\n${stderr}`;
}

/** Runs a read that names the repository; when GitHub no longer knows that name, the next read
 *  asks for the current one. The error still reaches the caller. */
export async function forgettingNameOnMiss<T>(context: GithubContext, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof Error && REPOSITORY_NAME_MISS_RE.test(ghErrorText(error))) forgetHandleOf(context);
    throw error;
  }
}

/** Local absence cannot improve through network retries. Authentication, timeouts and remote
 * errors deliberately stay retryable, including 404s for temporarily inaccessible repositories. */
function isPermanentRepoFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if ('code' in error && error.code === 'ENOENT') return true;
  return PERMANENT_REPO_FAILURE_RE.test(ghErrorText(error));
}

/** Share the existing memo with ordinary discovery, but retain failure classification (#102).
 * An aborted owner must never publish its late result into this shared cache. */
export function discoverRepoHandle(project: GithubProject, signal?: AbortSignal): Promise<RepoHandleDiscovery> {
  return discoverHandle(project.repoRoot, githubContext(project), signal);
}

async function discoverHandle(repoRoot: string, context: GithubContext, signal?: AbortSignal): Promise<RepoHandleDiscovery> {
  if (signal?.aborted) return { status: 'cancelled' };
  try {
    const handle = await sharedRepoHandle(repoRoot, signal, context);
    if (signal?.aborted) return { status: 'cancelled' };
    return handle ? { status: 'resolved', handle } : { status: 'unknown' };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (isPermanentRepoFailure(error)) {
      // Do not replace a successful discovery another caller completed while this one failed.
      const recovered = repoHandleCache.get(context.key);
      if (recovered) return { status: 'resolved', handle: recovered };
      // The live arming loop stops on unknown. Do not memoize local failures here: later cold
      // index/status requests must still discover an installed gh or a newly added remote.
      return { status: 'unknown' };
    }
    return { status: 'retryable' };
  }
}

/** Compatible fail-open lookup for existing API and cold-index callers. */
export function resolveRepoHandle(
  project: GithubProject,
  signal?: AbortSignal,
): Promise<{ owner: string; name: string } | null> {
  return resolveContextRepoHandle(project.repoRoot, githubContext(project), signal);
}

/** `resolveRepoHandle` for an operation that has its context. */
export async function resolveContextRepoHandle(
  repoRoot: string,
  context: GithubContext,
  signal?: AbortSignal,
): Promise<{ owner: string; name: string } | null> {
  const result = await discoverHandle(repoRoot, context, signal);
  return result.status === 'resolved' ? result.handle : null;
}

type RepoRef = { owner: string; repo: string };
const canonicalNames = new Map<string, RepoRef>();

/** How `canonicalRepoRef` runs its `gh` request. */
type CanonicalGate = (context: GithubContext, request: (context: GithubContext) => Promise<string>) => Promise<string>;

/**
 * Resolves to the repository's current `{ owner, repo }` on GitHub (following renames of `remote`,
 * never a fork's default upstream).
 * Falls back to `remote` when GitHub cannot confirm a rename (and `null` when `remote` is null).
 * Never throws and does not memoize failures. `gate` wraps the `gh` request
 * (hearsay-tools/squawk#3127).
 */
export async function canonicalRepoRef(
  project: GithubProject,
  remote: RepoRef | null,
  gate: CanonicalGate = runUngated,
  signal?: AbortSignal,
): Promise<RepoRef | null> {
  if (!remote || productEnv('DRY_RUN') === '1') return remote;
  const context = githubContext(project);
  const key = `${context.key}\n${`${remote.owner}/${remote.repo}`.toLowerCase()}`;
  const memo = canonicalNames.get(key);
  if (memo) return memo;
  try {
    const handle = parseOwnerName(await gate(context, checked => gh(
      project.repoRoot,
      ['repo', 'view', ghRepository(remote), '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
      15_000,
      signal,
      checked,
    )));
    if (!handle) return remote;
    const ref = { owner: handle.owner, repo: handle.name };
    canonicalNames.set(key, ref);
    return ref;
  } catch {
    return remote;
  }
}

/**
 * Background-lane gated `canonicalRepoRef` that falls back to `remote` (or `null` without one)
 * without waiting when the gate of the login is paused, never throws, and does not memoize failures.
 */
export function canonicalRepoRefGated(
  project: GithubProject,
  remote: RepoRef | null,
  signal?: AbortSignal,
): Promise<RepoRef | null> {
  return canonicalRepoRef(project, remote, (context, request) => runBackgroundGateFailFast(context, request, signal), signal);
}
