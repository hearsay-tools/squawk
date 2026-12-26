import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gitSync } from '../git-command.ts';
import type { Home } from '../home/home.ts';
import { expandTilde } from '../paths.ts';
import { buildChildEnv, unsetEnvKey } from './agent-env.ts';
import { clearGithubAppTokenRefusals, githubAppLoginKey, githubAppProject, githubAppTokenEndsSoon, renewGithubAppToken, sameRepository, savedGithubAppToken, validLoginFolder, type GithubAppToken, type ValidLoginFolderOptions } from './github-login-folder.ts';
import { githubAgentsLogin, githubCockpitLogin, githubLoginPath, GithubLoginSettingError, githubLoginToken, readGithubLoginToken, type GithubLogin, type GithubLoginChoice } from './github-logins.ts';
import { ForgeRateLimitedError, forgeForRemote, parseRemote, type ForgeLogin, type ForgeLoginEnvironment, type ForgeLoginIdentity, type ForgeProjectLogin, type ForgeRemote, type ForgeUsedToken } from './forge-registry.ts';
import { githubRequestGateFor, isGithubUnauthorized } from './github-request-gate.ts';
import { clearSessionTokens, keepSessionToken, type SessionTokenFailure, type SessionTokenNote } from './github-session-token.ts';
import { AGENTS_LOGIN_REFUSED } from './launch-refusal.ts';
import { productEnv, productEnvEntries } from './product-env.ts';

const CHECK_TTL_MS = 60 * 60 * 1000;
/** The age at which the timer of a session repeats the check: Squawk does not see the calls of an agent. A run can come a minute later, so a refused token stays for at most ten minutes. */
const SESSION_CHECK_TTL_MS = 9 * 60 * 1000;
type Route = 'host' | 'direct';
type CachedCheck = { fingerprint: string; at: number; route: Route; identity: ForgeLoginIdentity };
/** By login folder: a GitHub App has one for each repository and level. */
const checks = new Map<string, CachedCheck>();
/** The checks that run now, by login, token and account. */
const checksInFlight = new Map<string, Promise<CachedCheck>>();
/** How long the `gh` calls of the cockpit keep the answer of a failed check, so a poll does not ask again each time. */
const REFUSED_TTL_MS = 60_000;
const refusals = new Map<string, { check: string; until: number; error: unknown }>();
/** The used tokens that Squawk asks GitHub about now, so calls that fail together ask once. */
const replacing = new Map<string, Promise<boolean>>();

/** An author set in the environment wins over every Git config entry. */
const AUTHOR_VARS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];
/** Git takes `author.*` and `committer.*` before `user.*`, in whichever file they are, so a login sets all three. */
const AUTHOR_SECTIONS = ['user', 'author', 'committer'];

export class GithubAgentsLoginError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubAgentsLoginError'; }
}

export class GithubCockpitLoginError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubCockpitLoginError'; }
}

/** A verified Agents login of one launch. */
export interface GithubAgentsLogin {
  identity: ForgeLoginIdentity;
  /** The variables that make a session use the login, to set last over `sessionEnv`. */
  overlay(sessionEnv: Record<string, string>, backend: string): Record<string, string>;
  /** Only for a GitHub App: keep the token of this launch valid until the returned function runs. */
  keepValid?(note: (note: SessionTokenNote) => void): () => void;
}

/** `login` over `base`: the values to set, the names to remove, and `gitConfig` after the entries
 *  that `base` has. Git applies the entries in order, so the login's entries win. */
