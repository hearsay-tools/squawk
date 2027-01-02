/**
 * Forge registry (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4471). Follows the
 * register → seal → read lifecycle of `core/registry.ts`. A project's forge is the first
 * definition, in registration order, whose `matchRemote` accepts the project's parsed remote.
 * Built-in forges register first, then host plugins by folder name.
 */
import type { BranchPrState } from '@open-mercato/cezar-contract';
import type {
  GithubChecksData,
  GithubCommentCountsData,
  GithubCommentsData,
  GithubData,
  GithubItem,
  GithubItemResponse,
  GithubPrReviews,
  GithubPrSize,
  GithubPrThreads,
  GithubPrMergeState,
  GithubRefStatusData,
  GithubSearchData,
} from '@open-mercato/cezar-contract/github';
import type { PullRequestReviewThreads } from '@open-mercato/cezar-contract/review-threads';
import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract/runs';
import { PR_WAIT_METHODS, type ForgePrWaitMethods } from './forge-pr-wait.ts';
import type { RepoHandleDiscovery } from './repo-handle-discovery.ts';
import { createKeyedRegistry } from './registry.ts';

/** A git remote reduced to what a forge needs. `host` is lower case; an HTTP(S) host keeps a non-default port. */
export interface ForgeRemote {
  host: string;
  owner: string;
  repo: string;
}

/** One pull request on one forge host. */
export interface ForgePullRequestIdentity extends ForgeRemote {
  number: number;
}

export interface ForgeLoginIdentity {
  readonly login: string;
  readonly id: number;
}

export interface ForgeLoginEnvironment {
  /** Environment overrides. Undefined values remove an inherited variable. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Git config entries in order, to add after the entries that the environment already has. */
  readonly gitConfig: ReadonlyArray<readonly [key: string, value: string]>;
  /** For a token that Squawk can replace: the one that a call which starts now uses. Absent: a refusal is final. */
  readonly usedToken?: () => ForgeUsedToken;
}

/** The token of one call. It never shows the token. */
export interface ForgeUsedToken {
  /**
   * Ask the forge about this token, and put a new one in its place when the forge refuses it. False
   * when the forge accepts it or does not say. Rejects when there is no new one.
   */
  replaceRefused(): Promise<boolean>;
}

/** A GitHub App and its private key. The key never goes into an error, a log or an answer. */
export interface ForgeAppCredentials {
  readonly appId: number;
  readonly privateKey: string;
}

/** Permission names of the forge with their access: `read`, `write` or `admin`. */
export type ForgeAppPermissions = Record<string, 'read' | 'write' | 'admin'>;

/** A new App, made with a form of the forge that the user confirms there. */
export interface ForgeAppRegistration {
  /** The address that the browser posts to, and the prepared App. `state` comes back with the code. */
  form(input: { readonly name: string; readonly organization?: string | undefined; readonly permissions: ForgeAppPermissions; readonly state: string }): { readonly action: string; readonly manifest: Record<string, unknown> };
  /**
   * The new App and its key for the code that the forge sent back, which works once. Null when the forge
   * refuses the code or gives no key. Rejects when the same code can still work.
   */
  exchange(code: string): Promise<(ForgeAppCredentials & { readonly owner?: string | undefined }) | null>;
  /** What an account is; undefined when the forge does not say. */
  accountType(name: string): Promise<'user' | 'organization' | undefined>;
}

/** The App support of a forge. A failure has the reply's text in `stderr`, as a `gh` failure has. */
export interface ForgeLoginApp {
  /**
   * The repository of the project's `origin` remote, the same one that the forge's own reads use; null
   * when it is not on this forge. `refresh` asks `git` now. Throws when it cannot be read.
   */
  repository(repoRoot: string, refresh?: boolean): ForgeRemote | null;
  /** The account that the App acts as. Rejects when the key is not the key of this App ID. */
  identify(app: ForgeAppCredentials): Promise<ForgeLoginIdentity>;
  /** The installation of the App that covers one repository, and what it may do there. */
  installation(app: ForgeAppCredentials, repository: ForgeRemote): Promise<{ readonly id: number; readonly permissions: ForgeAppPermissions }>;
  /** A new token for one repository. `permissions` of the answer are those that the token has. */
  token(app: ForgeAppCredentials, installationId: number, repository: ForgeRemote, permissions: ForgeAppPermissions): Promise<{ readonly token: string; readonly expiresAt: string; readonly permissions: ForgeAppPermissions }>;
  /** Absent: the user makes the App on the forge and enters its key. */
  readonly registration?: ForgeAppRegistration;
}

