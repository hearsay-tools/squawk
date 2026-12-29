import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubLoginResponseSchema, type GithubLoginResponse } from '@open-mercato/cezar-contract/github-login-requests';
import { ALL_PERMISSIONS, APP, APP_BOT, APP_ID, APP_KEYS, githubAppServer, INSTALLATION, OTHER_KEYS, pem, TOKEN, type GithubAppServer } from '../features/github/github-app.testkit.ts';
import { BOT, githubLoginFixture } from '../core/github-login.testkit.ts';
import { resolveGithubCockpitGitEnv } from '../core/github-login-runtime.ts';
import { resolveCapabilities } from './capabilities.ts';
import { Home } from '../home/home.ts';
import { createGithubLoginRoutes } from './github-login-routes.ts';
import type { ProjectApiEnv } from './server-types.ts';

const KEY = pem(APP_KEYS.privateKey);
const LOGIN_ID = `app-${APP_ID}`;
const ENTRY = { id: LOGIN_ID, account: APP_BOT, appId: APP_ID };
const READ = { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'read', checks: 'read', statuses: 'read', actions: 'read' };

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
const printed: unknown[] = [];
beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
  printed.length = 0;
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args); });
});
afterEach(async () => { vi.restoreAllMocks(); await app.close(); f.dispose(); });

const answers: string[] = [];
async function send(method: string, path: string, body?: unknown, settingsAdmin = true) {
  const hono = new Hono<ProjectApiEnv>();
  hono.use('*', async (c, next) => { c.set('project', { root: f.repo } as never); await next(); });
  hono.route('/', createGithubLoginRoutes(f.home, () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin })));
  const response = await hono.request(`/github/login${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
  const text = await response.text();
  answers.push(text);
  return { status: response.status, body: JSON.parse(text) as GithubLoginResponse & { error?: string; permissions?: unknown } };
}
const add = (privateKey = KEY) => send('PUT', '', { appId: APP_ID, privateKey });
const choose = (level?: string, permissions?: unknown, setting = 'cockpit') => send('PUT', '', { setting, loginId: LOGIN_ID, level, permissions });
const savedKey = () => readFileSync(join(f.home.githubAppKeys, `${LOGIN_ID}.pem`), 'utf8');
const store = () => JSON.parse(readFileSync(f.home.githubLogins, 'utf8')) as { logins: unknown[]; projects: Record<string, { cockpit: unknown }> };

describe('adding a GitHub App', () => {
  it('saves the App that GitHub confirms, selects nothing, and shows no key', async () => {
    const added = await add();
    expect(added).toEqual({ status: 200, body: { cockpit: null, agents: null, logins: [ENTRY] } });
    expect(githubLoginResponseSchema.parse(added.body)).toEqual(added.body);
    expect(savedKey()).toBe(KEY);
    expect((await add()).body.logins).toHaveLength(1);
  });

  it('keeps the working key when the new one is wrong, and takes a new one that GitHub confirms', async () => {
    await add();
    const refused = await add(pem(OTHER_KEYS.privateKey));
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/did not accept the App ID with this private key/);
    expect(savedKey()).toBe(KEY);
    app.github.publicKey = OTHER_KEYS.publicKey;
    expect((await add(pem(OTHER_KEYS.privateKey))).status).toBe(200);
    expect(savedKey()).toBe(pem(OTHER_KEYS.privateKey));
  });

  it('writes nothing when GitHub names another App ID for the key', async () => {
    app.reply(APP, 200, { id: 999, slug: 'other' });
    expect((await add()).body.error).toContain('belongs to the GitHub App 999');
    expect((await send('GET', '')).body).toEqual({ cockpit: null, agents: null, logins: [] });
  });

  it('refuses an App ID that is too long for the routes and the key file', async () => {
    expect((await send('PUT', '', { appId: 1_000_000_000_000_000, privateKey: KEY })).status).toBe(400);
    expect(app.requests).toEqual([]);
    expect(existsSync(f.home.githubAppKeys)).toBe(false);
  });

  it('repeats no part of a key in an answer or in the log of the process', async () => {
    answers.length = 0;
    const line = KEY.split('\n')[3]!;
    const inputs = [
      { appId: APP_ID, privateKey: KEY.slice(0, 400) },
      { appId: 'x', privateKey: KEY },
      { appId: APP_ID, privateKey: KEY.repeat(12) },
      { appId: APP_ID, privateKey: KEY, configDir: KEY },
      { appId: APP_ID, privateKey: { pem: KEY } },
      `{"appId": ${APP_ID}, "privateKey": "${KEY.replaceAll('\n', '\\n')}`,
      { appId: APP_ID, privateKey: pem(OTHER_KEYS.privateKey) },
    ];
    for (const input of inputs) expect((await send('PUT', '', input)).status).toBe(400);
    await add();
    await choose('read');
    app.reply(TOKEN, 500);
    await choose('read');
    const text = answers.join('\n') + printed.map(String).join('\n');
    expect(text).not.toContain(line);
    expect(text).not.toMatch(/PRIVATE KEY-----|eyJ|ghs_/);
  });
});

