import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubLoginResponse } from '@open-mercato/cezar-contract/github-login-requests';
import { APP, APP_BOT, APP_CODE, APP_ID, APP_KEYS, APP_SECRETS, CONVERSION, githubAppServer, pem, type GithubAppServer } from '../features/github/github-app.testkit.ts';
import { githubLoginFixture } from '../core/github-login.testkit.ts';
import { resolveCapabilities } from './capabilities.ts';
import { createGithubLoginRoutes } from './github-login-routes.ts';
import type { ProjectApiEnv } from './server-types.ts';

const KEY = pem(APP_KEYS.privateKey);
const BOT_USER = 'GET /users/acme%5Bbot%5D';
const ENTRY = { id: `app-${APP_ID}`, account: APP_BOT, appId: APP_ID };
const FORM = { name: 'squawk-acme-demo', organization: 'acme', level: 'contribute' };

let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
let routes: ReturnType<typeof createGithubLoginRoutes>;
let settingsAdmin: boolean;
let root: string;
const seen: string[] = [];
/** Another start of Squawk has nothing of the memory of the earlier one. */
const restart = () => { routes = createGithubLoginRoutes(f.home, () => ({ ...resolveCapabilities({}, '0.0.0-test'), settingsAdmin })); };
beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
  settingsAdmin = true;
  root = f.repo;
  seen.length = 0;
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...args) => { seen.push(args.map(String).join(' ')); });
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation(chunk => { seen.push(String(chunk)); return true; });
  restart();
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await app.close(); f.dispose(); });