export interface ForgeLogin {
  /** The environment that uses a login folder. `base` is the environment it goes over; the `direct`
   *  route adds the forge's hosts to its `NO_PROXY`. */
  environment(configDir: string, route: 'host' | 'direct', base: Readonly<NodeJS.ProcessEnv>): ForgeLoginEnvironment;
  /** Verify which GitHub account the environment authenticates as. */
  whoAmI(environment: ForgeLoginEnvironment): Promise<ForgeLoginIdentity>;
  /** Absent: the forge has no App logins. */
  readonly app?: ForgeLoginApp;
}

/** The login that the cockpit uses for one project. Each member reads the setting again, so a change applies at the next call. */
export interface ForgeProjectLogin {
  /** Tells the data of this login apart: another login or another token gives another key. Undefined
   *  for the host login. It makes no request. Throws when the login cannot be read. */
  key(): string | undefined;
  /** The checked environment of one call; undefined for the host login. Rejects when the login cannot be used. */
  environment(): Promise<ForgeLoginEnvironment | undefined>;
}

/** The login that one project uses on a forge. A forge without login support gets none. */
export type ProjectLogins = (forge: Pick<ForgeDefinition, 'login'>) => ForgeProjectLogin | undefined;

export interface ForgeAvailability {
  available: boolean;
  /** Human-readable hint when unavailable. */
  reason?: string;
}

export interface ForgePullRequest {
  state: 'open' | 'closed' | 'merged';
  headSha: string;
  headRef: string;
  baseRef: string;
  /** ISO time of the merge, when merged. */
  mergedAt?: string;
}

export type ForgeWebRefKind = 'repo' | 'issue' | 'pr' | 'branch' | 'commit';

export interface ForgeCreatePullRequestInput {
  branch: string;
  base?: string;
  title: string;
  body: string;
  draft: boolean;
}

export type ForgeCreatePullRequestOutcome = { ok: true; url: string } | { ok: false; error: string };


export interface ForgeListOptions {
  /** Bypass the driver's short cache. */
  refresh?: boolean;
  /** Max items to fetch (driver-capped). */
  limit?: number;
  /** Opaque cursors from a previous page's `issuesNextCursor`/`prsNextCursor`. */
  issuesCursor?: string | undefined;
  prsCursor?: string | undefined;
  /** That side answered `nextCursor: null`: fetch none of its rows, only its total. */
  issuesDone?: boolean;
  prsDone?: boolean;
}

export type ForgeMergeMethod = 'merge' | 'squash' | 'rebase';

export type ForgePrMergeState = GithubPrMergeState;

/** What a client holds of one pull request; a part it never read is absent. */
export interface ForgePullRequestReads { statusAt?: number; merge?: { at: number; state: ForgePrMergeState['state'] } }

export type ForgePrMergeStateResult =
  | { available: true; mergeState: ForgePrMergeState }
  | { available: false; reason: string };

export interface ForgeMergeInput {
  method: ForgeMergeMethod;
  expectedHeadSha: string;
  overrideRules?: boolean;
  /** Automated completion requires at least one check and every check passing; forbids overrides. */
  requirePassingChecks?: boolean;
  /** Confirm this PR still belongs to the task branch before mutation. */
  expectedHeadRef?: string;
  /** Internal coordinator guard; rechecked after reads and before mutation. Never serialized. */
  canProceed?: () => boolean;
}

export type ForgeMergeResult =
  | {
      merged: true;
      number: number;
      url: string;
      method: ForgeMergeMethod;
      mergeCommitSha?: string;
    }
  | {
      merged: false;
      status: 403 | 404 | 409 | 502;
      error: string;
      code?: string;
      current?: ForgePrMergeState;
    };

