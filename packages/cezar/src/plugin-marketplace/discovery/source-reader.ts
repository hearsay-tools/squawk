import type { PluginMarketplaceSource } from '@open-mercato/cezar-contract/plugin-marketplace';
import type { z } from 'zod';
import type { CachedAnswer, MarketplaceCache } from './cache.ts';
import type { SourceClient } from './source-client.ts';

const MINUTE = 60_000;
const DETAIL_FRESH_MS = 24 * 60 * MINUTE;
/** How long a failed read rests before a request tries it again without `refresh`. */
const RETRY_AFTER_FAILURE_MS = MINUTE;

/** A detail as its registry gave it, or `unchanged` when the saved one is still current. */
export type DetailRead<Detail> = { readonly detail: Detail; readonly etag: string | null } | 'unchanged';

/** One public registry: how to search it and how to read the detail of one result. */
export interface MarketplaceSource<Item, Detail> {
  readonly id: 'npm' | 'github';
  readonly items: z.ZodType<Item[]>;
  readonly detail: z.ZodType<Detail>;
  /** The identity of one published state of the plugin. */
  detailKey(item: Item): string;
  /** Throws `SourceError` when the registry gives no usable answer. */
  search(client: SourceClient, query: string): Promise<Item[]>;
  readDetail(client: SourceClient, item: Item, savedEtag: string | null): Promise<DetailRead<Detail>>;
}

/** One search result. `detail` is null until its read succeeds. */
export interface Listed<Item, Detail> {
  readonly item: Item;
  readonly detail: Detail | null;
}

export interface SourceSnapshot<Item, Detail> {
  readonly listed: ReadonlyArray<Listed<Item, Detail>>;
  readonly status: PluginMarketplaceSource;
}

type Saved<T> = { readonly value: T; readonly etag: string | null; readonly syncedAt: number };

/**
 * The saved answers of one source and the reads that renew them (spec
 * 2026-12-25-plugin-marketplace § Cache). `snapshot` never waits; `sync` starts the reads that are
 * due. Two callers that need the same answer share one read.
 */
export class SourceReader<Item, Detail> {
  private readonly reads = new Map<string, Promise<void>>();
  /** Syncs that run now, by query. */
  private readonly syncing = new Map<string, number>();
  /** When a failed read may run again, by cache key. */
  private readonly retryAt = new Map<string, number>();

  constructor(
    private readonly source: MarketplaceSource<Item, Detail>,
    private readonly client: SourceClient,
    private readonly cache: MarketplaceCache,
    private readonly now: () => number,
  ) {}

  snapshot(query: string): SourceSnapshot<Item, Detail> {
    const search = this.savedSearch(query);
    const details = this.savedDetails(search?.value ?? []);
    return {
      listed: (search?.value ?? []).map(item => ({ item, detail: details.get(this.detailKey(item))?.value ?? null })),
      status: this.status(query, search),
    };
  }

  /**
   * Start the reads that are due for `query`, or every search and failed detail when `refresh` is
   * set. Undefined when nothing is due or the source is paused. The promise never rejects.
   */
  sync(query: string, refresh: boolean): Promise<void> | undefined {
    if (this.client.pausedUntil() !== undefined) return undefined;
    const key = this.searchKey(query);
    const search = this.savedSearch(query);
    const searchDue = refresh || (!this.rests(key) && !this.isFresh(search, searchFreshMs(query)));
    if (!searchDue && this.dueDetails(search?.value ?? [], refresh).length === 0) return undefined;
    return this.track(query, async () => {
      if (searchDue) await this.readOnce(key, () => this.readSearch(query));
      const due = this.dueDetails(this.savedSearch(query)?.value ?? [], refresh);
      await Promise.all(due.map(item => this.readOnce(this.detailKey(item), () => this.readDetail(item))));
    });
  }

