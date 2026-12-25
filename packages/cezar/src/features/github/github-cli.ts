import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ForgeProjectLogin, ForgeRemote } from '@hearsay-tools/squawk/plugin';
import { ghHostsFile } from '../../core/backend-detect.ts';
import { parseRemote } from '../../core/forge-registry.ts';
import { ghCommand, githubCallLogin, GithubRateLimitedError, HOST_LOGIN, overlaidEnv, runGh, runGithubRequest, type GithubCallLogin } from '../../core/github-request-gate.ts';
import { projectRemote, setProjectRemote } from './project-remote.ts';

const DEFAULT_GITHUB_HOST = 'github.com';

export interface GithubAuthFingerprint {
  fingerprint: string;
  persistOnDisk: boolean;
}

export { githubCallLogin, HOST_LOGIN };

/** One project as the driver calls GitHub for it. */
export interface GithubProject {
  readonly repoRoot: string;
  readonly login: ForgeProjectLogin;
}

export interface GithubContext {
  key: string;
  /** The login of the project when the operation started. */
  login: GithubCallLogin;
  env: { GH_HOST: string | undefined; GH_CONFIG_DIR: string | undefined };
  remote: ForgeRemote | null;
  authFingerprint: string;
  persistOnDisk: boolean;
}

function sha256Hex16(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findHostEntry(parsed: unknown, targetHost: string): Record<string, unknown> | undefined {
  if (!isRecord(parsed)) return undefined;
  for (const [hostKey, entry] of Object.entries(parsed)) {
    if (hostKey.toLowerCase() === targetHost && isRecord(entry)) return entry;
  }
  return undefined;
}

function readOauthToken(entry: Record<string, unknown>, activeUser: string): string | undefined {
  const users = isRecord(entry.users) ? entry.users : undefined;
  const userEntry = users && isRecord(users[activeUser]) ? users[activeUser] : undefined;
  const perUserToken = userEntry && typeof userEntry.oauth_token === 'string' && userEntry.oauth_token.length > 0
    ? userEntry.oauth_token
    : undefined;
  if (perUserToken) return perUserToken;
  return typeof entry.oauth_token === 'string' && entry.oauth_token.length > 0 ? entry.oauth_token : undefined;
}

function isGithubCloudHost(host: string): boolean {
  return host === DEFAULT_GITHUB_HOST || host.endsWith('.ghe.com');
}

/**
 * Derive a local auth identity fingerprint without spawning `gh` (spec 2026-12-18-forge-local-cache
 * Decision 3). Secret tokens are only hashed (16-hex SHA-256 prefix) and never stored or logged.
 * When no env token or readable `hosts.yml` active user exists, fails closed with `persistOnDisk: false`.
 */
export function resolveGithubAuthFingerprint(
  env: NodeJS.ProcessEnv = process.env,
  targetHost?: string | null,
): GithubAuthFingerprint {
  const host = (targetHost?.trim() || env.GH_HOST?.trim() || DEFAULT_GITHUB_HOST).toLowerCase();
  const envToken = isGithubCloudHost(host)
    ? (env.GH_TOKEN || env.GITHUB_TOKEN)
    : (env.GH_ENTERPRISE_TOKEN || env.GITHUB_ENTERPRISE_TOKEN);
  if (envToken) {
    return { fingerprint: `env:${sha256Hex16(envToken)}`, persistOnDisk: true };
  }
  const hostsPath = ghHostsFile(env);
  if (!hostsPath) return { fingerprint: 'unknown', persistOnDisk: false };
  try {
    const raw = readFileSync(hostsPath, 'utf8');
    const entry = findHostEntry(parseYaml(raw), host);
    const activeUser = typeof entry?.user === 'string' && entry.user.trim().length > 0
      ? entry.user.trim()
      : undefined;
    if (!entry || !activeUser) return { fingerprint: 'unknown', persistOnDisk: false };
    const oauthToken = readOauthToken(entry, activeUser);
    const fingerprint = oauthToken
      ? `hosts:${activeUser}:${sha256Hex16(oauthToken)}`
      : `hosts:${activeUser}`;
    return { fingerprint, persistOnDisk: true };
  } catch {
    return { fingerprint: 'unknown', persistOnDisk: false };
  }
}

function findDotGitSync(dir: string): { path: string; isFile: boolean } | undefined {
  let current = resolve(dir);
  for (;;) {
    const candidate = join(current, '.git');
    try {
      const s = statSync(candidate);
      if (s.isDirectory() || s.isFile()) return { path: candidate, isFile: s.isFile() };
    } catch {
      // walk up to parent directory
    }
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function resolveGitConfigPaths(repoRoot: string): string[] {
  const dotGit = findDotGitSync(repoRoot);
  if (!dotGit) return [];
  let gitDir = dotGit.path;
  if (dotGit.isFile) {
    try {
      const pointer = readFileSync(dotGit.path, 'utf8').trim();
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match?.[1]) return [];
      gitDir = resolve(dirname(dotGit.path), match[1].trim());
    } catch {
      return [];
    }
  }
  let commonDir = gitDir;
  try {
    const commonPointer = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (commonPointer) commonDir = resolve(gitDir, commonPointer);
  } catch {
    // non-worktree repo uses gitDir directly
  }
  const paths = [join(commonDir, 'config')];
  if (commonDir !== gitDir) paths.push(join(gitDir, 'config.worktree'));
  return paths;
}

function stripGitConfigValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"')) {
    let out = '';
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (ch === '\\' && i + 1 < trimmed.length) {
        out += trimmed[++i]!;
        continue;
      }
      if (ch === '"') break;
      out += ch;
    }
    return out.trim();
  }
  const commentIndex = trimmed.search(/\s[#;]/);
  return (commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed).trim();
}

function extractRemoteUrlsFromConfig(content: string): { origin?: string; first?: string } {
  let activeRemote: string | undefined;
  let origin: string | undefined;
  let first: string | undefined;
  for (const line of content.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/.exec(line);
    if (section) {
      const remoteMatch = /^remote\s+"([^"]+)"$/i.exec(section[1]!.trim());
      activeRemote = remoteMatch?.[1];
      continue;
    }
    if (!activeRemote) continue;
    const kv = /^\s*url\s*=\s*(.+)$/.exec(line);
    if (!kv?.[1]) continue;
    const url = stripGitConfigValue(kv[1]);
    if (!url) continue;
    if (first === undefined) first = url;
    if (activeRemote === 'origin' && origin === undefined) origin = url;
  }
  return { ...(origin ? { origin } : {}), ...(first ? { first } : {}) };
}