export interface ForgeEnqueueInput {
  expectedHeadSha: string;
  /** Automated completion requires at least one check and every check passing; forbids overrides. */
  requirePassingChecks?: boolean;
  /** Confirm this PR still belongs to the task branch before mutation. */
  expectedHeadRef?: string;
  /** Internal coordinator guard; rechecked after reads and before mutation. Never serialized. */
  canProceed?: () => boolean;
}

export type ForgeEnqueueResult =
  | {
      queued: true;
      number: number;
      url: string;
      queueEntryId?: string;
    }
  | {
      queued: false;
      status: 403 | 404 | 409 | 429 | 502;
      error: string;
      code?: string;
      current?: ForgePrMergeState;
    };

export interface ForgeEnableAutoMergeInput {
  method?: ForgeMergeMethod;
  expectedHeadSha: string;
  /** Automated completion requires at least one check and every check passing; forbids overrides. */
  requirePassingChecks?: boolean;
  /** Confirm this PR still belongs to the task branch before mutation. */
  expectedHeadRef?: string;
  /** Internal coordinator guard; rechecked after reads and before mutation. Never serialized. */
  canProceed?: () => boolean;
}

export type ForgeEnableAutoMergeResult =
  | {
      enabled: true;
      number: number;
      url: string;
      method?: ForgeMergeMethod;
    }
  | {
      enabled: false;
      status: 403 | 404 | 409 | 429 | 502;
      error: string;
      code?: string;
      current?: ForgePrMergeState;
    };

export interface ForgePrChange {
  path: string;
  previousPath?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed';
  additions: number;
  deletions: number;
  patch?: string;
  patchUnavailableReason?: 'binary' | 'too-large' | 'not-provided';
  truncated?: boolean;
}

export type ForgePrDiffResult =
  | {
      available: true;
      number: number;
      headSha: string;
      files: ForgePrChange[];
      additions: number;
      deletions: number;
      truncated: boolean;
      reason?: string;
    }
  | { available: false; reason: string };

/** A PR whose head is one branch: what branch classification checks a `merged` verdict against. */
export interface ForgeBranchPullRequest {
  number: number;
  url: string;
  headRefName: string;
  /** The branch the PR targets, and its head commit — at merge time, for a merged PR. Together
   *  they are what proves a merged PR landed THIS tip on THIS base. */
  baseRefName: string;
  headRefOid: string;
  /** The commit the merge put on the base (a squash commit, or the merge commit), null until merged. */
  mergeCommitOid: string | null;
  state: BranchPrState;
}

/** The PRs of some heads. `incomplete` names each head whose PRs the forge did not return in full.
 *  `available` is false once any lookup failed: a classification then reports unknown PR state. */
export interface ForgeHeadPullRequests {
  available: boolean;
  prs: ForgeBranchPullRequest[];
  incomplete: ReadonlySet<string>;
}

/** The PRs that contain some commits, by commit, whatever their head branch is called. `incomplete`
 *  names each commit whose PRs the forge did not return in full. `available` is false once any
 *  lookup failed. */
export interface ForgeCommitPullRequests {
  available: boolean;
  prs: ReadonlyMap<string, ForgeBranchPullRequest[]>;
  incomplete: ReadonlySet<string>;
}

/** The open PRs of the repository whose head branch lives in the repository itself (no fork PRs),
 *  from one listing. `available` is false once the forge did not answer. */
export interface ForgeOpenPullRequests {
  available: boolean;
  prs: ForgeBranchPullRequest[];
}

export type ForgeRefStatuses = Pick<Extract<GithubRefStatusData, { available: true }>, 'prs' | 'issues' | 'conflicts'>;

/**
 * Persistent cache scope for a project client (spec 2026-12-18-forge-local-cache Decision 3).
 * When `persistOnDisk` is false, caches fail closed for SQLite disk reads and writes and use
 * process-local memory only.
 */
export interface ForgeCacheContextKey {
  readonly key: string;
  readonly persistOnDisk: boolean;
}

/**
 * The optional part of a project client. A route or poller that needs a missing member answers
 * `{ available: false, reason }` in its own response shape.
 */