  private status(query: string, search: Saved<Item[]> | undefined): PluginMarketplaceSource {
    const paused = this.client.pausedUntil();
    const failed = this.rests(this.searchKey(query)) ? this.retryAt.get(this.searchKey(query)) : undefined;
    const retryAt = paused ?? failed;
    const answered = this.isFresh(search, searchFreshMs(query)) ? 'ok' : 'stale';
    return {
      state: paused !== undefined ? 'rate-limited' : failed !== undefined ? 'offline' : answered,
      syncedAt: search ? new Date(search.syncedAt).toISOString() : null,
      refreshing: this.syncing.has(query),
      retryAt: retryAt === undefined ? null : new Date(retryAt).toISOString(),
    };
  }

  private async readSearch(query: string): Promise<void> {
    const items = await this.source.search(this.client, query);
    this.cache.write(this.searchKey(query), JSON.stringify(items), null);
  }

  private async readDetail(item: Item): Promise<void> {
    const key = this.detailKey(item);
    const read = await this.source.readDetail(this.client, item, this.savedDetails([item]).get(key)?.etag ?? null);
    if (read === 'unchanged') this.cache.renew(key);
    else this.cache.write(key, JSON.stringify(read.detail), read.etag);
  }

  private dueDetails(items: readonly Item[], retryFailed: boolean): Item[] {
    const saved = this.savedDetails(items);
    return items.filter(item => {
      const key = this.detailKey(item);
      return !this.isFresh(saved.get(key), DETAIL_FRESH_MS) && (retryFailed || !this.rests(key));
    });
  }

  private savedSearch(query: string): Saved<Item[]> | undefined {
    const key = this.searchKey(query);
    return parsed(this.source.items, this.cache.read([key]).get(key));
  }

  private savedDetails(items: readonly Item[]): Map<string, Saved<Detail>> {
    const details = new Map<string, Saved<Detail>>();
    for (const [key, answer] of this.cache.read(items.map(item => this.detailKey(item)))) {
      const detail = parsed(this.source.detail, answer);
      if (detail) details.set(key, detail);
    }
    return details;
  }

  /** Join the running read of `key`, or start it. A failure rests; a rate limit already pauses the source. */
  private readOnce(key: string, read: () => Promise<void>): Promise<void> {
    const running = this.reads.get(key);
    if (running) return running;
    const started = read()
      .then(() => { this.retryAt.delete(key); }, () => { if (this.client.pausedUntil() === undefined) this.rest(key); })
      .finally(() => { this.reads.delete(key); });
    this.reads.set(key, started);
    return started;
  }

  private async track(query: string, work: () => Promise<void>): Promise<void> {
    this.syncing.set(query, (this.syncing.get(query) ?? 0) + 1);
    try {
      await work();
    } finally {
      const left = this.syncing.get(query)! - 1;
      if (left > 0) this.syncing.set(query, left);
      else this.syncing.delete(query);
    }
  }

  private rest(key: string): void {
    for (const [other, until] of this.retryAt) if (until <= this.now()) this.retryAt.delete(other);
    this.retryAt.set(key, this.now() + RETRY_AFTER_FAILURE_MS);
  }

  private rests(key: string): boolean {
    return (this.retryAt.get(key) ?? 0) > this.now();
  }

  /** An answer from the future, after the clock moved back, is not fresh. */
  private isFresh(answer: Saved<unknown> | undefined, freshMs: number): boolean {
    if (!answer) return false;
    const age = this.now() - answer.syncedAt;
    return age >= 0 && age < freshMs;
  }

  private searchKey(query: string): string {
    return `search:${this.source.id}:${query}`;
  }

  private detailKey(item: Item): string {
    return `detail:${this.source.id}:${this.source.detailKey(item)}`;
  }
}

function searchFreshMs(query: string): number {
  return (query === '' ? 15 : 5) * MINUTE;
}

/** A saved answer in the current shape. Another shape counts as no answer, so it is read again. */
function parsed<T>(schema: z.ZodType<T>, answer: CachedAnswer | undefined): Saved<T> | undefined {
  if (!answer) return undefined;
  try {
    const result = schema.safeParse(JSON.parse(answer.payload));
    return result.success ? { value: result.data, etag: answer.etag, syncedAt: answer.syncedAt } : undefined;
  } catch {
    return undefined;
  }
}
