import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RegistryEndpoints } from './discovery.ts';

/** The three hosts that discovery reads. */
export type FixtureHost = 'npm' | 'api' | 'raw';

export interface FixturePackage {
  name: string;
  version?: string;
  description?: unknown;
  keywords?: string[];
  /** Fields of the version manifest, over a compatible default. */
  manifest?: Record<string, unknown>;
}

export interface FixtureRepository {
  full_name: string;
  /** Text of the files on the default branch, by path. */
  files?: Record<string, string>;
  [field: string]: unknown;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>;

/** A loopback server that stands in for registry.npmjs.org, api.github.com and raw.githubusercontent.com. */
export class RegistryFixture {
  packages: FixturePackage[] = [];
  repositories: FixtureRepository[] = [];
  /** `<METHOD> <host><path>` of each request, decoded, in arrival order. */
  readonly requests: string[] = [];
  /** Request headers in the same order. */
  readonly headers: IncomingMessage['headers'][] = [];
  private readonly replaced = new Map<FixtureHost, Handler>();
  private readonly held = new Map<FixtureHost, Promise<void>>();
  private origin = '';
  private readonly server = createServer((request, response) => { void this.answer(request, response); });

  async start(): Promise<this> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    this.server.close();
    await once(this.server, 'close');
  }

  get endpoints(): RegistryEndpoints {
    return { npm: `${this.origin}/npm`, githubApi: `${this.origin}/api`, githubRaw: `${this.origin}/raw` };
  }

  /** Answer every request to `host` with `handler`, or as normal again without one. */
  replace(host: FixtureHost, handler?: Handler): void {
    if (handler) this.replaced.set(host, handler);
    else this.replaced.delete(host);
  }

  /** Keep every answer of `host` back until the returned function is called. */
  hold(host: FixtureHost): () => void {
    let release!: () => void;
    this.held.set(host, new Promise(resolve => { release = resolve; }));
    return release;
  }

  /** The requests since the last call. */
  take(): string[] {
    this.headers.length = 0;
    return this.requests.splice(0);
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url!, this.origin);
    const [, host, ...rest] = url.pathname.split('/');
    this.requests.push(`${request.method} ${decodeURIComponent(url.pathname.slice(1))}${decodeURIComponent(url.search.replaceAll('+', ' '))}`);
    this.headers.push(request.headers);
    await this.held.get(host as FixtureHost);
    const handler = this.replaced.get(host as FixtureHost);
    if (handler) return void await handler(request, response);
    const path = rest.map(decodeURIComponent).join('/');
    if (host === 'npm' && path === '-/v1/search') return json(response, this.npmSearch(url.searchParams.get('text')!));
    if (host === 'npm') return json(response, this.npmVersion(path));
    if (host === 'api') return json(response, this.githubSearch(url.searchParams.get('q')!));
    this.rawFile(path, request, response);
  }

  /** As on registry.npmjs.org, the words after a `keywords:` qualifier change the order only. */
  private npmSearch(text: string) {
    const ranked = [...this.packages].sort((one, other) => Number(matches(other.name, text)) - Number(matches(one.name, text)));
    return {
      objects: ranked.map(({ name, version = '1.0.0', description, keywords = ['squawk-plugin'] }) =>
        ({ package: { name, version, description, keywords } })),
    };
  }

  private npmVersion(path: string) {
    const found = this.packages.find(({ name, version = '1.0.0' }) => path === `${name}/${version}`);
    return found && { name: found.name, version: found.version ?? '1.0.0', engines: { squawk: '>=0.19.0' }, dist: { integrity: 'sha512-AAAA' }, ...found.manifest };
  }

  private githubSearch(text: string) {
    return {
      items: this.repositories.filter(repository => matches(repository.full_name, text)).map(({ files: _files, ...repository }) => ({
        fork: false, archived: false, topics: ['squawk-plugin'], default_branch: 'main',
        pushed_at: '2026-12-24T10:00:00Z', stargazers_count: 3, description: null, ...repository,
      })),
    };
  }

  private rawFile(path: string, request: IncomingMessage, response: ServerResponse): void {
    const repository = this.repositories.find(({ full_name }) => path.startsWith(`${full_name}/`));
    const branch = `${String(repository?.default_branch ?? 'main')}/`;
    const file = path.slice((repository?.full_name.length ?? 0) + 1);
    const text = file.startsWith(branch) ? repository?.files?.[file.slice(branch.length)] : undefined;
    if (text === undefined) return void response.writeHead(404).end();
    const etag = `"${createHash('sha256').update(text).digest('hex').slice(0, 16)}"`;
    if (request.headers['if-none-match'] === etag) return void response.writeHead(304, { etag }).end();
    response.writeHead(200, { etag }).end(request.method === 'HEAD' ? undefined : text);
  }
}

/** Whether `name` holds each word after the keyword or topic qualifier. */
function matches(name: string, text: string): boolean {
  return text.split(' ').slice(1).every(word => name.includes(word));
}

function json(response: ServerResponse, body: unknown): void {
  if (body === undefined) response.writeHead(404).end();
  else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/** A `package.json` with built files, compatible with Squawk 0.19 and later. */
export function pluginManifest(name: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({ name, version: '1.0.0', main: 'dist/index.js', engines: { squawk: '>=0.19.0' }, ...fields });
}