export interface ForgeProjectClientOptional {
  /** Current cache context key and disk-persistence eligibility; resolved live on each read. The
   *  cache adds the project's login to it. */
  cacheContextKey?(): ForgeCacheContextKey;
  /** Cached availability for the health route: never starts a process; null while warming. */
  detectCached?(): ForgeAvailability | null;
  /** The repository this checkout's forge answers for. */
  discoverRepository?(signal?: AbortSignal): Promise<RepoHandleDiscovery>;
  resolveRepository?(signal?: AbortSignal): Promise<{ owner: string; name: string } | null>;
  /**
   * Resolves to the repository's current `{ owner, repo }` on the forge (following renames of
   * this remote, never a fork's default upstream). Falls back to the client's configured remote
   * `{ owner, repo }` or `null` when the forge cannot confirm a rename (and `null` when the
   * client has no remote). Never throws, runs on the forge's background request lane without
   * waiting when rate-limited, and does not memoize failures.
   */
  canonicalRepository?(signal?: AbortSignal): Promise<{ owner: string; repo: string } | null>;
  /** Drop cached repository-identity lookups for this checkout after a rename miss (404/422). */
  forgetRepository?(): void;
  list?(options?: ForgeListOptions): Promise<GithubData>;
  item?(kind: 'issue' | 'pr', number: number, options?: { refresh?: boolean }): Promise<GithubItemResponse>;
  issueComments?(number: number, options?: { refresh?: boolean }): Promise<GithubCommentsData>;
  commentCounts?(kind: 'issue' | 'pr', numbers: number[], options?: { refresh?: boolean }): Promise<GithubCommentCountsData>;
  checks?(numbers: number[], options?: { refresh?: boolean }): Promise<GithubChecksData>;
  searchItems?(kind: 'issue' | 'pr', query: string, options?: { limit?: number; refresh?: boolean }): Promise<GithubSearchData>;
  viewItem?(kind: 'issue' | 'pr', number: number): Promise<GithubItem | null>;
  refStatus?(input: { prs?: number[]; issues?: number[] }, options?: { refresh?: boolean }): Promise<GithubRefStatusData>;
  /** Statuses the client already holds; never starts a request. */
  cachedRefStatuses?(numbers: Iterable<number>): ForgeRefStatuses;
  /** When the client read what it holds for each pull request (ms since the epoch); never starts a
   *  request. `statusAt` dates `cachedRefStatuses`, `merge` is the held `prMergeState` answer. */
  cachedPullRequestReads?(numbers: Iterable<number>): Record<number, ForgePullRequestReads>;
  /** Forget cached state of the task's own PRs after Squawk pushed their branch. */
  branchPushed?(numbers: readonly number[]): void;
  /** Every PR whose head is one of `heads` (branch classification). */
  branchPullRequests?(heads: readonly string[]): Promise<ForgeHeadPullRequests>;
  /** Every PR that contains one of `commits` (full SHAs), under any head name (branch
   *  classification). */
  commitPullRequests?(commits: readonly string[]): Promise<ForgeCommitPullRequests>;
  /** The repository's open PRs from its own branches, in one listing (the All branches rows of
   *  branches outside `cez/*`). */
  openPullRequests?(): Promise<ForgeOpenPullRequests>;
  prDiff?(number: number, options?: { refresh?: boolean }): Promise<ForgePrDiffResult>;
  prMergeState?(number: number, options?: { refresh?: boolean }): Promise<ForgePrMergeStateResult>;
  /** Size, reviews and review threads for a person who decides on the PR. Starts one read for each. */
  prOverview?(number: number): ForgePrOverview;
  /** The named review threads of the PR, read live: its state and head, and one entry for each id. Throws
   *  when the PR cannot be read; a thread that cannot be read says so in its own entry.
   *  After posting a reply, include one extra recent comment to retain the entire previous window. */
  prReviewThreads?(number: number, threadIds: readonly string[], window?: 'after-reply'): Promise<PullRequestReviewThreads>;
  /** A single operator-confirmed mutation. Check the submission claim again at dispatch. */
  mutateReviewThread?(number: number, input: { threadId: string; canProceed: () => boolean } & (
    | { action: 'reply'; body: string }
    | { action: 'resolve' }
  )): Promise<{ commentId?: string }>;
  readyPR?(number: number, input: { expectedHeadSha: string; expectedHeadRef: string; canProceed?: () => boolean }): Promise<ForgePrMergeStateResult>;
  mergePR?(number: number, input: ForgeMergeInput): Promise<ForgeMergeResult>;
  /** Enqueue the PR into its base branch's merge queue with expected head verification. */
  enqueuePR?(number: number, input: ForgeEnqueueInput): Promise<ForgeEnqueueResult>;
  /** Enable auto-merge on the PR with expected head verification. */
  enableAutoMerge?(number: number, input: ForgeEnableAutoMergeInput): Promise<ForgeEnableAutoMergeResult>;
}

