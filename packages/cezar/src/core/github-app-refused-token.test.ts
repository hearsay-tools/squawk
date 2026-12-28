import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubAppLevel } from '@open-mercato/cezar-contract/github-login-requests';
import { ALL_PERMISSIONS, APP_BOT, APP_ID, APP_KEYS, githubAppServer, INSTALLATION, pem, TOKEN, type GithubAppServer } from '../features/github/github-app.testkit.ts';
import { deleteGithubApp, githubAppState, saveGithubApp } from './github-app-store.ts';
import { githubAppSupport } from './github-login-folder.ts';
import { clearGithubLoginVerificationCache, githubCockpitProjectLogin, resolveGithubAgentsLogin } from './github-login-runtime.ts';
import { BOT, githubLoginFixture } from './github-login.testkit.ts';
import { mergeWriteGithubLogins } from './github-logins.ts';
import { githubCallLogin, repeatRefused, runGh, runGithubRequest } from './github-request-gate.ts';
import type { SessionToken } from './github-session-token.ts';

const kept = vi.hoisted(() => ({ tokens: [] as SessionToken[], stopped: 0 }));
vi.mock('./github-session-token.ts', () => ({
  clearSessionTokens() {},
  keepSessionToken(token: SessionToken) { kept.tokens.push(token); return () => { kept.stopped += 1; }; },
}));

const START = Date.parse('2026-12-25T10:00:00Z');
const MINUTE = 60_000;
const LOGIN_ID = `app-${APP_ID}`;
const BAD = 'gh: Bad credentials (HTTP 401)';

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
beforeEach(async () => {
  vi.useFakeTimers({ now: START, toFake: ['Date'] });
  kept.tokens.length = 0;
  f = githubLoginFixture();
  app = await githubAppServer(f);
  saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
  await choose('contribute');
});
afterEach(async () => { await app.close(); vi.useRealTimers(); f.dispose(); });

const choose = (level: GithubAppLevel) => mergeWriteGithubLogins(f.home, store => ({ ...store, projects: { [f.repo]: { cockpit: { login: LOGIN_ID, level }, agents: { login: LOGIN_ID, level } } } }));
const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
const minted = () => app.tokens.length;
const session = async (): Promise<{ refresh: SessionToken['refresh']; folder: string; saved: () => string }> => {
  const login = (await resolveGithubAgentsLogin(f.repo, f.dataDir, f.home))!;
  login.keepValid!(() => undefined);
  const { key, refresh } = kept.tokens.at(-1)!;
  return { refresh, folder: key, saved: () => readFileSync(join(key, 'hosts.yml'), 'utf8') };
};

/** `hosts.yml` after `gh` wrote it again: the comment of Squawk stays, and the token is gone or empty. */
const withoutToken = (hosts: string, token: string): string => `${hosts.split('\n', 1)[0]}
github.com:
    user: ${APP_BOT.login}
${token}    git_protocol: ssh
    users:
        ${APP_BOT.login}:
            git_protocol: ssh
`;
const LOST = [['no', ''], ['an empty', '    oauth_token:\n']] as const;

