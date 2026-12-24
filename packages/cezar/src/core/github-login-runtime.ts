import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitSync } from '../git-command.ts';
import type { Home } from '../home/home.ts';
import { githubAgentsLogin, githubLoginPath, githubLoginToken, type GithubLogin } from './github-logins.ts';
import { forgeForRemote, type ForgeLoginEnvironment } from './forge-registry.ts';
import { productEnv } from './product-env.ts';

const CHECK_TTL_MS = 60 * 60 * 1000;
type CachedCheck = { fingerprint: string; at: number; route: 'host' | 'direct'; identity: { login: string; id: number } };
const checks = new Map<string, CachedCheck>();

export class GithubAgentsLoginError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubAgentsLoginError'; }
}

export function githubRemoteUrls(repoRoot: string): string[] {
  const urls = new Set<string>();
  for (const args of [['remote', 'get-url', '--all', 'origin'], ['remote', 'get-url', '--push', '--all', 'origin']]) {
    try {
      for (const url of gitSync(args, { cwd: repoRoot, timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)) {
        if (url.trim()) urls.add(url.trim());
      }
    } catch { /* A missing push remote is valid. */ }
  }
  return [...urls];
}

export function githubRemoteUsesSelfAuth(remote: string): boolean {
  try {
    const url = new URL(remote);
    const host = url.hostname.toLowerCase();
    // `git@github.com` is the standard SSH transport identity, not a saved
    // credential. Other SSH users, passwords, and all credential-bearing HTTPS
    // URLs must be rejected before the Agents login can rewrite the remote.
    if (url.protocol === 'ssh:') return host !== 'github.com' || Boolean(url.password) || url.username !== 'git';
    return Boolean(url.username || url.password);
  } catch {
    // SCP-style remotes (`git@github-work:owner/repo`) do not parse as URLs.
    const match = /^(?:(?<user>[^@/:]+)@)?(?<host>[^:/]+):/.exec(remote);
    if (!match?.groups) return true;
    return match.groups.host!.toLowerCase() !== 'github.com' || match.groups.user !== 'git';
  }
}

export function redactGithubRemote(remote: string): string {
  try {
    const url = new URL(remote);
    if (url.username || url.password) { url.username = '[credentials]'; url.password = ''; }
    return url.toString().replace(/\/$/, '');
  } catch {
    return remote.replace(/^([^@/:]+)@([^:]+):/, '[credentials]@$2:');
  }
}

function withEnvironment(base: Record<string, string>, environment: ForgeLoginEnvironment): Record<string, string> {
  const out = { ...base };
  for (const [key, value] of Object.entries(environment.env)) {
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  return out;
}

function withAuthorEnvironment(environment: ForgeLoginEnvironment, identity: { login: string; id: number }, repoRoot: string): ForgeLoginEnvironment {
  const env = { ...environment.env };
  const commonDir = gitSync(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot, timeout: 2_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const configDir = join(repoRoot, '.ai', 'squawk', 'github-login');
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const fileName = `${identity.id}-${identity.login.replace(/[^A-Za-z0-9_.-]/g, '_')}.gitconfig`;
  const authorConfig = join(configDir, fileName);
  writeFileSync(authorConfig, `[user]\n\tname = ${identity.login}\n\temail = ${identity.id}+${identity.login}@users.noreply.github.com\n`, { mode: 0o600 });
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  env.GIT_CONFIG_COUNT = String(count + 1);
  env[`GIT_CONFIG_KEY_${count}`] = `includeIf.gitdir:${resolve(commonDir)}/.path`;
  env[`GIT_CONFIG_VALUE_${count}`] = authorConfig;
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[key];
  return { ...environment, env };
}

function mismatch(expected: GithubLogin, actual: { login: string; id: number }): string {
  return `GitHub Agents login '${expected.id}' is configured for ${expected.account.login} (${expected.account.id}), but GitHub returned ${actual.login} (${actual.id})`;
}

/** Resolve and verify the configured Agents login. No selection means the host environment unchanged. */
export async function resolveGithubAgentsEnv(
  repoRoot: string,
  home: Home,
  baseEnv: Record<string, string>,
): Promise<{ env: Record<string, string>; login?: GithubLogin; identity?: { login: string; id: number }; loginEnvironment?: Record<string, string | undefined> }> {
  if ((productEnv('DRY_RUN', baseEnv) ?? productEnv('DRY_RUN')) === '1') return { env: baseEnv };
  const login = githubAgentsLogin(home, repoRoot);
  if (!login) return { env: baseEnv };
  const remotes = githubRemoteUrls(repoRoot);
  const selfAuthRemote = remotes.find(githubRemoteUsesSelfAuth);
  if (selfAuthRemote) throw new GithubAgentsLoginError(`GitHub Agents login cannot be used with a self-authenticating remote: ${redactGithubRemote(selfAuthRemote)}`);
  const remote = remotes[0];
  const matched = remote ? forgeForRemote(remote) : null;
  if (!matched || !matched.forge.login) throw new GithubAgentsLoginError(`GitHub Agents login '${login.id}' is unavailable for this project remote`);
  let token;
  try {
    token = githubLoginToken(githubLoginPath(login));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new GithubAgentsLoginError(`GitHub Agents login '${login.id}' (${login.account.login}, ${login.account.id}) is unavailable: ${reason}`, { cause: error });
  }
  const cached = checks.get(login.id);
  if (cached && cached.fingerprint === token.fingerprint && Date.now() - cached.at < CHECK_TTL_MS) {
    const environment = withAuthorEnvironment(matched.forge.login.environment(githubLoginPath(login), repoRoot, cached.route), cached.identity, repoRoot);
    return { env: withEnvironment(baseEnv, environment), login, identity: cached.identity, loginEnvironment: environment.env };
  }
  let firstError: unknown;
  for (const route of ['host', 'direct'] as const) {
    const environment = matched.forge.login.environment(githubLoginPath(login), repoRoot, route);
    try {
      const identity = await matched.forge.login.whoAmI(environment);
      if (identity.login !== login.account.login || identity.id !== login.account.id) {
        firstError = new GithubAgentsLoginError(mismatch(login, identity));
        continue;
      }
      checks.set(login.id, { fingerprint: token.fingerprint, at: Date.now(), route, identity });
      const attributed = withAuthorEnvironment(environment, identity, repoRoot);
      return { env: withEnvironment(baseEnv, attributed), login, identity, loginEnvironment: attributed.env };
    } catch (error) {
      firstError = error;
    }
  }
  throw new GithubAgentsLoginError(`GitHub Agents login '${login.id}' (${login.account.login}, ${login.account.id}) could not be verified: ${firstError instanceof Error ? firstError.message : String(firstError)}`, { cause: firstError });
}

export function clearGithubLoginVerificationCache(): void { checks.clear(); }
