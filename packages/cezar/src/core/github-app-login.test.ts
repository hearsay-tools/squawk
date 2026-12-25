import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubAppLevel, GithubAppPermissions } from '@open-mercato/cezar-contract/github-login-requests';
import { ALL_PERMISSIONS, APP_BOT, APP_ID, APP_KEYS, githubAppServer, INSTALLATION, pem, TOKEN, type GithubAppServer } from '../features/github/github-app.testkit.ts';
import { ensureDataGitignore } from '../data-gitignore.ts';
import { githubLoginFixture } from './github-login.testkit.ts';
import { clearGithubLoginVerificationCache, githubCockpitProjectLogin, resolveGithubAgentsLogin, resolveGithubCockpitGitEnv } from './github-login-runtime.ts';
import { deleteGithubApp, githubAppState, saveGithubApp } from './github-app-store.ts';
import { githubAppMissingPermissions, githubAppSupport } from './github-login-folder.ts';
import { githubCallLogin } from './github-request-gate.ts';
import { githubCockpitLogin, githubLoginToken, mergeWriteGithubLogins } from './github-logins.ts';

const START = Date.parse('2026-12-25T10:00:00Z');
const MINUTE = 60_000;
const LOGIN_ID = `app-${APP_ID}`;

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  f = githubLoginFixture();
  app = await githubAppServer(f);
  saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
});
afterEach(async () => { await app.close(); vi.useRealTimers(); f.dispose(); });

const choose = (level: GithubAppLevel, permissions?: GithubAppPermissions, setting: 'cockpit' | 'agents' = 'cockpit') => mergeWriteGithubLogins(f.home, store => ({
  ...store, projects: { [f.repo]: { cockpit: {}, agents: {}, [setting]: { login: LOGIN_ID, level, ...(permissions ? { permissions } : {}) } } },
}));
const login = () => githubCockpitProjectLogin(f.repo, f.home, githubAppSupport(f.repo)!);
const folder = async (): Promise<string> => (await login().environment())!.env.GH_CONFIG_DIR!;
const gitEnv = (remote?: string) => resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home, f.repo, remote === undefined ? undefined : async () => remote);
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort() : [];

