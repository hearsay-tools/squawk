import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { createRootProbeCache, type RootProbeRead } from './root-probe-cache.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** The answer of a read that no limit cuts short. */
async function answer<T>(cache: { read(root: string): Promise<RootProbeRead<T>> }, root: string): Promise<T> {
  const read = await cache.read(root);
  if (read.late) throw new Error('the read was answered before its flight');
  return read.result;
}

/** Longer than any test here: these flights settle before their limit. */
const lateMs = 60_000;

describe('root probe cache', () => {
  it('joins cold and expired reads by resolved root and reuses warm results', async () => {
    let time = 0;
    let work = deferred<object>();
    const compute = vi.fn(() => work.promise);
    const cache = createRootProbeCache({ compute, now: () => time, ttlMs: 5000, lateMs });
    const first = answer(cache, './repo');
    const joined = answer(cache, resolve('repo'));
    await Promise.resolve();
    expect(compute).toHaveBeenCalledExactlyOnceWith(resolve('repo'));
    const result = {};
    work.resolve(result);
    expect(await first).toBe(result);
    expect(await joined).toBe(result);
    time = 4999;
    expect(await answer(cache, 'repo')).toBe(result);
    expect(compute).toHaveBeenCalledTimes(1);
    time = 5000;
    work = deferred<object>();
    const expired = answer(cache, 'repo');
    const rejoined = answer(cache, 'repo');
    await Promise.resolve();
    expect(compute).toHaveBeenCalledTimes(2);
    const refreshed = {};
    work.resolve(refreshed);
    expect(await expired).toBe(refreshed);
    expect(await rejoined).toBe(refreshed);
  });

  it('shares a rejection and releases the flight for a retry', async () => {
    const work = deferred<string>();
    const compute = vi.fn().mockReturnValueOnce(work.promise).mockResolvedValue('retry');
    const cache = createRootProbeCache({ compute, now: () => 0, ttlMs: 5000, lateMs });
    const first = answer(cache, 'repo');
    const joined = answer(cache, 'repo');
    const error = new Error('failed');
    work.reject(error);
    await Promise.all([expect(first).rejects.toBe(error), expect(joined).rejects.toBe(error)]);
    expect(await answer(cache, 'repo')).toBe('retry');
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it('does not serve an expired success after a failed refresh', async () => {
    let time = 0;
    const compute = vi.fn().mockResolvedValueOnce('old').mockRejectedValueOnce(new Error('refresh')).mockResolvedValueOnce('new');
    const cache = createRootProbeCache({ compute, now: () => time, ttlMs: 5000, lateMs });
    expect(await answer(cache, 'repo')).toBe('old');
    time = 5000;
    await expect(answer(cache, 'repo')).rejects.toThrow('refresh');
    expect(await answer(cache, 'repo')).toBe('new');
    expect(compute).toHaveBeenCalledTimes(3);
  });

  it.each(['invalidate', 'clear'] as const)('%s fences a late flight and preserves its replacement', async (operation) => {
    const old = deferred<string>();
    const fresh = deferred<string>();
    const compute = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const cache = createRootProbeCache({ compute, now: () => 0, ttlMs: 5000, lateMs });
    const first = answer(cache, 'repo');
    await Promise.resolve();
    if (operation === 'clear') cache.clear(); else cache.invalidate('./repo');
    const replacement = answer(cache, 'repo');
    old.resolve('old');
    expect(await first).toBe('old');
    const joined = answer(cache, 'repo');
    fresh.resolve('fresh');
    expect(await replacement).toBe('fresh');
    expect(await joined).toBe('fresh');
    expect(compute).toHaveBeenCalledTimes(2);
    expect(await answer(cache, 'repo')).toBe('fresh');
  });

  it.each(['invalidate', 'clear'] as const)('%s prevents an older completion overwriting a new result', async (operation) => {
    const old = deferred<string>();
    const compute = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce('new');
    const cache = createRootProbeCache({ compute, now: () => 0, ttlMs: 5000, lateMs });
    const first = answer(cache, 'repo');
    await Promise.resolve();
    if (operation === 'clear') cache.clear(); else cache.invalidate('repo');
    expect(await answer(cache, 'repo')).toBe('new');
    old.resolve('old');
    await first;
    expect(await answer(cache, 'repo')).toBe('new');
  });

  it('does not serialize unrelated roots', async () => {
    const compute = vi.fn(async (root: string) => root);
    const cache = createRootProbeCache({ compute, now: () => 0, ttlMs: 5000, lateMs });
    expect(await Promise.all([answer(cache, 'a'), answer(cache, 'b')])).toEqual([resolve('a'), resolve('b')]);
    expect(compute).toHaveBeenCalledTimes(2);
  });
});

describe('a flight that passes its limit', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** A cache whose clock and limit timer the test drives; each compute waits for its own release. */
  function hanging(known?: string) {
    vi.useFakeTimers();
    const flights: ReturnType<typeof deferred<string>>[] = [];
    const compute = vi.fn(() => {
      const flight = deferred<string>();
      flights.push(flight);
      return flight.promise;
    });
    const cache = createRootProbeCache({ compute, now: () => Date.now(), ttlMs: 5000, lateMs: 1000 });
    const prime = async () => {
      const first = answer(cache, 'repo');
      await Promise.resolve();
      flights[0]!.resolve(known!);
      await first;
      vi.setSystemTime(Date.now() + 5000);
    };
    return { cache, compute, flights, prime };
  }

  it('answers its readers at one limit, later readers at once, and starts no second compute', async () => {
    const { cache, compute, flights } = hanging();
    const onLate = vi.fn();
    const first = cache.read('repo', onLate);
    await vi.advanceTimersByTimeAsync(900);
    const second = cache.read('repo', onLate);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toEqual({ late: true, last: undefined });
    expect(await second).toEqual({ late: true, last: undefined });
    expect(await cache.read('repo', onLate)).toEqual({ late: true, last: undefined });
    expect(compute).toHaveBeenCalledTimes(1);
    expect(onLate).not.toHaveBeenCalled();

    flights[0]!.resolve('main');
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledExactlyOnceWith(resolve('repo'));
    expect(await cache.read('repo')).toEqual({ result: 'main' });
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it.each([{ next: 'main', calls: 0 }, { next: 'switched', calls: 1 }])(
    'gives the last answer meanwhile and announces $next $calls times', async ({ next, calls }) => {
      const { cache, flights, prime } = hanging('main');
      await prime();
      const onLate = vi.fn();
      const read = cache.read('repo', onLate);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await read).toEqual({ late: true, last: 'main' });
      flights[1]!.resolve(next);
      await vi.advanceTimersByTimeAsync(0);
      expect(await answer(cache, 'repo')).toBe(next);
      expect(onLate).toHaveBeenCalledTimes(calls);
    });

  it('announces a flight that was invalidated after it had answered early', async () => {
    const { cache, flights } = hanging();
    const onLate = vi.fn();
    const read = cache.read('repo', onLate);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await read).toEqual({ late: true, last: undefined });
    cache.invalidate('repo');
    flights[0]!.resolve('main');
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledTimes(1);
  });

  it('releases a late flight that fails, for a retry', async () => {
    const { cache, flights } = hanging();
    const onLate = vi.fn();
    const read = cache.read('repo', onLate);
    await vi.advanceTimersByTimeAsync(1000);
    await read;
    flights[0]!.reject(new Error('failed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(onLate).toHaveBeenCalledTimes(1);
    const retry = answer(cache, 'repo');
    await Promise.resolve();
    flights[1]!.resolve('main');
    expect(await retry).toBe('main');
  });
});