describe('the token of a session', () => {
  it('is checked at the launch and then needs no request for nine minutes', async () => {
    const { refresh, folder } = await session();
    expect(folder.startsWith(join(f.home.githubAppTokens, LOGIN_ID))).toBe(true);
    expect([minted(), f.calls().length]).toEqual([1, 1]);
    later(8.9);
    expect(await refresh()).toBe('valid');
    expect([minted(), f.calls().length]).toEqual([1, 1]);
    later(1);
    expect(await refresh()).toBe('valid');
    expect([minted(), f.calls().length]).toEqual([1, 2]);
  });

  it('is replaced ten minutes before its end, after a sleep of the host and without a check of the old one', async () => {
    const { refresh, saved } = await session();
    later(49);
    expect([await refresh(), minted()]).toEqual(['valid', 1]);
    later(1);
    expect([await refresh(), minted()]).toEqual(['valid', 2]);
    expect(saved()).toContain(app.tokens[1]);
    later(600);
    expect([await refresh(), minted()]).toEqual(['valid', 3]);
  });

  it.each(LOST)('is replaced in the next run when `gh` left %s token in the file', async (_name, line) => {
    const { refresh, folder, saved } = await session();
    writeFileSync(join(folder, 'hosts.yml'), withoutToken(saved(), line));
    expect([await refresh(), minted()]).toEqual(['valid', 2]);
    expect(saved()).toContain(app.tokens[1]);
  });

  it('is checked again when the clock went back', async () => {
    const { refresh } = await session();
    later(-5);
    expect(await refresh()).toBe('valid');
    expect([minted(), f.calls().length]).toEqual([1, 2]);
  });

  it('is replaced when GitHub refuses it, in a run that comes at most ten minutes later', async () => {
    const { refresh, saved } = await session();
    app.revoke(app.tokens[0]!);
    // The runs are a minute apart, and the last one can be just too early for the check.
    later(8.99);
    expect([await refresh(), minted()]).toEqual(['valid', 1]);
    later(1);
    expect([await refresh(), minted()]).toEqual(['valid', 2]);
    expect(saved()).toContain(app.tokens[1]);
  });

  it('has the check of its own token only: a new token of another process is checked at once', async () => {
    const { refresh, folder } = await session();
    f.token('ghs_123456_other', APP_BOT.login, folder);
    // That file has no time of its end, so the token is replaced.
    expect([await refresh(), minted(), f.calls().length]).toEqual(['valid', 2, 2]);
  });

  it('is kept when GitHub does not answer the check', async () => {
    const { refresh } = await session();
    f.goOffline();
    later(10);
    expect([await refresh(), minted()]).toEqual(['unknown', 1]);
  });

  it('is asked for again in each run after a failure, and the failure says how long the saved one works', async () => {
    const { refresh } = await session();
    app.reply(INSTALLATION, 503);
    later(51);
    const before = app.requests.length;
    const endsAt = START + 60 * MINUTE;
    expect(await refresh()).toEqual({ reason: expect.stringContaining('HTTP 503'), endsAt });
    later(0.5);
    expect(await refresh()).toMatchObject({ endsAt });
    expect(app.requests.length - before).toBe(2);
    later(20);
    expect(await refresh()).toMatchObject({ endsAt });
    app.reply(INSTALLATION);
    expect(await refresh()).toBe('valid');
  });

  it('has ended when GitHub refuses it and gives no new one, and a run without an answer changes nothing', async () => {
    const { refresh } = await session();
    app.revoke(app.tokens[0]!);
    app.reply(INSTALLATION, 503);
    later(10);
    expect(await refresh()).toEqual({ reason: expect.stringContaining('HTTP 503') });
    f.goOffline();
    expect(await refresh()).toBe('unknown');
  });

  it('has the rights that are left when GitHub takes one away', async () => {
    const { refresh } = await session();
    const { issues: _issues, ...left } = ALL_PERMISSIONS;
    app.github.permissions = left;
    later(51);
    expect(await refresh()).toBe('valid');
    expect(app.requests.at(-1)?.body?.permissions).not.toHaveProperty('issues');
  });

  it('stays the one of the launch when the user changes the level, the login or origin', async () => {
    const { refresh, folder, saved } = await session();
    await choose('read');
    f.git(['remote', 'set-url', 'origin', 'https://github.com/other/place.git']);
    later(51);
    expect(await refresh()).toBe('valid');
    expect(app.requests.at(-1)?.body).toMatchObject({ repositories: ['demo'], permissions: { contents: 'write' } });
    expect(saved()).toContain(app.tokens[1]);
    await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: {} }));
    later(51);
    expect([await refresh(), minted()]).toEqual(['valid', 3]);
    expect(readdirSync(join(f.home.githubAppTokens, LOGIN_ID))).toEqual([folder.split('/').at(-1)]);
  });

  it('is not renewed for a deleted App, until the user adds the same App again', async () => {
    const { refresh, saved } = await session();
    await mergeWriteGithubLogins(f.home, store => ({ ...store, projects: {} }));
    deleteGithubApp(f.home, APP_ID);
    expect(saved()).toContain('oauth_token: ended-by-squawk');
    app.requests.length = 0;
    expect(await refresh()).toEqual({ reason: expect.stringMatching(/private key .* is not on this host/) });
    expect(app.requests).toEqual([]);
    expect(saved()).toContain('oauth_token: ended-by-squawk');
    saveGithubApp(f.home, { appId: APP_ID, privateKey: pem(APP_KEYS.privateKey), account: APP_BOT }, githubAppState(f.home, APP_ID));
    expect(await refresh()).toBe('valid');
    expect(saved()).toContain(app.tokens[1]);
  });

  it('does not exist for a folder login', async () => {
    f.select();
    f.answers('proxied', BOT);
    const login = await resolveGithubAgentsLogin(f.repo, f.dataDir, f.home);
    expect(login?.identity).toEqual(BOT);
    expect(login).not.toHaveProperty('keepValid');
  });
});

