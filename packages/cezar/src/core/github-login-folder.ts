/**
 * The login folder of a GitHub App (spec 2026-12-23-github-logins). `gh` and `git` read a token from
 * a folder. A folder login has a lasting one; the token of an App lives one hour, so this gives the
 * folder with a valid token and gets a new token first when the saved one is about to end.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { githubAppPermissionsSchema, type GithubAppPermissions } from '@open-mercato/cezar-contract/github-login-requests';
import type { Home } from '../home/home.ts';
import { replacePrivate } from '../home/private-files.ts';
import { ForgeRateLimitedError, registeredForges, type ForgeAppCredentials, type ForgeLogin, type ForgeLoginApp, type ForgeLoginIdentity, type ForgeRemote } from './forge-registry.ts';
import { availableGithubAppPermissions, githubAppPermissionNames, sortedGithubAppPermissions } from './github-app-levels.ts';
import { GithubAppError, githubAppHostsFile, readGithubAppKey } from './github-app-store.ts';
import { githubAppLoginId, githubLoginPath, githubLoginToken, githubLoginTransaction, type GithubLoginChoice } from './github-logins.ts';
import { githubRequestGateFor } from './github-request-gate.ts';

type AppChoice = Extract<GithubLoginChoice, { kind: 'github-app' }>;

/** A token with less time left is replaced before an action uses it. */
const RENEW_BEFORE_MS = 10 * 60 * 1000;
/** How long a repeated call keeps the answer of a failed request for a token. */
const REFUSED_TTL_MS = 60_000;
const TOKEN_LINE = '# squawk-app-token ';
const tokenLineSchema = z.object({ expiresAt: z.iso.datetime({ offset: true }), permissions: githubAppPermissionsSchema });

/** What one saved token of an App is for: a login with its permissions, and one repository. A later change of the project does not change it. */
export interface GithubAppToken {
  readonly home: Home;
  readonly choice: AppChoice;
  readonly app: ForgeLoginApp;
  readonly repository: ForgeRemote;
  readonly folder: string;
}

const minting = new Map<string, Promise<void>>();
const refusals = new Map<string, { until: number; error: unknown }>();

export function clearGithubAppTokenRefusals(): void { minting.clear(); refusals.clear(); }

const hash16 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
const repositoryKey = ({ host, owner, repo }: ForgeRemote): string => `${host}/${owner}/${repo}`.toLowerCase();

export function sameRepository(a: ForgeRemote, b: ForgeRemote): boolean { return repositoryKey(a) === repositoryKey(b); }

/** The login support of the forge that has the project's `origin` and Apps; undefined when none has. */
export function githubAppSupport(repoRoot: string): ForgeLogin | undefined {
  return registeredForges().map(forge => forge.login).find(login => login?.app?.repository(repoRoot));
}

/** The App support of the forge and the repository that a token of this project is for. `refresh` asks `git` now. */
export function githubAppProject(repoRoot: string, support: ForgeLogin | undefined, refresh?: boolean): { app: ForgeLoginApp; repository: ForgeRemote } {
  const repository = support?.app?.repository(repoRoot, refresh);
  if (!support?.app || !repository) throw new GithubAppError('A GitHub App login needs a remote named origin with a github.com address in this project');
  return { app: support.app, repository };
}

/** The folder of one App for one repository and one set of permissions. No request, and the folder can be absent. A deleted App keeps it. */
function appFolder(home: Home, { login, permissions }: AppChoice, repository: ForgeRemote): string {
  return join(home.githubAppTokens, login.id, hash16([repositoryKey(repository), sortedGithubAppPermissions(permissions)]));
}

/** What Squawk wrote about the saved token. Nothing to read means that a new token is needed. */
export function savedGithubAppToken(folder: string): { expiresAt: number; permissions: GithubAppPermissions } | undefined {
  let text: string;
  try {
    text = readFileSync(join(folder, 'hosts.yml'), 'utf8');
    // `gh` can take the token out of the file and keep the comment.
    githubLoginToken(folder);
  } catch { return undefined; }
  const line = text.split('\n', 1)[0]!;
  if (!line.startsWith(TOKEN_LINE)) return undefined;
  let value: unknown;
  try { value = JSON.parse(line.slice(TOKEN_LINE.length)); } catch { return undefined; }
  const parsed = tokenLineSchema.safeParse(value);
  return parsed.success ? { expiresAt: Date.parse(parsed.data.expiresAt), permissions: parsed.data.permissions } : undefined;
}

/**
 * Tells the data of an App login apart. A new token with the same rights reads the same data. Without a
 * token, the rights are those that the next one asks for, so the first token does not change the key. No request.
 */
export function githubAppLoginKey(home: Home, choice: AppChoice, repoRoot: string, support: ForgeLogin): string {
  const { repository } = githubAppProject(repoRoot, support);
  const { permissions } = savedGithubAppToken(appFolder(home, choice, repository)) ?? choice;
  return `${choice.login.id}:${hash16([repositoryKey(repository), sortedGithubAppPermissions(permissions)])}`;
}

/** The permissions of the choice that the saved token does not have. No token, or no answer about `origin`, says nothing about them. No request. */
export function githubAppMissingPermissions(home: Home, choice: AppChoice, repoRoot: string): GithubAppPermissions {
  let repository: ForgeRemote | null | undefined;
  try { repository = githubAppSupport(repoRoot)?.app?.repository(repoRoot); } catch { return {}; }
  const token = repository && savedGithubAppToken(appFolder(home, choice, repository));
  return token ? availableGithubAppPermissions(choice.permissions, token.permissions).missing : {};
}