/**
 * A forge refused a request for its rate limit. Pollers pause on it: no blocker and no failure
 * backoff, because the forge, not the request, decides when the next one may run.
 */
export class ForgeRateLimitedError extends Error {
  /** When the forge takes requests again (ms since the epoch), when it says. */
  readonly until: number | undefined;
  constructor(message: string, until?: number, options?: ErrorOptions) {
    super(message, options);
    this.until = until;
  }
}

/** A project client's `prDiff` names a pull request the forge does not have. The route answers 404. */
export class ForgePrNotFoundError extends Error {}

/** One promise for each fact, so that a slow or failed read holds back no other. Squawk limits the time of each. */
export interface ForgePrOverview {
  size: Promise<GithubPrSize>;
  reviews: Promise<GithubPrReviews>;
  threads: Promise<GithubPrThreads>;
}

/** The forge operations for one project's repository. `ForgeDefinition.open` returns it. */
export interface ForgeProjectClient extends ForgeProjectClientOptional {
  /** Availability. Never throws. */
  detect(): Promise<ForgeAvailability>;
  /** Web URL of the repo, an issue, a PR, a branch or a commit; null when the forge cannot build one. */
  webUrl(kind: ForgeWebRefKind, ref: string | number): string | null;
  /** Create a PR after Squawk pushed `branch`. Never throws. */
  createPullRequest(input: ForgeCreatePullRequestInput): Promise<ForgeCreatePullRequestOutcome>;
  /** Comments and reviews of a PR in this repository, oldest first. */
  pullRequestComments(number: number, options?: { refresh?: boolean }): Promise<GithubCommentsData>;
}

export interface ForgeOpenInput {
  repoRoot: string;
  remote: ForgeRemote;
  /** The login of the project; absent for the host login and for a forge without `login`. */
  login?: ForgeProjectLogin | undefined;
}

/**
 * What `SquawkPluginApi.registerForge` takes. One object serves every project of its forge. The
 * optional PR wait members (`ForgePrWaitMethods`) serve `squawk_wait` with `kind: "pr"`.
 */
export interface ForgeDefinition extends ForgePrWaitMethods {
  /** Forge id, such as `github`. Health `forge.kind` and the project list's `forge` carry it. */
  readonly id: string;
  /** Display name. */
  readonly label: string;
  /** Optional login implementation. The host login remains the default when absent. */
  readonly login?: ForgeLogin;
  /** True when this forge serves the remote. Synchronous; a throw counts as no match. */
  matchRemote(remote: ForgeRemote): boolean;
  /** A PR web URL on this forge to its identity, or null. */
  parsePullRequestUrl(url: string): ForgePullRequestIdentity | null;
  /** The PR's web URL. */
  pullRequestUrl(identity: ForgePullRequestIdentity): string;
  /** `login` here and below is the login of the project that asks, also when the PR is in another
   *  repository. Absent, the forge uses the host login. */
  readPullRequest(identity: ForgePullRequestIdentity, signal?: AbortSignal, login?: ForgeProjectLogin): Promise<ForgePullRequest>;
  /** The merged PRs among `identities`. */
  mergedPullRequests(identities: ArchivePullRequestIdentity[], signal: AbortSignal, login?: ForgeProjectLogin): Promise<MergedPullRequest[]>;
  open(input: ForgeOpenInput): ForgeProjectClient;
}

const DEFINITION_FUNCTIONS = ['matchRemote', 'parsePullRequestUrl', 'pullRequestUrl', 'readPullRequest', 'mergedPullRequests', 'open'] as const;