describe('a launch', () => {
  it('replaces a saved token that GitHub refused before its end, once', async () => {
    const { folder } = await session();
    app.revoke(app.tokens[0]!);
    clearGithubLoginVerificationCache();
    expect((await session()).folder).toBe(folder);
    expect([minted(), f.calls().length]).toEqual([2, 3]);
  });

  it.each(LOST)('gets a new token when `gh` left %s token in the file', async (_name, line) => {
    const { folder, saved } = await session();
    writeFileSync(join(folder, 'hosts.yml'), withoutToken(saved(), line));
    expect((await session()).folder).toBe(folder);
    expect([minted(), saved()]).toEqual([2, expect.stringContaining(app.tokens[1]!)]);
  });

  const changing = async (changes: number) => {
    const token = app.client.token;
    const levels: GithubAppLevel[] = ['read', 'review'];
    let changed = 0;
    app.client.token = async (...args) => {
      const answer = await token(...args);
      if (changed < changes) await choose(levels[changed++]!);
      return answer;
    };
    return resolveGithubAgentsLogin(f.repo, f.dataDir, f.home);
  };

  it('checks the new setting when the user changed it during the check', async () => {
    await expect(changing(1)).resolves.toBeDefined();
    expect(app.requests.at(-1)?.body?.permissions).toMatchObject({ contents: 'read' });
  });

  it('stops when the setting changes again', async () => {
    await expect(changing(2)).rejects.toThrow(/did not start.*the setting changed during the check\. Start the task again/);
  });
});