function layer(login: ForgeLoginEnvironment, base: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...login.env };
  const inherited = Number(base.GIT_CONFIG_COUNT ?? 0);
  let count = Number.isInteger(inherited) && inherited > 0 ? inherited : 0;
  for (const [key, value] of login.gitConfig) {
    env[`GIT_CONFIG_KEY_${count}`] = key;
    env[`GIT_CONFIG_VALUE_${count}`] = value;
    count += 1;
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

function redactRemote(remote: string): string {
  try {
    const url = new URL(remote);
    if (!url.username && !url.password) return remote;
    url.username = '***';
    url.password = '';
    return url.toString();
  } catch { return remote; }
}

function remoteUrls(repoRoot: string, remote: string, env: Record<string, string | undefined>, push: boolean): string[] {
  const args = ['remote', 'get-url', ...(push ? ['--push'] : []), '--all', '--', remote];
  return gitSync(args, { cwd: repoRoot, env, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] })
    .split(/\r?\n/).map(url => url.trim()).filter(Boolean);
}

/**
 * Whether Git sends an `Authorization` header of its own to the address. Git reads only the entries
 * with the longest matching URL, so the login's reset for the host does not reach a header that is
 * saved for one repository or owner.
 */
function sendsSavedHeader(repoRoot: string, remote: string, env: Record<string, string | undefined>, address: string): boolean {
  try {
    return gitSync(['config', '--get-urlmatch', 'http.extraheader', address], { cwd: repoRoot, env, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch (error) {
    // Git exits 1 when no entry matches.
    if ((error as { status?: unknown }).status === 1) return false;
    throw new GithubAgentsLoginError(`git cannot read the http.extraheader setting for the remote ${redactRemote(remote)}`, { cause: error });
  }
}

/** Whether `~/.netrc` has a login for the host. Curl gives Git that login before Git asks a credential
 *  helper. A `default` entry is a login for every host. */
function netrcNames(host: string): boolean {
  let text: string;
  try { text = readFileSync(expandTilde('~/.netrc'), 'utf8'); } catch { return false; }
  const tokens = (text.replace(/^\s*#.*$/gm, '').match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []).map(token => token.replace(/^"(.*)"$/s, '$1'));
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.toLowerCase();
    if (token === 'default' || (token === 'machine' && tokens[i + 1]?.toLowerCase() === host)) return true;
    // The next token is a value: a password can be the word `default`.
    if (['machine', 'login', 'password', 'account'].includes(token)) i += 1;
  }
  return false;
}

/**
 * The forge login support of one remote of the project. Refuses a remote on which Git would use a login
 * of its own. It asks Git for the addresses with the login's environment applied, so an SSH host
 * alias, a user name in the URL and an `insteadOf` rule of the host all show as what Git will use.
 */
export function projectForgeLogin(repoRoot: string, configDir: string, remote = 'origin'): ForgeLogin {
  return checkedForgeRemote(repoRoot, configDir, remote).support;
}

/** `projectForgeLogin` with the addresses that Git uses for the remote. */
function checkedForgeRemote(repoRoot: string, configDir: string, remote: string): { support: ForgeLogin; addresses: string[] } {
  // A branch can name an address, with a password in it, in place of a remote.
  const name = redactRemote(remote);
  let configured: string[];
  try { configured = remoteUrls(repoRoot, remote, {}, false); }
  catch (error) {
    // Git exits 2 when it has no remote with the name.
    const reason = (error as { status?: unknown }).status === 2
      ? `A GitHub login needs a remote named ${name}, and git has none with that name in this project`
      : `git failed to read the remote ${name} of this project. Try again`;
    throw new GithubAgentsLoginError(reason, { cause: error });
  }
  const matched = configured[0] === undefined ? null : forgeForRemote(configured[0]);
  const support = matched?.forge.login;
  const env = support ? layer(support.environment(configDir, 'host', process.env), process.env) : undefined;
  let effective: string[];
  try { effective = env ? [...remoteUrls(repoRoot, remote, env, false), ...remoteUrls(repoRoot, remote, env, true)] : configured; }
  catch (error) { throw new GithubAgentsLoginError(`git cannot read the push address of the remote ${name}`, { cause: error }); }
  for (const address of effective) {
    let url: URL | undefined;
    try { url = new URL(address); } catch { /* An SCP-style or local address. */ }
    if (support && url?.protocol === 'https:' && !url.username && !url.password && forgeForRemote(address)?.forge === matched?.forge) continue;
    throw new GithubAgentsLoginError(
      `The project cannot use a GitHub login: git uses ${redactRemote(address)} for the remote ${name}, which chooses its own login. `
      + 'Use a plain github.com address with no user name, password or SSH host alias, and no insteadOf rule that changes it');
  }
  if ([...new Set(effective)].some(address => sendsSavedHeader(repoRoot, remote, env!, address))) {
    throw new GithubAgentsLoginError(`The project cannot use a GitHub login: the git config has an http.extraheader for the address of the remote ${name}, and git sends that header in place of the login. Remove that entry`);
  }
  const host = matched!.remote.host;
  if (netrcNames(host)) throw new GithubAgentsLoginError(`The project cannot use a GitHub login: ~/.netrc has a login for ${host}, and git uses that one first`);
  return { support: support!, addresses: effective };
}

function reasonOf(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split('\n')[0]!;
}

/** The end of an error about the login of a setting. Without a `login`, a file that cannot be read does not tell whether the project has one. */
function loginFailure(login: GithubLogin | undefined, error: unknown): string {
  const reason = reasonOf(error);
  if (login) return `${login.account.login} ('${login.id}') cannot be used: ${reason}`;
  if (error instanceof GithubLoginSettingError) return `of this project cannot be used: ${reason}. Choose a login in Settings → GitHub login`;
  return `setting cannot be read: ${reason}`;
}

function whoAmI(support: ForgeLogin, configDir: string, route: Route): Promise<ForgeLoginIdentity> {
  return support.whoAmI(support.environment(configDir, route, process.env));
}

const sameAccount = (a: ForgeLoginIdentity, b: ForgeLoginIdentity): boolean => a.id === b.id;

/**
 * The account of a folder that has no recorded account yet. A proxy can put its own token in place
 * of the folder's, and GitHub then answers with the account of the proxy. So an answer other than
 * the user in the folder's `hosts.yml` counts only when the direct route gives it.
 */
export async function identifyGithubLoginFolder(support: ForgeLogin, configDir: string): Promise<ForgeLoginIdentity> {
  const { user } = githubLoginToken(configDir);
  let answered: string;
  try {
    const identity = await whoAmI(support, configDir, 'host');
    if (identity.login.toLowerCase() === user.toLowerCase()) return identity;
    answered = `GitHub answered as ${identity.login}`;
  } catch (error) { answered = reasonOf(error); }
  try { return await whoAmI(support, configDir, 'direct'); }
  catch (error) {
    throw new GithubAgentsLoginError(`GitHub did not confirm the login ${user} of ${configDir}. With the network settings of the host: ${answered}. Directly: ${reasonOf(error)}`, { cause: error });
  }
}

const checkKey = (login: GithubLogin, configDir: string, fingerprint: string): string => JSON.stringify([login.id, configDir, login.account.id, fingerprint]);

/** GitHub refused the token of the folder, on the route that decides. */
const refusedToken = (error: unknown): boolean => isGithubUnauthorized(error) || (error instanceof GithubAgentsLoginError && isGithubUnauthorized(error.cause));

async function verify(support: ForgeLogin, login: GithubLogin, configDir: string, maxAge = CHECK_TTL_MS): Promise<CachedCheck> {
  const { fingerprint } = githubLoginToken(configDir);
  const cached = checks.get(configDir);
  const age = cached ? Date.now() - cached.at : -1;
  if (cached && cached.fingerprint === fingerprint && sameAccount(cached.identity, login.account) && age >= 0 && age < maxAge) return cached;
  const key = checkKey(login, configDir, fingerprint);
  const running = checksInFlight.get(key);
  if (running) return running;
  const check = askGithub(support, login, configDir, fingerprint)
    .then(passed => { checks.set(configDir, passed); return passed; }, error => {
      if (refusedToken(error)) forgetCheck(configDir, fingerprint);
      throw error;
    })
    .finally(() => { checksInFlight.delete(key); });
  checksInFlight.set(key, check);
  return check;
}

function forgetCheck(configDir: string, fingerprint: string): void {
  if (checks.get(configDir)?.fingerprint === fingerprint) checks.delete(configDir);
}

/** `verify`, and once more after `renew` when GitHub refuses the token of an App. */
async function verifyRenewed(support: ForgeLogin, login: GithubLogin, configDir: string, renew: ((refused: string) => Promise<void>) | undefined, maxAge?: number): Promise<CachedCheck> {
  const { fingerprint } = githubLoginToken(configDir);
  try { return await verify(support, login, configDir, maxAge); } catch (error) {
    if (!renew || !refusedToken(error)) throw error;
    await renew(fingerprint);
    return verify(support, login, configDir, maxAge);
  }
}

interface CheckedFolder { configDir: string; check: CachedCheck; token?: GithubAppToken }

/** The folder of a login with a token that GitHub accepts for the saved account. For a `repeated` call a failure answers for a time without a request. */
async function checkedFolder(home: Home, choice: GithubLoginChoice, repoRoot: string, support: ForgeLogin, options: ValidLoginFolderOptions = {}): Promise<CheckedFolder> {
  const { configDir, token } = await validLoginFolder(home, choice, repoRoot, support, options);
  const { login } = choice;
  const current = (): string => checkKey(login, configDir, githubLoginToken(configDir).fingerprint);
  const failed = options.repeated ? refusals.get(configDir) : undefined;
  if (failed && failed.check === current() && Date.now() < failed.until) throw failed.error;
  try {
    const check = await verifyRenewed(support, login, configDir, token && (refused => renewGithubAppToken(token, { repeated: options.repeated === true, refused })));
    refusals.delete(configDir);
    return { configDir, check, ...(token ? { token } : {}) };
  } catch (error) {
    // The gate of the login holds its own pause after a rate limit.
    if (options.repeated && !(error instanceof ForgeRateLimitedError)) refusals.set(configDir, { check: current(), until: Date.now() + REFUSED_TTL_MS, error });
    throw error;
  }
}

/** The environment of one checked login. A call with the token of an App can ask about that token later. */
function loginEnvironment(support: ForgeLogin, { configDir, check: { route }, token }: CheckedFolder, repeated = false): ForgeLoginEnvironment {
  const environment = support.environment(configDir, route, process.env);
  return token ? { ...environment, usedToken: () => usedToken(support, token, environment, repeated) } : environment;
}

function usedToken(support: ForgeLogin, token: GithubAppToken, environment: ForgeLoginEnvironment, repeated: boolean): ForgeUsedToken {
  const { value, fingerprint } = readGithubLoginToken(token.folder);
  const { login } = token.choice;
  const replace = async (): Promise<boolean> => {
    // `gh` takes this variable before the token of the folder, which can be a newer one now.
    const used = { ...environment, env: { ...environment.env, GH_TOKEN: value } };
    try {
      await githubRequestGateFor(login.id).run(() => support.whoAmI(used), { priority: 'interactive', whenPaused: 'throw' });
      return false;
    } catch (error) { if (!isGithubUnauthorized(error)) return false; }
    forgetCheck(token.folder, fingerprint);
    try { await renewGithubAppToken(token, { refused: fingerprint, repeated }); } catch (error) { throw cockpitLoginError(login, error); }
    return true;
  };
  return {
    replaceRefused() {
      const key = checkKey(login, token.folder, fingerprint);
      const running = replacing.get(key) ?? replace().finally(() => { replacing.delete(key); });
      replacing.set(key, running);
      return running;
    },
  };
}

/** One run of the timer of a session. It fails only when the folder needs a new token and gets none: a check without an answer says nothing about the token. */
async function refreshSessionToken(support: ForgeLogin, token: GithubAppToken): Promise<SessionTokenFailure | 'valid' | 'unknown'> {
  const { folder, choice: { login } } = token;
  let refused = false;
  let renewal: 'none' | 'running' | 'done' = 'none';
  const renew = async (fingerprint?: string): Promise<void> => {
    refused = fingerprint !== undefined;
    renewal = 'running';
    await renewGithubAppToken(token, fingerprint === undefined ? {} : { refused: fingerprint });
    renewal = 'done';
  };
  try {
    if (githubAppTokenEndsSoon(folder)) await renew();
    await verifyRenewed(support, login, folder, renew, SESSION_CHECK_TTL_MS);
    return 'valid';
  } catch (error) {
    const state = renewal as 'none' | 'running' | 'done';
    if (state !== 'running' && !refusedToken(error)) return state === 'done' ? 'valid' : 'unknown';
    const endsAt = refused ? undefined : savedGithubAppToken(folder)?.expiresAt;
    return { reason: reasonOf(error), ...(endsAt === undefined ? {} : { endsAt }) };
  }
}

async function askGithub(support: ForgeLogin, login: GithubLogin, configDir: string, fingerprint: string): Promise<CachedCheck> {
  const ask = (route: Route): Promise<ForgeLoginIdentity> =>
    githubRequestGateFor(login.id).run(() => whoAmI(support, configDir, route), { priority: 'interactive', whenPaused: 'throw' });
  const passed = (route: Route, identity: ForgeLoginIdentity): CachedCheck => ({ fingerprint, at: Date.now(), route, identity });
  const answered = await ask('host');
  if (sameAccount(answered, login.account)) return passed('host', answered);
  // Another account: a proxy can have put its own token in place of the folder's.
  let direct: string;
  let cause: unknown;
  try {
    const identity = await ask('direct');
    if (sameAccount(identity, login.account)) return passed('direct', identity);
    direct = `GitHub answered as ${identity.login}`;
  } catch (error) {
    if (error instanceof ForgeRateLimitedError) throw error;
    direct = reasonOf(error);
    cause = error;
  }
  throw new GithubAgentsLoginError(`GitHub answered as ${answered.login}. Without a proxy: ${direct}`, { cause });
}

/** A Git config file for the author of one account. The content is fixed, so launches can share it. */
function authorConfigFile(dataDir: string, identity: ForgeLoginIdentity): string {
  const dir = join(dataDir, 'github-login');
  const file = join(dir, `${identity.id}-${identity.login.replace(/[^A-Za-z0-9_.-]/g, '_')}.gitconfig`);
  const { name, email } = githubLoginAuthor(identity);
  const authors = AUTHOR_SECTIONS.map(section => `[${section}]\n\tname = "${name}"\n\temail = "${email}"\n`).join('');
  const content = `${authors}[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n`;
  try { if (readFileSync(file, 'utf8') === content) return file; } catch { /* Not written yet. */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, file);
  return file;
}

export function githubLoginAuthor(identity: ForgeLoginIdentity): { name: string; email: string } {
  return { name: identity.login, email: `${identity.id}+${identity.login}@users.noreply.github.com` };
}

/** The author entries for the checkout and its worktrees only, so a repository that a test makes keeps its own author. */
function authorEntries(repoRoot: string, dataDir: string, identity: ForgeLoginIdentity): Array<[string, string]> {
  const common = realpathSync(gitSync(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot, timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  const pattern = common.replace(/[\\*?[\]]/g, String.raw`\$&`);
  const file = authorConfigFile(dataDir, identity);
  // The main checkout has the common directory itself as its Git directory; a linked worktree has one below it.
  return [[`includeIf.gitdir:${pattern}.path`, file], [`includeIf.gitdir:${pattern}/**.path`, file]];
}

/** Resolve and verify the project's Agents login. No selection, or a dry run, gives undefined with no request to GitHub. */
export async function resolveGithubAgentsLogin(repoRoot: string, dataDir: string, home: Home): Promise<GithubAgentsLogin | undefined> {
  if (productEnv('DRY_RUN') === '1') return undefined;
  let login: GithubLogin | undefined;
  try {
    for (let again = true; ; again = false) {
      const choice = githubAgentsLogin(home, repoRoot);
      login = choice?.login;
      if (!choice) return undefined;
      const checked = await gitLoginFolder(home, choice, repoRoot, repoRoot, 'origin');
      // The user can have removed a right during the check.
      if (isDeepStrictEqual(githubAgentsLogin(home, repoRoot), choice)) return agentsLoginOf(repoRoot, dataDir, checked);
      if (!again) throw new GithubAgentsLoginError('the setting changed during the check. Start the task again');
    }
  } catch (error) {
    throw new GithubAgentsLoginError(`${AGENTS_LOGIN_REFUSED} ${loginFailure(login, error)}`, { cause: error });
  }
}

function agentsLoginOf(repoRoot: string, dataDir: string, { support, configDir, check: { route, identity }, token }: CheckedFolder & { support: ForgeLogin }): GithubAgentsLogin {
  const author = authorEntries(repoRoot, dataDir, identity);
  return {
    identity,
    overlay(sessionEnv, backend) {
      const child = buildChildEnv({ backend, extraEnv: sessionEnv });
      const environment = support.environment(configDir, route, child);
      const env = layer({ env: environment.env, gitConfig: [...environment.gitConfig, ...author] }, child);
      // The start files of a shell can ask for this variable, and then leave the login as it is.
      const entries = [...Object.entries({ ...env, ...productEnvEntries('AGENTS_LOGIN', '1') }), ...AUTHOR_VARS.map(name => [name, undefined] as const)];
      return Object.fromEntries(entries.map(([name, value]) => value === undefined ? [unsetEnvKey(name), ''] : [name, value]));
    },
    ...(token ? { keepValid: note => keepSessionToken({ key: configDir, account: identity.login, refresh: () => refreshSessionToken(support, token) }, note) } : {}),
  };
}

/** The environment of an autosave: the author only. It needs no token, so a failed login never blocks a save. */
export function githubAuthorEnv({ name, email }: { name: string; email: string }): Record<string, string | undefined> {
  return layer({
    env: Object.fromEntries(AUTHOR_VARS.map(variable => [variable, undefined])),
    gitConfig: [
      ...AUTHOR_SECTIONS.flatMap((section): Array<[string, string]> => [[`${section}.name`, name], [`${section}.email`, email]]),
      ['commit.gpgsign', 'false'],
    ],
  }, process.env);
}

function cockpitLoginError(login: GithubLogin | undefined, error: unknown): Error {
  // A caller reads the end of the pause from this error.
  if (error instanceof ForgeRateLimitedError) return error;
  return new GithubCockpitLoginError(`The Cockpit login ${loginFailure(login, error)}`, { cause: error });
}

/** Run `use` with the project's Cockpit login. No selection, or a dry run, gives undefined. An error names the login. */
async function withCockpitLogin<T>(repoRoot: string, home: Home, use: (choice: GithubLoginChoice) => Promise<T>): Promise<T | undefined> {
  if (productEnv('DRY_RUN') === '1') return undefined;
  let login: GithubLogin | undefined;
  try {
    const choice = githubCockpitLogin(home, repoRoot);
    login = choice?.login;
    return choice && await use(choice);
  } catch (error) { throw cockpitLoginError(login, error); }
}

/**
 * The project's Cockpit login for the `gh` calls of a forge. `gh` takes the token from the login's
 * folder and the repository by name, so this does not check which login `git` uses for the remote:
 * `resolveGithubCockpitGitEnv` does.
 */
export function githubCockpitProjectLogin(repoRoot: string, home: Home, support: ForgeLogin): ForgeProjectLogin {
  return {
    key() {
      if (productEnv('DRY_RUN') === '1') return undefined;
      let login: GithubLogin | undefined;
      try {
        const choice = githubCockpitLogin(home, repoRoot);
        login = choice?.login;
        if (choice?.kind === 'github-app') return githubAppLoginKey(home, choice, repoRoot, support);
        return choice && `${choice.login.id}:${githubLoginToken(githubLoginPath(choice.login)).fingerprint}`;
      } catch (error) { throw cockpitLoginError(login, error); }
    },
    environment: () => withCockpitLogin(repoRoot, home, async choice => {
      return loginEnvironment(support, await checkedFolder(home, choice, repoRoot, support, { repeated: true }), true);
    }),
  };
}

/**
 * The checked remote of one `git` action and the folder of its login. The token of a GitHub App is for
 * the repository of `origin`, so another repository is refused here, before a request and before `git`
 * asks for a login.
 */
async function gitLoginFolder(home: Home, choice: GithubLoginChoice, repoRoot: string, checkout: string, remote: string, options?: ValidLoginFolderOptions): Promise<CheckedFolder & { support: ForgeLogin }> {
  // The addresses do not depend on the folder, and an App has none before its first token.
  const { support, addresses } = checkedForgeRemote(checkout, choice.kind === 'folder' ? githubLoginPath(choice.login) : home.githubAppTokens, remote);
  if (choice.kind === 'github-app') {
    const isOther = (repository: ForgeRemote) => (address: string): boolean => { const target = parseRemote(address); return !target || !sameRepository(target, repository); };
    let { repository } = githubAppProject(repoRoot, support);
    // The remote can have another address since Squawk read it.
    if (addresses.some(isOther(repository))) ({ repository } = githubAppProject(repoRoot, support, true));
    const other = addresses.find(isOther(repository));
    if (other !== undefined) throw new GithubAgentsLoginError(`A GitHub App login works only with the repository of origin, ${repository.owner}/${repository.repo}, and the remote ${redactRemote(remote)} is ${redactRemote(other)}`);
  }
  return { support, ...await checkedFolder(home, choice, repoRoot, support, options) };
}

/** Check a GitHub App for a project before the setting is saved: its rights in the repository, a new token, and its account. */
export async function checkGithubAppChoice(home: Home, choice: GithubLoginChoice, repoRoot: string): Promise<void> {
  await gitLoginFolder(home, choice, repoRoot, repoRoot, 'origin', { choosing: true });
}

/** What to set over the process environment for the `git` commands of one cockpit action: the login
 *  and its author. An undefined value removes the variable. Undefined for the host login. `checkout`
 *  is where the action runs `git`: a worktree can have Git settings of its own. `remote` gives the
 *  one that the action uses, and runs only for a set login. The checks can take some requests, so a
 *  setting that changed in that time stops the action: the user can have removed a right.
 *  `usedToken` is for a `git` that starts now with the token of an App. */
export function resolveGithubCockpitGitEnv(repoRoot: string, dataDir: string, home: Home, checkout = repoRoot, remote: () => Promise<string> = async () => 'origin'): Promise<{ env: Record<string, string | undefined>; usedToken?: () => ForgeUsedToken } | undefined> {
  return withCockpitLogin(repoRoot, home, async choice => {
    const { support, ...checked } = await gitLoginFolder(home, choice, repoRoot, checkout, await remote());
    const { env, gitConfig, usedToken: used } = loginEnvironment(support, checked);
    const author = Object.fromEntries(AUTHOR_VARS.map(name => [name, undefined]));
    const result = { ...layer({ env, gitConfig: [...gitConfig, ...authorEntries(repoRoot, dataDir, checked.check.identity)] }, process.env), ...author };
    if (!isDeepStrictEqual(githubCockpitLogin(home, repoRoot), choice)) throw new GithubAgentsLoginError('the setting changed during the check. Try again');
    return { env: result, ...(used ? { usedToken: used } : {}) };
  });
}

export function clearGithubLoginVerificationCache(): void {
  checks.clear();
  checksInFlight.clear();
  refusals.clear();
  replacing.clear();
  clearSessionTokens();
  clearGithubAppTokenRefusals();
}