function writeToken({ home, choice: { login }, folder, repository: { host } }: GithubAppToken, minted: Awaited<ReturnType<ForgeLoginApp['token']>>): void {
  const { expiresAt, permissions, token } = minted;
  if (!/^[\w.~-]+$/.test(token)) throw new GithubAppError('GitHub answered with a token in a form that Squawk does not know');
  githubLoginTransaction(home, store => {
    // A deleted App must not get a folder again.
    if (!store.logins.some(entry => entry.id === login.id && entry.account.id === login.account.id)) throw new GithubAppError(`The login '${login.id}' was removed`);
    // Without this file, `gh` writes `hosts.yml` again and can put an older token over a newer one.
    replacePrivate(join(folder, 'config.yml'), 'version: "1"\n');
    replacePrivate(join(folder, 'hosts.yml'), `${TOKEN_LINE}${JSON.stringify({ expiresAt, permissions })}\n${githubAppHostsFile(host, login.account.login, token)}`);
  });
}

const ask = <T>(loginId: string, request: () => Promise<T>): Promise<T> =>
  githubRequestGateFor(loginId).run(request, { priority: 'interactive', whenPaused: 'throw' });

/** The account of an App. Rejects when the key is not the key of this App ID. */
export function identifyGithubApp(repoRoot: string, credentials: ForgeAppCredentials): Promise<ForgeLoginIdentity> {
  const { app } = githubAppProject(repoRoot, githubAppSupport(repoRoot));
  return ask(githubAppLoginId(credentials.appId), () => app.identify(credentials));
}

/** What an App may do now in the project's repository. */
export async function githubAppInstallationPermissions(home: Home, appId: number, repoRoot: string): Promise<GithubAppPermissions> {
  const { app, repository } = githubAppProject(repoRoot, githubAppSupport(repoRoot));
  const credentials = { appId, privateKey: readGithubAppKey(home, appId) };
  return (await ask(githubAppLoginId(appId), () => app.installation(credentials, repository))).permissions;
}

async function mint(token: GithubAppToken, all: boolean): Promise<void> {
  const { home, choice: { login, permissions }, repository, app } = token;
  const credentials = { appId: login.appId, privateKey: readGithubAppKey(home, login.appId) };
  const installation = await ask(login.id, () => app.installation(credentials, repository));
  const { granted, missing } = availableGithubAppPermissions(permissions, installation.permissions);
  if (all && Object.keys(missing).length) {
    throw new GithubAppError(`The App ${login.account.login} does not have: ${githubAppPermissionNames(missing)}. Give it these permissions on GitHub, or choose another level`);
  }
  // GitHub reads a request without permissions as one for all that the App has.
  if (!Object.keys(granted).length) {
    throw new GithubAppError(`The App ${login.account.login} has no permission of its level in ${repository.owner}/${repository.repo} now. Give it permissions on GitHub, or choose another level`);
  }
  writeToken(token, await ask(login.id, () => app.token(credentials, installation.id, repository, granted)));
}

export interface ValidLoginFolderOptions {
  /** A choice in the settings: get a new token now, and refuse an App that lacks a permission of the level. */
  choosing?: boolean;
  /** A call that a timer repeats: a failure answers for a time without a request. */
  repeated?: boolean;
}

/** Whether the saved token ends in the next ten minutes, or there is none. */
export function githubAppTokenEndsSoon(folder: string): boolean {
  return (savedGithubAppToken(folder)?.expiresAt ?? 0) - Date.now() <= RENEW_BEFORE_MS;
}

/** Put a new token in the folder. `refused` is the hash of a token that GitHub refused: another one in the folder is already the new one. */
export async function renewGithubAppToken(token: GithubAppToken, { choosing = false, repeated = false, refused }: ValidLoginFolderOptions & { refused?: string } = {}): Promise<void> {
  const { folder } = token;
  if (refused !== undefined && githubLoginToken(folder).fingerprint !== refused) return;
  const failed = repeated ? refusals.get(folder) : undefined;
  if (failed && Date.now() < failed.until) throw failed.error;
  try {
    await sharedMint(`${choosing}:${folder}`, () => mint(token, choosing));
    refusals.delete(folder);
  } catch (error) {
    // The gate of the login holds its own pause after a rate limit.
    if (repeated && !(error instanceof ForgeRateLimitedError)) refusals.set(folder, { until: Date.now() + REFUSED_TTL_MS, error });
    throw error;
  }
}

/** The folder of a login with a valid token, and what the token of an App is for. A folder login needs no request. */
export async function validLoginFolder(home: Home, choice: GithubLoginChoice, repoRoot: string, support: ForgeLogin, options: ValidLoginFolderOptions = {}): Promise<{ configDir: string; token?: GithubAppToken }> {
  if (choice.kind === 'folder') return { configDir: githubLoginPath(choice.login) };
  const { app, repository } = githubAppProject(repoRoot, support);
  const folder = appFolder(home, choice, repository);
  const token = { home, choice, app, repository, folder };
  if (options.choosing || githubAppTokenEndsSoon(folder)) {
    try { await renewGithubAppToken(token, options); } catch (error) {
      // The earlier token works until it ends.
      if (options.choosing || (savedGithubAppToken(folder)?.expiresAt ?? 0) <= Date.now()) throw error;
    }
  }
  return { configDir: folder, token };
}

/** One request for calls that start together. Another process can ask too: each token works. */
function sharedMint(key: string, start: () => Promise<void>): Promise<void> {
  const running = minting.get(key);
  if (running) return running;
  const started = start().finally(() => { minting.delete(key); });
  minting.set(key, started);
  return started;
}
