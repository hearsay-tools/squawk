import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubLoginFixture } from '../../core/github-login.testkit.ts';
import { ForgeRateLimitedError } from '../../core/forge-registry.ts';
import { GithubRequestGate } from '../../core/github-request-gate.ts';
import { APP, APP_BOT, APP_CODE, APP_ID, APP_KEYS, APP_SECRETS, CONVERSION, githubAppServer, INSTALLATION, OTHER_KEYS, pem, TLS, TOKEN, type GithubAppServer } from './github-app.testkit.ts';

const KEY = pem(APP_KEYS.privateKey);
const CREDENTIALS = { appId: APP_ID, privateKey: KEY };
const REPOSITORY = { host: 'github.com', owner: 'acme', repo: 'demo' };
const BOT_USER = 'GET /users/acme%5Bbot%5D';

// real-clock: the claims of a JWT are compared with the time now, by the server and by the test.
let f: ReturnType<typeof githubLoginFixture>;
let app: GithubAppServer;
const closing: Array<{ close(): unknown }> = [];
beforeEach(async () => {
  f = githubLoginFixture();
  app = await githubAppServer(f);
});
afterEach(async () => { for (const server of closing.splice(0)) server.close(); await app.close(); f.dispose(); });

const failure = async (call: Promise<unknown>): Promise<Error & { stderr: string }> => call.then(() => { throw new Error('the call passed'); }, (error: Error & { stderr: string }) => error);

describe('the requests of a GitHub App', () => {
  it('signs a short JWT for the App ID, and reads the bot user without a login', async () => {
    await expect(app.client.identify(CREDENTIALS)).resolves.toEqual(APP_BOT);
    expect(app.requests).toMatchObject([{ path: '/app', login: 'app' }, { path: '/users/acme%5Bbot%5D', login: 'none' }]);
    const { iat, exp, iss } = app.github.claims!;
    expect(iss).toBe(String(APP_ID));
    expect(exp - iat).toBe(600);
    expect(iat).toBeLessThan(Date.now() / 1000 - 50);
  });

  it('refuses the key of another App and a key that GitHub says is for another App ID', async () => {
    expect((await failure(app.client.identify({ appId: APP_ID, privateKey: pem(OTHER_KEYS.privateKey) }))).message).toMatch(/did not accept the App ID with this private key \(HTTP 401\)/);
    expect((await failure(app.client.identify({ appId: 5, privateKey: KEY }))).message).toBe('GitHub has no App with the ID 5 (HTTP 404)');
    app.reply(APP, 200, { id: 999, slug: 'other' });
    expect((await failure(app.client.identify(CREDENTIALS))).message).toBe('The private key belongs to the GitHub App 999, not to 123456');
    expect(app.sent()).not.toContain(BOT_USER);
  });

  it.each([
    [404, { message: 'Not Found' }, /not installed on acme\/demo \(HTTP 404\)/],
    [301, { message: 'Moved Permanently' }, /has another name on GitHub now \(HTTP 301\)/],
    [403, { message: 'This installation has been suspended' }, /HTTP 403\): This installation has been suspended/],
    [200, { id: 55, permissions: {}, suspended_at: '2026-01-01T00:00:00Z' }, /is suspended on GitHub/],
    [200, { id: 'secret-value' }, /^GitHub sent a reply for the App that Squawk cannot read$/],
  ])('names the reason when the installation answers %i %j', async (status, body, text) => {
    app.reply(INSTALLATION, status, body);
    expect((await failure(app.client.installation(CREDENTIALS, REPOSITORY))).message).toMatch(text);
    expect(app.requests).toHaveLength(1);
  });

  it('puts neither the key, nor the JWT, nor a token in an error', async () => {
    app.reply(TOKEN, 201, { token: 'ghs_secret_in_a_bad_reply', expires_at: 'never' });
    const errors = [
      await failure(app.client.token(CREDENTIALS, 55, REPOSITORY, { contents: 'read' })),
      await failure(app.client.identify({ appId: APP_ID, privateKey: pem(OTHER_KEYS.privateKey) })),
    ];
    await app.close();
    errors.push(await failure(app.client.identify(CREDENTIALS)));
    const text = errors.map(error => JSON.stringify([error.message, error.stderr, error.stack, String(error.cause), Object.values(error)])).join('\n');
    expect(text).toContain('cannot reach GitHub');
    expect(text).not.toMatch(/PRIVATE KEY|eyJ|Bearer|ghs_/);
    expect(text).not.toContain(KEY.split('\n')[1]);
  });

  it('shows a rate limit to the gate of the login', async () => {
    app.reply(INSTALLATION, 403, { message: 'API rate limit exceeded for installation' });
    const gate = new GithubRequestGate();
    await expect(gate.run(() => app.client.installation(CREDENTIALS, REPOSITORY))).rejects.toBeInstanceOf(ForgeRateLimitedError);
  });

  it('asks once more without the proxy when a proxy puts its own login in place of the JWT', async () => {
    const seen: string[] = [];
    // The proxy of the host opens the connection itself and answers for a token that is no JWT.
    const replacing = createServer(TLS, (request, response) => {
      seen.push(request.url!);
      response.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'Bad credentials' }));
    });
    const port = await listen(replacing);
    const proxy = createHttpServer();
    proxy.on('connect', (_request, client, head) => {
      const target = connect(port, '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); target.write(head); target.pipe(client); client.pipe(target); });
      for (const socket of [target, client]) socket.on('error', () => { target.destroy(); client.destroy(); });
    });
    vi.stubEnv('HTTPS_PROXY', `http://127.0.0.1:${await listen(proxy as unknown as Server)}`);
    await expect(app.client.installation(CREDENTIALS, REPOSITORY)).resolves.toMatchObject({ id: 55 });
    expect(seen).toEqual(['/repos/acme/demo/installation']);
    expect(app.sent()).toEqual([INSTALLATION]);
  });
});