const forges = createKeyedRegistry<string, ForgeDefinition>({
  name: 'Forges',
  bootHint: 'register every forge, then call sealForges() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(definition: ForgeDefinition): void {
  if (typeof definition !== 'object' || definition === null) throw new Error('Forges: a forge definition must be an object.');
  if (typeof definition.id !== 'string' || definition.id.length === 0) throw new Error(`Forges: invalid id ${JSON.stringify(definition.id)}.`);
  if (typeof definition.label !== 'string' || definition.label.length === 0) throw new Error(`Forges: '${definition.id}' needs a label.`);
  for (const member of DEFINITION_FUNCTIONS) {
    if (typeof definition[member] !== 'function') throw new Error(`Forges: '${definition.id}' ${member} must be a function.`);
  }
  for (const member of PR_WAIT_METHODS) {
    if (definition[member] !== undefined && typeof definition[member] !== 'function') throw new Error(`Forges: '${definition.id}' ${member} must be a function when set.`);
  }
  if (definition.matchRemote.constructor?.name === 'AsyncFunction') throw new Error(`Forges: '${definition.id}' matchRemote must be synchronous.`);
}

/** Throws what `registerForge` would throw, without writing. */
export function checkForgeRegistration(definition: ForgeDefinition): void {
  checkShape(definition);
  forges.check(definition.id, definition);
}

export function registerForge(definition: ForgeDefinition): void {
  checkForgeRegistration(definition);
  forges.register(definition.id, definition);
}

export function sealForges(): void { forges.seal(); }

/** Whether the registry is sealed. Never throws. */
export function forgesSealed(): boolean { return forges.isSealed(); }

/** Registered forges in registration order. Throws until sealed. */
export function registeredForges(): ForgeDefinition[] { return forges.values(); }

const DEFAULT_PORTS: Record<string, string> = { http: '80', https: '443' };

function parseRemoteHostAndPath(remote: string): { host: string; segments: string[] } | null {
  const r = remote.trim().replace(/\/+$/, '');
  let host: string | undefined;
  let path: string | undefined;
  const url = /^(https?|ssh|git|git\+ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::(\d+))?\/(.+)$/i.exec(r);
  if (url) {
    const [, scheme, name, port, rest] = url;
    const web = scheme!.toLowerCase();
    host = port && DEFAULT_PORTS[web] !== undefined && DEFAULT_PORTS[web] !== port ? `${name}:${port}` : name;
    path = rest;
  } else {
    // Reject unrecognized URL schemes (e.g. `file:///...`) and Windows drive paths (`C:\...`, `C:/...`, `c:repo`).
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(r) || /^[a-z]:/i.test(r)) return null;
    // scp-like: [user@]host:path(.git) — a leading '/' (local path)
    // can't match the host group, so plain directories fall through to null.
    const scp = /^(?:[^@/:]+@)?([^:/]+):(.+)$/.exec(r);
    if (!scp) return null;
    [, host, path] = scp;
  }
  if (!host || !path) return null;
  const segments = path.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (segments.length === 0) return null;
  return { host: host.toLowerCase(), segments };
}

/**
 * Parse a git remote URL into host/owner/repo. Handles the scheme forms (`https://`, `ssh://`,
 * `git://`, with optional credentials and port) and the scp-like form (`git@host:owner/repo.git`).
 * An HTTP(S) host keeps a non-default port, because it names the web server; an SSH or git port
 * does not. Null for local paths and anything else that does not look like a forge remote.
 */
export function parseRemote(remote: string): ForgeRemote | null {
  const parsed = parseRemoteHostAndPath(remote);
  if (!parsed || parsed.segments.length < 2) return null;
  const { host, segments } = parsed;
  const owner = segments[segments.length - 2]!;
  const repo = segments[segments.length - 1]!;
  return { host, owner, repo };
}

/**
 * Canonical lowercased repository identity (`<host>/<full-path>`) derived from a git remote,
 * independent of registered forges. Credentials and SSH/git ports are stripped (non-default
 * HTTP/HTTPS ports are kept), and every path segment is preserved so nested groups and Azure
 * DevOps organisations do not collide. Null when the remote is absent, a local path, `file://`,
 * or otherwise unparsable.
 */
export function remoteRepositoryIdentity(remote: string | undefined): string | null {
  const parsed = remote ? parseRemoteHostAndPath(remote) : null;
  if (!parsed) return null;
  return `${parsed.host}/${parsed.segments.map((segment) => segment.toLowerCase()).join('/')}`;
}