async function send(method: string, path: string, body?: unknown) {
  const hono = new Hono<ProjectApiEnv>();
  const project = root;
  hono.use('*', async (c, next) => { c.set('project', { root: project } as never); await next(); });
  hono.route('/', routes);
  const response = await hono.request(`/github/login${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  seen.push(text);
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> & { error?: string } };
}
async function begin(form: unknown = FORM): Promise<string> {
  const { status, body } = await send('POST', '/app-registrations', form);
  expect(status).toBe(200);
  return new URL(String(body.action)).searchParams.get('state')!;
}
const finish = (state: string, code = APP_CODE) => send('POST', '/app-registrations/finish', { code, state });
const logins = async () => (await send('GET', '')).body as unknown as GithubLoginResponse;
const files = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true, encoding: 'utf8' }).map(name => join(dir, name)).filter(path => statSync(path).isFile()) : [];
const exchanges = () => app.sent().filter(request => request === CONVERSION).length;

describe('the form for a new App', () => {
  it('has the prepared App for GitHub and a new state each time, and sends no request', async () => {
    const { body } = await send('POST', '/app-registrations', FORM);
    expect(body).toEqual({
      action: expect.stringMatching(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[\w-]{43}$/),
      manifest: {
        name: FORM.name, url: 'https://github.com/hearsay-tools/squawk', public: false,
        default_permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', actions: 'read' },
      },
    });
    const own = await send('POST', '/app-registrations', { name: 'x', level: 'contribute-workflows' });
    expect(own.body.action).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=/);
    expect(own.body.manifest).toMatchObject({ default_permissions: { workflows: 'write' } });
    expect(new Set([await begin(), await begin(), await begin()]).size).toBe(3);
    expect(app.requests).toEqual([]);
  });

  it.each([
    { ...FORM, name: '' }, { ...FORM, name: 'x'.repeat(35) }, { ...FORM, level: 'custom' }, { ...FORM, redirect_url: 'https://example.com' },
    ...['a/b', '..', 'a?b', 'a%2f', 'a#b', '', 'x'.repeat(40)].map(organization => ({ ...FORM, organization })),
  ])('refuses %j', async form => {
    expect((await send('POST', '/app-registrations', form)).status).toBe(400);
  });

  it('names the owner of the repository, and what it is when GitHub says so', async () => {
    expect((await send('GET', '/app-registrations')).body).toEqual({ owner: 'acme', repository: 'acme/demo', ownerType: 'organization' });
    expect(app.requests).toEqual([{ method: 'GET', path: '/users/acme', login: 'none' }]);
    app.reply('GET /users/acme', 500);
    expect((await send('GET', '/app-registrations')).body).toEqual({ owner: 'acme', repository: 'acme/demo' });
    f.git(['remote', 'set-url', 'origin', 'https://example.com/acme/demo.git']);
    const { status, body } = await send('GET', '/app-registrations');
    expect([status, body.error]).toEqual([400, expect.stringContaining('needs a remote named origin')]);
  });
});

describe('the return from GitHub', () => {
  it('saves the key and the login, answers only what the page shows, and keeps each secret out of answers, logs and other files', async () => {
    const state = await begin();
    const { status, body } = await finish(state);
    expect([status, body]).toEqual([200, { appId: APP_ID, login: 'acme[bot]', owner: 'acme', repository: 'acme/demo' }]);
    expect(app.sent()).toEqual([CONVERSION, APP, BOT_USER]);
    expect((await logins()).logins).toEqual([ENTRY]);

    const keyFile = join(f.home.githubAppKeys, `app-${APP_ID}.pem`);
    expect([readFileSync(keyFile, 'utf8'), statSync(keyFile).mode & 0o777]).toEqual([KEY, 0o600]);
    const secrets = [APP_CODE, ...Object.values(APP_SECRETS), KEY.split('\n')[1]!];
    const text = seen.join('\n');
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
      expect(files(f.root).filter(path => readFileSync(path, 'latin1').includes(secret))).toEqual(secret === secrets.at(-1) ? [keyFile] : []);
    }
    expect(files(f.root).filter(path => readFileSync(path, 'latin1').includes(state))).toEqual([]);
  });

  it('says which account owns the App, also when it is not the owner of the repository', async () => {
    app.github.owner = 'someone';
    expect((await finish(await begin())).body).toEqual({ appId: APP_ID, login: 'acme[bot]', owner: 'someone', repository: 'acme/demo' });
  });

  it('is finished once when it comes twice, at the same time or later', async () => {
    const state = await begin();
    const [first, second] = await Promise.all([finish(state), finish(state)]);
    expect(first).toEqual(second);
    expect(await finish(state)).toEqual(first);
    expect([first.status, exchanges()]).toEqual([200, 1]);
    expect((await logins()).logins).toEqual([ENTRY]);
  });

  it('asks GitHub nothing for a state that Squawk did not make here, or that is too old', async () => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const other = await begin();
    const old = await begin();
    root = f.root;
    const elsewhere = await finish(other);
    root = f.repo;
    vi.setSystemTime(start + 60 * 60 * 1000);
    const results = [elsewhere, await finish(old), await finish('A'.repeat(43))];
    vi.setSystemTime(start + 1);
    const lost = await begin();
    restart();
    results.push(await finish(lost));
    for (const { status, body } of results) expect([status, body.error]).toEqual([400, expect.stringMatching(/no open request for this App.*delete it there.*add it as an existing App below$/)]);
    expect(app.requests).toEqual([]);
    expect(existsSync(f.home.githubAppKeys)).toBe(false);
  });

  it.each([['../../app', 'A'], ['a?b', 'A'], ['a%2Fb', 'A'], ['..', 'A'], ['', 'A'], ['a'.repeat(129), 'A'], ['abc', 'a/b'], ['abc', '']])('refuses the code %j with the state %j before a request, and repeats neither', async (code, state) => {
    expect(await finish(state, code)).toEqual({ status: 400, body: { error: 'This is no return from GitHub that Squawk can use' } });
    expect(app.requests).toEqual([]);
  });

  it('keeps the newest eight open requests of a project', async () => {
    const states: string[] = [];
    for (let n = 0; n < 9; n += 1) states.push(await begin());
    expect((await finish(states[0]!)).body.error).toContain('no open request');
    expect((await finish(states[1]!)).status).toBe(200);
  });

  it('can be tried again when GitHub gave no answer, and not after a refusal', async () => {
    const state = await begin();
    app.reply(CONVERSION, 502);
    expect(await finish(state)).toEqual({ status: 503, body: { error: 'Squawk did not get the key of the new App: GitHub did not give the key of the new App (HTTP 502)' } });
    app.reply(CONVERSION);
    const sent = exchanges();
    expect(await finish(state)).toMatchObject({ status: 200, body: { login: 'acme[bot]' } });

    const refused = await begin();
    for (let n = 0; n < 2; n += 1) {
      const { status, body } = await finish(refused);
      expect([status, body.error]).toEqual([400, expect.stringMatching(/^GitHub did not give the key of the new App: .*delete it there/)]);
    }
    expect(exchanges()).toBe(sent + 2);
  });

  it('keeps the code for later when the store of the logins cannot be read', async () => {
    const state = await begin();
    mkdirSync(f.home.config, { recursive: true });
    writeFileSync(f.home.githubLogins, '{');
    const { status, body } = await finish(state);
    expect([status, body.error, app.requests]).toEqual([503, expect.stringContaining('store is corrupt'), []]);
  });

  it('leaves an unfinished App when GitHub does not name its account, and Finish ends it', async () => {
    app.reply(BOT_USER, 404, { message: 'Not Found' });
    const { status, body } = await finish(await begin());
    expect([status, body.error]).toEqual([400, expect.stringMatching(/^The key of the new App 123456 is saved, but its login is not: .*HTTP 404.*Use Finish in the list of GitHub Apps$/)]);
    expect(await logins()).toMatchObject({ logins: [], unfinishedApps: [{ appId: APP_ID }] });
    app.reply(BOT_USER);
    expect((await send('POST', `/apps/${APP_ID}/finish`)).body.logins).toEqual([ENTRY]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')('names the App and the way out when the key cannot be saved', async () => {
    const state = await begin();
    mkdirSync(f.home.githubAppKeys, { recursive: true });
    chmodSync(f.home.githubAppKeys, 0o500);
    try {
      const { status, body } = await finish(state);
      expect([status, body.error]).toEqual([400, expect.stringMatching(/^GitHub made the App 123456, but Squawk could not save its key: .*Make a new private key for the App on GitHub/)]);
      expect(body.error).not.toContain('PRIVATE KEY');
    } finally { chmodSync(f.home.githubAppKeys, 0o700); }
    expect((await logins()).logins).toEqual([]);
  });
});

it.each([
  ['GET', '/app-registrations', undefined],
  ['POST', '/app-registrations', FORM],
  ['POST', '/app-registrations/finish', undefined],
] as const)('%s /github/login%s needs settingsAdmin, and sends nothing in a dry run', async (method, path, form) => {
  const body = form ?? (method === 'POST' ? { code: APP_CODE, state: await begin() } : undefined);
  settingsAdmin = false;
  expect((await send(method, path, body)).status).toBe(403);
  settingsAdmin = true;
  vi.stubEnv('HSQ_DRY_RUN', '1');
  expect((await send(method, path, body)).status).toBe(400);
  expect(app.requests).toEqual([]);
  expect(existsSync(f.home.githubAppKeys)).toBe(false);
});