async function listen(server: Server): Promise<number> {
  closing.push(server);
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  return (server.address() as AddressInfo).port;
}

describe('the repository of a GitHub App token', () => {
  it('is the one of origin on github.com, and no other remote', () => {
    expect(app.client.repository(f.repo)).toEqual(REPOSITORY);
    f.git(['remote', 'add', 'aaa', 'https://github.com/other/first.git']);
    f.git(['remote', 'set-url', 'origin', 'git@github.com:acme/second.git']);
    expect(app.client.repository(f.repo)).toMatchObject({ repo: 'second' });
    f.git(['remote', 'set-url', 'origin', 'https://example.com/acme/demo.git']);
    expect(app.client.repository(f.repo)).toBeNull();
    f.git(['remote', 'remove', 'origin']);
    expect(app.client.repository(f.repo)).toBeNull();
  });
});

describe('a new GitHub App', () => {
  const registration = () => app.client.registration!;

  it('is prepared as a private App without a webhook, for the user or an organization', () => {
    const permissions = { contents: 'write' } as const;
    expect(registration().form({ name: 'demo', permissions, state: 'st-1' })).toEqual({
      action: 'https://github.com/settings/apps/new?state=st-1',
      manifest: { name: 'demo', url: 'https://github.com/hearsay-tools/squawk', public: false, default_permissions: permissions },
    });
    expect(registration().form({ name: 'demo', organization: 'a/../b?c', permissions, state: 'a&b' }).action).toBe('https://github.com/organizations/a%2F..%2Fb%3Fc/settings/apps/new?state=a%26b');
    expect(app.requests).toEqual([]);
  });

  it('gives its ID, its key and its owner for the code, without a login, once', async () => {
    await expect(registration().exchange(APP_CODE)).resolves.toEqual({ appId: APP_ID, privateKey: KEY, owner: 'acme' });
    expect(app.requests).toEqual([{ method: 'POST', path: `/app-manifests/${APP_CODE}/conversions`, login: 'none' }]);
    await expect(registration().exchange(APP_CODE)).resolves.toBeNull();
  });

  it.each(['', '../app', 'a/b', '..', 'a?b', 'a%2Fb', 'a#b', 'a b', 'a'.repeat(129)])('sends no request for the code %j', async code => {
    await expect(registration().exchange(code)).resolves.toBeNull();
    expect(app.requests).toEqual([]);
  });

  it.each([
    [404, { message: 'Not Found' }, null],
    [422, { message: 'Validation failed' }, null],
    [201, { id: 'x', ...APP_SECRETS }, null],
    [201, { id: APP_ID, pem: KEY, owner: { enterprise: 1 } }, { appId: APP_ID, privateKey: KEY, owner: undefined }],
  ])('has a final answer for HTTP %i %#', async (status, body, result) => {
    app.reply(CONVERSION, status, body);
    await expect(registration().exchange(APP_CODE)).resolves.toEqual(result);
  });

  it('can get its key later when GitHub gave no usable answer, and the error repeats no part of it', async () => {
    const errors: Error[] = [];
    for (const status of [302, 401, 403, 429, 500, 502]) {
      app.reply(CONVERSION, status, { message: `${APP_CODE} ${APP_SECRETS.client_secret}` });
      errors.push(await failure(registration().exchange(APP_CODE)));
    }
    app.reply(CONVERSION);
    await expect(registration().exchange(APP_CODE)).resolves.toMatchObject({ appId: APP_ID });
    await app.close();
    errors.push(await failure(registration().exchange(APP_CODE)));
    const text = errors.map(error => JSON.stringify([error.message, error.stack, Object.values(error)])).join();
    expect(text).toContain('HTTP 502');
    expect(text).not.toContain(APP_CODE);
    expect(text).not.toContain('made-up');
  });

  it('knows whether an account is a user or an organization, when GitHub says so', async () => {
    await expect(registration().accountType('acme')).resolves.toBe('organization');
    app.reply('GET /users/a%2Fb', 200, { type: 'User' });
    await expect(registration().accountType('a/b')).resolves.toBe('user');
    for (const [status, body] of [[404, {}], [200, { type: 'Bot' }]] as const) {
      app.reply('GET /users/acme', status, body);
      await expect(registration().accountType('acme')).resolves.toBeUndefined();
    }
  });
});