describe('a gh call of the cockpit', () => {
  const login = () => githubCallLogin(githubCockpitProjectLogin(f.repo, f.home, githubAppSupport(f.repo)!));
  const call = (args = ['api', '--method', 'POST', 'repos/acme/demo/issues'], signal?: AbortSignal) =>
    runGithubRequest(login(), checked => runGh(checked, args, { cwd: f.repo, timeout: 10_000, signal }), signal ? { signal } : {});
  const sent = () => f.requests().length;
  beforeEach(async () => {
    f.reply('repos/acme/demo', 'done');
    await call();
    f.clearRequests();
  });

  it.each(LOST)('gets a new token first when `gh` left %s token in the file', async (_name, line) => {
    const { folder, saved } = await session();
    writeFileSync(join(folder, 'hosts.yml'), withoutToken(saved(), line));
    await expect(call()).resolves.toBe('done');
    expect([sent(), minted()]).toEqual([1, 2]);
  });

  it('runs once more with a new token when GitHub refuses its token', async () => {
    app.revoke(app.tokens[0]!);
    await expect(call()).resolves.toBe('done');
    expect([sent(), minted()]).toEqual([2, 2]);
  });

  it('does so together with others: one check of the token and one new token', async () => {
    app.revoke(app.tokens[0]!);
    const checks = f.calls().length;
    await expect(Promise.all([call(), call(), call()])).resolves.toEqual(['done', 'done', 'done']);
    expect([sent(), minted(), f.calls().length - checks]).toEqual([6, 2, 2]);
  });

  it('shows the first error when GitHub still accepts the token', async () => {
    f.refuse('repos/acme/demo', BAD);
    await expect(call()).rejects.toMatchObject({ stderr: expect.stringContaining('HTTP 401') });
    expect([sent(), minted()]).toEqual([1, 1]);
  });

  it.each(['gh: Not Found (HTTP 404)', 'error connecting to api.github.com', 'gh: Resource not accessible by integration (HTTP 403)'])('asks nothing after another error: %s', async stderr => {
    app.revoke(app.tokens[0]!);
    const checks = f.calls().length;
    await expect(repeatRefused(login(), async checked => { await checked.environment(); throw Object.assign(new Error('failed'), { code: 1, stderr }); })).rejects.toThrow('failed');
    expect([minted(), f.calls().length]).toEqual([1, checks]);
  });

  it('is not repeated after a timeout or a stop, whose stderr can be from before', async () => {
    app.revoke(app.tokens[0]!);
    for (const failure of [{ code: null, killed: true }, { code: 1, killed: true }, { code: 'ABORT_ERR' }, { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }]) {
      let runs = 0;
      await expect(repeatRefused(login(), async checked => { runs += 1; await checked.environment(); throw Object.assign(new Error('failed'), { ...failure, stderr: BAD }); })).rejects.toThrow('failed');
      expect(runs).toBe(1);
    }
    expect(minted()).toBe(1);
  });

  it('is not repeated twice', async () => {
    app.revoke(app.tokens[0]!);
    f.refuse('repos/acme/demo', BAD);
    await expect(call()).rejects.toMatchObject({ stderr: expect.stringContaining('HTTP 401') });
    expect([sent(), minted()]).toEqual([2, 2]);
  });

  it('names the login when GitHub gives no new token, and the next calls ask for none for a minute', async () => {
    app.revoke(app.tokens[0]!);
    app.reply(INSTALLATION, 503);
    await expect(call()).rejects.toThrow(/The Cockpit login acme\[bot\] .* cannot be used: .*HTTP 503/);
    const asked = app.requests.length;
    for (let n = 0; n < 3; n += 1) await expect(call()).rejects.toThrow(/HTTP 503/);
    expect([app.requests.length, sent()]).toEqual([asked, 1]);
    later(1.1);
    app.reply(INSTALLATION);
    await expect(call()).resolves.toBe('done');
  });

  it('uses the token of the folder when another process replaced the refused one', async () => {
    const { folder, refresh } = await session();
    let first = true;
    const reply = repeatRefused(login(), async checked => {
      await checked.environment();
      if (!first) return runGh(checked, ['api', 'repos/acme/demo'], { cwd: f.repo, timeout: 10_000 });
      first = false;
      app.revoke(app.tokens[0]!);
      later(51);
      await refresh();
      throw Object.assign(new Error('failed'), { code: 1, stderr: BAD });
    });
    await expect(reply).resolves.toBe('done');
    expect(readFileSync(join(folder, 'hosts.yml'), 'utf8')).toContain(app.tokens[1]);
    expect(minted()).toBe(2);
  });

  it('is not repeated when the user changed the level in that time', async () => {
    let runs = 0;
    await expect(repeatRefused(login(), async checked => {
      runs += 1;
      await checked.environment();
      app.revoke(app.tokens[0]!);
      await choose('read');
      throw Object.assign(new Error('failed'), { code: 1, stderr: BAD });
    })).rejects.toThrow(/changed during the request/);
    expect(runs).toBe(1);
  });

  it('does not start when the folder lost its token after the check', async () => {
    const checked = repeatRefused(login(), async ready => {
      rmSync(f.home.githubAppTokens, { recursive: true });
      return runGh(ready, ['api', 'repos/acme/demo'], { cwd: f.repo, timeout: 10_000 });
    });
    await expect(checked).rejects.toThrow(/has no hosts\.yml/);
    expect([sent(), existsSync(f.home.githubAppTokens)]).toEqual([0, false]);
  });

  it('of a folder login shows the first error without a check', async () => {
    const folder = f.addLogin('other', { login: 'other-bot', id: 5 });
    f.cockpit({ [f.repo]: 'other' });
    const checks = f.calls().length;
    f.refuse('repos/acme/demo', BAD);
    await expect(call()).rejects.toMatchObject({ stderr: expect.stringContaining('HTTP 401') });
    expect(f.requests()).toEqual([{ folder, args: expect.any(String) }]);
    expect(f.calls().slice(checks)).toEqual([expect.stringMatching(/^proxied/)]);
    expect(app.sent().filter(request => request === TOKEN)).toHaveLength(1);
  });
});
