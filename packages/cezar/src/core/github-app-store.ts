/**
 * The private keys of GitHub Apps (spec 2026-12-23-github-logins). One App is one key file and one
 * login in the store. Both change under one lock of the home. A stop between them leaves a key
 * without a login: an unfinished App, which the user finishes or deletes.
 */
import { createHash, createPrivateKey } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { replacePrivate, syncDirectory } from '../home/private-files.ts';
import type { Home } from '../home/home.ts';
import { githubAppLoginId, githubLoginTransaction, loadGithubLogins, type GithubAppLogin, type GithubLoginStore } from './github-logins.ts';

/** A temporary file of an older run. A write takes seconds, so a file of this age belongs to a process that stopped. */
const TEMPORARY_MAX_AGE_MS = 60 * 60 * 1000;
const KEY_FILE_RE = /^app-([1-9]\d{0,14})\.pem$/;
/** GitHub answers HTTP 401 for it. */
const ENDED_TOKEN = 'ended-by-squawk';

export class GithubAppError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = 'GithubAppError'; }
}

/** The key as Squawk saves it. The error has a fixed text and no cause, so it never repeats the input. */
export function parseGithubAppKey(text: string): string {
  let key;
  try { key = createPrivateKey(text); } catch { key = undefined; }
  if (key?.asymmetricKeyType !== 'rsa') {
    throw new GithubAppError('The private key is not valid. Use the .pem file that GitHub gave for this App: an RSA private key without a passphrase');
  }
  return key.export({ type: 'pkcs1', format: 'pem' }).toString();
}

function keyPath(home: Home, appId: number): string { return join(home.githubAppKeys, `${githubAppLoginId(appId)}.pem`); }