/** Forges whose `matchRemote` threw once: each warns one time per process. */
const warnedForges = new Set<ForgeDefinition>();

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try { return String(error); } catch { return 'a thrown value with no string form'; }
}

function matches(definition: ForgeDefinition, remote: ForgeRemote, warn: (line: string) => void): boolean {
  try {
    const value: unknown = definition.matchRemote(remote);
    if ((typeof value === 'object' || typeof value === 'function') && value !== null && typeof (value as PromiseLike<unknown>).then === 'function') {
      // A promise is not an answer; consume its rejection so it cannot end the process.
      void Promise.resolve(value).catch(() => undefined);
      throw new Error('matchRemote must be synchronous');
    }
    return value === true;
  } catch (error) {
    if (warnedForges.has(definition)) return false;
    warnedForges.add(definition);
    warn(`[hsq] forge '${definition.id}' matchRemote threw (${errorText(error)}) — treated as no match`);
    return false;
  }
}

/**
 * The forge of a remote: the first registered definition whose `matchRemote` returns true, with
 * the parsed remote. Null for no remote, a remote that does not parse, or a remote no forge
 * matches. Throws until the registry is sealed.
 */
export function forgeForRemote(
  remote: string | undefined,
  warn: (line: string) => void = line => console.error(line),
): { forge: ForgeDefinition; remote: ForgeRemote } | null {
  const parsed = remote ? parseRemote(remote) : null;
  if (!parsed) return null;
  const forge = registeredForges().find(definition => matches(definition, parsed, warn));
  return forge ? { forge, remote: parsed } : null;
}

/** The forge id of a remote, from the remote string alone. Null when no forge matches. */
export function forgeKindOfRemote(remote: string | undefined): string | null {
  return forgeForRemote(remote)?.forge.id ?? null;
}

/**
 * A remote's web root (`https://<host>/<owner>/<repo>`), or null when no forge matches.
 *
 * Built from the PARSED remote, never by string-editing the raw one: a remote may carry
 * credentials (`https://user:token@github.com/o/r.git`), and the cockpit renders and links this
 * value. Rebuilding it from `{host, owner, repo}` leaves nothing to leak.
 */
export function forgeWebRoot(remote: string | undefined): string | null {
  const match = forgeForRemote(remote);
  return match ? `https://${match.remote.host}/${match.remote.owner}/${match.remote.repo}` : null;
}

/**
 * The forge that serves a PR identity's own repository, or null. An identity without `host` names
 * `github.com`. Unlike `forgeForRemote` it reads an unsealed registry as empty: the run store
 * builds PR URLs in cold commands too, and those never seal the forges.
 */
export function forgeForPullRequest(
  identity: { host?: string | undefined; owner: string; repo: string },
  warn: (line: string) => void = line => console.error(line),
): ForgeDefinition | null {
  if (!forgesSealed()) return null;
  const remote = { host: (identity.host ?? DEFAULT_FORGE_HOST).toLowerCase(), owner: identity.owner, repo: identity.repo };
  return registeredForges().find(definition => matches(definition, remote, warn)) ?? null;
}

/** The host a PR identity without `host` names. */
const DEFAULT_FORGE_HOST = 'github.com';

/**
 * A PR's web URL (spec 2026-11-28-forge-plugin-seam § URLs of a PR on another host): built by the
 * forge of the identity's host; with no such forge, the stored URL; with neither, the
 * `github.com` form for a `github.com` identity and undefined for another host.
 */
export function pullRequestWebUrl(
  identity: { host?: string | undefined; owner: string; repo: string; number: number },
  storedUrl?: string,
): string | undefined {
  const host = (identity.host ?? DEFAULT_FORGE_HOST).toLowerCase();
  const forge = forgeForPullRequest(identity);
  if (forge) return forge.pullRequestUrl({ host, owner: identity.owner, repo: identity.repo, number: identity.number });
  if (storedUrl !== undefined) return storedUrl;
  return host === DEFAULT_FORGE_HOST ? `https://${DEFAULT_FORGE_HOST}/${identity.owner}/${identity.repo}/pull/${identity.number}` : undefined;
}
