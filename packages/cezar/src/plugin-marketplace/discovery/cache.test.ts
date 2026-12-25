import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MarketplaceCache } from './cache.ts';

let cache: string;
let now: number;
beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'hsq-marketplace-cache-')); now = 1_000; });
afterEach(() => rmSync(cache, { recursive: true, force: true }));

function filled(limits: { maxEntries?: number; maxBytes?: number }, keys: string[], payload = 'x'): MarketplaceCache {
  const store = new MarketplaceCache({ cache }, { now: () => now, ...limits });
  for (const key of keys) { now += 1; store.write(key, payload, null); }
  return store;
}

describe('MarketplaceCache eviction', () => {
  it('drops the longest unused row over the entry limit', () => {
    const store = filled({ maxEntries: 3 }, ['a', 'b', 'c']);
    now += 1;
    store.read(['a']);
    now += 1;
    store.write('d', 'x', null);
    expect([...store.read(['a', 'b', 'c', 'd']).keys()]).toEqual(['a', 'c', 'd']);
    store.close();
  });

  it('drops the longest unused rows over the byte limit', () => {
    const store = filled({ maxBytes: 250 }, ['a', 'b', 'c'], 'x'.repeat(99));
    expect([...store.read(['a', 'b', 'c']).keys()]).toEqual(['b', 'c']);
    now += 1;
    store.write('d', 'x'.repeat(199), '"etag"');
    expect(store.read(['a', 'b', 'c', 'd'])).toEqual(new Map([['d', { payload: 'x'.repeat(199), etag: '"etag"', syncedAt: now }]]));
    store.close();
  });

  it('keeps 500 entries and 8 MiB by default', () => {
    const keys = Array.from({ length: 501 }, (_, index) => `k${index}`);
    const byCount = filled({}, keys);
    expect(byCount.read(keys).size).toBe(500);
    byCount.close();
    rmSync(join(cache, 'plugin-marketplace.db'));
    const byBytes = filled({}, keys.slice(0, 9), 'x'.repeat(1024 * 1024 - 8));
    expect([...byBytes.read(keys).keys()]).toEqual(keys.slice(1, 9));
    byBytes.close();
  });
});

it('two servers on one home read each other’s answers', () => {
  const [one, two] = [filled({}, ['a'], 'from one'), filled({}, ['b'], 'from two')];
  expect(two.read(['a']).get('a')?.payload).toBe('from one');
  expect(one.read(['b']).get('b')?.payload).toBe('from two');
  one.close();
  two.close();
  expect(one.read(['a']).size).toBe(0);
});