describe('the token of a GitHub App', () => {
  it('is for the repository and the permissions of the level, in a private folder that gh does not rewrite', async () => {
    await choose('review');
    const dir = await folder();
    expect(app.requests.at(-1)).toEqual({ method: 'POST', path: '/app/installations/55/access_tokens', login: 'app', body: {
      repositories: ['demo'],
      permissions: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', actions: 'read' },
    } });
    expect(readFileSync(join(dir, 'config.yml'), 'utf8')).toBe('version: "1"\n');
    expect(githubLoginToken(dir)).toMatchObject({ user: APP_BOT.login });
    expect(dir.startsWith(join(f.home.data, 'github-app-tokens', LOGIN_ID))).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    for (const name of ['hosts.yml', 'config.yml']) expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['read', {}], ['review', { pull_requests: 'write', issues: 'write' }],
    ['contribute', { pull_requests: 'write', issues: 'write', contents: 'write' }],
    ['contribute-workflows', { pull_requests: 'write', issues: 'write', contents: 'write', workflows: 'write' }],
  ] as const)('has only the rights of the level %s', async (level, writes) => {
    app.github.permissions = { ...ALL_PERMISSIONS, workflows: 'write', administration: 'write' };
    await choose(level);
    await folder();
    expect(app.requests.at(-1)?.body?.permissions).toEqual({
      metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'read', checks: 'read', statuses: 'read', actions: 'read', ...writes,
    });
  });

  it('is used until ten minutes before its end, and then replaced, with the same key for the data', async () => {
    await choose('read');
    await folder();
    const key = login().key();
    vi.setSystemTime(START + 49 * MINUTE);
    await folder();
    expect(app.tokens).toHaveLength(1);
    vi.setSystemTime(START + 51 * MINUTE);
    const dir = await folder();
    expect(app.tokens).toHaveLength(2);
    expect(readFileSync(join(dir, 'hosts.yml'), 'utf8')).toContain(app.tokens[1]);
    expect(login().key()).toBe(key);
    // Each new token has one check of its account.
    expect(f.calls()).toHaveLength(2);
  });

  it('is requested once for calls that start together', async () => {
    await choose('read');
    const env = login();
    await Promise.all([env.environment(), env.environment(), gitEnv()]);
    expect(app.sent()).toEqual([INSTALLATION, TOKEN]);
    expect(f.calls()).toHaveLength(1);
  });

  it('is used to its end when GitHub gives no new one, and then the action names the login', async () => {
    await choose('read');
    await folder();
    app.reply(INSTALLATION, 503);
    vi.setSystemTime(START + 55 * MINUTE);
    await expect(folder()).resolves.toContain(LOGIN_ID);
    await expect(gitEnv()).resolves.toMatchObject({ GH_TOKEN: '' });
    vi.setSystemTime(START + 61 * MINUTE);
    await expect(gitEnv()).rejects.toThrow(/Cockpit login acme\[bot\] \('app-123456'\) cannot be used: GitHub refused.*HTTP 503/);
    app.reply(INSTALLATION);
    await expect(gitEnv()).resolves.toBeDefined();
  });

  it('is not requested again for a minute after a failure of a repeated call', async () => {
    await choose('read');
    app.reply(INSTALLATION, 503);
    for (let n = 0; n < 3; n += 1) await expect(folder()).rejects.toThrow(/HTTP 503/);
    expect(app.sent()).toEqual([INSTALLATION]);
    vi.setSystemTime(START + MINUTE + 1);
    app.reply(INSTALLATION);
    await expect(folder()).resolves.toContain(LOGIN_ID);
  });

  it('keeps the rights that are left when GitHub takes one away, and reads other data', async () => {
    await choose('review');
    await folder();
    const key = login().key();
    const { checks: _checks, ...left } = ALL_PERMISSIONS;
    app.github.permissions = { ...left, issues: 'read' };
    vi.setSystemTime(START + 51 * MINUTE);
    const env = login();
    await env.environment();
    expect(app.requests.at(-1)?.body?.permissions).toEqual({ metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', statuses: 'read', actions: 'read' });
    expect(login().key()).not.toBe(key);
    const choice = githubCockpitLogin(f.home, f.repo);
    expect(choice?.kind === 'github-app' && githubAppMissingPermissions(f.home, choice, f.repo)).toEqual({ checks: 'read', issues: 'write' });
  });

  it.each(['read', 'custom'] as const)('is not requested when the App has no permission of the level %s, because GitHub would give all', async level => {
    app.github.permissions = { administration: 'write' };
    await choose(level, level === 'custom' ? { contents: 'read' } : undefined);
    await expect(gitEnv()).rejects.toThrow(/The App acme\[bot\] has no permission of its level in acme\/demo now/);
    expect(app.sent()).toEqual([INSTALLATION]);
    expect(files(f.home.githubAppTokens)).toEqual([]);
  });

  it('is another one for another level, and a change of the level back asks for no check again', async () => {
    await choose('read');
    const read = await folder();
    const readKey = login().key();
    await choose('custom', { contents: 'read' });
    expect(login().key()).not.toBe(readKey);
    expect(await folder()).not.toBe(read);
    expect(app.requests.at(-1)?.body?.permissions).toEqual({ metadata: 'read', contents: 'read' });
    await choose('read');
    expect(await folder()).toBe(read);
    expect(login().key()).toBe(readKey);
    expect(f.calls()).toHaveLength(2);
  });

  it('is not written for an App that was deleted during the request', async () => {
    await choose('read');
    let deleted = false;
    const token = app.client.token;
    app.client.token = async (...args) => {
      const answer = await token(...args);
      await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: {} }));
      deleteGithubApp(f.home, APP_ID);
      deleted = true;
      return answer;
    };
    await expect(gitEnv()).rejects.toThrow(/was removed/);
    expect(deleted).toBe(true);
    expect(files(f.home.githubAppTokens)).toEqual([]);
  });

  it('is refused when GitHub answers with another account for it', async () => {
    app.github.account = { login: 'other[bot]', id: 1 };
    await choose('read');
    await expect(gitEnv()).rejects.toThrow(/answered as other\[bot\]/);
  });
});

