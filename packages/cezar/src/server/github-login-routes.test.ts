import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubLoginCommand } from '@open-mercato/cezar-contract/github-login-requests';
import '../features/github/built-in-forges.testkit.ts';
import { BOT, githubLoginFixture, HOST_USER } from '../core/github-login.testkit.ts';
import { resolveCapabilities } from './capabilities.ts';
import { createGithubLoginRoutes } from './github-login-routes.ts';
import type { ProjectApiEnv } from './server-types.ts';

let f: ReturnType<typeof githubLoginFixture>;
beforeEach(() => { f = githubLoginFixture(); });
afterEach(() => f.dispose());

function app(settingsAdmin = true) {
  const hono = new Hono<ProjectApiEnv>();
  hono.use('*', async (c, next) => { c.set('project', { root: f.repo } as never); await next(); });
  return hono.route('/', createGithubLoginRoutes(f.home, () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin })));
}
async function put(body: unknown, settingsAdmin = true) {
  const response = await app(settingsAdmin).request('/github/login', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as { agents?: unknown; logins?: Array<{ id: string }>; error?: string } };
}

describe('GitHub login settings', () => {
  it('adds a folder, keeps no token, and goes back to the host login', async () => {
    f.answers('proxied', BOT);
    const saved = { id: 'acme-bot-bot', account: BOT, configDir: f.configDir };
    await expect(put({ configDir: f.configDir })).resolves.toEqual({ status: 200, body: { agents: saved, logins: [saved] } });
    expect(readFileSync(f.home.githubLogins, 'utf8')).not.toContain('ghs_');
    expect(statSync(f.home.githubLogins).mode & 0o777).toBe(0o600);
    await expect(put({ clear: true })).resolves.toEqual({ status: 200, body: { agents: null, logins: [saved] } });
    await expect(put({ loginId: saved.id })).resolves.toEqual({ status: 200, body: { agents: saved, logins: [saved] } });
    // The same folder again is the same login.
    expect((await put({ configDir: f.configDir })).body.logins).toHaveLength(1);
  });

  it('gives a second folder of one account its own id', async () => {
    f.answers('proxied', BOT);
    await put({ configDir: f.configDir });
    const second = join(f.root, 'gh-second');
    mkdirSync(second);
    for (const name of ['hosts.yml', 'proxied']) writeFileSync(join(second, name), readFileSync(join(f.configDir, name)));
    expect((await put({ configDir: second })).body.logins?.map(login => login.id)).toEqual(['acme-bot-bot', 'acme-bot-bot-2']);
  });

  it('saves the account of the folder, not of a proxy that replaces its token', async () => {
    f.answers('proxied', HOST_USER);
    f.answers('direct', BOT);
    expect((await put({ configDir: f.configDir })).body.agents).toMatchObject({ account: BOT });
  });

  it('refuses a folder whose own token GitHub refuses, when a proxy answers for it', async () => {
    f.answers('proxied', HOST_USER);
    const { status, body } = await put({ configDir: f.configDir });
    expect(status).toBe(400);
    expect(body.error).toMatch(/acme-bot\[bot\].*answered as host-user.*HTTP 401/);
  });

  it('refuses a folder without a token before it asks GitHub', async () => {
    const empty = join(f.root, 'my folder');
    expect((await put({ configDir: empty })).body.error).toContain(`no hosts.yml: ${empty}`);
    expect((await put({ configDir: 'relative' })).body.error).toMatch(/absolute/);
    expect(f.calls()).toEqual([]);
  });

  it('refuses a remote that chooses its own login', async () => {
    f.git(['remote', 'set-url', '--push', 'origin', 'https://user:secret@github.com/acme/demo.git']);
    const { status, body } = await put({ configDir: f.configDir });
    expect(status).toBe(400);
    expect(body.error).toMatch(/chooses its own login/);
    expect(body.error).not.toContain('secret');
  });

  it('refuses a saved login whose folder now holds another account', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    f.answers('direct', HOST_USER);
    expect((await put({ loginId: 'bot' })).body.error).toMatch(/saved for acme-bot\[bot\].*answered as host-user/);
    expect((await put({ loginId: 'gone' })).body.error).toMatch(/no saved GitHub login 'gone'/);
  });

  it('gives a folder that now holds another account a new login, so another project does not change account', async () => {
    f.answers('proxied', BOT);
    await put({ configDir: f.configDir });
    f.token('ghs_1_other', HOST_USER.login);
    f.answers('proxied', HOST_USER);
    const { body } = await put({ configDir: f.configDir });
    expect(body.agents).toMatchObject({ id: 'host-user', account: HOST_USER });
    expect(body.logins).toMatchObject([{ id: 'acme-bot-bot', account: BOT }, { id: 'host-user', account: HOST_USER }]);
  });

  it('needs settingsAdmin to change, and hides the folder without it', async () => {
    f.select();
    expect((await put({ clear: true }, false)).status).toBe(403);
    const response = await app(false).request('/github/login');
    await expect(response.json()).resolves.toEqual({ agents: { id: 'bot', account: BOT }, logins: [{ id: 'bot', account: BOT }] });
  });

  it('asks nothing in a dry run, and reports a corrupt store', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    expect((await put({ configDir: f.configDir })).status).toBe(400);
    expect(f.calls()).toEqual([]);
    f.select();
    writeFileSync(f.home.githubLogins, '{');
    expect((await app().request('/github/login')).status).toBe(409);
  });
});

it.each([
  ['~/.config/gh-agent', '~/.config/gh-agent'],
  ['~/my logins/bot', "~/'my logins/bot'"],
  ["/srv/it's", String.raw`'/srv/it'\''s'`],
])('quotes the folder %s in the command', (folder, shown) => {
  expect(githubLoginCommand(folder)).toBe(`GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=${shown} gh auth login --insecure-storage`);
});