/** The text of each config file of the local repository; an unreadable one is empty. */
function readLocalGitConfigs(repoRoot: string): string[] {
  return resolveGitConfigPaths(repoRoot).map((configPath) => {
    try {
      return readFileSync(configPath, 'utf8');
    } catch {
      return '';
    }
  });
}

function remoteOfConfigs(configs: string[]): ForgeRemote | null {
  let originUrl: string | undefined;
  let firstUrl: string | undefined;
  for (const config of configs) {
    const extracted = extractRemoteUrlsFromConfig(config);
    if (extracted.origin) originUrl = extracted.origin;
    if (extracted.first && firstUrl === undefined) firstUrl = extracted.first;
  }
  const chosen = originUrl ?? firstUrl;
  return chosen ? parseRemote(chosen) : null;
}

/**
 * Read the local repository's matched remote (`origin`, or first configured remote) directly from
 * `.git/config` without spawning `git`, so `git remote set-url origin` takes effect immediately.
 */
export function readLocalGitRemote(repoRoot: string): ForgeRemote | null {
  return remoteOfConfigs(readLocalGitConfigs(repoRoot));
}

/** Squawk asks `git` about `origin` again after this time, so a change in an included or global config file shows. */
const ORIGIN_TTL_MS = 60_000;
/** While `git` fails, the last answer counts until it has this age, and `git` is not asked more often than this. */
const ORIGIN_MAX_AGE_MS = 5 * 60_000;
const ORIGIN_RETRY_MS = 5_000;
interface OriginRead { config: string; answer?: { remote: ForgeRemote | null; until: number }; askAt: number }
const origins = new Map<string, OriginRead>();

/**
 * The remote named `origin`, and no other one, as `git` resolves it with included files and `insteadOf`
 * rules: a GitHub App token is for this repository only. Synchronous, because a cache key waits for it,
 * so `readUrl` asks `git` again only after a change of the project's own config files or after a minute.
 * Throws when `git` fails and no answer for this config is young enough.
 */
export function gitOrigin(repoRoot: string, readUrl: (repoRoot: string) => string | null | undefined): ForgeRemote | null {
  const config = readLocalGitConfigs(repoRoot).join('\0');
  const last = origins.get(repoRoot);
  let read: OriginRead = last?.config === config ? last : { config, askAt: 0 };
  if (Date.now() >= read.askAt) {
    const url = readUrl(repoRoot);
    const now = Date.now();
    read = url === undefined
      ? { ...read, askAt: now + ORIGIN_RETRY_MS }
      : { config, answer: { remote: parseRemote(url ?? ''), until: now + ORIGIN_MAX_AGE_MS }, askAt: now + ORIGIN_TTL_MS };
    origins.set(repoRoot, read);
  }
  if (!read.answer || Date.now() >= read.answer.until) throw new Error('git failed to read the remote origin of this project. Try again');
  return read.answer.remote;
}

/** Record the remote `git` resolved for a project whose client opens now; `readUrl` asks git again after a change. */
export function openProjectRemote(repoRoot: string, resolved: ForgeRemote | null, readUrl: (repoRoot: string) => string | null | undefined): void {
  const configs = readLocalGitConfigs(repoRoot);
  setProjectRemote(repoRoot, { resolved, configured: remoteOfConfigs(configs), config: configs.join('\0') }, () => {
    const url = readUrl(repoRoot);
    return url === undefined ? undefined : parseRemote(url ?? '');
  });
}

/**
 * Full GitHub cache context combining checkout root, live matched remote, `GH_HOST`, `GH_CONFIG_DIR`,
 * and the identity: the key of the project's login, or the local `authFingerprint` of the host login
 * (never bare `[repoRoot, GH_HOST, GH_CONFIG_DIR]`). Never throws: with a login that cannot be used,
 * each request of the context rejects with the reason.
 */
