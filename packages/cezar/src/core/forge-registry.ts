/**
 * Forge registry (spec 2026-11-28-forge-plugin-seam, hearsay-tools/squawk#4471). Follows the
 * register → seal → read lifecycle of `core/registry.ts`. A project's forge is the first
 * definition, in registration order, whose `matchRemote` accepts the project's parsed remote.
 * Built-in forges register first, then host plugins by folder name.
 */
import type { GithubCommentsData } from '@open-mercato/cezar-contract/github';
import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract/runs';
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

/** The forge operations for one project's repository. `ForgeDefinition.open` returns it. */
export interface ForgeProjectClient {
  /** Availability. Never throws. */
  detect(): Promise<ForgeAvailability>;
  /** Web URL of the repo, an issue, a PR, a branch or a commit; null when the forge cannot build one. */
  webUrl(kind: ForgeWebRefKind, ref: string | number): string | null;
  /** Create a PR after Squawk pushed `branch`. Never throws. */
  createPullRequest(input: ForgeCreatePullRequestInput): Promise<ForgeCreatePullRequestOutcome>;
  /** Comments and reviews of a PR in this repository, oldest first. */
  pullRequestComments(number: number, options?: { refresh?: boolean }): Promise<GithubCommentsData>;
}

/** What `SquawkPluginApi.registerForge` takes. One object serves every project of its forge. */
export interface ForgeDefinition {
  /** Forge id, such as `github`. Health `forge.kind` and the project list's `forge` carry it. */
  readonly id: string;
  /** Display name. */
  readonly label: string;
  /** True when this forge serves the remote. Synchronous; a throw counts as no match. */
  matchRemote(remote: ForgeRemote): boolean;
  /** A PR web URL on this forge to its identity, or null. */
  parsePullRequestUrl(url: string): ForgePullRequestIdentity | null;
  /** The PR's web URL. */
  pullRequestUrl(identity: ForgePullRequestIdentity): string;
  readPullRequest(identity: ForgePullRequestIdentity, signal?: AbortSignal): Promise<ForgePullRequest>;
  /** The merged PRs among `identities`. */
  mergedPullRequests(identities: ArchivePullRequestIdentity[], signal: AbortSignal): Promise<MergedPullRequest[]>;
  open(input: { repoRoot: string; remote: ForgeRemote }): ForgeProjectClient;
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

/**
 * Parse a git remote URL into host/owner/repo. Handles the scheme forms (`https://`, `ssh://`,
 * `git://`, with optional credentials and port) and the scp-like form (`git@host:owner/repo.git`).
 * An HTTP(S) host keeps a non-default port, because it names the web server; an SSH or git port
 * does not. Null for local paths and anything else that does not look like a forge remote.
 */
export function parseRemote(remote: string): ForgeRemote | null {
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
    // scp-like: [user@]host:owner/repo(.git) — a leading '/' (local path)
    // can't match the host group, so plain directories fall through to null.
    const scp = /^(?:[^@/:]+@)?([^:/]+):(.+)$/.exec(r);
    if (!scp) return null;
    [, host, path] = scp;
  }
  if (!host || !path) return null;
  const parts = path.replace(/\.git$/i, '').split('/').filter(Boolean);
  const owner = parts[parts.length - 2];
  const repo = parts[parts.length - 1];
  if (!owner || !repo) return null;
  return { host: host.toLowerCase(), owner, repo };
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
