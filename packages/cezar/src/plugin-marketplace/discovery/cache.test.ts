import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarketplaceCache } from './cache.ts';

let cache: string;
let now: number;
beforeEach(() => { cache = mkdtempSync(join(tmpdir(), 'hsq-marketplace-cache-')); now = 1_000; });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cache, { recursive: true, force: true });
});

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

describe('MarketplaceCache after a failure', () => {
  const file = () => join(cache, 'plugin-marketplace.db');
  /** The keys that a new cockpit finds in the file. */
  const onDisk = (keys: string[]) => {
    const store = new MarketplaceCache({ cache }, { now: () => now });
    try { return [...store.read(keys).keys()]; } finally { store.close(); }
  };
  /** Fail each statement on the file `times` times with one SQLite result code. The memory database works. */
  const failWith = (errcode: number, times = Infinity) => {
    const prepare = DatabaseSync.prototype.prepare;
    let left = times;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
      if (left > 0 && this.location() !== null && /^(?:UPDATE|INSERT)/.test(sql)) {
        left -= 1;
        throw Object.assign(new Error('injected'), { code: 'ERR_SQLITE_ERROR', errcode });
      }
      return prepare.call(this, sql);
    });
  };

  // Every primary result code of SQLite that is an error, and the extended codes that a cache file can meet.
  const PRIMARY = Array.from({ length: 26 }, (_, index) => index + 1);
  const EXTENDED = [266, 522, 778, 1034, 1290, 2570, 3338, 264, 520, 776, 1032, 270, 526, 267, 523, 779];
  const DAMAGE = [11, 26, 267, 523, 779];
  const BUSY = [5, 6];
  it.each([...PRIMARY, ...EXTENDED].filter(code => !DAMAGE.includes(code) && !BUSY.includes(code)))('SQLite code %i on every write keeps the file, and the cache goes on with its answers', code => {
    const store = filled({}, ['a', 'b']);
    failWith(code);
    store.write('c', 'new', null);
    expect([...store.read(['a', 'b', 'c']).keys()]).toEqual(['a', 'b', 'c']);
    store.close();
    vi.restoreAllMocks();
    expect(onDisk(['a', 'b', 'c'])).toEqual(['a', 'b']);
  });

  it.each(DAMAGE)('SQLite code %i, a damaged file, builds the file again', code => {
    const store = filled({}, ['a', 'b']);
    failWith(code, 1);
    store.write('c', 'new', null);
    expect([...store.read(['a', 'b', 'c']).keys()]).toEqual(['c']);
    store.close();
    vi.restoreAllMocks();
    expect(onDisk(['a', 'b', 'c'])).toEqual(['c']);
  });

  it.each(BUSY)('SQLite code %i, a lock of another server, skips one call and stays on the file', code => {
    const store = filled({}, ['a']);
    failWith(code, 1);
    expect(store.read(['a']).size).toBe(0);
    store.write('b', 'x', null);
    store.close();
    vi.restoreAllMocks();
    expect(onDisk(['a', 'b'])).toEqual(['a', 'b']);
  });

  it('a failure that ends after one try stays on the file', () => {
    const store = filled({}, ['a']);
    failWith(10, 1);
    store.write('b', 'x', null);
    store.close();
    vi.restoreAllMocks();
    expect(onDisk(['a', 'b'])).toEqual(['a', 'b']);
  });

  it('a full disk keeps the saved answers', () => {
    filled({}, ['a']).close();
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      exec.call(this, sql);
      // SQLite itself then answers SQLITE_FULL when the file must grow.
      if (this.location() !== null && sql.startsWith('PRAGMA')) exec.call(this, 'PRAGMA max_page_count = 1');
    });
    const store = new MarketplaceCache({ cache }, { now: () => now });
    store.write('b', 'x'.repeat(100_000), null);
    expect([...store.read(['a', 'b']).keys()]).toEqual(['a', 'b']);
    store.close();
    vi.restoreAllMocks();
    expect(onDisk(['a', 'b'])).toEqual(['a']);
  });

  it('a folder that refuses writes after the start keeps the saved answers', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    filled({}, ['a']).close();
    chmodSync(cache, 0o500);
    const store = new MarketplaceCache({ cache }, { now: () => now });
    store.write('b', 'x', null);
    expect([...store.read(['a', 'b']).keys()]).toEqual(['a', 'b']);
    store.close();
    chmodSync(cache, 0o700);
    expect(onDisk(['a', 'b'])).toEqual(['a']);
  });

  it.each([
    ['another table', () => { const db = new DatabaseSync(file()); db.exec('DROP TABLE entries; CREATE TABLE other (key TEXT)'); db.close(); }],
    ['an unknown file format', () => { const bytes = readFileSync(file()); bytes.writeUInt32BE(9, 44); writeFileSync(file(), bytes); }],
  ])('a file with %s is built again', (_name, change) => {
    filled({}, ['a']).close();
    change();
    filled({}, ['b']).close();
    expect(onDisk(['a', 'b'])).toEqual(['b']);
  });
});