describe('the level of a GitHub App', () => {
  it('is saved with the login after a new token, and a folder or the host login removes it', async () => {
    await add();
    app.requests.length = 0;
    const { body } = await choose('read');
    expect(body.cockpit).toEqual({ ...ENTRY, level: 'read', permissions: READ });
    expect(app.sent()).toEqual([INSTALLATION, TOKEN]);
    await choose('read');
    expect(app.tokens).toHaveLength(2);
    expect(store().projects[f.repo]!.cockpit).toEqual({ login: LOGIN_ID, level: 'read' });
    await choose('custom', { contents: 'write' });
    expect(store().projects[f.repo]!.cockpit).toEqual({ login: LOGIN_ID, level: 'custom', permissions: { contents: 'write' } });

    f.answers('proxied', BOT);
    const folder = (await send('PUT', '', { configDir: f.configDir })).body.logins.at(-1)!;
    expect((await send('PUT', '', { setting: 'cockpit', loginId: folder.id })).body.cockpit).toEqual(folder);
    expect(store().projects[f.repo]!.cockpit).toEqual({ login: folder.id });
    await choose('read');
    await send('PUT', '', { setting: 'cockpit', loginId: null });
    expect(store().projects[f.repo]!.cockpit).toEqual({});
  });

  it('is refused when the App lacks a permission, and the setting stays', async () => {
    await add();
    await choose('read');
    const { checks: _checks, ...left } = ALL_PERMISSIONS;
    app.github.permissions = { ...left, contents: 'read' };
    app.requests.length = 0;
    expect((await choose('contribute')).body.error).toBe('The App acme[bot] does not have: checks (read), contents (write). Give it these permissions on GitHub, or choose another level');
    expect(app.sent()).toEqual([INSTALLATION]);
    app.reply(TOKEN, 403, { message: 'no' });
    expect((await choose('custom', { contents: 'read' })).body.error).toMatch(/HTTP 403/);
    expect(store().projects[f.repo]!.cockpit).toEqual({ login: LOGIN_ID, level: 'read' });
  });

  it('is needed for an App, and refused for a folder and for the host login', async () => {
    await add();
    f.answers('proxied', BOT);
    const folder = (await send('PUT', '', { configDir: f.configDir })).body.logins.at(-1)!;
    app.requests.length = 0;
    expect((await choose()).body.error).toMatch(/needs a level/);
    expect((await choose('custom')).body.error).toMatch(/permission list/);
    expect((await choose('read', { contents: 'read' })).body.error).toMatch(/permission list/);
    expect((await send('PUT', '', { setting: 'cockpit', loginId: folder.id, level: 'read' })).body.error).toMatch(/cannot have a level/);
    expect((await send('PUT', '', { setting: 'cockpit', loginId: null, level: 'read' })).body.error).toMatch(/has no level/);
    expect(app.requests).toEqual([]);
  });

  it('is one for the cockpit and another one for the agents', async () => {
    await add();
    await choose('contribute');
    const { status, body } = await choose('read', undefined, 'agents');
    expect(status).toBe(200);
    expect(body).toMatchObject({ cockpit: { ...ENTRY, level: 'contribute' }, agents: { ...ENTRY, level: 'read', permissions: READ } });
    expect(store().projects[f.repo]).toEqual({ cockpit: { login: LOGIN_ID, level: 'contribute' }, agents: { login: LOGIN_ID, level: 'read' } });
    expect((await send('DELETE', `/apps/${APP_ID}`)).body.error).toMatch(/in use/);
  });

  it('shows what GitHub no longer gives', async () => {
    await add();
    await choose('review');
    const folder = join(f.home.githubAppTokens, LOGIN_ID);
    const { issues: _issues, ...left } = ALL_PERMISSIONS;
    app.github.permissions = left;
    // The next token of the cockpit has the rights that are left.
    rmSync(folder, { recursive: true });
    await resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home);
    app.requests.length = 0;
    expect((await send('GET', '')).body.cockpit).toMatchObject({ level: 'review', missing: { issues: 'write' } });
    expect(app.requests).toEqual([]);
  });

  it('is still shown while git fails, without what GitHub no longer gives', async () => {
    await add();
    await choose('review');
    const { issues: _issues, ...left } = ALL_PERMISSIONS;
    app.github.permissions = left;
    rmSync(join(f.home.githubAppTokens, LOGIN_ID), { recursive: true });
    await resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home);
    expect((await send('GET', '')).body.cockpit).toMatchObject({ missing: { issues: 'write' } });

    f.git(['remote', 'set-url', 'origin', 'https://github.com/acme/second.git']);
    vi.stubEnv('PATH', '');
    const { status, body } = await send('GET', '');
    expect({ status, cockpit: body.cockpit }).toEqual({ status: 200, cockpit: { ...ENTRY, level: 'review', permissions: { ...READ, pull_requests: 'write', issues: 'write' } } });
  });

  it('is not saved for a login that another tab removed during the check', async () => {
    await add();
    const installation = app.client.installation;
    app.client.installation = async (...args) => {
      const answer = await installation(...args);
      expect((await send('DELETE', `/apps/${APP_ID}`)).status).toBe(200);
      return answer;
    };
    expect((await choose('read')).body.error).toMatch(/was removed/);
    expect(store()).toMatchObject({ logins: [], projects: {} });
  });
});

