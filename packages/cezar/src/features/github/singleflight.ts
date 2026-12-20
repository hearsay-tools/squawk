/**
 * Per-key in-flight singleflight coalescing with refresh isolation and mid-flight invalidation
 * protection (hearsay-tools/squawk#5555).
 *
 * - Concurrent normal misses join the active flight for the same key.
 * - An explicit `refresh: true` call never joins an older flight: it detaches any prior flight so
 *   that an older slow fetch cannot write stale metadata (`prNodeIdCache`, `mergeabilityUnknownSince`)
 *   after a newer refresh starts.
 * - Invalidating a key detaches active flights so pre-invalidation reads cannot seed stale state.
 */
export const BATCH_FLIGHTS_MAX = 500;

type FlightEntry<T> = {
  promise: Promise<T>;
  current: boolean;
};

export class SingleflightGroup<T> {
  private readonly flights = new Map<string, FlightEntry<T>>();

  run(key: string, isRefresh: boolean, load: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    if (isRefresh) {
      this.invalidate(key);
      return this.start(key, load);
    }
    const existing = this.flights.get(key);
    if (existing) return existing.promise;
    return this.start(key, load);
  }

  invalidate(key: string): void {
    const entry = this.flights.get(key);
    if (entry) {
      entry.current = false;
      this.flights.delete(key);
    }
  }

  invalidateMatching(predicate: (key: string) => boolean): void {
    for (const [key, entry] of [...this.flights]) {
      if (predicate(key)) {
        entry.current = false;
        this.flights.delete(key);
      }
    }
  }

  clear(): void {
    for (const entry of this.flights.values()) entry.current = false;
    this.flights.clear();
  }

  private start(key: string, load: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    const entry: FlightEntry<T> = { promise: null as never, current: true };
    entry.promise = load(() => entry.current).finally(() => {
      if (this.flights.get(key) === entry) this.flights.delete(key);
    });
    this.flights.set(key, entry);
    return entry.promise;
  }
}

/**
 * Per-item batched singleflight coalescing for GraphQL batch readers (`checks`, `commentCounts`,
 * `refStatus`). Identical and overlapping normal misses share per-item flights while bounding
 * retained flight ownership to `maxFlights`; `refresh: true` detaches prior flights so stale
 * responses cannot seed post-invalidation metadata.
 */
export class BatchedSingleflight<TResult> {
  private readonly flights = new Map<string, Promise<TResult>>();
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
    for (const n of items) {
      const key = keyOf(n);
      const flight = isRefresh ? undefined : this.flights.get(key);
      if (flight) pending.set(n, flight);
      else {
        if (isRefresh) this.flights.delete(key);
        owned.push(n);
      }
    }
    if (owned.length > 0) {
      const batch = loadBatch(owned);
      for (const n of owned) {
        const key = keyOf(n);
        const tracked = this.flights.size < this.maxFlights;
        const promise: Promise<TResult> = batch.then((batchResult) =>
          resolveItem(n, key, batchResult, () => tracked && this.flights.get(key) === promise),
        ).finally(() => {
          if (this.flights.get(key) === promise) this.flights.delete(key);
        });
        if (tracked) this.flights.set(key, promise);
        pending.set(n, promise);
      }
    }
    return Promise.all(items.map(async (n) => [n, await pending.get(n)!] as [number, TResult]));
  }

  invalidate(key: string): void {
    this.flights.delete(key);
  }

  invalidateMatching(predicate: (key: string) => boolean): void {
    for (const key of [...this.flights.keys()]) if (predicate(key)) this.flights.delete(key);
  }

  clear(): void {
    this.flights.clear();
  }
}