export function githubContext(
  { repoRoot, login: projectLogin }: GithubProject,
  options?: { remote?: ForgeRemote | null | undefined; env?: NodeJS.ProcessEnv | undefined },
): GithubContext {
  const sourceEnv = options?.env ?? process.env;
  const configs = readLocalGitConfigs(repoRoot);
  const remote = projectRemote(repoRoot, configs.join('\0'), remoteOfConfigs(configs)) ?? options?.remote ?? null;
  const effectiveHost = (remote?.host || sourceEnv.GH_HOST?.trim() || DEFAULT_GITHUB_HOST).toLowerCase();
  const login = githubCallLogin(projectLogin);
  const env = { GH_HOST: effectiveHost, GH_CONFIG_DIR: login.key === undefined ? sourceEnv.GH_CONFIG_DIR : undefined };
  const auth = login.key === undefined
    ? resolveGithubAuthFingerprint(sourceEnv, effectiveHost)
    : { fingerprint: `login:${login.key}`, persistOnDisk: login.usable };
  const remoteTuple = remote
    ? [remote.host.toLowerCase(), remote.owner.toLowerCase(), remote.repo.toLowerCase()]
    : [null, null, null];
  const key = JSON.stringify([repoRoot, ...remoteTuple, effectiveHost, env.GH_CONFIG_DIR ?? null, auth.fingerprint]);
  return { key, login, env, remote, authFingerprint: auth.fingerprint, persistOnDisk: auth.persistOnDisk };
}

/** Fail fast before starting any interactive discovery/read when the gate of the login is paused. */
export function assertInteractiveGithubGateReady({ login }: GithubContext): void {
  const until = login.gate.pausedUntil();
  if (until !== undefined) throw new GithubRateLimitedError(until);
}

export function gh(repoRoot: string, args: string[], timeout: number, signal: AbortSignal | undefined, context: GithubContext): Promise<string> {
  // `GH_HOST` of the context wins: a login folder can hold more than one host.
  const { key, environment } = context.login;
  const login: GithubCallLogin = key === undefined ? context.login : {
    ...context.login,
    async environment() {
      const checked = await environment();
      return checked && { ...checked, env: { ...checked.env, GH_HOST: context.env.GH_HOST } };
    },
  };
  return runGh(login, args, { cwd: repoRoot, env: overlaidEnv(process.env, context.env), timeout, signal });
}

/** The program and the environment of a `gh` call that its caller starts. Rejects when the login cannot be used. */
export function projectGhCommand({ login }: GithubProject, base: NodeJS.ProcessEnv): ReturnType<typeof ghCommand> {
  return ghCommand(githubCallLogin(login), base);
}

/** Run one interactive GitHub operation through the gate of the login with interactive priority and fail-fast pause. */
export function runInteractiveGate<T>(
  context: GithubContext,
  request: (context: GithubContext) => Promise<T>,
  onSpawn?: () => void,
  signal?: AbortSignal,
): Promise<T> {
  return runGithubRequest(
    context.login,
    login => {
      onSpawn?.();
      return request({ ...context, login });
    },
    { priority: 'interactive', whenPaused: 'throw', ...(signal ? { signal } : {}) },
  );
}

/** Run one background GitHub operation through the gate of the login with fail-fast pause. */
export function runBackgroundGateFailFast<T>(
  context: GithubContext,
  request: (context: GithubContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return runGithubRequest(context.login, login => request({ ...context, login }), { whenPaused: 'throw', ...(signal ? { signal } : {}) });
}

/** Run one interactive `gh` read through the gate of the login with interactive priority and fail-fast pause. */
export function ghInteractive(
  repoRoot: string,
  args: string[],
  timeout: number,
  signal: AbortSignal | undefined,
  context: GithubContext,
  onSpawn?: () => void,
): Promise<string> {
  return runInteractiveGate(context, checked => gh(repoRoot, args, timeout, signal, checked), onSpawn, signal);
}

/** A repository as `gh` takes it by name. Without a name `gh` selects one itself, and in a fork with
 *  an `upstream` remote it selects the upstream (hearsay-tools/squawk#5728). */
export function ghRepository({ owner, repo }: { owner: string; repo: string }): string {
  return `${DEFAULT_GITHUB_HOST}/${owner}/${repo}`;
}

/** The project's repository as its remote names it. GitHub follows a rename for a read by number; a
 *  read that compares or searches names needs `sharedRepoHandle`. Throws without a remote, so that
 *  `gh` never selects one. */
export function projectRepository(context: GithubContext): { owner: string; repo: string } {
  if (!context.remote) throw new Error('no git remotes found');
  return { owner: context.remote.owner, repo: context.remote.repo };
}

/** `owner/name` → `{ owner, name }`, or null when the handle isn't a clean two-part slug. */
export function parseOwnerName(nameWithOwner: string): { owner: string; name: string } | null {
  const [owner, name, ...rest] = nameWithOwner.trim().split('/');
  return owner && name && rest.length === 0 ? { owner, name } : null;
}
