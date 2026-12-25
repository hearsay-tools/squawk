/**
 * The requests that a GitHub App makes with its own key (spec 2026-12-23-github-logins). GitHub takes
 * a signed JWT only as `Authorization: Bearer`. `gh` cannot send it without showing it in the list of
 * processes, so these requests use `node:https`. The key and the JWT are in no error and no log.
 */
import { createSign } from 'node:crypto';
import { Agent, request } from 'node:https';
import { getCACertificates } from 'node:tls';
import { z, type ForgeAppCredentials, type ForgeAppPermissions, type ForgeLoginApp, type ForgeRemote } from '@hearsay-tools/squawk/plugin';
import { readProjectOrigin } from './github-cli.ts';
import { readGitRemote } from './github-create-pr.ts';

const GITHUB_HOST = 'github.com';
const TIMEOUT_MS = 15_000;
const MAX_REPLY_BYTES = 1024 * 1024;
/** GitHub refuses a JWT from the future and one that is valid for more than ten minutes. */
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 9 * 60;

export interface GithubAppClientOptions {
  /** A test gives its own server. No environment variable sets it: it receives signed JWTs. */
  origin?: string;
  /** Certificates to trust in addition to those of Node and of the system. */
  ca?: readonly string[];
}

interface Reply { status: number; body: unknown }

/** A reply that is no success. `stderr` is what the request gate reads to find a rate limit. */
class GithubAppRequestError extends Error {
  readonly stderr: string;
  constructor(message: string, readonly status?: number) { super(message); this.name = 'GithubAppRequestError'; this.stderr = message; }
}

const appSchema = z.object({ id: z.number().int().positive(), slug: z.string().min(1).max(200) });
const botSchema = z.object({ id: z.number().int().positive(), login: z.string().min(1).max(200) });
const permissionsSchema = z.record(z.string(), z.string());
const installationSchema = z.object({ id: z.number().int().positive(), permissions: permissionsSchema, suspended_at: z.string().nullish() });
const tokenSchema = z.object({ token: z.string().min(1).max(4096), expires_at: z.iso.datetime({ offset: true }), permissions: permissionsSchema.default({}) });

const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function signedJwt({ appId, privateKey }: ForgeAppCredentials): string {
  const now = Math.floor(Date.now() / 1000);
  const content = `${base64url({ alg: 'RS256', typ: 'JWT' })}.${base64url({ iat: now - JWT_BACKDATE_S, exp: now + JWT_LIFETIME_S, iss: String(appId) })}`;
  return `${content}.${createSign('RSA-SHA256').update(content).sign(privateKey, 'base64url')}`;
}

/** What GitHub says in a reply, short and on one line. */
function messageOf(body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim() ? `: ${message.replace(/\s+/g, ' ').trim().slice(0, 200)}` : '';
}

function parsed<S extends z.ZodType>(schema: S, { body }: Reply): z.output<S> {
  const result = schema.safeParse(body);
  // The reply can hold a token, so the error has no part of it.
  if (!result.success) throw new GithubAppRequestError('GitHub sent a reply for the App that Squawk cannot read');
  return result.data;
}

function knownPermissions(permissions: Record<string, string>): ForgeAppPermissions {
  return Object.fromEntries(Object.entries(permissions).filter((entry): entry is [string, 'read' | 'write' | 'admin'] => ['read', 'write', 'admin'].includes(entry[1])));
}

const proxied = (env: NodeJS.ProcessEnv): boolean => Boolean(env.HTTPS_PROXY || env.https_proxy);

/** Certificates of the system too, as `gh` uses them: a proxy of the host can have its own. */
function certificates(extra: readonly string[] = []): string[] {
  return [...new Set([...getCACertificates('default'), ...getCACertificates('system'), ...extra])];
}