describe('a GitHub App login', () => {
  it('works again after a restart and without the token folder', async () => {
    await choose('read');
    const dir = await folder();
    rmSync(f.home.githubAppTokens, { recursive: true });
    clearGithubLoginVerificationCache();
    expect(await folder()).toBe(dir);
    expect(app.tokens).toHaveLength(2);
  });

  it('gives the first call after a loss of the token folder its login', async () => {
    await choose('read');
    await folder();
    rmSync(f.home.githubAppTokens, { recursive: true });
    clearGithubLoginVerificationCache();
    const call = githubCallLogin(login());
    await expect(call.environment()).resolves.toBeDefined();
    expect(() => call.assertCurrent()).not.toThrow();
  });

  it('pushes to origin as the App, with the App as the author', async () => {
    await choose('contribute');
    f.serve();
    const env = await gitEnv();
    f.git(['commit', '-q', '--allow-empty', '-m', 'work'], f.repo, { ...process.env, ...env });
    f.git(['push', '-q', 'origin', 'HEAD:refs/heads/work'], f.repo, { ...process.env, ...env });
    expect(f.sent()).toEqual(['origin git-receive-pack bot']);
    expect(f.git(['log', '-1', '--format=%an <%ae>'])).toBe(`acme[bot] <${APP_BOT.id}+acme[bot]@users.noreply.github.com>`);
  });

  it('adds no file to the changes of the user, so Commit takes only their work and Pull sees a clean checkout', async () => {
    ensureDataGitignore(f.repo);
    const before = f.git(['status', '--porcelain', '--untracked-files=all']);
    await choose('read');
    await gitEnv();
    expect(files(join(f.dataDir, 'github-login'))).toHaveLength(1);
    expect(f.git(['status', '--porcelain', '--untracked-files=all'])).toBe(before);
  });

  it.each([
    ['another level', () => choose('read')],
    ['no login', () => mergeWriteGithubLogins(f.home, store => ({ ...store, projects: {} }))],
  ])('gives a git action no login when the setting changes to %s during the check', async (_setting, change) => {
    await choose('contribute');
    // An action names its remote after Squawk has read the setting, and before the requests of the check.
    const env = resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home, f.repo, async () => { await change(); return 'origin'; });
    await expect(env).rejects.toThrow(/the setting changed during the check\. Try again/);
    expect(app.tokens).toHaveLength(1);
  });

  it('refuses a remote that is another repository before a request', async () => {
    await choose('contribute');
    f.git(['remote', 'add', 'fork', 'https://github.com/other/demo.git']);
    await expect(gitEnv('fork')).rejects.toThrow(/only with the repository of origin, acme\/demo, and the remote fork is https:\/\/github\.com\/other\/demo\.git/);
    f.git(['remote', 'set-url', '--push', 'origin', 'https://github.com/other/demo.git']);
    await expect(gitEnv()).rejects.toThrow(/only with the repository of origin/);
    expect(app.requests).toEqual([]);
    f.git(['remote', 'add', 'same', 'https://github.com/Acme/Demo']);
    await expect(gitEnv('same')).resolves.toBeDefined();
  });

  it('needs an origin on github.com', async () => {
    await choose('read');
    const used = login();
    f.git(['remote', 'rename', 'origin', 'upstream']);
    await expect(used.environment()).rejects.toThrow(/remote named origin with a github\.com address/);
    expect(() => used.key()).toThrow(/remote named origin/);
    expect(app.requests).toEqual([]);
  });

  it('makes no request and signs nothing in a dry run', async () => {
    await choose('read');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    await expect(login().environment()).resolves.toBeUndefined();
    await expect(gitEnv()).resolves.toBeUndefined();
    expect(app.requests).toEqual([]);
  });

  it('is not for agents, and never works without a level', async () => {
    await choose('read', undefined, 'agents');
    await expect(resolveGithubAgentsLogin(f.repo, f.dataDir, f.home)).rejects.toThrow(/for the cockpit only/);
    await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: { [f.repo]: { agents: {}, cockpit: { login: LOGIN_ID } } } }));
    await expect(gitEnv()).rejects.toThrow(/needs a level/);
    expect(app.requests).toEqual([]);
  });

  it('says how to repair a login whose key is not on this host', async () => {
    await choose('read');
    rmSync(join(f.home.githubAppKeys, `${LOGIN_ID}.pem`));
    await expect(gitEnv()).rejects.toThrow(/private key of the GitHub App 123456 is not on this host. Add the App again/);
  });
});
