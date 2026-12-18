// real-clock: injected fixed integer clock is deterministic and never compared to wall-clock time
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../home/home.ts';
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ENTRY_BYTES,
  DEFAULT_MAX_ROWS,
  FORGE_CACHE_APPLICATION_ID,
  FORGE_CACHE_DB_FILE,
  FORGE_CACHE_SCHEMA_VERSION,
  ForgeCacheStore,
  forgeCacheDbPath,
  type ForgeCacheKey,
} from './forge-cache-store.ts';

function makeKey(overrides: Partial<ForgeCacheKey> = {}): ForgeCacheKey {
  return { contextKey: 'ctx-a', forgeId: 'github', method: 'list', argsKey: 'page=1', ...overrides };
}

function makeClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => (current += ms),
  };
}

describe('ForgeCacheStore (hearsay-tools/squawk#5556)', () => {
  let root: string;
  let home: Home;
  const openStores: ForgeCacheStore[] = [];
  const track = (store: ForgeCacheStore): ForgeCacheStore => {
    openStores.push(store);
    return store;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-forge-cache-store-'));
    home = Home.sandbox(root);
  });

  afterEach(() => {
    while (openStores.length > 0) openStores.pop()!.close();
    if (existsSync(home.cache)) {
      try { chmodSync(home.cache, 0o700); } catch { /* ignore */ }
      const dbPath = forgeCacheDbPath(home);
      if (existsSync(dbPath)) {
        try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  describe('persistence across restarts and SQLite setup', () => {
    it('exports expected default limits and database path under home.cache', () => {
      expect(FORGE_CACHE_DB_FILE).toBe('forge-cache.db');
      expect(FORGE_CACHE_SCHEMA_VERSION).toBe(1);
      expect(DEFAULT_MAX_ROWS).toBe(2_000);
      expect(DEFAULT_MAX_BYTES).toBe(32 * 1024 * 1024);
      expect(DEFAULT_MAX_ENTRY_BYTES).toBe(4 * 1024 * 1024);
      expect(forgeCacheDbPath(home)).toBe(join(home.cache, 'forge-cache.db'));
    });

    it('persists entries across restarts with WAL mode, schema v1, and 0600 permissions', () => {
      const clock = makeClock(1_700_000_000_000);
      const key = makeKey({ method: 'refStatus', argsKey: 'prs=10,20' });
      const payload = JSON.stringify({ available: true, prs: { 10: 'open', 20: 'merged' }, issues: {}, conflicts: [10] });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store1.mode).toBe('sqlite-open');
      expect(store1.dbPath).toBe(forgeCacheDbPath(home));

      store1.set(key, { payloadJson: payload, syncedAt: 1_700_000_000_000 });
      store1.close();
      expect(store1.mode).toBe('closed');

      const dbPath = forgeCacheDbPath(home);
      expect(existsSync(dbPath)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      }

      // Inspect SQLite pragmas directly on the persisted file.
      const raw = new DatabaseSync(dbPath);
      try {
        const version = raw.prepare('PRAGMA user_version').get() as { user_version: number };
        const journal = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        expect(version.user_version).toBe(1);
        expect(journal.journal_mode.toLowerCase()).toBe('wal');
      } finally {
        raw.close();
      }

      // Reopen in a fresh store (simulating server restart).
      clock.advance(5_000);
      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.mode).toBe('sqlite-open');

      const loaded = store2.get(key);
      expect(loaded).toEqual({
        ...key,
        payloadJson: payload,
        syncedAt: 1_700_000_000_000,
        lastError: null,
        retryAfter: null,
        byteSize: Buffer.byteLength(payload, 'utf8'),
        accessedAt: 1_700_000_005_000,
      });

      // Boot-time listEntries reads persisted refStatus rows including conflicts.
      const entries = store2.listEntries(key.contextKey, key.forgeId, 'refStatus');
      expect(entries).toHaveLength(1);
      expect(JSON.parse(entries[0]!.payloadJson)).toEqual({
        available: true,
        prs: { 10: 'open', 20: 'merged' },
        issues: {},
        conflicts: [10],
      });
    });

    it('preserves last good payloadJson on recordError and clears errors on subsequent set', () => {
      const clock = makeClock(1_700_000_100_000);
      const key = makeKey({ method: 'item', argsKey: 'pr:42' });
      const payload = JSON.stringify({ available: true, item: { number: 42, title: 'Cached PR' } });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store1.recordError(key, { lastError: 'rate limited', retryAfter: 1_700_000_160_000 })).toBe(false);

      store1.set(key, { payloadJson: payload, syncedAt: 1_700_000_100_000 });
      clock.advance(25_000);
      expect(store1.recordError(key, { lastError: 'HTTP 429', retryAfter: 1_700_000_185_000 })).toBe(true);
      store1.close();

      // Verify error metadata survives restart alongside preserved payloadJson and syncedAt.
      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      const stale = store2.get(key);
      expect(stale?.payloadJson).toBe(payload);
      expect(stale?.syncedAt).toBe(1_700_000_100_000);
      expect(stale?.lastError).toBe('HTTP 429');
      expect(stale?.retryAfter).toBe(1_700_000_185_000);

      // Fresh write clears lastError and retryAfter.
      clock.advance(60_000);
      const refreshedPayload = JSON.stringify({ available: true, item: { number: 42, title: 'Fresh PR' } });
      store2.set(key, { payloadJson: refreshedPayload, syncedAt: clock.now() });
      const fresh = store2.get(key);
      expect(fresh?.payloadJson).toBe(refreshedPayload);
      expect(fresh?.syncedAt).toBe(1_700_000_185_000);
      expect(fresh?.lastError).toBeNull();
      expect(fresh?.retryAfter).toBeNull();
    });
  });

  describe('context isolation and private-data eviction (Structural check 2)', () => {
    it('isolates entries across distinct contextKey values (different checkouts, remotes, hosts, or accounts)', () => {
      const clock = makeClock();
      const store = track(new ForgeCacheStore({ home, now: clock.now }));

      const checkoutA = makeKey({ contextKey: 'repo-a|github.com/org/private|hosts:alice:1111', method: 'list', argsKey: 'default' });
      const checkoutB = makeKey({ contextKey: 'repo-b|github.com/org/private|hosts:alice:1111', method: 'list', argsKey: 'default' });
      const changedRemote = makeKey({ contextKey: 'repo-a|github.com/org/other|hosts:alice:1111', method: 'list', argsKey: 'default' });
      const switchedAccount = makeKey({ contextKey: 'repo-a|github.com/org/private|hosts:bob:2222', method: 'list', argsKey: 'default' });

      store.set(checkoutA, { payloadJson: '{"owner":"alice-a"}' });
      store.set(checkoutB, { payloadJson: '{"owner":"alice-b"}' });
      store.set(changedRemote, { payloadJson: '{"owner":"other-repo"}' });
      store.set(switchedAccount, { payloadJson: '{"owner":"bob"}' });

      expect(store.get(checkoutA)?.payloadJson).toBe('{"owner":"alice-a"}');
      expect(store.get(checkoutB)?.payloadJson).toBe('{"owner":"alice-b"}');
      expect(store.get(changedRemote)?.payloadJson).toBe('{"owner":"other-repo"}');
      expect(store.get(switchedAccount)?.payloadJson).toBe('{"owner":"bob"}');

      expect(store.listEntries(checkoutA.contextKey, 'github', 'list')).toHaveLength(1);
      expect(store.listEntries(switchedAccount.contextKey, 'github', 'list')).toHaveLength(1);
    });

    it('evictContext deletes every persisted and memory row for that context without affecting other contexts', () => {
      const clock = makeClock();
      const store1 = track(new ForgeCacheStore({ home, now: clock.now, maxEntryBytes: 64 }));

      const ctxAPersisted1 = makeKey({ contextKey: 'ctx-revoked', method: 'list', argsKey: 'p1' });
      const ctxAPersisted2 = makeKey({ contextKey: 'ctx-revoked', method: 'item', argsKey: 'pr:1' });
      const ctxAOversized = makeKey({ contextKey: 'ctx-revoked', method: 'prDiff', argsKey: 'pr:1' });
      const ctxB = makeKey({ contextKey: 'ctx-healthy', method: 'list', argsKey: 'p1' });

      store1.set(ctxAPersisted1, { payloadJson: '{"a":1}' });
      store1.set(ctxAPersisted2, { payloadJson: '{"a":2}' });
      store1.set(ctxAOversized, { payloadJson: JSON.stringify({ diff: 'x'.repeat(120) }) });
      store1.set(ctxB, { payloadJson: '{"b":1}' });

      const removed = store1.evictContext('ctx-revoked');
      expect(removed).toBe(3);

      expect(store1.get(ctxAPersisted1)).toBeUndefined();
      expect(store1.get(ctxAPersisted2)).toBeUndefined();
      expect(store1.get(ctxAOversized)).toBeUndefined();
      expect(store1.get(ctxB)?.payloadJson).toBe('{"b":1}');
      store1.close();

      // Confirm eviction persisted on disk after restart.
      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.get(ctxAPersisted1)).toBeUndefined();
      expect(store2.get(ctxAPersisted2)).toBeUndefined();
      expect(store2.get(ctxB)?.payloadJson).toBe('{"b":1}');
    });

    it('evictPrefix removes matching (contextKey, forgeId, method) rows and delete removes a single key', () => {
      const clock = makeClock();
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxEntryBytes: 64 }));

      const list1 = makeKey({ contextKey: 'ctx-1', forgeId: 'github', method: 'list', argsKey: 'p1' });
      const list2 = makeKey({ contextKey: 'ctx-1', forgeId: 'github', method: 'list', argsKey: 'p2' });
      const listOversized = makeKey({ contextKey: 'ctx-1', forgeId: 'github', method: 'list', argsKey: 'big' });
      const item1 = makeKey({ contextKey: 'ctx-1', forgeId: 'github', method: 'item', argsKey: 'pr:1' });
      const item2 = makeKey({ contextKey: 'ctx-1', forgeId: 'github', method: 'item', argsKey: 'pr:2' });
      const otherForge = makeKey({ contextKey: 'ctx-1', forgeId: 'gitlab', method: 'list', argsKey: 'p1' });
      const otherContext = makeKey({ contextKey: 'ctx-2', forgeId: 'github', method: 'list', argsKey: 'p1' });

      for (const k of [list1, list2, item1, item2, otherForge, otherContext]) {
        store.set(k, { payloadJson: '{"ok":true}' });
      }
      store.set(listOversized, { payloadJson: JSON.stringify({ big: 'y'.repeat(120) }) });

      expect(store.evictPrefix('ctx-1', 'github', 'list')).toBe(3);
      expect(store.get(list1)).toBeUndefined();
      expect(store.get(list2)).toBeUndefined();
      expect(store.get(listOversized)).toBeUndefined();
      expect(store.get(item1)).toBeDefined();
      expect(store.get(item2)).toBeDefined();
      expect(store.get(otherForge)).toBeDefined();
      expect(store.get(otherContext)).toBeDefined();

      // Single-item delete (e.g. 404 on one PR) removes only that key.
      expect(store.delete(item1)).toBe(true);
      expect(store.delete(item1)).toBe(false);
      expect(store.get(item1)).toBeUndefined();
      expect(store.get(item2)).toBeDefined();

      // evictPrefix with omitted method clears all methods for (contextKey, forgeId).
      expect(store.evictPrefix('ctx-1', 'github')).toBe(1);
      expect(store.get(item2)).toBeUndefined();
      expect(store.get(otherForge)).toBeDefined();
      expect(store.get(otherContext)).toBeDefined();
    });

    it('fails closed for disk reads and skips disk writes when persistOnDisk is false', () => {
      const clock = makeClock();
      const key = makeKey({ contextKey: 'ctx-unknown-auth', method: 'refStatus', argsKey: 'prs=1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      // Pre-seed a disk row under the same key.
      store1.set(key, { payloadJson: '{"persisted":true}' });

      // Reading with persistOnDisk: false must never return the persisted disk row.
      expect(store1.get(key, { persistOnDisk: false })).toBeUndefined();
      expect(store1.listEntries(key.contextKey, key.forgeId, key.method, { persistOnDisk: false })).toEqual([]);

      // Writing with persistOnDisk: false stores in memory only and does not overwrite disk.
      const memKey = makeKey({ contextKey: 'ctx-unknown-auth', method: 'list', argsKey: 'p1' });
      store1.set(memKey, { payloadJson: '{"memory":true}' }, { persistOnDisk: false });
      expect(store1.get(memKey, { persistOnDisk: false })?.payloadJson).toBe('{"memory":true}');
      expect(store1.recordError(memKey, { lastError: 'offline' }, { persistOnDisk: false })).toBe(true);
      expect(store1.get(memKey, { persistOnDisk: false })?.lastError).toBe('offline');
      store1.close();

      // Fresh store after restart must not see the memory-only row.
      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.get(memKey)).toBeUndefined();
      expect(store2.get(key)?.payloadJson).toBe('{"persisted":true}');
    });

    it('isolates persistOnDisk: false reads from oversized in-memory entries written with persistOnDisk: true', () => {
      const clock = makeClock();
      const key = makeKey({ contextKey: 'ctx-shared', method: 'prDiff', argsKey: 'pr:7' });
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxEntryBytes: 32, maxBytes: 1024 }));

      const oversized = JSON.stringify({ diff: 'x'.repeat(100) });
      store.set(key, { payloadJson: oversized });

      expect(store.get(key)?.payloadJson).toBe(oversized);
      expect(store.get(key, { persistOnDisk: false })).toBeUndefined();
      expect(store.listEntries(key.contextKey, key.forgeId, key.method, { persistOnDisk: false })).toEqual([]);
      expect(store.evictContext(key.contextKey)).toBe(1);
    });

    it('delete removes both persisted-scope and memory-only entries when both hold the same key', () => {
      const clock = makeClock();
      const key = makeKey({ contextKey: 'ctx-dual', method: 'prDiff', argsKey: 'pr:8' });
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxEntryBytes: 32, maxBytes: 1024 }));

      const oversized = JSON.stringify({ diff: 'x'.repeat(100) });
      store.set(key, { payloadJson: oversized });
      store.set(key, { payloadJson: '{"memOnly":true}' }, { persistOnDisk: false });

      expect(store.get(key)?.payloadJson).toBe(oversized);
      expect(store.get(key, { persistOnDisk: false })?.payloadJson).toBe('{"memOnly":true}');

      expect(store.delete(key)).toBe(true);
      expect(store.get(key)).toBeUndefined();
      expect(store.get(key, { persistOnDisk: false })).toBeUndefined();
    });

    it('retains evictContext, evictPrefix, and delete across SQLITE_BUSY and flushes to disk once unlocked', () => {
      const clock = makeClock(7_000);
      const ctxRevokedKey = makeKey({ contextKey: 'ctx-revoked', method: 'list', argsKey: 'p1' });
      const ctxPrefixKey = makeKey({ contextKey: 'ctx-prefix', method: 'list', argsKey: 'p1' });
      const ctxPrefixOtherMethod = makeKey({ contextKey: 'ctx-prefix', method: 'item', argsKey: 'pr:1' });
      const ctxSingleKey = makeKey({ contextKey: 'ctx-single', method: 'item', argsKey: 'pr:9' });
      const ctxSurvivorKey = makeKey({ contextKey: 'ctx-survivor', method: 'list', argsKey: 'p1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      store1.set(ctxRevokedKey, { payloadJson: '{"secret":"revoked"}' });
      store1.set(ctxPrefixKey, { payloadJson: '{"secret":"prefix"}' });
      store1.set(ctxPrefixOtherMethod, { payloadJson: '{"keep":"other-method"}' });
      store1.set(ctxSingleKey, { payloadJson: '{"secret":"single"}' });
      store1.set(ctxSurvivorKey, { payloadJson: '{"keep":"survivor"}' });

      // Hold a write lock from a second connection past busy_timeout (50 ms) to trigger SQLITE_BUSY.
      const locker = new DatabaseSync(forgeCacheDbPath(home));
      try {
        locker.exec('BEGIN IMMEDIATE');
        store1.evictContext('ctx-revoked');
        store1.evictPrefix('ctx-prefix', 'github', 'list');
        store1.delete(ctxSingleKey);

        // While SQLite remains locked, revoked rows must stay invisible and unmodifiable.
        expect(store1.get(ctxRevokedKey)).toBeUndefined();
        expect(store1.listEntries('ctx-revoked', 'github', 'list')).toEqual([]);
        expect(store1.recordError(ctxRevokedKey, { lastError: 'should-not-revive' })).toBe(false);
        expect(store1.get(ctxPrefixKey)).toBeUndefined();
        expect(store1.get(ctxSingleKey)).toBeUndefined();

        // Unrelated rows remain readable while locked.
        expect(store1.get(ctxPrefixOtherMethod)?.payloadJson).toBe('{"keep":"other-method"}');
        expect(store1.get(ctxSurvivorKey)?.payloadJson).toBe('{"keep":"survivor"}');
      } finally {
        locker.exec('COMMIT');
        locker.close();
      }

      // Closing flushes pending invalidations to SQLite before releasing the handle.
      store1.close();

      // Reopen after restart: revoked rows must be gone from disk; surviving rows remain.
      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.get(ctxRevokedKey)).toBeUndefined();
      expect(store2.get(ctxPrefixKey)).toBeUndefined();
      expect(store2.get(ctxSingleKey)).toBeUndefined();
      expect(store2.get(ctxPrefixOtherMethod)?.payloadJson).toBe('{"keep":"other-method"}');
      expect(store2.get(ctxSurvivorKey)?.payloadJson).toBe('{"keep":"survivor"}');
    });

    it('preserves pending invalidations across close and restart even when SQLite stays locked past close', () => {
      const clock = makeClock(7_500);
      const dbPath = forgeCacheDbPath(home);
      const revokedKey = makeKey({ contextKey: 'ctx-locked-close', method: 'list', argsKey: 'p1' });
      const survivorKey = makeKey({ contextKey: 'ctx-survivor', method: 'list', argsKey: 'p1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      store1.set(revokedKey, { payloadJson: '{"secret":"must-not-resurface"}' });
      store1.set(survivorKey, { payloadJson: '{"keep":"yes"}' });

      // Keep BEGIN IMMEDIATE open across evictContext AND across store1.close() (past 250 ms retry).
      const locker = new DatabaseSync(dbPath);
      try {
        locker.exec('BEGIN IMMEDIATE');
        store1.evictContext('ctx-locked-close');
        store1.close();

        // Even if a fresh store opens while the lock is STILL held, it masks the revoked row.
        const storeDuringLock = track(new ForgeCacheStore({ home, now: clock.now }));
        expect(storeDuringLock.mode).toBe('sqlite-open');
        expect(storeDuringLock.get(revokedKey)).toBeUndefined();
        expect(storeDuringLock.listEntries('ctx-locked-close', 'github', 'list')).toEqual([]);
        expect(storeDuringLock.get(survivorKey)?.payloadJson).toBe('{"keep":"yes"}');
        storeDuringLock.close();
      } finally {
        locker.exec('COMMIT');
        locker.close();
      }

      // After the lock releases, reopening replays the durable sidecar and cleans it up.
      const storeAfterUnlock = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(storeAfterUnlock.get(revokedKey)).toBeUndefined();
      expect(storeAfterUnlock.get(survivorKey)?.payloadJson).toBe('{"keep":"yes"}');
      expect(existsSync(`${dbPath}.evictions`)).toBe(false);
    });

    it('uses restart-unique drain names so PID reuse never overwrites an existing drain file', () => {
      const clock = makeClock(7_600);
      const dbPath = forgeCacheDbPath(home);
      const crashedDrainKey = makeKey({ contextKey: 'ctx-crashed-drain', method: 'list', argsKey: 'p1' });
      const newerSidecarKey = makeKey({ contextKey: 'ctx-newer-sidecar', method: 'list', argsKey: 'p1' });
      const survivorKey = makeKey({ contextKey: 'ctx-survivor', method: 'list', argsKey: 'p1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      store1.set(crashedDrainKey, { payloadJson: '{"secret":"from-drain"}' });
      store1.set(newerSidecarKey, { payloadJson: '{"secret":"from-sidecar"}' });
      store1.set(survivorKey, { payloadJson: '{"keep":"yes"}' });
      store1.close();

      // Simulate a crashed process that left both drain.<pid>.1 and a newer .evictions file.
      const existingDrain = `${dbPath}.evictions.drain.${process.pid}.1`;
      writeFileSync(existingDrain, `${JSON.stringify({ kind: 'context', contextKey: 'ctx-crashed-drain' })}\n`);
      writeFileSync(`${dbPath}.evictions`, `${JSON.stringify({ kind: 'context', contextKey: 'ctx-newer-sidecar' })}\n`);

      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.mode).toBe('sqlite-open');
      expect(store2.get(crashedDrainKey)).toBeUndefined();
      expect(store2.get(newerSidecarKey)).toBeUndefined();
      expect(store2.get(survivorKey)?.payloadJson).toBe('{"keep":"yes"}');
      expect(existsSync(existingDrain)).toBe(false);
      expect(existsSync(`${dbPath}.evictions`)).toBe(false);
    });

    it('fails closed by rebuilding the database when an eviction sidecar is corrupted on disk', () => {
      const clock = makeClock(7_800);
      const dbPath = forgeCacheDbPath(home);
      const key = makeKey({ contextKey: 'ctx-corrupt-sidecar', method: 'list', argsKey: 'p1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      store1.set(key, { payloadJson: '{"sensitive":"data"}' });
      store1.close();

      writeFileSync(`${dbPath}.evictions`, '{not valid json\n');

      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.mode).toBe('sqlite-open');
      expect(store2.get(key)).toBeUndefined();
      expect(existsSync(`${dbPath}.evictions`)).toBe(false);
    });

    it('preserves durable eviction sidecar across mid-session memory-fallback until storage is writable again', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;

      const clock = makeClock(7_900);
      const dbPath = forgeCacheDbPath(home);
      const revokedKey = makeKey({ contextKey: 'ctx-ro-after-evict', method: 'list', argsKey: 'p1' });
      const survivorKey = makeKey({ contextKey: 'ctx-survivor', method: 'list', argsKey: 'p1' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now, onWarning: () => {} }));
      store1.set(revokedKey, { payloadJson: '{"secret":"revoked"}' });
      store1.set(survivorKey, { payloadJson: '{"keep":"yes"}' });

      const locker = new DatabaseSync(dbPath);
      try {
        locker.exec('BEGIN IMMEDIATE');
        store1.evictContext('ctx-ro-after-evict');
        chmodSync(home.cache, 0o000);
        expect(store1.get(revokedKey)).toBeUndefined();
        expect(store1.mode).toBe('memory-fallback');
        // Restoring permissions while still in memory-fallback allows subsequent evictions to journal durably.
        chmodSync(home.cache, 0o700);
        store1.evictContext('ctx-survivor');
        store1.close();
      } finally {
        chmodSync(home.cache, 0o700);
        locker.exec('COMMIT');
        locker.close();
      }

      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.get(revokedKey)).toBeUndefined();
      expect(store2.get(survivorKey)).toBeUndefined();
    });

    it('prevents failed SQLITE_BUSY set replacement from resurrecting stale disk v1 and does not replay peer-consumed invalidations', () => {
      const clock = makeClock(8_000);
      const dbPath = forgeCacheDbPath(home);
      const repKey = makeKey({ contextKey: 'ctx-rep', method: 'item', argsKey: 'pr:1' });
      const ctxKey = makeKey({ contextKey: 'ctx-peer', method: 'list', argsKey: 'p1' });

      const storeA = track(new ForgeCacheStore({ home, now: clock.now }));
      const storeB = track(new ForgeCacheStore({ home, now: clock.now }));
      storeA.set(repKey, { payloadJson: '{"v":1}' });
      storeA.set(ctxKey, { payloadJson: '{"old":true}' });

      const locker = new DatabaseSync(dbPath);
      try {
        locker.exec('BEGIN IMMEDIATE');
        storeA.set(repKey, { payloadJson: '{"v":2}' });
        expect(storeA.get(repKey)?.payloadJson).toBe('{"v":2}');
        storeA.evictContext('ctx-peer');
      } finally {
        locker.exec('COMMIT');
        locker.close();
      }

      // Store B drains both sidecar invalidations and writes a fresh row in ctx-peer.
      expect(storeB.get(repKey)).toBeUndefined();
      expect(storeB.get(ctxKey)).toBeUndefined();
      storeB.set(ctxKey, { payloadJson: '{"fresh":true}' });

      // Store A must not replay the peer-consumed invalidation against Store B's fresh row,
      // even if a leftover drain file with an already-applied name survives a post-commit crash.
      expect(storeA.get(ctxKey)?.payloadJson).toBe('{"fresh":true}');
      const rawApplied = new DatabaseSync(dbPath);
      expect((rawApplied.prepare('SELECT COUNT(*) AS n FROM forge_cache_applied_drains').get() as { n: number }).n).toBe(0);
      const leftoverName = `${FORGE_CACHE_DB_FILE}.evictions.drain.9999.leftover`;
      rawApplied.prepare('INSERT INTO forge_cache_applied_drains (drain_name, applied_at) VALUES (?, 1)').run(leftoverName);
      rawApplied.close();
      writeFileSync(join(home.cache, leftoverName), `${JSON.stringify({ kind: 'context', contextKey: 'ctx-peer' })}\n`);
      expect(storeA.get(ctxKey)?.payloadJson).toBe('{"fresh":true}');
      expect(existsSync(join(home.cache, leftoverName))).toBe(false);
      storeA.close();
      storeB.close();

      // Reopen: stale v1 was invalidated and fresh ctx-peer row survives.
      const storeC = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(storeC.get(repKey)).toBeUndefined();
      expect(storeC.get(ctxKey)?.payloadJson).toBe('{"fresh":true}');
    });
  });

  describe('bounds and deterministic LRU eviction', () => {
    it('enforces maxRows by evicting least-recently-used entries and refreshing accessed_at on get', () => {
      const clock = makeClock(1_000);
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxRows: 3 }));

      const k1 = makeKey({ argsKey: '1' });
      const k2 = makeKey({ argsKey: '2' });
      const k3 = makeKey({ argsKey: '3' });
      const k4 = makeKey({ argsKey: '4' });

      store.set(k1, { payloadJson: '{"n":1}' });
      clock.advance(10);
      store.set(k2, { payloadJson: '{"n":2}' });
      clock.advance(10);
      store.set(k3, { payloadJson: '{"n":3}' });

      // Touch k1 so k2 becomes least-recently-used.
      clock.advance(10);
      expect(store.get(k1)?.payloadJson).toBe('{"n":1}');

      clock.advance(10);
      store.set(k4, { payloadJson: '{"n":4}' });

      expect(store.get(k2)).toBeUndefined();
      expect(store.get(k1)).toBeDefined();
      expect(store.get(k3)).toBeDefined();
      expect(store.get(k4)).toBeDefined();
      expect(store.stats().diskRowCount).toBe(3);
    });

    it('maintains deterministic LRU order even when multiple operations occur in the same millisecond', () => {
      const clock = makeClock(5_000);
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxRows: 2 }));

      const k1 = makeKey({ argsKey: '1' });
      const k2 = makeKey({ argsKey: '2' });
      const k3 = makeKey({ argsKey: '3' });

      store.set(k1, { payloadJson: '{"n":1}' });
      store.set(k2, { payloadJson: '{"n":2}' });
      // Read k1 at the exact same clock timestamp -> k2 is now oldest.
      expect(store.get(k1)?.payloadJson).toBe('{"n":1}');
      store.set(k3, { payloadJson: '{"n":3}' });

      expect(store.get(k2)).toBeUndefined();
      expect(store.get(k1)).toBeDefined();
      expect(store.get(k3)).toBeDefined();
    });

    it('preserves disk LRU order across reopen and live peer handles at a fixed clock', () => {
      const clock = makeClock(5_000);
      const kA = makeKey({ argsKey: 'a' });
      const kB = makeKey({ argsKey: 'b' });
      const kC = makeKey({ argsKey: 'c' });

      const store1 = track(new ForgeCacheStore({ home, now: clock.now, maxRows: 2 }));
      const livePeer = track(new ForgeCacheStore({ home, now: clock.now, maxRows: 2 }));
      store1.set(kA, { payloadJson: '{"n":"a"}' });
      store1.set(kB, { payloadJson: '{"n":"b"}' });
      store1.get(kB);
      store1.get(kB);
      store1.close();

      expect(livePeer.get(kA)?.payloadJson).toBe('{"n":"a"}');
      livePeer.set(kC, { payloadJson: '{"n":"c"}' });
      expect(livePeer.get(kB)).toBeUndefined();
      expect(livePeer.get(kA)).toBeDefined();
      expect(livePeer.get(kC)).toBeDefined();
    });

    it('enforces maxBytes using UTF-8 byte length and evicts oldest rows until within cap', () => {
      const clock = makeClock(1_000);
      // Multi-byte UTF-8 character '€' is 3 bytes in UTF-8 (1 UTF-16 code unit).
      const payloadA = JSON.stringify({ t: '€'.repeat(10) }); // 30 bytes + 8 = 38 bytes
      const payloadB = JSON.stringify({ t: '€'.repeat(10) }); // 38 bytes
      const payloadC = JSON.stringify({ t: '€'.repeat(15) }); // 45 bytes + 8 = 53 bytes
      expect(Buffer.byteLength(payloadA, 'utf8')).toBe(38);
      expect(Buffer.byteLength(payloadC, 'utf8')).toBe(53);

      const store = track(new ForgeCacheStore({ home, now: clock.now, maxRows: 100, maxBytes: 80 }));
      const kA = makeKey({ argsKey: 'a' });
      const kB = makeKey({ argsKey: 'b' });
      const kC = makeKey({ argsKey: 'c' });

      store.set(kA, { payloadJson: payloadA });
      clock.advance(10);
      store.set(kB, { payloadJson: payloadB });
      expect(store.stats().diskBytes).toBe(76);

      // Adding 53 bytes brings total to 129 > 80 -> must evict kA (38 -> 91 > 80) AND kB (38 -> 53 <= 80).
      clock.advance(10);
      store.set(kC, { payloadJson: payloadC });

      expect(store.get(kA)).toBeUndefined();
      expect(store.get(kB)).toBeUndefined();
      expect(store.get(kC)?.byteSize).toBe(53);
      expect(store.stats().diskBytes).toBe(53);
    });

    it('skips SQLite persistence for single entries over maxEntryBytes and serves them from memory only', () => {
      const clock = makeClock(1_000);
      const key = makeKey({ method: 'prDiff', argsKey: 'pr:99' });

      const store1 = track(new ForgeCacheStore({
        home,
        now: clock.now,
        maxEntryBytes: 128,
        maxBytes: 1024,
      }));

      // First persist a small row under the same key to verify oversized write removes stale disk row.
      store1.set(key, { payloadJson: '{"small":true}' });
      expect(store1.stats().diskRowCount).toBe(1);

      const largePayload = JSON.stringify({ diff: 'a'.repeat(200) });
      expect(Buffer.byteLength(largePayload, 'utf8')).toBeGreaterThan(128);
      store1.set(key, { payloadJson: largePayload });

      // Served from memory within the same process, absent from SQLite.
      expect(store1.get(key)?.payloadJson).toBe(largePayload);
      expect(store1.stats().diskRowCount).toBe(0);
      expect(store1.stats().memoryRowCount).toBe(1);
      store1.close();

      // Reopen fresh store: oversized entry was not persisted and old small row was removed.
      const store2 = track(new ForgeCacheStore({ home, now: clock.now, maxEntryBytes: 128, maxBytes: 1024 }));
      expect(store2.get(key)).toBeUndefined();
      expect(store2.stats().diskRowCount).toBe(0);
    });

    it('drops prior entry and skips retention when a single payload exceeds total maxBytes', () => {
      const clock = makeClock(1_000);
      const key = makeKey({ argsKey: 'huge' });
      const store = track(new ForgeCacheStore({ home, now: clock.now, maxBytes: 64, maxEntryBytes: 32 }));

      store.set(key, { payloadJson: '{"v":1}' });
      expect(store.get(key)).toBeDefined();

      store.set(key, { payloadJson: JSON.stringify({ data: 'z'.repeat(100) }) });
      expect(store.get(key)).toBeUndefined();
      expect(store.stats().rowCount).toBe(0);
    });
  });

  describe('rebuildability and read-only home fallback (Structural check 3)', () => {
    it('rebuilds cleanly without throwing when forge-cache.db is corrupted on disk before open', () => {
      const clock = makeClock(2_000);
      const dbPath = forgeCacheDbPath(home);
      mkdirSync(home.cache, { recursive: true });
      writeFileSync(dbPath, 'this is not a sqlite database at all');
      writeFileSync(`${dbPath}-wal`, 'corrupt wal');
      writeFileSync(`${dbPath}-shm`, 'corrupt shm');

      const warnings: string[] = [];
      const store = track(new ForgeCacheStore({ home, now: clock.now, onWarning: (m) => warnings.push(m) }));
      expect(store.mode).toBe('sqlite-open');
      expect(warnings).toEqual([]);

      const key = makeKey();
      expect(store.get(key)).toBeUndefined();

      store.set(key, { payloadJson: '{"rebuilt":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"rebuilt":true}');
      store.close();

      const reopened = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(reopened.get(key)?.payloadJson).toBe('{"rebuilt":true}');
    });

    it('rebuilds cleanly when forge-cache.db has a valid SQLite header but corrupted b-tree pages', () => {
      const clock = makeClock(2_000);
      const key = makeKey();
      const store1 = track(new ForgeCacheStore({ home, now: clock.now }));
      for (let i = 0; i < 20; i++) {
        store1.set(makeKey({ argsKey: `k-${i}` }), { payloadJson: JSON.stringify({ i, pad: 'p'.repeat(300) }) });
      }
      store1.close();

      // Corrupt bytes after the 100-byte SQLite header so header check passes but b-tree is damaged.
      const dbPath = forgeCacheDbPath(home);
      const bytes = readFileSync(dbPath);
      expect(bytes.length).toBeGreaterThan(4096);
      bytes.fill(0xff, 4096, Math.min(bytes.length, 8192));
      writeFileSync(dbPath, bytes);

      const store2 = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.mode).toBe('sqlite-open');
      expect(store2.get(key)).toBeUndefined();
      store2.set(key, { payloadJson: '{"recovered":true}' });
      expect(store2.get(key)?.payloadJson).toBe('{"recovered":true}');
    });

    it('rebuilds owned cache DB on schema user_version mismatch without deleting foreign SQLite DBs', () => {
      const clock = makeClock(2_000);
      const dbPath = forgeCacheDbPath(home);
      mkdirSync(home.cache, { recursive: true });
      const futureCache = new DatabaseSync(dbPath);
      futureCache.exec(`PRAGMA application_id = ${FORGE_CACHE_APPLICATION_ID}; CREATE TABLE old_v99 (id INTEGER PRIMARY KEY); PRAGMA user_version = 99;`);
      futureCache.close();

      const store = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(store.mode).toBe('sqlite-open');
      const key = makeKey();
      expect(store.get(key)).toBeUndefined();
      store.set(key, { payloadJson: '{"v1":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"v1":true}');
      store.close();

      // Foreign unmarked SQLite DBs (mixed tables, view-only v99, or corrupt schema pages) keep file & mode untouched.
      const foreignPath = join(root, 'foreign.db');
      const foreign = new DatabaseSync(foreignPath);
      foreign.exec("CREATE TABLE forge_cache_entries (id INTEGER PRIMARY KEY); CREATE TABLE runs (id TEXT PRIMARY KEY); INSERT INTO runs VALUES ('r1');");
      foreign.close();
      if (process.platform !== 'win32') chmodSync(foreignPath, 0o644);
      const guarded = track(new ForgeCacheStore({ dbPath: foreignPath, now: clock.now, onWarning: () => {} }));
      expect(guarded.mode).toBe('memory-fallback');
      if (process.platform !== 'win32') expect(statSync(foreignPath).mode & 0o777).toBe(0o644);
      const verify = new DatabaseSync(foreignPath);
      expect(verify.prepare('SELECT id FROM runs').all()).toEqual([{ id: 'r1' }]);
      verify.close();

      const viewOnlyPath = join(root, 'view-only.db');
      const viewDb = new DatabaseSync(viewOnlyPath);
      viewDb.exec('CREATE VIEW foreign_view AS SELECT 1 AS value; PRAGMA user_version = 99;');
      viewDb.close();
      expect(track(new ForgeCacheStore({ dbPath: viewOnlyPath, now: clock.now, onWarning: () => {} })).mode).toBe('memory-fallback');
      expect(existsSync(viewOnlyPath)).toBe(true);

      const corruptForeignPath = join(root, 'corrupt-foreign.db');
      const corruptForeign = new DatabaseSync(corruptForeignPath);
      corruptForeign.exec("CREATE TABLE data (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO data VALUES (1, 'keep');");
      corruptForeign.close();
      const rawBytes = readFileSync(corruptForeignPath);
      rawBytes.fill(0xff, 100, Math.min(rawBytes.length, 4096));
      writeFileSync(corruptForeignPath, rawBytes);
      expect(track(new ForgeCacheStore({ dbPath: corruptForeignPath, now: clock.now, onWarning: () => {} })).mode).toBe('memory-fallback');
      expect(readFileSync(corruptForeignPath)).toEqual(rawBytes);
    });

    it('recovers cleanly when forge-cache.db is deleted or corrupted mid-session while open', () => {
      const clock = makeClock(3_000);
      const key = makeKey();
      const dbPath = forgeCacheDbPath(home);

      const store = track(new ForgeCacheStore({ home, now: clock.now }));
      store.set(key, { payloadJson: '{"beforeDelete":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"beforeDelete":true}');

      // Delete the DB file while store is open.
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });

      expect(store.get(key)).toBeUndefined();
      expect(store.mode).toBe('sqlite-open');
      expect(existsSync(dbPath)).toBe(true);

      store.set(key, { payloadJson: '{"afterDelete":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"afterDelete":true}');

      // Now overwrite the DB file in place with garbage while still open.
      writeFileSync(dbPath, 'corrupted-mid-session-bytes');
      expect(store.get(key)).toBeUndefined();
      expect(store.mode).toBe('sqlite-open');

      store.set(key, { payloadJson: '{"afterCorrupt":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"afterCorrupt":true}');
      store.close();

      // Confirm final recovery persisted cleanly.
      const reopened = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(reopened.get(key)?.payloadJson).toBe('{"afterCorrupt":true}');
    });

    it('degrades quietly to bounded in-memory storage when home.cache is read-only and logs warning once', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;

      const clock = makeClock(4_000);
      mkdirSync(home.cache, { recursive: true });
      chmodSync(home.cache, 0o500);

      const warnings: string[] = [];
      const store = track(new ForgeCacheStore({
        home,
        now: clock.now,
        maxRows: 2,
        maxBytes: 256,
        onWarning: (msg) => warnings.push(msg),
      }));

      expect(store.mode).toBe('memory-fallback');
      expect(warnings).toHaveLength(1);

      const k1 = makeKey({ argsKey: '1' });
      const k2 = makeKey({ argsKey: '2' });
      const k3 = makeKey({ argsKey: '3' });

      store.set(k1, { payloadJson: '{"n":1}' });
      clock.advance(10);
      store.set(k2, { payloadJson: '{"n":2}' });
      clock.advance(10);
      expect(store.get(k1)?.payloadJson).toBe('{"n":1}');
      expect(store.recordError(k1, { lastError: 'offline', retryAfter: 9_000 })).toBe(true);
      expect(store.get(k1)?.lastError).toBe('offline');

      // Evicts k2 (LRU) when k3 exceeds maxRows=2.
      clock.advance(10);
      store.set(k3, { payloadJson: '{"n":3}' });
      expect(store.get(k2)).toBeUndefined();
      expect(store.get(k1)).toBeDefined();
      expect(store.get(k3)).toBeDefined();
      expect(store.listEntries(k1.contextKey, k1.forgeId, k1.method)).toHaveLength(2);

      expect(store.evictContext(k1.contextKey)).toBe(2);
      expect(store.get(k1)).toBeUndefined();
      expect(warnings).toHaveLength(1);
    });

    it('degrades cleanly without deleting a directory placed at dbPath', () => {
      const clock = makeClock(5_000);
      const dbPath = forgeCacheDbPath(home);
      mkdirSync(dbPath, { recursive: true });

      const warnings: string[] = [];
      const store = track(new ForgeCacheStore({
        home,
        now: clock.now,
        onWarning: (msg) => warnings.push(msg),
      }));

      expect(store.mode).toBe('memory-fallback');
      expect(warnings).toHaveLength(1);
      expect(statSync(dbPath).isDirectory()).toBe(true);

      const key = makeKey();
      store.set(key, { payloadJson: '{"fallback":true}' });
      expect(store.get(key)?.payloadJson).toBe('{"fallback":true}');
    });

    it('degrades to memory-fallback mid-session when home.cache becomes read-only after open', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;

      const clock = makeClock(5_500);
      const warnings: string[] = [];
      const store = track(new ForgeCacheStore({
        home,
        now: clock.now,
        onWarning: (msg) => warnings.push(msg),
      }));
      expect(store.mode).toBe('sqlite-open');

      const dbPath = forgeCacheDbPath(home);
      const k1 = makeKey({ argsKey: 'before-ro' });
      store.set(k1, { payloadJson: '{"v":1}' });

      // Remove DB and freeze home.cache so mid-session rebuild cannot write to disk.
      rmSync(dbPath, { force: true });
      rmSync(`${dbPath}-wal`, { force: true });
      rmSync(`${dbPath}-shm`, { force: true });
      chmodSync(home.cache, 0o500);

      const k2 = makeKey({ argsKey: 'after-ro' });
      store.set(k2, { payloadJson: '{"v":2}' });
      expect(store.mode).toBe('memory-fallback');
      expect(warnings).toHaveLength(1);
      expect(store.get(k2)?.payloadJson).toBe('{"v":2}');

      // Subsequent writes stay in memory and do not repeat the warning.
      const k3 = makeKey({ argsKey: 'still-ro' });
      store.set(k3, { payloadJson: '{"v":3}' });
      expect(store.get(k3)?.payloadJson).toBe('{"v":3}');
      expect(warnings).toHaveLength(1);
    });

    it('degrades to memory-fallback without throwing when home.cache loses search permission after open', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const clock = makeClock(5_600);
      const warnings: string[] = [];
      const store = track(new ForgeCacheStore({ home, now: clock.now, onWarning: (msg) => warnings.push(msg) }));
      expect(store.mode).toBe('sqlite-open');
      const k1 = makeKey({ argsKey: 'before-eacces' });
      store.set(k1, { payloadJson: '{"v":1}' });
      chmodSync(home.cache, 0o000);
      expect(() => store.get(k1)).not.toThrow();
      expect(store.get(k1)).toBeUndefined();
      expect(store.mode).toBe('memory-fallback');
      expect(warnings).toHaveLength(1);
      const k2 = makeKey({ argsKey: 'after-eacces' });
      expect(() => store.set(k2, { payloadJson: '{"v":2}' })).not.toThrow();
      expect(store.get(k2)?.payloadJson).toBe('{"v":2}');
      expect(store.listEntries(k2.contextKey, k2.forgeId, k2.method)).toHaveLength(1);
      expect(store.stats().mode).toBe('memory-fallback');
      expect(warnings).toHaveLength(1);
    });

    it('fails closed on execute/write-only (0300) home.cache and journals an eviction that triggers fallback', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const clock = makeClock(5_700);
      const kRead = makeKey({ contextKey: 'ctx-0300-read', argsKey: 'r' });
      const kEvict = makeKey({ contextKey: 'ctx-0300-evict', argsKey: 'e' });
      const warnings: string[] = [];
      const reader = track(new ForgeCacheStore({ home, now: clock.now, onWarning: (m) => warnings.push(m) }));
      const evictor = track(new ForgeCacheStore({ home, now: clock.now, onWarning: () => {} }));
      reader.set(kRead, { payloadJson: '{"secret":true}' });
      evictor.set(kEvict, { payloadJson: '{"revoked":true}' });

      chmodSync(home.cache, 0o300);
      try {
        expect(reader.get(kRead)).toBeUndefined();
        expect(reader.mode).toBe('memory-fallback');
        expect(warnings).toHaveLength(1);
        evictor.evictContext('ctx-0300-evict');
        expect(evictor.mode).toBe('memory-fallback');
      } finally {
        chmodSync(home.cache, 0o700);
      }
      reader.close();
      evictor.close();
      const reopened = track(new ForgeCacheStore({ home, now: clock.now }));
      expect(reopened.get(kRead)?.payloadJson).toBe('{"secret":true}');
      expect(reopened.get(kEvict)).toBeUndefined();
    });

    it('supports explicit cacheDir, dbPath, and memoryOnly options without touching runs.db', () => {
      const clock = makeClock(5_800);
      const warnings: string[] = [];
      const memOnly = track(new ForgeCacheStore({ memoryOnly: true, now: clock.now, onWarning: (m) => warnings.push(m) }));
      expect(memOnly.mode).toBe('memory-fallback');
      expect(memOnly.dbPath).toBeNull();
      expect(warnings).toEqual([]);
      memOnly.set(makeKey(), { payloadJson: '{"mem":true}' });
      expect(memOnly.get(makeKey())?.payloadJson).toBe('{"mem":true}');
      const customCacheDir = join(root, 'custom-cache');
      const byCacheDir = track(new ForgeCacheStore({ cacheDir: customCacheDir, now: clock.now }));
      expect(byCacheDir.mode).toBe('sqlite-open');
      expect(byCacheDir.dbPath).toBe(join(customCacheDir, FORGE_CACHE_DB_FILE));
      const customDbPath = join(root, 'custom-db', 'alt.db');
      const byDbPath = track(new ForgeCacheStore({ dbPath: customDbPath, now: clock.now }));
      expect(byDbPath.mode).toBe('sqlite-open');
      expect(byDbPath.dbPath).toBe(customDbPath);
      expect(existsSync(join(home.data, 'runs.db'))).toBe(false);
    });
  });

  describe('terminal closed state', () => {
    it('is idempotent on close and treats subsequent operations as safe no-ops', () => {
      const clock = makeClock(6_000);
      const key = makeKey();
      const store = track(new ForgeCacheStore({ home, now: clock.now }));

      store.set(key, { payloadJson: '{"open":true}' });
      store.close();
      store.close();
      expect(store.mode).toBe('closed');

      expect(store.get(key)).toBeUndefined();
      expect(store.listEntries(key.contextKey, key.forgeId, key.method)).toEqual([]);
      expect(store.recordError(key, { lastError: 'ignored' })).toBe(false);
      expect(store.delete(key)).toBe(false);
      expect(store.evictContext(key.contextKey)).toBe(0);
      expect(store.evictPrefix(key.contextKey, key.forgeId, key.method)).toBe(0);
      expect(() => store.set(key, { payloadJson: '{"afterClose":true}' })).not.toThrow();
      expect(store.stats()).toEqual({
        mode: 'closed', rowCount: 0, totalBytes: 0, diskRowCount: 0, diskBytes: 0, memoryRowCount: 0, memoryBytes: 0,
      });
    });
  });
});