export function createGithubAppClient({ origin = 'https://api.github.com', ca }: GithubAppClientOptions = {}): ForgeLoginApp {
  async function send(route: 'host' | 'direct', method: 'GET' | 'POST', path: string, credentials: ForgeAppCredentials | undefined, body?: unknown): Promise<Reply> {
    const agent = new Agent({ ca: certificates(ca), ...(route === 'host' ? { proxyEnv: process.env } : {}) });
    const payload = body === undefined ? undefined : JSON.stringify(body);
    try {
      return await new Promise<Reply>((resolve, reject) => {
        const call = request(new URL(path, origin), {
          method, agent, signal: AbortSignal.timeout(TIMEOUT_MS),
          headers: {
            accept: 'application/vnd.github+json', 'user-agent': 'squawk', 'x-github-api-version': '2022-11-28',
            ...(credentials ? { authorization: `Bearer ${signedJwt(credentials)}` } : {}),
            ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
          },
        }, response => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_REPLY_BYTES) response.destroy(new Error('the reply is too long'));
            else chunks.push(chunk);
          });
          response.on('error', reject);
          response.on('end', () => {
            let value: unknown;
            try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { value = undefined; }
            resolve({ status: response.statusCode ?? 0, body: value });
          });
        });
        call.on('error', reject);
        call.end(payload);
      });
    } catch (error) {
      // The cause of a failed connection names a host and a port, and never a header.
      throw new GithubAppRequestError(`Squawk cannot reach GitHub: ${error instanceof Error ? error.message : String(error)}`);
    } finally { agent.destroy(); }
  }

  /** A proxy that puts its own token in place of the JWT gets HTTP 401. The text of that reply is not GitHub's, so only the status counts. */
  async function ask(method: 'GET' | 'POST', path: string, credentials: ForgeAppCredentials | undefined, body?: unknown): Promise<Reply> {
    const reply = await send('host', method, path, credentials, body);
    if (reply.status !== 401 || !proxied(process.env)) return reply;
    return send('direct', method, path, credentials, body).catch(() => reply);
  }

  function refuse(reply: Reply, what: string): never {
    if (reply.status === 401) throw new GithubAppRequestError(`GitHub did not accept the App ID with this private key (HTTP 401)${messageOf(reply.body)}`, 401);
    throw new GithubAppRequestError(`GitHub refused ${what} (HTTP ${reply.status})${messageOf(reply.body)}`, reply.status);
  }

  const repositoryPath = ({ owner, repo }: ForgeRemote): string => `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  return {
    repository(repoRoot, refresh) {
      const remote = readProjectOrigin(repoRoot, readGitRemote, refresh);
      return remote?.host.toLowerCase() === GITHUB_HOST ? remote : null;
    },
    async identify(credentials) {
      const appReply = await ask('GET', '/app', credentials);
      if (appReply.status === 404) throw new GithubAppRequestError(`GitHub has no App with the ID ${credentials.appId} (HTTP 404)`, 404);
      if (appReply.status !== 200) refuse(appReply, 'to name the App');
      const app = parsed(appSchema, appReply);
      if (app.id !== credentials.appId) throw new GithubAppRequestError(`The private key belongs to the GitHub App ${app.id}, not to ${credentials.appId}`);
      const botReply = await ask('GET', `/users/${encodeURIComponent(`${app.slug}[bot]`)}`, undefined);
      if (botReply.status !== 200) refuse(botReply, `to name the user of the App ${app.slug}`);
      const { login, id } = parsed(botSchema, botReply);
      return { login, id };
    },
    async installation(credentials, repository) {
      const name = `${repository.owner}/${repository.repo}`;
      const reply = await ask('GET', `${repositoryPath(repository)}/installation`, credentials);
      if (reply.status === 404) throw new GithubAppRequestError(`The GitHub App is not installed on ${name} (HTTP 404). Install it for this repository on GitHub`, 404);
      if (reply.status >= 300 && reply.status < 400) throw new GithubAppRequestError(`The repository ${name} has another name on GitHub now (HTTP ${reply.status}). Set the new address on the remote origin`, reply.status);
      if (reply.status !== 200) refuse(reply, `to name the installation on ${name}`);
      const installation = parsed(installationSchema, reply);
      if (installation.suspended_at) throw new GithubAppRequestError(`The installation of the GitHub App on ${name} is suspended on GitHub`);
      return { id: installation.id, permissions: knownPermissions(installation.permissions) };
    },
    async token(credentials, installationId, repository, permissions) {
      const reply = await ask('POST', `/app/installations/${installationId}/access_tokens`, credentials, { repositories: [repository.repo], permissions });
      if (reply.status !== 201) refuse(reply, 'a token for the App');
      const { token, expires_at: expiresAt, permissions: granted } = parsed(tokenSchema, reply);
      return { token, expiresAt, permissions: knownPermissions(granted) };
    },
  };
}