/** The names in a folder that can be absent. */
function names(dir: string): string[] {
  try { return readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function savedKey(home: Home, appId: number): string | undefined {
  try { return readFileSync(keyPath(home, appId), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new GithubAppError(`The private key of the GitHub App ${appId} is unreadable: ${keyPath(home, appId)}`, { cause: error });
  }
}

export function githubAppKeyMissing(home: Home, appId: number): boolean { return !existsSync(keyPath(home, appId)); }

export function readGithubAppKey(home: Home, appId: number): string {
  const key = savedKey(home, appId);
  if (key === undefined) throw new GithubAppError(`The private key of the GitHub App ${appId} is not on this host. Add the App again in Settings → GitHub login`);
  return key;
}

/** The Apps whose key has no login. */
export function unfinishedGithubApps(home: Home, store: GithubLoginStore = loadGithubLogins(home)): number[] {
  const finished = new Set(store.logins.map(login => login.id));
  return names(home.githubAppKeys)
    .flatMap(name => { const match = KEY_FILE_RE.exec(name); return match ? [Number(match[1])] : []; })
    .filter(appId => !finished.has(githubAppLoginId(appId)));
}

/** What the home holds for one App: a hash of its key, and its login. */
function stateOf(home: Home, store: GithubLoginStore, appId: number): string {
  const key = savedKey(home, appId);
  const login = store.logins.find(entry => entry.id === githubAppLoginId(appId));
  return JSON.stringify([key === undefined ? null : createHash('sha256').update(key).digest('hex'), login ?? null]);
}

/** Read it before the requests to GitHub. The write compares it again under the lock. */
export function githubAppState(home: Home, appId: number): string { return stateOf(home, loadGithubLogins(home), appId); }

/**
 * Save a checked App: its key, then its login. `before` is the state on which the caller decided. The
 * same App twice at once is one login: the second write finds the wanted state.
 */
export function saveGithubApp(home: Home, app: { appId: number; privateKey: string; account: GithubAppLogin['account'] }, before: string): void {
  const id = githubAppLoginId(app.appId);
  githubLoginTransaction(home, (store, save) => {
    const saved = store.logins.find(login => login.id === id);
    if (saved && saved.kind !== 'github-app') throw new GithubAppError(`The login '${id}' is a folder, so the GitHub App ${app.appId} cannot have that name`);
    const sameKey = savedKey(home, app.appId) === app.privateKey;
    const sameLogin = saved?.account.id === app.account.id && saved.account.login === app.account.login;
    if (sameKey && sameLogin) return;
    if (stateOf(home, store, app.appId) !== before) throw new GithubAppError(`The GitHub App ${app.appId} changed during the check. Try again`);
    if (!sameKey) replacePrivate(keyPath(home, app.appId), app.privateKey);
    if (sameLogin) return;
    const login: GithubAppLogin = { ...saved, id, kind: 'github-app', appId: app.appId, account: app.account };
    save({ ...store, logins: saved ? store.logins.map(entry => entry.id === id ? login : entry) : [...store.logins, login] });
  });
}

/**
 * Save the key of a new App before anything else, because GitHub gives it once. The App is then
 * unfinished until its login is saved. It never replaces another key.
 */
export function saveNewGithubAppKey(home: Home, appId: number, privateKey: string): void {
  githubLoginTransaction(home, () => {
    const saved = savedKey(home, appId);
    if (saved === privateKey) return;
    if (saved !== undefined) throw new GithubAppError(`The GitHub App ${appId} already has another key on this host`);
    replacePrivate(keyPath(home, appId), privateKey);
  });
}

/** The `hosts.yml` of a token folder. */
export function githubAppHostsFile(host: string, user: string, token: string): string {
  return `${host}:\n    user: ${user}\n    oauth_token: ${token}\n    git_protocol: https\n`;
}

/**
 * End the saved tokens of a deleted App. A session can still use the folder. Without a token in it,
 * `gh` reads the keyring of the host, which can hold the host login. So each folder stays, with a
 * token that GitHub refuses. It runs under the lock of the store, so no other process writes a token.
 */
function endTokens(home: Home, id: string): void {
  const ended = githubAppHostsFile('github.com', id, ENDED_TOKEN);
  for (const name of names(join(home.githubAppTokens, id))) {
    const folder = join(home.githubAppTokens, id, name);
    const files = names(folder);
    const hosts = join(folder, 'hosts.yml');
    if (!files.includes('hosts.yml') || readFileSync(hosts, 'utf8') !== ended) replacePrivate(hosts, ended);
    for (const file of files) if (file.endsWith('.tmp')) rmSync(join(folder, file), { force: true });
  }
}

/** Remove an App: its login, its key with the temporary files, then its tokens. Again, it removes what a stop left. */
export function deleteGithubApp(home: Home, appId: number): void {
  const id = githubAppLoginId(appId);
  githubLoginTransaction(home, (store, save) => {
    const users = Object.entries(store.projects).filter(([, project]) => project.cockpit.login === id || project.agents.login === id).map(([root]) => root);
    if (users.length) throw new GithubAppError(`The login '${id}' is in use. Choose another login first in: ${users.join(', ')}`);
    if (store.logins.some(login => login.id === id && login.kind === 'github-app')) save({ ...store, logins: store.logins.filter(login => login.id !== id) });
    const key = `${id}.pem`;
    const files = names(home.githubAppKeys).filter(name => name === key || (name.startsWith(`${key}.`) && name.endsWith('.tmp')));
    for (const name of files) rmSync(join(home.githubAppKeys, name), { force: true });
    if (files.length) syncDirectory(home.githubAppKeys);
    endTokens(home, id);
  });
}

function oldTemporary(path: string, now: number): boolean {
  if (!path.endsWith('.tmp')) return false;
  try { return now - statSync(path).mtimeMs > TEMPORARY_MAX_AGE_MS; } catch { return false; }
}

/**
 * Remove what a stopped process left: old temporary files with a key or a token, and the tokens of a
 * deleted App. It removes no token folder, because a session of another cockpit, or an agent that
 * outlived its cockpit, can use it. It throws and changes nothing when the store cannot be read, because each App then
 * looks deleted.
 */
export function sweepGithubApps(home: Home, now = Date.now()): void {
  if (!existsSync(home.githubAppKeys) && !existsSync(home.githubAppTokens)) return;
  githubLoginTransaction(home, store => {
    const known = new Set(store.logins.map(login => login.id));
    for (const name of names(home.githubAppKeys)) {
      const path = join(home.githubAppKeys, name);
      if (oldTemporary(path, now)) rmSync(path, { force: true });
    }
    for (const app of names(home.githubAppTokens)) {
      const folder = join(home.githubAppTokens, app);
      if (!known.has(app)) { endTokens(home, app); continue; }
      for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
        const path = join(folder, file);
        if (oldTemporary(path, now)) rmSync(path, { force: true });
      }
    }
  });
}
