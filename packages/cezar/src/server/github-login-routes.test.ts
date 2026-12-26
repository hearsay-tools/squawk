import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubLoginCommand } from '@open-mercato/cezar-contract/github-login-requests';
import '../features/github/built-in-forges.testkit.ts';
import { githubLoginResponseSchema } from '@open-mercato/cezar-contract/github-login-requests';
import { BOT, githubLoginFixture, HOST_USER } from '../core/github-login.testkit.ts';
import { Home } from '../home/home.ts';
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
  return { status: response.status, body: await response.json() as { cockpit?: unknown; agents?: unknown; logins?: Array<{ id: string; account: unknown }>; error?: string } };
}

describe('GitHub login settings', () => {
  it('adds a folder, keeps no token, and selects nothing', async () => {
    f.answers('proxied', BOT);
    const saved = { id: 'acme-bot-bot', account: BOT, configDir: f.configDir };
    await expect(put({ configDir: f.configDir })).resolves.toEqual({ status: 200, body: { cockpit: null, agents: null, logins: [saved] } });
    expect(readFileSync(f.home.githubLogins, 'utf8')).not.toContain('ghs_');
    expect(statSync(f.home.githubLogins).mode & 0o777).toBe(0o600);
    // The same folder again is the same login.
    expect((await put({ configDir: f.configDir })).body.logins).toHaveLength(1);
  });

  it('sets and clears one setting and keeps the other', async () => {
    f.answers('proxied', BOT);
    const { body: { logins } } = await put({ configDir: f.configDir });
    const [saved] = logins!;
    await expect(put({ setting: 'cockpit', loginId: saved!.id })).resolves.toEqual({ status: 200, body: { cockpit: saved, agents: null, logins } });
    await expect(put({ setting: 'agents', loginId: saved!.id })).resolves.toEqual({ status: 200, body: { cockpit: saved, agents: saved, logins } });
    await expect(put({ setting: 'cockpit', loginId: null })).resolves.toEqual({ status: 200, body: { cockpit: null, agents: saved, logins } });
    await expect(put({ setting: 'agents', loginId: null })).resolves.toEqual({ status: 200, body: { cockpit: null, agents: null, logins } });
    expect((await put({ loginId: saved!.id })).status).toBe(400);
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
    expect((await put({ configDir: f.configDir })).body.logins).toMatchObject([{ account: BOT }]);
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

  it.each(['agents', 'cockpit'] as const)('refuses a saved login for the %s when its folder now holds another account', async setting => {
    f.select();
    f.answers('proxied', HOST_USER);
    f.answers('direct', HOST_USER);
    expect((await put({ setting, loginId: 'bot' })).body.error).toMatch(/saved for acme-bot\[bot\].*answered as host-user/);
    expect((await put({ setting, loginId: 'gone' })).body.error).toMatch(/no saved GitHub login 'gone'/);
  });

  it('gives a folder that now holds another account a new login, so a setting does not change account', async () => {
    f.answers('proxied', BOT);
    await put({ configDir: f.configDir });
    await put({ setting: 'cockpit', loginId: 'acme-bot-bot' });
    f.token('ghs_1_other', HOST_USER.login);
    f.answers('proxied', HOST_USER);
    const { body } = await put({ configDir: f.configDir });
    expect(body.cockpit).toMatchObject({ id: 'acme-bot-bot', account: BOT });
    expect(body.logins).toMatchObject([{ id: 'acme-bot-bot', account: BOT }, { id: 'host-user', account: HOST_USER }]);
  });

  it('needs settingsAdmin to change, and hides the folder without it', async () => {
    f.select();
    for (const change of [{ configDir: f.configDir }, ...(['agents', 'cockpit'] as const).flatMap(setting => [{ setting, loginId: 'bot' }, { setting, loginId: null }])]) {
      expect((await put(change, false)).status).toBe(403);
    }
    const response = await app(false).request('/github/login');
    await expect(response.json()).resolves.toEqual({ cockpit: null, agents: { id: 'bot', account: BOT }, logins: [{ id: 'bot', account: BOT }] });
  });

  it('asks nothing in a dry run, and reports a corrupt store', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    expect((await put({ configDir: f.configDir })).status).toBe(400);
    expect(f.calls()).toEqual([]);
    f.select();
    writeFileSync(f.home.githubLogins, '{');
    expect((await app().request('/github/login')).status).toBe(409);
  });

  it('gives a new folder no id that a setting still names, so no project uses it without a choice', async () => {
    seed({ agents: { login: 'acme-bot-bot' } }, []);
    f.answers('proxied', BOT);
    const { body } = await put({ configDir: f.configDir });
    expect(body.logins?.map(login => login.id)).toEqual(['acme-bot-bot-2']);
    expect(body.agents).toEqual(missing('acme-bot-bot'));
  });
});

const FOLDER = () => ({ id: 'bot', kind: 'folder', configDir: f.configDir, account: BOT });
const APP = { id: 'app-5', kind: 'github-app', appId: 5, account: { login: 'acme[bot]', id: 9 } };
/** The store with the settings of the project as somebody edited them. */
const seed = (project: object, logins: object[] = [FOLDER(), APP]) => Home.seed(f.home, f.home.githubLogins, { version: 1, logins, projects: { [f.repo]: project } });
const missing = (id: string) => ({ id, unusable: `'${id}' is missing from the saved logins` });
async function get(settingsAdmin = true) {
  const response = await app(settingsAdmin).request('/github/login');
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

describe('a setting that names a login Squawk cannot use', () => {
  it.each([
    ['is gone', { login: 'gone' }, missing('gone')],
    ['is an App without a level', { login: 'app-5' }, { id: 'app-5', unusable: "'app-5' is a GitHub App, which needs a level" }],
    ['is a folder with a level', { login: 'bot', level: 'read' }, { id: 'bot', unusable: "'bot' is a folder login, which cannot have a level" }],
    ['has the level custom and no list', { login: 'app-5', level: 'custom' }, { id: 'app-5', unusable: "'app-5' needs a permission list with the level custom, and only with it" }],
    ['has a list and another level', { login: 'app-5', level: 'read', permissions: { contents: 'read' } }, { id: 'app-5', unusable: "'app-5' needs a permission list with the level custom, and only with it" }],
  ])('says why at that setting only, and the host login repairs it: the login %s', async (_label, named, shown) => {
    for (const [bad, good] of [['cockpit', 'agents'], ['agents', 'cockpit']] as const) {
      seed({ [bad]: named, [good]: { login: 'bot' } });
      const { status, body } = await get();
      expect(status).toBe(200);
      expect(body).toMatchObject({ [bad]: shown, [good]: { id: 'bot', account: BOT }, logins: [{ id: 'bot' }, { id: 'app-5' }] });
      expect(githubLoginResponseSchema.parse(body)).toEqual(body);
      expect((await get(false)).body[bad]).toEqual(shown);
      expect(await put({ setting: bad, loginId: null })).toMatchObject({ status: 200, body: { [bad]: null, [good]: { id: 'bot' } } });
    }
  });

  it.each([['cockpit', 'agents'], ['agents', 'cockpit']] as const)('repairs the %s login alone while the other one is bad too', async (first, second) => {
    f.answers('proxied', BOT);
    seed({ cockpit: { login: 'gone' }, agents: { login: 'lost' } });
    const other = missing(second === 'cockpit' ? 'gone' : 'lost');
    expect(await put({ setting: first, loginId: 'bot' })).toMatchObject({ status: 200, body: { [first]: { id: 'bot', account: BOT }, [second]: other } });
    expect((await get()).body[second]).toEqual(other);
    expect(await put({ setting: second, loginId: null })).toMatchObject({ status: 200, body: { [first]: { id: 'bot' }, [second]: null } });
  });

  it('takes the same folder login again, without its level', async () => {
    f.answers('proxied', BOT);
    seed({ agents: { login: 'bot', level: 'read' } });
    expect(await put({ setting: 'agents', loginId: 'bot' })).toMatchObject({ status: 200, body: { agents: { id: 'bot', account: BOT } } });
    expect(JSON.parse(readFileSync(f.home.githubLogins, 'utf8')).projects[f.repo].agents).toEqual({ login: 'bot' });
  });
});

it('names a corrupt store file for the full page, and a save does not replace it', async () => {
  for (const bytes of ['{', JSON.stringify({ projects: { [f.repo]: { agents: { login: 'bot', level: 'most' } } } })]) {
    Home.seedBytes(f.home, f.home.githubLogins, Buffer.from(bytes));
    const error = `GitHub login store is corrupt: ${f.home.githubLogins}`;
    expect(await get()).toEqual({ status: 409, body: { error } });
    expect(await put({ setting: 'agents', loginId: null })).toEqual({ status: 400, body: { error } });
    expect(readFileSync(f.home.githubLogins, 'utf8')).toBe(bytes);
  }
});

it.each([
  ['~/.config/gh-agent', '~/.config/gh-agent'],
  ['~/my logins/bot', "~/'my logins/bot'"],
  ["/srv/it's", String.raw`'/srv/it'\''s'`],
])('quotes the folder %s in the command', (folder, shown) => {
  expect(githubLoginCommand(folder)).toBe(`GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=${shown} gh auth login --insecure-storage`);
});
