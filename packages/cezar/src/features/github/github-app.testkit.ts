import { createSign, createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { ForgeLoginApp } from '@hearsay-tools/squawk/plugin';
import type { githubLoginFixture } from '../../core/github-login.testkit.ts';
import { forgesSealed, registerForge, sealForges } from '../../core/forge-registry.ts';
import { createGithubAppClient } from './github-app.ts';
import { createGithubForge } from './github-forge.ts';

const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
export const pem = (key: KeyObject): string => key.export({ type: 'pkcs1', format: 'pem' }).toString();

/** One DER value. */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const size = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const hex = (tag: number, value: string): Buffer => der(tag, Buffer.from(value, 'hex'));

/** What GitHub returns with for a new App, and the secrets of its answer that Squawk must not keep. */
export const APP_CODE = 'a180b1a3d263c81bc6441d7b990bae27d4c10679';
export const APP_SECRETS = { client_secret: 'made-up-client-secret-0001', webhook_secret: 'made-up-webhook-secret-0002' };

/** A certificate for 127.0.0.1, which the client under test gets as its `ca`. No program and no key in the repository is needed. */
function certificate({ publicKey, privateKey }: ReturnType<typeof rsa>): string {
  const algorithm = der(0x30, hex(0x06, '2a864886f70d01010b'), der(0x05));
  const name = der(0x30, der(0x31, der(0x30, hex(0x06, '550403'), der(0x0c, Buffer.from('squawk test')))));
  const validity = der(0x30, der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('490101000000Z')));
  const addresses = der(0x30, hex(0x06, '551d11'), der(0x04, der(0x30, hex(0x87, '7f000001'))));
  const body = der(0x30, der(0xa0, hex(0x02, '02')), hex(0x02, '01'), algorithm, name, validity, name,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, der(0x30, addresses)));
  const signature = createSign('RSA-SHA256').update(body).sign(privateKey);
  return `-----BEGIN CERTIFICATE-----\n${der(0x30, body, algorithm, der(0x03, Buffer.from([0]), signature)).toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
}

const serverKeys = rsa();
const cert = certificate(serverKeys);
/** What a server of this kit shows to its clients. */
export const TLS = { key: serverKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }), cert };
/** The App's own key, and the key of another App. */
export const APP_KEYS = rsa();
export const OTHER_KEYS = rsa();
export const APP_ID = 123456;
export const APP_BOT = { login: 'acme[bot]', id: 987 };

type Permissions = Record<string, 'read' | 'write' | 'admin'>;
export const ALL_PERMISSIONS: Permissions = { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', actions: 'read' };

export interface AppRequest { method: string; path: string; login: 'app' | 'none'; body?: { repositories?: string[]; permissions?: Permissions } }
interface FixedReply { status: number; body: unknown }

let current: ForgeLoginApp | undefined;
const server = (): ForgeLoginApp => {
  if (!current) throw new Error('This test has no GitHub App server');
  return current;
};
/** The shipped forge with the App server of the running test. Without one, a request fails and none reaches GitHub. */
if (!forgesSealed()) {
  registerForge(createGithubForge(undefined, {
    repository: (root, refresh) => createGithubAppClient().repository(root, refresh),
    identify: app => server().identify(app),
    installation: (app, repository) => server().installation(app, repository),
    token: (...args) => server().token(...args),
    registration: {
      form: input => server().registration!.form(input),
      exchange: code => server().registration!.exchange(code),
      accountType: name => server().registration!.accountType(name),
    },
  }));
  sealForges();
}

/** GitHub for one App: it checks each JWT, and the fake `gh` of the fixture knows the tokens that it gave. */
export async function githubAppServer(f: ReturnType<typeof githubLoginFixture>) {
  // The proxy of a developer's host must not get these requests.
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) vi.stubEnv(name, undefined);
  const requests: AppRequest[] = [];
  const fixed = new Map<string, FixedReply>();
  const github = {
    publicKey: APP_KEYS.publicKey,
    installed: ['acme/demo'],
    permissions: { ...ALL_PERMISSIONS } as Permissions,
    lifetimeMs: 60 * 60 * 1000,
    account: APP_BOT,
    owner: 'acme',
    /** The codes that still work. Each one works once. */
    codes: [APP_CODE],
    /** The last JWT claims that the server accepted. */
    claims: undefined as { iat: number; exp: number; iss: string } | undefined,
  };
  const tokens: string[] = [];

  /** Undefined when the JWT is good, else GitHub's reason. */
  function jwtRefusal(header: string | undefined): string | undefined {
    const [head = '', payload = '', signature = ''] = (/^Bearer (.+)$/.exec(header ?? '')?.[1] ?? '').split('.');
    if (!createVerify('RSA-SHA256').update(`${head}.${payload}`).verify(github.publicKey, signature, 'base64url')) return 'A JSON web token could not be decoded';
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iat: number; exp: number; iss: string };
    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== String(APP_ID)) return 'Integration not found';
    if (claims.iat > now || claims.exp <= now || claims.exp > now + 600) return "'Expiration time' claim ('exp') is too far in the future";
    github.claims = claims;
    return undefined;
  }

  function token(body: AppRequest['body']): FixedReply {
    const asked = body?.permissions ?? {};
    const rank = ['read', 'write', 'admin'];
    if (Object.entries(asked).some(([name, access]) => rank.indexOf(access) > rank.indexOf(github.permissions[name] ?? ''))) {
      return { status: 422, body: { message: 'The permissions requested are not granted to this installation.' } };
    }
    const value = `ghs_${APP_ID}_token${tokens.length + 1}`;
    tokens.push(value);
    writeFileSync(join(f.tokens, value), JSON.stringify({ data: { viewer: { login: github.account.login, databaseId: github.account.id } } }));
    return { status: 201, body: { token: value, expires_at: new Date(Date.now() + github.lifetimeMs).toISOString(), permissions: asked } };
  }

  function conversion(code: string): FixedReply {
    if (!github.codes.includes(code)) return { status: 404, body: { message: `No App for ${code}` } };
    github.codes = github.codes.filter(entry => entry !== code);
    return { status: 201, body: { id: APP_ID, slug: 'acme', client_id: 'Iv1.x', ...APP_SECRETS, owner: { login: github.owner }, pem: pem(APP_KEYS.privateKey) } };
  }

  function answer({ method, path, body }: AppRequest, authorization: string | undefined): FixedReply {
    const set = fixed.get(`${method} ${path}`);
    if (set) return set;
    if (path === `/users/${encodeURIComponent('acme[bot]')}`) return { status: 200, body: { ...github.account, type: 'Bot' } };
    if (path === '/users/acme') return { status: 200, body: { login: 'acme', id: 5, type: 'Organization' } };
    const code = /^\/app-manifests\/([^/]+)\/conversions$/.exec(path)?.[1];
    if (method === 'POST' && code !== undefined) return conversion(code);
    const refused = jwtRefusal(authorization);
    if (refused) return { status: refused === 'Integration not found' ? 404 : 401, body: { message: refused } };
    if (path === '/app') return { status: 200, body: { id: APP_ID, slug: 'acme', permissions: github.permissions } };
    const repository = /^\/repos\/(.+)\/installation$/.exec(path)?.[1];
    if (repository && github.installed.includes(repository)) return { status: 200, body: { id: 55, permissions: github.permissions, suspended_at: null } };
    if (method === 'POST' && path === '/app/installations/55/access_tokens') return token(body);
    return { status: 404, body: { message: 'Not Found' } };
  }

  const https = createServer(TLS, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const entry: AppRequest = { method: request.method!, path: request.url!, login: request.headers.authorization ? 'app' : 'none', ...(text ? { body: JSON.parse(text) as NonNullable<AppRequest['body']> } : {}) };
      requests.push(entry);
      const reply = answer(entry, request.headers.authorization);
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>(resolve => { https.listen(0, '127.0.0.1', resolve); });
  const origin = `https://127.0.0.1:${(https.address() as AddressInfo).port}`;
  const client = createGithubAppClient({ origin, ca: [cert] });
  current = client;
  return {
    github, requests, tokens, client, origin,
    /** The requests as `<method> <path>`. */
    sent: (): string[] => requests.map(({ method, path }) => `${method} ${path}`),
    /** GitHub gives this answer from now on; undefined ends it. */
    reply(request: string, status?: number, body: unknown = { message: 'Service unavailable' }): void {
      if (status === undefined) fixed.delete(request);
      else fixed.set(request, { status, body });
    },
    /** GitHub refuses the token from now on. */
    revoke(value: string): void { rmSync(join(f.tokens, value)); },
    async close(): Promise<void> {
      current = undefined;
      https.closeAllConnections();
      await new Promise(resolve => { https.close(resolve); });
    },
  };
}
export type GithubAppServer = Awaited<ReturnType<typeof githubAppServer>>;

export const INSTALLATION = 'GET /repos/acme/demo/installation';
export const TOKEN = 'POST /app/installations/55/access_tokens';
export const APP = 'GET /app';
export const CONVERSION = `POST /app-manifests/${APP_CODE}/conversions`;
