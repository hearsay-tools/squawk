import type { PluginMarketplaceResponse } from '@open-mercato/cezar-contract/plugin-marketplace';
import type { Home } from '../../home/home.ts';
import { cleanQuery } from './author-text.ts';
import { MarketplaceCache } from './cache.ts';
import { githubSource, type GithubDetail, type GithubItem } from './github-source.ts';
import { mergeListings } from './merge.ts';
import { npmSource, type NpmDetail, type NpmItem } from './npm-source.ts';
import { SourceClient } from './source-client.ts';
import { SourceReader } from './source-reader.ts';

/** The longest a request waits for its first answer. */
const FIRST_ANSWER_WAIT_MS = 10_000;

export interface RegistryEndpoints {
  readonly npm: string;
  readonly githubApi: string;
  readonly githubRaw: string;
}

export const PUBLIC_REGISTRIES: RegistryEndpoints = {
  npm: 'https://registry.npmjs.org',
  githubApi: 'https://api.github.com',
  githubRaw: 'https://raw.githubusercontent.com',
};

export interface PluginDiscoveryOptions {
  readonly home: Pick<Home, 'cache'>;
  /** The running Squawk version, which a plugin's `engines.squawk` must accept. */
  readonly version: string;
  readonly endpoints?: RegistryEndpoints | undefined;
  readonly now?: (() => number) | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly firstAnswerWaitMs?: number | undefined;
}

/**
 * The plugins that npm and GitHub list (spec 2026-12-25-plugin-marketplace, ADR 0092 § 4). A new
 * object does nothing: the first `browse` opens the cache and starts the readers.
 */
export class PluginDiscovery {
  private readonly cache: MarketplaceCache;
  private readonly clients: { readonly npm: SourceClient; readonly github: SourceClient };
  private readonly npm: SourceReader<NpmItem, NpmDetail>;
  private readonly github: SourceReader<GithubItem, GithubDetail>;
  private readonly version: string;
  private readonly firstAnswerWaitMs: number;

  constructor({ home, version, endpoints = PUBLIC_REGISTRIES, now = Date.now, requestTimeoutMs, firstAnswerWaitMs }: PluginDiscoveryOptions) {
    const client = () => new SourceClient({ now, timeoutMs: requestTimeoutMs });
    this.cache = new MarketplaceCache(home, { now });
    this.clients = { npm: client(), github: client() };
    this.npm = new SourceReader(npmSource(endpoints.npm), this.clients.npm, this.cache, now);
    this.github = new SourceReader(githubSource(endpoints.githubApi, endpoints.githubRaw), this.clients.github, this.cache, now);
    this.version = version;
    this.firstAnswerWaitMs = firstAnswerWaitMs ?? FIRST_ANSWER_WAIT_MS;
  }

  /**
   * The list for a query a person typed. A saved answer is sent at once while the reads that are
   * due run on. Without one, and with `refresh`, the call waits for them, but not past the limit.
   */
  async browse(typed: string, refresh: boolean): Promise<PluginMarketplaceResponse> {
    const query = cleanQuery(typed);
    const awaited = [this.npm, this.github].flatMap(reader => {
      const answered = reader.snapshot(query).status.syncedAt !== null;
      const reads = reader.sync(query, refresh);
      return reads && (refresh || !answered) ? [reads] : [];
    });
    if (awaited.length > 0) await withinLimit(Promise.all(awaited), this.firstAnswerWaitMs);
    const npm = this.npm.snapshot(query);
    const github = this.github.snapshot(query);
    return {
      entries: mergeListings(
        { packages: npm.listed, repositories: github.listed },
        { packages: this.npm.snapshot('').listed, repositories: this.github.snapshot('').listed },
        this.version,
      ),
      sources: { npm: npm.status, github: github.status },
    };
  }

  /** Stop the running reads and close the cache. */
  close(): void {
    this.clients.npm.close();
    this.clients.github.close();
    this.cache.close();
  }
}

async function withinLimit(work: Promise<unknown>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, limitMs); })]);
  clearTimeout(timer);
}
