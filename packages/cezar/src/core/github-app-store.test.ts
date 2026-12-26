import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_KEYS, OTHER_KEYS, pem } from '../features/github/github-app.testkit.ts';
import { Home } from '../home/home.ts';
import { childEnv, cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { listBackups } from '../workspace/backups.ts';
import { deleteGithubApp, GithubAppError, githubAppState, parseGithubAppKey, saveGithubApp, saveNewGithubAppKey, sweepGithubApps, unfinishedGithubApps } from './github-app-store.ts';
import type { CrashStep } from './github-app-process.fixture.testkit.ts';
import { githubLoginStoreSchema, loadGithubLogins, mergeWriteGithubLogins } from './github-logins.ts';

const KEY = pem(APP_KEYS.privateKey);
const EC_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const NEW_KEY = pem(OTHER_KEYS.privateKey);
const ACCOUNT = { login: 'acme[bot]', id: 987 };
// real-clock: the ages of real files, which another process writes too.
const HOUR = 60 * 60 * 1000;

let root: string;
let home: Home;
beforeEach(() => { root = storeRoot(); home = Home.sandbox(root); });
afterEach(cleanStoreRoots);

const save = (privateKey = KEY, account = ACCOUNT) => saveGithubApp(home, { appId: 1, privateKey, account }, githubAppState(home, 1));
const keyFile = () => join(home.githubAppKeys, 'app-1.pem');
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort() : [];
const keys = () => files(home.githubAppKeys);
const logins = () => loadGithubLogins(home).logins.map(login => login.id);
/** The files of each token folder of the App `app-1`, by name. */
const tokens = () => Object.fromEntries(files(home.githubAppTokens).filter(name => name.includes('hosts.yml')).map(name => [name, readFileSync(join(home.githubAppTokens, name), 'utf8')]));
/** GitHub refuses this token. With no token in the folder, `gh` reads the keyring of the host. */
const ENDED = 'github.com:\n    user: app-1\n    oauth_token: ended-by-squawk\n    git_protocol: https\n';
const makeOld = (path: string): void => { const time = new Date(Date.now() - 2 * HOUR); utimesSync(path, time, time); };

const fixture = fileURLToPath(new URL('./github-app-process.fixture.testkit.ts', import.meta.url));
/** Another process does the operation, and stops before the step. */
function run(operation: 'create' | 'save' | 'delete' | 'token', step: CrashStep = 'none'): string {
  const result = spawnSync(process.execPath, ['--import', 'tsx', fixture, root, operation, step], { env: childEnv(), encoding: 'utf8', input: KEY });
  expect(result.signal, result.stderr).toBe(step === 'none' ? null : 'SIGKILL');
  if (step === 'none') expect(result.stderr).toBe('');
  return result.stdout;
}

describe('the private key of a GitHub App', () => {
  it('is a private file beside the store, and in no version, backup or store', () => {
    save();
    save(NEW_KEY);
    save(KEY, { login: 'renamed[bot]', id: 987 });
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(statSync(home.githubAppKeys).mode & 0o777).toBe(0o700);
    expect(listBackups('github-logins.json', home)).not.toEqual([]);
    expect(() => listBackups('github-apps/app-1.pem', home)).toThrow();
    const line = KEY.split('\n')[1]!;
    const holders = files(root).filter(name => { const path = join(root, name); return statSync(path).isFile() && readFileSync(path, 'latin1').includes(line); });
    expect(holders).toEqual([join('config', 'github-apps', 'app-1.pem')]);
    expect(loadGithubLogins(home).logins).toEqual([{ id: 'app-1', kind: 'github-app', appId: 1, account: { login: 'renamed[bot]', id: 987 } }]);
  });

  it('must be an RSA private key, and the error repeats no part of the input', () => {
    expect(parseGithubAppKey(`\n${KEY.replaceAll('\n', '\r\n')}`)).toBe(KEY);
    const secret = KEY.slice(0, 200);
    for (const text of [secret, 'text', APP_KEYS.publicKey.export({ type: 'spki', format: 'pem' }).toString(), EC_KEY]) {
      let error: unknown;
      try { parseGithubAppKey(text); } catch (thrown) { error = thrown; }
      expect(error).toEqual(new GithubAppError('The private key is not valid. Use the .pem file that GitHub gave for this App: an RSA private key without a passphrase'));
      expect((error as Error).cause).toBeUndefined();
    }
  });

  it('of a new App is saved before its login, twice at once, and never in place of another key', () => {
    saveNewGithubAppKey(home, 1, KEY);
    saveNewGithubAppKey(home, 1, KEY);
    expect([logins(), unfinishedGithubApps(home), statSync(keyFile()).mode & 0o777]).toEqual([[], [1], 0o600]);
    expect(() => saveNewGithubAppKey(home, 1, NEW_KEY)).toThrow(/already has another key on this host/);
    expect(readFileSync(keyFile(), 'utf8')).toBe(KEY);
  });

  it('does not change when the App changed after the check began', () => {
    save();
    const before = githubAppState(home, 1);
    save(NEW_KEY);
    const late = { appId: 1, privateKey: pem(APP_KEYS.privateKey), account: { login: 'late[bot]', id: 5 } };
    expect(() => saveGithubApp(home, late, before)).toThrow(/changed during the check/);
    expect(readFileSync(keyFile(), 'utf8')).toBe(NEW_KEY);
    // The wanted state is already there: a second tab, or a second Finish.
    expect(() => saveGithubApp(home, { ...late, privateKey: NEW_KEY, account: ACCOUNT }, before)).not.toThrow();
  });
});

describe('the deletion of a GitHub App', () => {
  it('removes the login, the key with its temporary files and each token, and nothing of another App', () => {
    save();
    saveGithubApp(home, { appId: 12, privateKey: NEW_KEY, account: { login: 'b[bot]', id: 2 } }, githubAppState(home, 12));
    for (const name of ['app-1.pem.7.ab.tmp', 'app-12.pem.7.ab.tmp']) writeFileSync(join(home.githubAppKeys, name), KEY);
    for (const app of ['app-1', 'app-12']) {
      mkdirSync(join(home.githubAppTokens, app, 'x'), { recursive: true });
      for (const name of ['config.yml', 'hosts.yml', 'hosts.yml.7.ab.tmp']) writeFileSync(join(home.githubAppTokens, app, 'x', name), 'secret');
    }
    deleteGithubApp(home, 1);
    expect(logins()).toEqual(['app-12']);
    expect(keys()).toEqual(['app-12.pem', 'app-12.pem.7.ab.tmp']);
    // The folder stays: a session that runs has its path.
    expect(files(join(home.githubAppTokens, 'app-1'))).toEqual(['x', 'x/config.yml', 'x/hosts.yml']);
    expect(tokens()).toEqual({ 'app-1/x/hosts.yml': ENDED, 'app-12/x/hosts.yml': 'secret', 'app-12/x/hosts.yml.7.ab.tmp': 'secret' });
    expect(statSync(join(home.githubAppTokens, 'app-1/x/hosts.yml')).mode & 0o777).toBe(0o600);
    expect(() => deleteGithubApp(home, 1)).not.toThrow();
  });

  it('is refused while a project uses the App', async () => {
    save();
    await mergeWriteGithubLogins(home, store => ({ ...store, projects: { '/repos/demo': { agents: {}, cockpit: { login: 'app-1', level: 'read' } } } }));
    expect(() => deleteGithubApp(home, 1)).toThrow(/in use\. Choose another login first in: \/repos\/demo/);
    expect([logins(), keys()]).toEqual([['app-1'], ['app-1.pem']]);
  });
});

describe('a stop of the process', () => {
  it.each(['save', 'create'] as const)('of a %s before the key has its name leaves no App, and the start removes the old temporary key', operation => {
    run(operation, 'rename app-1.pem');
    expect([logins(), unfinishedGithubApps(home)]).toEqual([[], []]);
    const [temporary] = keys();
    expect(keys()).toEqual([expect.stringMatching(/^app-1\.pem\..+\.tmp$/)]);
    expect(readFileSync(join(home.githubAppKeys, temporary!), 'utf8')).toBe(KEY);
    // It can be the file of a process that still runs.
    sweepGithubApps(home);
    expect(keys()).toHaveLength(1);
    makeOld(join(home.githubAppKeys, temporary!));
    sweepGithubApps(home);
    expect(keys()).toEqual([]);
    save();
    expect(logins()).toEqual(['app-1']);
  });

  it.each(['save', 'create'] as const)('of a %s after the key and before the login leaves an unfinished App, which Finish or Delete ends', operation => {
    run(operation, 'rename github-logins.json');
    expect([logins(), keys(), unfinishedGithubApps(home)]).toEqual([[], ['app-1.pem'], [1]]);
    sweepGithubApps(home);
    expect(unfinishedGithubApps(home)).toEqual([1]);
    save();
    save();
    expect([logins(), unfinishedGithubApps(home)]).toEqual([['app-1'], []]);
    rmSync(root, { recursive: true });
    home = Home.sandbox(root);
    run(operation, 'rename github-logins.json');
    deleteGithubApp(home, 1);
    expect([logins(), keys()]).toEqual([[], []]);
  });

  it('before a new token has its name keeps the earlier token, and the start removes the old temporary file', () => {
    save();
    const folder = run('token');
    const hosts = join(folder, 'hosts.yml');
    const earlier = readFileSync(hosts, 'utf8');
    const ending = earlier.replace(/"expiresAt":"[^"]+"/, `"expiresAt":"${new Date(Date.now() + 5 * 60_000).toISOString()}"`);
    writeFileSync(hosts, ending);
    run('token', 'rename hosts.yml');
    expect(readFileSync(hosts, 'utf8')).toBe(ending);
    const temporary = readdirSync(folder).find(name => name.endsWith('.tmp'))!;
    sweepGithubApps(home);
    expect(existsSync(join(folder, temporary))).toBe(true);
    makeOld(join(folder, temporary));
    sweepGithubApps(home);
    expect(readdirSync(folder).sort()).toEqual(['config.yml', 'hosts.yml']);
    expect(run('token')).toBe(folder);
    expect(readFileSync(hosts, 'utf8')).not.toBe(ending);
  });

  it('after the login was removed leaves an unfinished App, and Delete ends it', () => {
    save();
    run('token');
    run('delete', 'remove app-1.pem');
    expect([logins(), unfinishedGithubApps(home)]).toEqual([[], [1]]);
    deleteGithubApp(home, 1);
    expect([keys(), Object.values(tokens())]).toEqual([[], [ENDED]]);
  });

  it('after the key was removed leaves the tokens, and the start ends them in the folders of a live session', () => {
    save();
    const folder = run('token');
    run('delete', 'rename hosts.yml');
    expect([logins(), keys(), tokens()]).toEqual([[], [], { [relative(home.githubAppTokens, join(folder, 'hosts.yml'))]: expect.stringContaining('ghs_'), [relative(home.githubAppTokens, join(folder, readdirSync(folder).find(name => name.endsWith('.tmp'))!))]: ENDED }]);
    sweepGithubApps(home);
    expect(readdirSync(folder).sort()).toEqual(['config.yml', 'hosts.yml']);
    const hosts = join(folder, 'hosts.yml');
    expect(readFileSync(hosts, 'utf8')).toBe(ENDED);
    const { ino } = statSync(hosts);
    sweepGithubApps(home);
    expect(statSync(hosts).ino).toBe(ino);
  });

  it('or a deletion ends no token for good: the same App, added again, gets a new one in the same folder', () => {
    save();
    const folder = run('token');
    deleteGithubApp(home, 1);
    save();
    expect(run('token')).toBe(folder);
    expect(readFileSync(join(folder, 'hosts.yml'), 'utf8')).toMatch(/oauth_token: ghs_/);
  });
});

describe('the clean-up at the start', () => {
  it('does nothing in a home without an App', () => {
    sweepGithubApps(home);
    expect([existsSync(home.githubAppKeys), existsSync(home.githubLogins)]).toEqual([false, false]);
  });

  it('keeps the key when the settings and the data of Squawk are in one folder', () => {
    home = Home.sandbox(storeRoot(), { layout: 'legacy' });
    expect(home.config).toBe(home.data);
    save();
    for (const app of ['app-1', 'app-2']) mkdirSync(join(home.githubAppTokens, app), { recursive: true });
    sweepGithubApps(home);
    expect([keys(), readdirSync(home.githubAppTokens)]).toEqual([['app-1.pem'], ['app-1', 'app-2']]);
  });

  it.each([
    ['corrupt', () => writeFileSync(home.githubLogins, '{')],
    ['of a newer version', () => writeFileSync(home.githubLogins, '{"version":2}')],
    ['unreadable', () => { rmSync(home.githubLogins); mkdirSync(home.githubLogins); }],
  ])('removes nothing when the store is %s', (_state, damage) => {
    save();
    run('token');
    const temporary = join(home.githubAppKeys, 'app-1.pem.7.ab.tmp');
    writeFileSync(temporary, KEY);
    makeOld(temporary);
    const before = [keys(), files(home.githubAppTokens)];
    damage();
    expect(() => sweepGithubApps(home)).toThrow();
    expect(() => loadGithubLogins(home)).toThrow(/GitHub login store is (?:corrupt|unreadable)/);
    expect([keys(), files(home.githubAppTokens)]).toEqual(before);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('reads a store that it may not open as an error, not as an empty one', () => {
    save();
    chmodSync(home.githubLogins, 0);
    try { expect(() => loadGithubLogins(home)).toThrow(/unreadable/); } finally { chmodSync(home.githubLogins, 0o600); }
  });
});

describe('the saved logins', () => {
  it('open a store from before GitHub Apps, and refuse an App with another id', () => {
    const folder = { id: 'bot', kind: 'folder', configDir: '~/gh', account: ACCOUNT };
    expect(githubLoginStoreSchema.parse({ version: 1, logins: [folder], projects: { '/r': { agents: { login: 'bot' } } } }).logins).toEqual([folder]);
    expect(githubLoginStoreSchema.safeParse({ logins: [{ id: 'app-2', kind: 'github-app', appId: 1, account: ACCOUNT }] }).success).toBe(false);
  });
});