describe('finishing and deleting a GitHub App', () => {
  it('lists an App with a key and no login, and finishes it once', async () => {
    await add();
    const key = savedKey();
    await send('DELETE', `/apps/${APP_ID}`);
    mkdirSync(f.home.githubAppKeys, { recursive: true });
    writeFileSync(join(f.home.githubAppKeys, `${LOGIN_ID}.pem`), key);
    expect((await send('GET', '')).body.unfinishedApps).toEqual([{ appId: APP_ID }]);
    expect((await send('GET', '', undefined, false)).body).not.toHaveProperty('unfinishedApps');
    const results = await Promise.all([send('POST', `/apps/${APP_ID}/finish`), send('POST', `/apps/${APP_ID}/finish`)]);
    for (const result of results) expect(result).toEqual({ status: 200, body: { cockpit: null, agents: null, logins: [ENTRY] } });
  });

  it('refuses to delete an App in use, and deletes it twice after that', async () => {
    await add();
    await choose('read');
    expect((await send('DELETE', `/apps/${APP_ID}`)).body.error).toContain(`in use. Choose another login first in: ${f.repo}`);
    await send('PUT', '', { setting: 'cockpit', loginId: null });
    for (let n = 0; n < 2; n += 1) expect(await send('DELETE', `/apps/${APP_ID}`)).toEqual({ status: 200, body: { cockpit: null, agents: null, logins: [] } });
  });

  it('keeps the key of a lost login that a setting names, and Finish makes the setting work again', async () => {
    await add();
    await choose('review');
    Home.seed(f.home, f.home.githubLogins, { ...store(), logins: [] });
    const lost = { id: LOGIN_ID, unusable: `'${LOGIN_ID}' is missing from the saved logins` };
    expect((await send('GET', '')).body).toEqual({ cockpit: lost, agents: null, logins: [], unfinishedApps: [{ appId: APP_ID }] });
    expect((await send('DELETE', `/apps/${APP_ID}`)).body.error).toContain('in use. Choose another login first');
    expect(savedKey()).toBe(KEY);
    expect(await send('POST', `/apps/${APP_ID}/finish`)).toMatchObject({ status: 200, body: { cockpit: { ...ENTRY, level: 'review' }, logins: [ENTRY] } });
  });

  it('shows a login whose key is gone', async () => {
    await add();
    rmSync(join(f.home.githubAppKeys, `${LOGIN_ID}.pem`));
    expect((await send('GET', '')).body.logins).toEqual([{ ...ENTRY, keyMissing: true }]);
    expect((await add()).body.logins).toEqual([ENTRY]);
  });
});

describe('the permissions of a GitHub App', () => {
  it('are read from GitHub for the project only when they are asked for', async () => {
    await add();
    app.requests.length = 0;
    await send('GET', '');
    expect(app.requests).toEqual([]);
    expect(await send('GET', `/apps/${APP_ID}/permissions`)).toEqual({ status: 200, body: { permissions: ALL_PERMISSIONS } });
    app.github.installed = [];
    expect((await send('GET', `/apps/${APP_ID}/permissions`)).body.error).toMatch(/not installed on acme\/demo/);
  });
});

it.each([
  ['PUT', '', { appId: APP_ID, privateKey: KEY }],
  ['PUT', '', { setting: 'cockpit', loginId: LOGIN_ID, level: 'read' }],
  ['POST', `/apps/${APP_ID}/finish`, undefined],
  ['DELETE', `/apps/${APP_ID}`, undefined],
  ['GET', `/apps/${APP_ID}/permissions`, undefined],
] as const)('%s /github/login%s needs settingsAdmin, and does nothing in a dry run', async (method, path, body) => {
  await add();
  const before = readFileSync(f.home.githubLogins, 'utf8');
  app.requests.length = 0;
  expect((await send(method, path, body, false)).status).toBe(403);
  vi.stubEnv('HSQ_DRY_RUN', '1');
  expect((await send(method, path, body)).status).toBe(400);
  expect(app.requests).toEqual([]);
  expect(readFileSync(f.home.githubLogins, 'utf8')).toBe(before);
  expect(savedKey()).toBe(KEY);
});

it('gives a folder login with the name of an App ID another id', async () => {
  const account = { login: 'app-5', id: 3 };
  f.token('ghs_1_first', account.login);
  f.answers('proxied', account);
  expect((await send('PUT', '', { configDir: f.configDir })).body.logins).toMatchObject([{ id: 'app-5-2', account }]);
});
