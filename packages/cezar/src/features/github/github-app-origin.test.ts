import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { githubLoginFixture } from '../../core/github-login.testkit.ts';
import { githubCockpitProjectLogin, resolveGithubCockpitGitEnv } from '../../core/github-login-runtime.ts';
import { registeredForges } from '../../core/forge-registry.ts';
import { githubAppState, saveGithubApp } from '../../core/github-app-store.ts';
import { mergeWriteGithubLogins } from '../../core/github-logins.ts';
import { APP_BOT, APP_ID, APP_KEYS, githubAppServer, pem, TOKEN, type GithubAppServer } from './github-app.testkit.ts';
import { liveProjectForgeResolver } from '../../server/project-forge.ts';
import { fetchGithub } from './github-list.ts';

const LOGIN_ID = `app-${APP_ID}`;
const INCLUDE = '[include]\n\tpath = shared.inc\n';
const GIT_FAILED = /git failed to read the remote origin of this project/;

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
  app.github.installed = ['acme/one', 'acme/second', 'acme/other'];
  saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
  await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: { [f.repo]: { agents: {}, cockpit: { login: LOGIN_ID, level: 'read' } } } }));
});
afterEach(async () => { await app.close(); f.dispose(); });

const url = (repo: string) => `https://github.com/acme/${repo}.git`;
const origin = (address: string) => `[remote "origin"]\n\turl = ${address}\n`;
const ownConfig = (text: string) => writeFileSync(join(f.repo, '.git', 'config'), `[core]\n\trepositoryformatversion = 0\n${text}`);
const included = (text: string) => writeFileSync(join(f.repo, '.git', 'shared.inc'), text);
const login = () => githubCockpitProjectLogin(f.repo, f.home, registeredForges()[0]!.login!);
/** The next action of the cockpit opens a client. */
const openClient = () => liveProjectForgeResolver(f.home)(f.repo);
const gitAction = () => resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home).then(login => login?.env);
const git = join('bin', 'git');
const breakGit = () => { writeFileSync(join(f.root, git), '#!/bin/sh\nexit 128\n'); chmodSync(join(f.root, git), 0o755); };
const repairGit = () => rmSync(join(f.root, git));

/** The repository that GitHub gave the token for, by the folder that `gh` got. */
function tokenRepository(folder: string): string | undefined {
  const token = /oauth_token: (\S+)/.exec(readFileSync(join(folder, 'hosts.yml'), 'utf8'))![1]!;
  return app.requests.filter(({ method, path }) => `${method} ${path}` === TOKEN)[app.tokens.indexOf(token)]?.body?.repositories?.[0];
}

/** What one list of the project names to `gh`, and what its token is for. No request gives empty lists. */
async function used(): Promise<{ gh: string[]; token: (string | undefined)[] }> {
  f.clearRequests();
  await fetchGithub({ repoRoot: f.repo, login: login() }, true);
  const calls = f.requests();
  expect(calls.every(({ folder }) => folder !== 'host')).toBe(true);
  const names = calls.flatMap(({ args }) => [...args.matchAll(/\bacme\/([a-z]+)/g)].map(match => match[1]!));
  return { gh: [...new Set(names)], token: [...new Set(calls.map(({ folder }) => tokenRepository(folder)))] };
}
const both = (repo: string) => ({ gh: [repo], token: [repo] });
const NO_REQUEST = { gh: [], token: [] };

describe('gh and the token of a GitHub App use one repository', () => {
  it.each([
    ['in the config of the project', origin(url('one')), ''],
    ['in an included file', INCLUDE, origin(url('one'))],
    ['in an included file before another one', INCLUDE + origin(url('other')), origin(url('one'))],
    ['with a short address that a rule completes', `[url "https://github.com/"]\n\tinsteadOf = gh:\n${origin('gh:acme/one.git')}`, ''],
  ])('with an origin %s, before and after a client opens', async (_place, config, shared) => {
    included(shared);
    ownConfig(config);
    expect(await used()).toEqual(both('one'));
    await openClient();
    expect(await used()).toEqual(both('one'));
  });

  it('after a change of the config of the project, at once', async () => {
    ownConfig(origin(url('one')));
    await openClient();
    expect(await used()).toEqual(both('one'));
    ownConfig(origin(url('second')));
    expect(await used()).toEqual(both('second'));
  });

  it('after a change of an included file, from the next client', async () => {
    included(origin(url('one')));
    ownConfig(INCLUDE);
    await openClient();
    expect(await used()).toEqual(both('one'));
    included(origin(url('second')));
    expect(await used()).toEqual(both('one'));
    await openClient();
    expect(await used()).toEqual(both('second'));
  });

  it('after a git action finds another address in an included file', async () => {
    included(origin(url('one')));
    ownConfig(INCLUDE);
    await openClient();
    expect(await used()).toEqual(both('one'));
    included(origin(url('second')));
    expect(tokenRepository((await gitAction())!.GH_CONFIG_DIR!)).toBe('second');
    expect(await used()).toEqual(both('second'));
  });

  it('and with no origin, neither uses the first remote', async () => {
    ownConfig(`[remote "upstream"]\n\turl = ${url('other')}\n`);
    await openClient();
    expect(await used()).toEqual(NO_REQUEST);
    await expect(login().environment()).rejects.toThrow(/needs a remote named origin/);
  });
});

describe('gh and the token of a GitHub App while git fails', () => {
  it('make no request before the first answer, and work after it', async () => {
    included(origin(url('one')));
    ownConfig(INCLUDE + origin(url('other')));
    breakGit();
    expect(await used()).toEqual(NO_REQUEST);
    await expect(login().environment()).rejects.toThrow(GIT_FAILED);
    await expect(gitAction()).rejects.toThrow(GIT_FAILED);
    repairGit();
    expect(await used()).toEqual(both('one'));
  });

  it('keep the last answer, also after a change of an included file', async () => {
    included(origin(url('one')));
    ownConfig(INCLUDE);
    await openClient();
    breakGit();
    expect(await used()).toEqual(both('one'));
    included(origin(url('second')));
    expect(await used()).toEqual(both('one'));
    repairGit();
    await openClient();
    breakGit();
    expect(await used()).toEqual(both('second'));
  });

  it('keep the last answer after a change of the config that names the same remote, and stop when it names another one', async () => {
    ownConfig(origin(url('one')));
    await openClient();
    expect(await used()).toEqual(both('one'));
    breakGit();
    ownConfig(`${origin(url('one'))}[user]\n\tname = Someone\n`);
    expect(await used()).toEqual(both('one'));
    ownConfig(origin(url('second')));
    expect(await used()).toEqual(NO_REQUEST);
    await expect(login().environment()).rejects.toThrow(GIT_FAILED);
    repairGit();
    expect(await used()).toEqual(both('second'));
  });
});
