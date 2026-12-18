/**
 * Per-key in-flight singleflight coalescing with refresh isolation and mid-flight invalidation
 * protection (hearsay-tools/squawk#5555).
 *
 * - Concurrent normal misses join the active refresh or normal flight for the same key.
 * - An explicit `refresh: true` call never joins an older flight: it detaches any prior flight so
 *   that an older slow fetch cannot overwrite the newer refresh's cached result when it settles.
 * - Invalidating a key detaches active flights so pre-invalidation reads cannot repopulate caches.
 */
type FlightEntry<T> = {
  promise: Promise<T>;
  current: boolean;
};

export class SingleflightGroup<T> {
  private readonly normal = new Map<string, FlightEntry<T>>();
  private readonly refresh = new Map<string, FlightEntry<T>>();

  run(key: string, isRefresh: boolean, load: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    if (isRefresh) {
      this.invalidate(key);
      return this.start(this.refresh, key, load);
    }
    const existing = this.refresh.get(key) ?? this.normal.get(key);
    if (existing) return existing.promise;
    return this.start(this.normal, key, load);
  }

  invalidate(key: string): void {
    const normalEntry = this.normal.get(key);
    if (normalEntry) {
      normalEntry.current = false;
      this.normal.delete(key);
    }
    const refreshEntry = this.refresh.get(key);
    if (refreshEntry) {
      refreshEntry.current = false;
      this.refresh.delete(key);
    }
  }

  invalidateMatching(predicate: (key: string) => boolean): void {
    for (const [key, entry] of [...this.normal]) {
      if (predicate(key)) {
        entry.current = false;
        this.normal.delete(key);
      }
    }
    for (const [key, entry] of [...this.refresh]) {
      if (predicate(key)) {
        entry.current = false;
        this.refresh.delete(key);
      }
    }
  }

  clear(): void {
    for (const entry of this.normal.values()) entry.current = false;
    for (const entry of this.refresh.values()) entry.current = false;
    this.normal.clear();
    this.refresh.clear();
  }

  private start(
    map: Map<string, FlightEntry<T>>,
    key: string,
    load: (isCurrent: () => boolean) => Promise<T>,
  ): Promise<T> {
    const entry: FlightEntry<T> = { promise: null as never, current: true };
    entry.promise = load(() => entry.current).finally(() => {
      if (map.get(key) === entry) map.delete(key);
    });
    map.set(key, entry);
    return entry.promise;
  }
}

/**
 * Per-item batched singleflight coalescing for GraphQL batch readers (`checks`, `commentCounts`,
 * `refStatus`). Identical and overlapping normal misses share per-item flights while bounding
 * retained flight ownership to `maxFlights`; `refresh: true` detaches prior flights so stale
 * responses never overwrite newer cache writes.
 */
export class BatchedSingleflight<TResult> {
  private readonly normal = new Map<string, Promise<TResult>>();
  private readonly refresh = new Map<string, Promise<TResult>>();
  private readonly maxFlights: number;

  constructor(maxFlights: number) {
    this.maxFlights = maxFlights;
  }

  run<TBatch>(
    items: readonly number[],
    keyOf: (n: number) => string,
    isRefresh: boolean,
    loadBatch: (owned: number[]) => Promise<TBatch>,
    resolveItem: (n: number, key: string, batch: TBatch, canStore: () => boolean) => TResult,
  ): Promise<Array<[number, TResult]>> {
    const pending = new Map<number, Promise<TResult>>();
    const owned: number[] = [];
    const target = isRefresh ? this.refresh : this.normal;
    for (const n of items) {
      const key = keyOf(n);
      const flight = isRefresh ? undefined : (this.refresh.get(key) ?? this.normal.get(key));
      if (flight) pending.set(n, flight);
      else {
        if (isRefresh) {
          this.normal.delete(key);
          this.refresh.delete(key);
        }
        owned.push(n);
      }
    }
    if (owned.length > 0) {
      const batch = loadBatch(owned);
      for (const n of owned) {
        const key = keyOf(n);
        const tracked = target.size < this.maxFlights;
        const promise: Promise<TResult> = batch.then((batchResult) =>
          resolveItem(n, key, batchResult, () => tracked && target.get(key) === promise),
        ).finally(() => {
          if (target.get(key) === promise) target.delete(key);
        });
        if (tracked) target.set(key, promise);
        pending.set(n, promise);
      }
    }
    return Promise.all(items.map(async (n) => [n, await pending.get(n)!] as [number, TResult]));
  }

  invalidate(key: string): void {
    this.normal.delete(key);
    this.refresh.delete(key);
  }

  invalidateMatching(predicate: (key: string) => boolean): void {
    for (const key of [...this.normal.keys()]) if (predicate(key)) this.normal.delete(key);
    for (const key of [...this.refresh.keys()]) if (predicate(key)) this.refresh.delete(key);
  }

  clear(): void {
    this.normal.clear();
    this.refresh.clear();
  }
}
