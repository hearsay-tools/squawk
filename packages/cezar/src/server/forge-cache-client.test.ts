// real-clock: deterministic injected integer clock and fixed ISO timestamps only.
import '../built-in-wait-kinds.testkit.ts';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubData, GithubRefStatusData, GithubSearchData } from '@open-mercato/cezar-contract/github';
import { ForgePrNotFoundError, ForgeRateLimitedError, type ForgeCacheContextKey, type ForgePrMergeStateResult, type ForgeProjectClient, type ForgeProjectLogin } from '../core/forge-registry.ts';
import { githubForge } from '../features/github/github-forge.ts';
import { Home } from '../home/home.ts';
import { RunStore } from '../runs/store.ts';
import { registerProject } from '../workspace/projects.ts';
import type { RunManager } from '../workflows/run.ts';
import { CachedForgeClient, ForgeCacheCoordinator, SWR_COOLDOWN_MS, observeForgeSync, resolveForgeCacheContext, wrapWriteThroughLiveProjectForge } from './forge-cache-client.ts';
import { ForgeCacheStore, forgeCacheDbPath } from './forge-cache-store.ts';
import { FAKE_FORGE_REMOTE, fakeForge, openedForge, projectForgeOf } from './forge-fixture.testkit.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { createApp } from './server.ts';

const SHA_1 = '1111111111111111111111111111111111111111';
const SHA_2 = '2222222222222222222222222222222222222222';
const manager = { isActive: () => false, claimForPublish: () => () => {} } as unknown as RunManager;
const makeClock = (start = 1_700_000_000_000) => { let current = start; return { now: () => current, advance: (ms: number) => (current += ms) }; };

function makeListData(title: string, viewerLogin = 'alice'): GithubData {
  return {
    available: true, repo: 'acme/demo', viewerLogin, syncedAt: '2026-12-18T12:00:00.000Z', prs: [],
    issues: [{ kind: 'issue', number: 1, title, author: 'alice', createdAt: '2026-12-18T12:00:00.000Z', labels: [], url: 'https://git.example.com/o/r/issues/1', comments: 0 }],
  };
}

function makeMergeState(headSha = SHA_1, canMerge = true): ForgePrMergeStateResult {
  return {
    available: true,
    mergeState: {
      number: 42, url: 'https://git.example.com/o/r/pulls/42', title: 'PR 42', state: 'open', isDraft: false,
      headRef: 'cez/feat', headSha, baseRef: 'main', mergeable: 'mergeable', reviewDecision: 'approved',
      eligibility: canMerge ? 'ready' : 'blocked', canMerge, canOverride: false, blockers: [],
      checks: [{ name: 'ci', state: canMerge ? 'passing' : 'failing', required: true }],
      methods: ['squash'], defaultMethod: 'squash',
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('CachedForgeClient and Phase 1 structural checks 2-4 (hearsay-tools/squawk#5557)', () => {
  let tempDir: string;
  let home: Home;
  let repoRoot: string;
  const stores: ForgeCacheStore[] = [];
  const runStores: RunStore[] = [];

  const trackStore = (s: ForgeCacheStore) => { stores.push(s); return s; };

  beforeEach(() => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    tempDir = mkdtempSync(join(tmpdir(), 'hsq-forge-cache-client-'));
    home = Home.sandbox(join(tempDir, 'home'));
    repoRoot = join(tempDir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    while (stores.length > 0) stores.pop()!.close();
    while (runStores.length > 0) runStores.pop()!.close();
    if (existsSync(home.cache)) {
      try { chmodSync(home.cache, 0o700); } catch { /* ignore */ }
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('cacheContextKey and context isolation (Structural check 2)', () => {
    it('derives live GitHub cacheContextKey from remote and auth, failing closed when unknown', () => {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/alpha.git'], { cwd: repoRoot });
      const ghConfigDir = join(tempDir, 'gh-config');
      mkdirSync(ghConfigDir, { recursive: true });

      vi.stubEnv('GH_TOKEN', '');
      vi.stubEnv('GITHUB_TOKEN', '');
      vi.stubEnv('GH_CONFIG_DIR', ghConfigDir);

      const client = githubForge.open({ repoRoot, remote: { host: 'github.com', owner: 'acme', repo: 'alpha' } });
      expect(typeof client.cacheContextKey).toBe('function');

      // Unknown local auth identity -> fail closed (`persistOnDisk: false`).
      expect(client.cacheContextKey!().persistOnDisk).toBe(false);

      // Token set -> persistable and hashed without leaking secret.
      vi.stubEnv('GH_TOKEN', 'ghp_secret_alice_token');
      const aliceCtx = client.cacheContextKey!();
      expect(aliceCtx.persistOnDisk).toBe(true);
      expect(aliceCtx.key).not.toContain('ghp_secret_alice_token');

      // Switching token in-process immediately changes contextKey without restart.
      vi.stubEnv('GH_TOKEN', 'ghp_secret_bob_token');
      const bobCtx = client.cacheContextKey!();
      expect(bobCtx.persistOnDisk).toBe(true);
      expect(bobCtx.key).not.toBe(aliceCtx.key);

      // Changing origin remote immediately changes contextKey without restart.
      execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/beta.git'], { cwd: repoRoot });
      const betaCtx = client.cacheContextKey!();
      expect(betaCtx.key).not.toBe(bobCtx.key);

      // hosts.yml active user switch when env token is unset.
      vi.stubEnv('GH_TOKEN', '');
      writeFileSync(join(ghConfigDir, 'hosts.yml'), 'github.com:\n  user: carol\n  oauth_token: tok1\n');
      const carolCtx = client.cacheContextKey!();
      expect(carolCtx.persistOnDisk).toBe(true);
      writeFileSync(join(ghConfigDir, 'hosts.yml'), 'github.com:\n  user: dave\n  oauth_token: tok2\n');
      const daveCtx = client.cacheContextKey!();
      expect(daveCtx.key).not.toBe(carolCtx.key);
    });

    it('restores both sidebar qualifiers from disk and scopes only @me by the list viewer', async () => {
      const clock = makeClock();
      const review = 'is:open review-requested:@me';
      const failing = 'is:open status:failure';
      const list = vi.fn(async () => makeListData('List'));
      const searchItems = vi.fn(async (_kind: 'issue' | 'pr', query: string): Promise<GithubSearchData> => ({
        available: true, items: [{ ...makeListData(query).issues[0]!, kind: _kind }],
      }));
      const projectForge = openedForge(fakeForge({ client: {
        cacheContextKey: () => ({ key: 'sidebar', persistOnDisk: true }), list, searchItems,
      } }), repoRoot, FAKE_FORGE_REMOTE);
      const open = () => {
        const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));
        return { store, client: new CachedForgeClient({ projectForge, repoRoot, store, swr: true, now: clock.now }) };
      };
      const read = async (client: CachedForgeClient) => {
        await client.list!({ limit: 50 });
        for (const q of [review, failing]) expect((await client.searchItems!('pr', q)).items[0]?.title).toBe(q);
      };
      const first = open();
      await read(first.client);
      first.store.close();
      const second = open();
      await read(second.client);
      expect(list).toHaveBeenCalledTimes(1);
      expect(searchItems).toHaveBeenCalledTimes(2);
      // A different list page observes a different viewer without explicit-refresh eviction.
      list.mockResolvedValueOnce(makeListData('List', 'bob'));
      await second.client.list!({ limit: 10 });
      await second.client.searchItems!('pr', review);
      await second.client.searchItems!('pr', failing);
      expect(searchItems.mock.calls.map(([, query]) => query)).toEqual([review, failing, review]);
    });

    it('isolates contexts on live switches, fails closed for persistOnDisk:false, and segregates @me searches', async () => {
      const clock = makeClock();
      let currentCtx: ForgeCacheContextKey = { key: 'ctx-alice', persistOnDisk: true };
      const list = vi.fn(async () => makeListData(currentCtx.key === 'ctx-alice' ? 'Alice Issue' : 'Bob Issue', currentCtx.key === 'ctx-alice' ? 'alice' : 'bob'));
      const searchItems = vi.fn(async (_kind: 'issue' | 'pr', query: string): Promise<GithubSearchData> => ({
        available: true,
        items: [{ kind: 'issue', number: 1, title: `${currentCtx.key}:${query}`, author: 'a', createdAt: '2026-12-18T12:00:00.000Z', labels: [], url: 'https://git.example.com/o/r/issues/1', comments: 0 }],
      }));
      const pf = openedForge(fakeForge({ client: { cacheContextKey: () => currentCtx, list, searchItems } }), repoRoot, FAKE_FORGE_REMOTE);

      const store1 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const cached1 = new CachedForgeClient({ projectForge: pf, repoRoot, store: store1, swr: false, now: clock.now });

      expect((await cached1.list!()).issues[0]?.title).toBe('Alice Issue');
      expect((await cached1.searchItems!('issue', 'author:@me')).items[0]?.title).toBe('ctx-alice:author:@me');
      expect(list).toHaveBeenCalledTimes(1);

      // Live account switch without restarting -> zero leakage from Alice's cache.
      currentCtx = { key: 'ctx-bob', persistOnDisk: true };
      expect((await cached1.list!()).issues[0]?.title).toBe('Bob Issue');
      expect((await cached1.searchItems!('issue', 'author:@me')).items[0]?.title).toBe('ctx-bob:author:@me');
      expect(list).toHaveBeenCalledTimes(2);
      store1.close();

      // Simulate restart with unknown local auth (`persistOnDisk: false`) using same key string:
      // must NEVER read pre-restart SQLite disk rows.
      const store2 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      currentCtx = { key: 'ctx-alice', persistOnDisk: false };
      const cached2 = new CachedForgeClient({ projectForge: pf, repoRoot, store: store2, swr: false, now: clock.now });
      list.mockResolvedValueOnce(makeListData('Live Unknown Auth'));
      expect((await cached2.list!()).issues[0]?.title).toBe('Live Unknown Auth');
      expect(list).toHaveBeenCalledTimes(3);
      // Still cached in process-local memory while within TTL.
      expect((await cached2.list!()).issues[0]?.title).toBe('Live Unknown Auth');
      expect(list).toHaveBeenCalledTimes(3);

      // Non-GitHub forge without cacheContextKey() uses default remote+root tuple.
      const plainForge = openedForge(fakeForge(), repoRoot, FAKE_FORGE_REMOTE);
      expect(resolveForgeCacheContext(plainForge, repoRoot)).toEqual({
        key: JSON.stringify(['fake', repoRoot, 'git.example.com', 'o', 'r']),
        persistOnDisk: true,
      });
    });

    it.each([
      ['has no cache key of its own', undefined],
      ['leaves the login out of its cache key', (): ForgeCacheContextKey => ({ key: 'plugin', persistOnDisk: true })],
    ])('keeps the data of each login apart for a forge that %s', async (_name, cacheContextKey) => {
      let loginKey: string | undefined = 'alice:1';
      let failure: Error | undefined;
      const login: ForgeProjectLogin = {
        key: () => { if (failure) throw failure; return loginKey; },
        environment: async () => undefined,
      };
      const list = vi.fn<NonNullable<ForgeProjectClient['list']>>(async () => makeListData(`Read as ${loginKey ?? 'host'}`));
      const pf = openedForge(fakeForge({ client: { list, ...(cacheContextKey ? { cacheContextKey } : {}) } }), repoRoot, FAKE_FORGE_REMOTE, login);
      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, store: trackStore(new ForgeCacheStore({ home })), swr: false });
      const title = async () => (await cached.list!()).issues[0]?.title;

      expect(await title()).toBe('Read as alice:1');
      loginKey = 'bob:1';
      expect(await title()).toBe('Read as bob:1');
      loginKey = undefined;
      expect(await title()).toBe('Read as host');
      loginKey = 'alice:1';
      expect(await title()).toBe('Read as alice:1');
      expect(list).toHaveBeenCalledTimes(3);

      const readable = resolveForgeCacheContext(pf, repoRoot);
      failure = new Error('login folder is missing');
      const unreadable = resolveForgeCacheContext(pf, repoRoot);
      expect(readable.persistOnDisk).toBe(true);
      expect(unreadable.persistOnDisk).toBe(false);
      expect(unreadable.key).not.toBe(readable.key);
    });

    it('evicts persisted context on auth/repo-404 and detaches late in-flight reads; drops single-item 404s only', async () => {
      const clock = makeClock();
      const ctx: ForgeCacheContextKey = { key: 'ctx-private', persistOnDisk: true };
      const lateList = deferred<GithubData>();
      const list = vi.fn<NonNullable<ForgeProjectClient['list']>>()
        .mockResolvedValueOnce(makeListData('Secret PR'))
        .mockImplementationOnce(() => lateList.promise);
      const item = vi.fn<NonNullable<ForgeProjectClient['item']>>()
        .mockResolvedValueOnce({ available: true, item: makeListData('Item 10').issues[0]! })
        .mockResolvedValueOnce({ available: true, item: makeListData('Item 20').issues[0]! })
        .mockResolvedValueOnce({ available: true, item: null })
        .mockResolvedValueOnce({ available: false, reason: 'HTTP 401: Bad credentials' });
      const prDiff = vi.fn<NonNullable<ForgeProjectClient['prDiff']>>()
        .mockResolvedValueOnce({ available: true, number: 5, headSha: SHA_1, files: [], additions: 0, deletions: 0, truncated: false })
        .mockRejectedValueOnce(new ForgePrNotFoundError('PR #5 not found'));

      const store1 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const coord = new ForgeCacheCoordinator(store1);
      const pf = openedForge(fakeForge({ client: { cacheContextKey: () => ctx, list, item, prDiff } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, coordinator: coord, swr: true, now: clock.now });

      await cached.list!();
      await cached.item!('issue', 10);
      await cached.item!('issue', 20);
      await cached.prDiff!(5);

      const scopedKey = resolveForgeCacheContext(pf, repoRoot).key;
      // Single-item 404 drops only that item (`item: null` and `ForgePrNotFoundError`), keeping item 20.
      const missingItem = await cached.item!('issue', 10, { refresh: true });
      expect(missingItem).toEqual({ available: true, item: null });
      expect(store1.get({ contextKey: scopedKey, forgeId: 'fake', method: 'item', argsKey: 'issue:10' })).toBeUndefined();
      expect(store1.get({ contextKey: scopedKey, forgeId: 'fake', method: 'item', argsKey: 'issue:20' })).toBeDefined();

      await expect(cached.prDiff!(5, { refresh: true })).rejects.toThrow(ForgePrNotFoundError);
      expect(store1.get({ contextKey: scopedKey, forgeId: 'fake', method: 'prDiff', argsKey: '5' })).toBeUndefined();

      // Start background refresh of list, then hit 401 auth failure on item 20 -> evicts whole context
      // AND cancels late in-flight list read so resolving it afterwards CANNOT repopulate disk!
      clock.advance(SWR_COOLDOWN_MS + 1_000);
      await cached.list!(); // starts `lateList` in background
      const unauth = await cached.item!('issue', 20, { refresh: true });
      expect(unauth).toEqual({ available: false, reason: 'HTTP 401: Bad credentials' });

      lateList.resolve(makeListData('Leaked After Eviction'));
      await coord.waitForBackgroundRefreshes();

      expect(store1.get({ contextKey: scopedKey, forgeId: 'fake', method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: null, prsCursor: null, issuesDone: false, prsDone: false }) })).toBeUndefined();
      expect(store1.get({ contextKey: scopedKey, forgeId: 'fake', method: 'item', argsKey: 'issue:20' })).toBeUndefined();
      store1.close();

      // Confirmed absent after restart.
      const store2 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      expect(store2.stats().diskRowCount).toBe(0);
    });
  });

  it.each(['branchPushed', 'mergePR', 'readyPR', 'evict'] as const)('rejects late live writes after %s across wrappers', async (action) => {
    const store = trackStore(new ForgeCacheStore({ home }));
    const coord = new ForgeCacheCoordinator(store);
    const slow = deferred<ForgePrMergeStateResult>();
    const pf = openedForge(fakeForge({ client: {
      prMergeState: () => slow.promise,
      readyPR: async () => makeMergeState(SHA_2, false),
      mergePR: async () => ({ merged: true, number: 42, method: 'squash', mergeCommitSha: SHA_1, url: 'https://example.com/pull/42' }),
    } }), repoRoot, FAKE_FORGE_REMOTE);
    const read = wrapWriteThroughLiveProjectForge(pf, repoRoot, coord).client.prMergeState!(42);
    const writer = wrapWriteThroughLiveProjectForge(pf, repoRoot, coord).client;
    const contextKey = resolveForgeCacheContext(pf, repoRoot).key;
    if (action === 'evict') coord.evictContext(contextKey);
    if (action === 'branchPushed') writer.branchPushed!([42]);
    if (action === 'mergePR') await writer.mergePR!(42, { method: 'squash', expectedHeadSha: SHA_1 });
    if (action === 'readyPR') await writer.readyPR!(42, { expectedHeadSha: SHA_1, expectedHeadRef: 'cez/feat' });
    slow.resolve(makeMergeState());
    await read;
    const row = store.get({ contextKey, forgeId: 'fake', method: 'prMergeState', argsKey: '42' });
    if (action === 'readyPR') expect(JSON.parse(row!.payloadJson)).toEqual(makeMergeState(SHA_2, false));
    else expect(row).toBeUndefined();
  });

  function httpReader(client: Partial<ForgeProjectClient>) {
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    runStores.push(store);
    const app = createApp({ home, repoRoot, store, manager, version: 'test',
      projectForge: projectForgeOf(fakeForge({ client }), FAKE_FORGE_REMOTE),
      forgeCacheStore: trackStore(new ForgeCacheStore({ home })),
    });
    return (path: string) => apiRequest(app, `/api/v1/github/${path}`);
  }

  it.each(['branchPushed', 'evict', 'switch'] as const)('rejects a superseded HTTP merge preview after %s', async (action) => {
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    runStores.push(store);
    const forgeCache = new ForgeCacheCoordinator(trackStore(new ForgeCacheStore({ home })));
    const started = deferred<void>();
    const slow = deferred<ForgePrMergeStateResult>();
    let key = 'account-a';
    const prMergeState = vi.fn().mockImplementationOnce(() => {
      started.resolve(undefined);
      return slow.promise;
    }).mockResolvedValue(makeMergeState(SHA_2, false));
    const forge = fakeForge({ client: { prMergeState, cacheContextKey: () => ({ key, persistOnDisk: true }) } });
    const pf = openedForge(forge, repoRoot, FAKE_FORGE_REMOTE);
    const app = createApp({ home, repoRoot, store, manager, version: 'test', forgeCache,
      projectForge: projectForgeOf(forge, FAKE_FORGE_REMOTE) });
    const path = '/api/v1/github/prs/42/merge-state';
    const pending = apiRequest(app, action === 'evict' ? path : `${path}?refresh=1`);
    await started.promise;
    if (action === 'branchPushed') wrapWriteThroughLiveProjectForge(pf, repoRoot, forgeCache).client.branchPushed!([42]);
    if (action === 'evict') forgeCache.evictContext(resolveForgeCacheContext(pf, repoRoot).key);
    if (action === 'switch') key = 'account-b';
    slow.resolve(makeMergeState());
    const preview = await (await pending).json();
    expect(preview).toMatchObject({ available: false });
    expect(preview).not.toHaveProperty('mergeState');
    expect(preview).not.toHaveProperty('sync.status', 'fresh');
    expect(await (await apiRequest(app, path)).json()).toMatchObject({ sync: { status: 'fresh' }, mergeState: { headSha: SHA_2, canMerge: false } });
  });

  it.each(['account', 'retained', 'fetched', 'eviction', 'partial', 'overlap'] as const)('checks the whole foreground ref snapshot: %s', async (action) => {
    const coordinator = new ForgeCacheCoordinator(trackStore(new ForgeCacheStore({ home })));
    let key = 'account-a';
    const started = deferred<void>();
    const slow = deferred<GithubRefStatusData>();
    const first = { available: true, prs: { 42: 'open' }, issues: {}, conflicts: [42], recheckAfterMs: 60000 };
    const refStatus = vi.fn().mockResolvedValueOnce(first).mockImplementationOnce(() => {
      started.resolve(undefined);
      return slow.promise;
    }).mockResolvedValue({ ...first, prs: { 42: 'merged', 7: 'open' }, conflicts: [] });
    const pf = openedForge(fakeForge({ client: { refStatus, cacheContextKey: () => ({ key, persistOnDisk: true }) } }), repoRoot, FAKE_FORGE_REMOTE);
    const cached = new CachedForgeClient({ projectForge: pf, repoRoot, coordinator });
    await cached.refStatus!({ prs: [42] });
    const read = () => cached.refStatus!({ prs: [42, 7] });
    const pending = observeForgeSync(read);
    await started.promise;
    if (action === 'account') key = 'account-b';
    if (action === 'retained') cached.branchPushed!([42]);
    if (action === 'fetched') cached.branchPushed!([7]);
    if (action === 'eviction') coordinator.evictContext(resolveForgeCacheContext(pf, repoRoot).key);
    if (action === 'overlap') await cached.refStatus!({ prs: [42, 7] }, { refresh: true });
    slow.resolve({ available: true, prs: action === 'partial' ? {} : { 7: 'open' }, issues: {}, recheckAfterMs: 60000 });
    const response = await pending;
    if (action === 'partial') {
      expect(response).toMatchObject({ value: first, sync: { status: 'fresh' } });
    } else {
      expect(response.value.available).toBe(false);
      expect(response.value).not.toHaveProperty('prs');
      expect(response.sync).toBeUndefined();
      expect(await read()).toMatchObject({ available: true, prs: { 7: 'open' } });
    }
  });

  it('does not rejoin an old ref flight after a newer overlapping claim', async () => {
    const slow = deferred<GithubRefStatusData>();
    const result = { available: true, prs: { 42: 'merged' }, issues: {}, conflicts: [], recheckAfterMs: null };
    const refStatus = vi.fn().mockImplementationOnce(() => slow.promise).mockResolvedValue(result);
    const pf = openedForge(fakeForge({ client: { refStatus } }), repoRoot, FAKE_FORGE_REMOTE);
    const cached = new CachedForgeClient({ projectForge: pf, repoRoot, store: trackStore(new ForgeCacheStore({ home })) });
    const read = (prs: number[]) => cached.refStatus!({ prs }, { refresh: true });
    const first = read([42]);
    await read([42, 7]);
    const last = read([42]);
    slow.resolve({ available: true, prs: { 42: 'open' }, issues: {}, recheckAfterMs: 60000 });
    expect(await last).toMatchObject(result);
    expect(refStatus).toHaveBeenCalledTimes(3);
    expect((await first).available).toBe(false);
  });

  it('drops cached status for a batch first mounted after a list refresh', async () => {
    const result = { available: true, issues: {}, recheckAfterMs: null };
    const refStatus = vi.fn().mockResolvedValueOnce({ ...result, prs: { 42: 'open' } })
      .mockResolvedValue({ ...result, prs: { 42: 'merged' } });
    const client = { refStatus, list: async () => makeListData('Updated') };
    const projectForge = openedForge(fakeForge({ client }), repoRoot, FAKE_FORGE_REMOTE);
    const cached = new CachedForgeClient({ projectForge, repoRoot, store: trackStore(new ForgeCacheStore({ home })) });
    const read = () => cached.refStatus!({ prs: [42] });
    expect(await read()).toMatchObject({ prs: { 42: 'open' } });
    await cached.list!({ limit: 50 });
    expect(await read()).toMatchObject({ prs: { 42: 'open' } });
    await cached.list!({ limit: 50, refresh: true });
    expect(await read()).toMatchObject({ prs: { 42: 'merged' } });
  });

  it('forces checks and search through both cache layers without changing the key', async () => {
    const checks = vi.fn().mockResolvedValue({ available: true, checks: {} });
    const searchItems = vi.fn().mockResolvedValue({ available: true, items: [] });
    const read = httpReader({ checks, searchItems });
    for (const path of ['checks?prs=42', 'search?kind=pr&q=test&limit=2']) {
      for (const suffix of ['', '&refresh=1', '']) expect(await (await read(path + suffix)).json()).toMatchObject({ available: true });
    }
    expect(checks.mock.calls).toEqual(Array(2).fill([[42], { refresh: true }]));
    expect(searchItems.mock.calls).toEqual(Array(2).fill(['pr', 'test', { limit: 2, refresh: true }]));
  });

  it.each([
    ['offline', false, 'stale'], ['offline', true, 'stale'],
    ['429 rate limit', false, 'rate-limited'], ['429 rate limit', true, 'rate-limited'],
    ['HTTP 403 forbidden', false, 'evict'], ['HTTP 401 unauthorized', true, 'evict'],
  ] as const)('forces ref-status Retry: %s (throw=%s)', async (reason, throws, status) => {
    const good = { available: true, prs: { 42: 'open' }, issues: {}, conflicts: [42], recheckAfterMs: 60000 };
    const refStatus = vi.fn().mockResolvedValueOnce(good).mockImplementationOnce(async () => {
      if (throws) throw new Error(reason);
      return { available: false, reason, recheckAfterMs: null };
    }).mockResolvedValue({ ...good, conflicts: [] });
    const read = httpReader({ refStatus });
    const path = 'ref-status?prs=42';
    expect(await (await read(path)).json()).toMatchObject(good);
    const response = await read(`${path}&refresh=1`);
    expect(refStatus).toHaveBeenCalledTimes(2);
    expect(refStatus).toHaveBeenLastCalledWith({ prs: [42], issues: [] }, { refresh: true });
    if (status === 'evict') {
      const denied = await response.json();
      expect(denied).toMatchObject({ available: false });
      expect(denied).not.toHaveProperty('conflicts');
    } else {
      expect(await response.json()).toMatchObject({ ...good, sync: { status, error: reason, ...(status === 'rate-limited' && { retryAfter: expect.any(String) }) } });
      expect(await (await read(path)).json()).toMatchObject({ ...good, sync: { status } });
      expect(refStatus).toHaveBeenCalledTimes(2);
    }
    expect(await (await read(status === 'evict' ? path : `${path}&refresh=1`)).json()).toMatchObject({ conflicts: [], sync: { status: 'fresh' } });
    expect(refStatus).toHaveBeenCalledTimes(3);
  });

  describe('Explicit fresh-TTL mode and rebuildability (Structural check 3)', () => {
    it('keeps prMergeState live-only in fresh-TTL mode, preserves missing optional methods, and recovers from corrupt/read-only cache', async () => {
      const clock = makeClock();
      const prMergeState = vi.fn<NonNullable<ForgeProjectClient['prMergeState']>>()
        .mockResolvedValueOnce(makeMergeState(SHA_1, true))
        .mockResolvedValueOnce(makeMergeState(SHA_2, false));
      const list = vi.fn<NonNullable<ForgeProjectClient['list']>>()
        .mockResolvedValueOnce(makeListData('v1'))
        .mockResolvedValueOnce(makeListData('v2'));

      const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const pf = openedForge(fakeForge({ client: { list, prMergeState } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, store, swr: false, now: clock.now });

      // Optional methods absent on underlying client stay undefined.
      expect(cached.prDiff).toBeUndefined();
      expect(cached.searchItems).toBeUndefined();

      // prMergeState is strictly live-only when swr:false.
      expect((await cached.prMergeState!(42)).available).toBe(true);
      const secondMerge = await cached.prMergeState!(42);
      expect(secondMerge.available && secondMerge.mergeState.headSha).toBe(SHA_2);
      expect(prMergeState).toHaveBeenCalledTimes(2);

      // Fresh-TTL caches list within 60s, then awaits live refresh on expiry.
      expect((await cached.list!()).issues[0]?.title).toBe('v1');
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ refresh: true }));
      expect((await cached.list!()).issues[0]?.title).toBe('v1');
      expect(list).toHaveBeenCalledTimes(1);

      // Corrupt forge-cache.db on disk -> rebuilds cleanly without throwing.
      const dbPath = forgeCacheDbPath(home);
      writeFileSync(dbPath, 'not-a-valid-sqlite-database-file');
      expect((await cached.list!()).issues[0]?.title).toBe('v2');
      expect(list).toHaveBeenCalledTimes(2);

      // Read-only home.cache degrades quietly to in-memory cache.
      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        const roHome = Home.sandbox(join(tempDir, 'ro-home'));
        mkdirSync(roHome.cache, { recursive: true });
        chmodSync(roHome.cache, 0o500);
        const warnings: string[] = [];
        const roStore = trackStore(new ForgeCacheStore({ home: roHome, now: clock.now, onWarning: (m) => warnings.push(m) }));
        const roCached = new CachedForgeClient({ projectForge: pf, repoRoot, store: roStore, swr: true, now: clock.now });
        list.mockResolvedValueOnce(makeListData('ro-memory'));
        expect((await roCached.list!()).issues[0]?.title).toBe('ro-memory');
        expect((await roCached.list!()).issues[0]?.title).toBe('ro-memory');
        expect(warnings.length).toBeGreaterThanOrEqual(1);
        chmodSync(roHome.cache, 0o700);
      }
    });
  });

  describe('Remote-host HTTP-only SWR convergence and warm runs-index boot (Structural check 4)', () => {
    it.each(['list', 'refStatus'] as const)('shares one %s timestamp across cold, coalesced and warm reads', async (method) => {
      let tick = 1_700_000_000_000;
      const now = () => ++tick;
      const list = vi.fn(async () => makeListData('shared'));
      const refStatus = vi.fn(async () => ({ available: true, prs: { 42: 'open' }, issues: {}, recheckAfterMs: 60_000 } as const));
      const projectForge = openedForge(fakeForge({ client: { list, refStatus } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge, repoRoot, store: trackStore(new ForgeCacheStore({ home, now })), now });
      const read = () => observeForgeSync<unknown>(() => method === 'list' ? cached.list!() : cached.refStatus!({ prs: [42] }));
      const [cold, joined] = await Promise.all([read(), read()]);
      const warm = await read();
      expect(method === 'list' ? list : refStatus).toHaveBeenCalledTimes(1);
      expect(warm.sync).toEqual({ status: 'fresh', syncedAt: expect.any(String) });
      expect([cold.sync, joined.sync]).toEqual([warm.sync, warm.sync]);
    });

    it.each([false, true])('reports the oldest row when merging warm and new refs (swr=%s)', async (swr) => {
      const clock = makeClock();
      const refStatus = vi.fn().mockResolvedValueOnce({ available: true, prs: { 42: 'open' }, issues: {}, recheckAfterMs: 60_000 })
        .mockResolvedValueOnce({ available: true, prs: {}, issues: { 7: 'open' }, recheckAfterMs: 60_000 });
      const projectForge = openedForge(fakeForge({ client: { refStatus } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge, repoRoot, store: trackStore(new ForgeCacheStore({ home, now: clock.now })), now: clock.now, swr });
      const first = await observeForgeSync(() => cached.refStatus!({ prs: [42] }));
      clock.advance(1000);
      const mixed = await observeForgeSync(() => cached.refStatus!({ prs: [42], issues: [7] }));
      expect(mixed.value).toMatchObject({ prs: { 42: 'open' }, issues: { 7: 'open' } });
      expect(mixed.sync).toEqual(first.sync);
    });

    it('keeps explicit fresh-TTL HTTP reads on the 60s TTL and preview live', async () => {
      const clock = makeClock();
      const list = vi.fn().mockResolvedValueOnce(makeListData('first')).mockResolvedValueOnce(makeListData('second'));
      const prMergeState = vi.fn().mockResolvedValueOnce(makeMergeState(SHA_1, true)).mockResolvedValueOnce(makeMergeState(SHA_2, false));
      const runStore = RunStore.open(join(repoRoot, '.ai/squawk'));
      runStores.push(runStore);
      const app = createApp({
        home, repoRoot, store: runStore, manager, version: '0.0.0-test',
        projectForge: projectForgeOf(fakeForge({ client: { list, prMergeState } }), FAKE_FORGE_REMOTE),
        forgeCacheSwr: false, forgeCacheStore: trackStore(new ForgeCacheStore({ home, now: clock.now })), forgeCacheNow: clock.now,
      });
      const read = async (path = '') => (await apiRequest(app, `/api/v1/github${path}`)).json();
      expect(await read()).toMatchObject({ issues: [{ title: 'first' }], sync: { status: 'fresh' } });
      clock.advance(59_999);
      expect(await read()).toMatchObject({ issues: [{ title: 'first' }], sync: { status: 'fresh' } });
      expect(list).toHaveBeenCalledTimes(1);
      clock.advance(1);
      expect(await read()).toMatchObject({ issues: [{ title: 'second' }], sync: { status: 'fresh' } });
      expect(await read('/prs/42/merge-state')).toMatchObject({ mergeState: { headSha: SHA_1 } });
      expect(await read('/prs/42/merge-state')).toMatchObject({ mergeState: { headSha: SHA_2 } });
      expect(prMergeState.mock.calls).toEqual([[42, { refresh: true }], [42, { refresh: true }]]);
    });

    it('scopes conflicts to requested PR rows and clears a saved mark only on an explicit list', async () => {
      const base = { available: true, issues: {}, recheckAfterMs: 60_000 };
      const refStatus = vi.fn().mockResolvedValueOnce({ ...base, prs: { 42: 'ready', 43: 'open' }, conflicts: [42, 43] })
        .mockResolvedValueOnce({ ...base, prs: { 42: 'open', 44: 'open' } })
        .mockResolvedValueOnce({ ...base, prs: { 42: 'ready' }, conflicts: [] });
      const projectForge = openedForge(fakeForge({ client: { refStatus } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge, repoRoot, store: trackStore(new ForgeCacheStore({ home })) });
      await cached.refStatus!({ prs: [42, 43] });
      await cached.refStatus!({ prs: [42, 44] }, { refresh: true });
      expect(cached.cachedRefStatuses!([44])).toStrictEqual({ prs: { 44: 'open' }, issues: {} });
      expect(cached.cachedRefStatuses!([42, 44])).toEqual({ prs: { 42: 'open', 44: 'open' }, issues: {}, conflicts: [42] });
      await cached.refStatus!({ prs: [42] }, { refresh: true });
      expect(cached.cachedRefStatuses!([42])).toEqual({ prs: { 42: 'ready' }, issues: {}, conflicts: [] });
      expect(cached.cachedRefStatuses!([43])).toMatchObject({ conflicts: [43] });
    });

    it('converges refreshing -> fresh over plain HTTP with zero WebSockets, handles stale/rate-limited fallbacks, and warms runs-index on restart', async () => {
      const clock = makeClock();
      const retryAfter = new Date(clock.now() + 90_000).toISOString();
      const bgRefresh = deferred<GithubData>();
      const list = vi.fn<NonNullable<ForgeProjectClient['list']>>()
        .mockResolvedValueOnce(makeListData('Initial Title'))
        .mockImplementationOnce(() => bgRefresh.promise)
        .mockResolvedValueOnce({ available: false, reason: 'HTTP 503 Service Unavailable', issues: [], prs: [] })
        .mockRejectedValueOnce(new ForgeRateLimitedError('API rate limit exceeded', clock.now() + 90_000));
      const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
        .mockResolvedValueOnce({ available: true, prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42], recheckAfterMs: 60_000 })
        .mockResolvedValueOnce({ available: false, reason: 'upstream timeout', recheckAfterMs: 300_000 });
      const prMergeState = vi.fn<NonNullable<ForgeProjectClient['prMergeState']>>()
        .mockResolvedValueOnce(makeMergeState(SHA_1, true))
        .mockResolvedValueOnce(makeMergeState(SHA_2, true));

      mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
      const runStore = RunStore.open(join(repoRoot, '.ai/squawk'));
      runStores.push(runStore);
      const run = runStore.createRun({ title: 'Cached chip', workflow: 'build', task: 't', steps: [] });
      runStore.updateRun(run.id, { pullRequestUrl: 'https://git.example.com/o/r/pulls/42', issueNumber: 7 });
      await registerProject(repoRoot, undefined, home);

      const forgeDef = fakeForge({ client: { cacheContextKey: () => ({ key: 'acct-boot', persistOnDisk: true }), list, refStatus, prMergeState } });
      const store1 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const coord1 = new ForgeCacheCoordinator(store1);
      const app1 = createApp({
        home, repoRoot, store: runStore, manager, version: '0.0.0-test',
        projectForge: projectForgeOf(forgeDef, FAKE_FORGE_REMOTE),
        forgeCache: coord1, forgeCacheNow: clock.now,
      });

      // 1. Cold miss -> fresh.
      const coldRes = await apiRequest(app1, '/api/v1/github');
      expect(coldRes.status).toBe(200);
      expect(coldRes.headers.has('X-Squawk-Forge-Sync')).toBe(false);
      expect(await coldRes.json()).toMatchObject({ available: true, sync: { status: 'fresh' }, issues: [{ title: 'Initial Title' }] });
      expect(list).toHaveBeenCalledTimes(1);

      // 2. Warm within 20s cooldown -> fresh with 0 upstream calls.
      clock.advance(10_000);
      const warmRes = await apiRequest(app1, '/api/v1/github');
      expect(await warmRes.json()).toMatchObject({ sync: { status: 'fresh' } });
      expect(list).toHaveBeenCalledTimes(1);

      // 3. Past 20s cooldown -> immediate HTTP 200 with cached payload + refreshing + singleflight.
      clock.advance(15_000);
      const [r1, r2] = await Promise.all([apiRequest(app1, '/api/v1/github'), apiRequest(app1, '/api/v1/github')]);
      expect(await r1.json()).toMatchObject({ available: true, sync: { status: 'refreshing', pollAfterMs: 1500 }, issues: [{ title: 'Initial Title' }] });
      expect(await r2.json()).toMatchObject({ sync: { status: 'refreshing' } });
      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ refresh: true }));

      // 4. Background refresh settles -> plain HTTP poll observes fresh updated payload (zero WebSockets).
      bgRefresh.resolve(makeListData('Updated Title'));
      await coord1.waitForBackgroundRefreshes();
      const converged = await apiRequest(app1, '/api/v1/github');
      expect(await converged.json()).toMatchObject({ available: true, sync: { status: 'fresh' }, issues: [{ title: 'Updated Title' }] });

      // 5. Transient background failure -> preserves last good payload and reports stale.
      clock.advance(SWR_COOLDOWN_MS + 1_000);
      const trigErr = await apiRequest(app1, '/api/v1/github');
      expect(await trigErr.json()).toMatchObject({ sync: { status: 'refreshing' } });
      await coord1.waitForBackgroundRefreshes();
      const staleRes = await apiRequest(app1, '/api/v1/github');
      expect(await staleRes.json()).toMatchObject({ available: true, sync: { status: 'stale', error: 'HTTP 503 Service Unavailable' }, issues: [{ title: 'Updated Title' }] });

      // 6. Rate-limit background failure -> preserves last good payload and reports rate-limited + retryAfter.
      clock.advance(SWR_COOLDOWN_MS + 1_000);
      await apiRequest(app1, '/api/v1/github');
      await coord1.waitForBackgroundRefreshes();
      const rlRes = await apiRequest(app1, '/api/v1/github');
      expect(await rlRes.json()).toMatchObject({ available: true, sync: { status: 'rate-limited', retryAfter }, issues: [{ title: 'Updated Title' }] });

      // 7. prMergeState SWR preview at shipped defaults.
      const ms1 = await apiRequest(app1, '/api/v1/github/prs/42/merge-state');
      expect(await ms1.json()).toMatchObject({ sync: { status: 'fresh' } });
      clock.advance(SWR_COOLDOWN_MS + 1_000);
      const ms2 = await apiRequest(app1, '/api/v1/github/prs/42/merge-state');
      expect(await ms2.json()).toMatchObject({ sync: { status: 'refreshing' } });
      await coord1.waitForBackgroundRefreshes();
      const ms3 = await apiRequest(app1, '/api/v1/github/prs/42/merge-state');
      expect(await ms3.json()).toMatchObject({ sync: { status: 'fresh' }, mergeState: { headSha: SHA_2 } });

      // 8. refStatus preserves conflicts on fresh & stale fallback; survives server restart for runs-index boot!
      const ref1 = await apiRequest(app1, '/api/v1/github/ref-status?prs=42&issues=7');
      expect(await ref1.json()).toMatchObject({ sync: { status: 'fresh' }, available: true, prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42] });

      clock.advance(SWR_COOLDOWN_MS + 1_000);
      await apiRequest(app1, '/api/v1/github/ref-status?prs=42&issues=7');
      await coord1.waitForBackgroundRefreshes();
      const refStale = await apiRequest(app1, '/api/v1/github/ref-status?prs=42&issues=7');
      expect(await refStale.json()).toMatchObject({ sync: { status: 'stale' }, available: true, prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42] });
      store1.close();

      // Simulate cold server restart: new ForgeCacheStore + new app with a refStatus spy that MUST NOT be called.
      const coldRefSpy = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>();
      const store2 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const app2 = createApp({
        home, repoRoot, store: runStore, manager, version: '0.0.0-test',
        projectForge: projectForgeOf(fakeForge({ client: { cacheContextKey: () => ({ key: 'acct-boot', persistOnDisk: true }), refStatus: coldRefSpy } }), FAKE_FORGE_REMOTE),
        forgeCacheStore: store2, forgeCacheNow: clock.now,
      });
      const indexRes = await apiRequest(app2, '/api/v1/workspace/runs-index');
      expect(indexRes.status).toBe(200);
      const indexBody = (await indexRes.json()) as { referenceStatuses: Record<string, { prs: Record<number, string>; issues: Record<number, string> }> };
      const projectStatuses = Object.values(indexBody.referenceStatuses)[0];
      expect(projectStatuses).toEqual({ prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42] });
      expect(coldRefSpy).not.toHaveBeenCalled();

      // Unknown local auth identity (`persistOnDisk: false`) fails closed on boot runs-index too.
      const unauthApp = createApp({
        home, repoRoot, store: runStore, manager, version: '0.0.0-test',
        projectForge: projectForgeOf(
          fakeForge({ client: { cacheContextKey: () => ({ key: 'acct-boot', persistOnDisk: false }), refStatus: coldRefSpy } }),
          FAKE_FORGE_REMOTE,
        ),
        forgeCacheStore: store2, forgeCacheNow: clock.now,
      });
      const unauthIndex = (await (await apiRequest(unauthApp, '/api/v1/workspace/runs-index')).json()) as { referenceStatuses: Record<string, unknown> };
      expect(unauthIndex.referenceStatuses).toEqual({});
    });

    it('returns rate-limited immediately without calling upstream when pausedUntil is active', async () => {
      const clock = makeClock();
      const list = vi.fn(async () => makeListData('Cached'));
      const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      let pauseUntil: number | undefined;
      const pf = openedForge(fakeForge({ client: { list } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({
        projectForge: pf, repoRoot, store, swr: true, now: clock.now, pausedUntil: () => pauseUntil,
      });

      await cached.list!();
      clock.advance(SWR_COOLDOWN_MS + 1_000);
      pauseUntil = clock.now() + 120_000;

      const { value, sync } = await observeForgeSync(() => cached.list!());
      expect(value.issues[0]?.title).toBe('Cached');
      expect(sync?.status).toBe('rate-limited');
      expect(sync?.retryAfter).toBe(new Date(pauseUntil).toISOString());
      expect(list).toHaveBeenCalledTimes(1);
    });

    it('guards overlapping refStatus batches by per-number ownership, discards mid-flight context-switch writes, and preserves class prototype clients', async () => {
      const clock = makeClock();
      const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const coord = new ForgeCacheCoordinator(store);

      // B1: overlapping refStatus batches — slower [42] must not overwrite newer [42, 7].
      const slow42 = deferred<import('@open-mercato/cezar-contract/github').GithubRefStatusData>();
      const fast42And7 = deferred<import('@open-mercato/cezar-contract/github').GithubRefStatusData>();
      const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
        .mockImplementationOnce(() => slow42.promise)
        .mockImplementationOnce(() => fast42And7.promise);
      const pf = openedForge(fakeForge({ client: { refStatus } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, coordinator: coord, swr: false, now: clock.now });

      const p1 = cached.refStatus!({ prs: [42] });
      const p2 = cached.refStatus!({ prs: [42, 7] });
      fast42And7.resolve({ available: true, prs: { 42: 'merged', 7: 'open' }, issues: {}, conflicts: [], recheckAfterMs: 60_000 });
      await p2;
      slow42.resolve({ available: true, prs: { 42: 'open' }, issues: {}, conflicts: [42], recheckAfterMs: 60_000 });
      await p1;

      const ctxKey = resolveForgeCacheContext(pf, repoRoot).key;
      const stored42 = JSON.parse(store.get({ contextKey: ctxKey, forgeId: 'fake', method: 'refStatus', argsKey: '42' })!.payloadJson);
      expect(stored42.status).toBe('merged');

      // C1 + D1: class-based ForgeProjectClient with prototype methods & #private state, plus mid-flight account switch.
      let activeAccount = 'ctx-acct-a';
      const inflightMergeState = deferred<ForgePrMergeStateResult>();
      class PrototypeForgeClient implements ForgeProjectClient {
        readonly #label = 'proto-ok';
        cacheContextKey(): ForgeCacheContextKey { return { key: activeAccount, persistOnDisk: true }; }
        async detect() { return { available: true, reason: this.#label }; }
        webUrl(_kind: 'repo' | 'issue' | 'pr' | 'branch' | 'commit', ref: string | number) { return `https://git.example.com/o/r/${ref}`; }
        async createPullRequest() { return { ok: true as const, url: 'https://git.example.com/o/r/pulls/9' }; }
        async pullRequestComments() { return { available: true as const, comments: [] }; }
        async refStatus() { return { available: true as const, prs: { 42: this.#label === 'proto-ok' ? 'merged' as const : 'open' as const }, issues: {}, conflicts: [], recheckAfterMs: null }; }
        prMergeState() { return inflightMergeState.promise; }
      }
      const protoForge = { ...fakeForge(), open: () => new PrototypeForgeClient() };
      const wrappedLive = wrapWriteThroughLiveProjectForge(openedForge(protoForge, repoRoot, FAKE_FORGE_REMOTE), repoRoot, coord, clock.now);

      // D1: prototype methods & private fields work through live write-through wrapper, absent optional methods stay undefined.
      expect(await wrappedLive.client.detect()).toEqual({ available: true, reason: 'proto-ok' });
      expect(await wrappedLive.client.refStatus!({ prs: [42] })).toMatchObject({ available: true, prs: { 42: 'merged' } });
      expect(wrappedLive.client.prDiff).toBeUndefined();

      // C1: account switches while live prMergeState is in flight -> observation must NOT be persisted under the new account.
      const ctxBefore = resolveForgeCacheContext(wrappedLive, repoRoot).key;
      const pendingMerge = wrappedLive.client.prMergeState!(42, { refresh: true });
      activeAccount = 'ctx-acct-b';
      const ctxAfter = resolveForgeCacheContext(wrappedLive, repoRoot).key;
      inflightMergeState.resolve(makeMergeState(SHA_1, true));
      expect((await pendingMerge).available).toBe(true);
      expect(store.get({ contextKey: ctxAfter, forgeId: 'fake', method: 'prMergeState', argsKey: '42' })).toBeUndefined();
      expect(store.get({ contextKey: ctxBefore, forgeId: 'fake', method: 'prMergeState', argsKey: '42' })).toBeUndefined();

      // Plugin-supplied account-only key is still namespaced by repo/checkout, sync throws preserve ForgeRateLimitedError,
      // branchPushed invalidates even without a plugin hook, and evicted contexts suppress raw.cachedRefStatuses fallback.
      const repoA = openedForge(fakeForge({ client: { cacheContextKey: () => ({ key: 'acct-shared', persistOnDisk: true }) } }), join(tempDir, 'a'), FAKE_FORGE_REMOTE);
      const repoB = openedForge(fakeForge({ client: { cacheContextKey: () => ({ key: 'acct-shared', persistOnDisk: true }) } }), join(tempDir, 'b'), { ...FAKE_FORGE_REMOTE, repo: 'r2' });
      expect(resolveForgeCacheContext(repoA, join(tempDir, 'a')).key).not.toBe(resolveForgeCacheContext(repoB, join(tempDir, 'b')).key);

      const evictedFetch = deferred<void>();
      const syncThrowPf = openedForge(fakeForge({
        client: {
          list: () => { throw new ForgeRateLimitedError('sync limit', clock.now() + 30_000); },
          item: () => evictedFetch.promise.then(() => ({ available: false as const, reason: 'network timeout' })),
          cachedRefStatuses: () => ({ prs: { 42: 'ready' }, issues: {} }),
          readyPR: async () => ({ available: false, reason: 'reread failed' }),
        },
      }), repoRoot, FAKE_FORGE_REMOTE);
      const syncCached = new CachedForgeClient({ projectForge: syncThrowPf, repoRoot, coordinator: coord, swr: true, now: clock.now });
      await expect(syncCached.list!()).rejects.toThrow(ForgeRateLimitedError);
      const syncCtxKey = resolveForgeCacheContext(syncThrowPf, repoRoot).key;
      store.set({ contextKey: syncCtxKey, forgeId: 'fake', method: 'refStatus', argsKey: '42' }, {
        payloadJson: JSON.stringify({ number: 42, refType: 'pr', status: 'ready', conflicting: false, recheckAfterMs: 60_000 }),
        syncedAt: clock.now(),
      });
      syncCached.branchPushed!([42]);
      expect(store.get({ contextKey: syncCtxKey, forgeId: 'fake', method: 'refStatus', argsKey: '42' })).toBeUndefined();
      store.set({ contextKey: syncCtxKey, forgeId: 'fake', method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: null, prsCursor: null, issuesDone: false, prsDone: false }) }, {
        payloadJson: JSON.stringify(makeListData('Pre-ready')),
        syncedAt: clock.now(),
      });
      await syncCached.readyPR!(42, { expectedHeadSha: SHA_1, expectedHeadRef: 'cez/feat' });
      expect(store.get({ contextKey: syncCtxKey, forgeId: 'fake', method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: null, prsCursor: null, issuesDone: false, prsDone: false }) })).toBeUndefined();
      store.set({ contextKey: syncCtxKey, forgeId: 'fake', method: 'item', argsKey: 'issue:10' }, {
        payloadJson: JSON.stringify({ available: true, item: makeListData('Secret').issues[0]! }),
        syncedAt: clock.now(),
      });
      const evictedRefresh = syncCached.item!('issue', 10, { refresh: true });
      coord.evictContext(syncCtxKey);
      evictedFetch.resolve(undefined);
      expect((await evictedRefresh).available).toBe(false);
      expect(syncCached.cachedRefStatuses!([42])).toEqual({ prs: {}, issues: {} });
    });

    it('invalidates pre-restart disk rows via lazy store, page-1 refresh dependents, and fail-closed eviction overflow', async () => {
      const clock = makeClock();
      const store1 = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const coord1 = new ForgeCacheCoordinator(store1);
      const pf1 = openedForge(fakeForge({
        client: {
          list: vi.fn(async () => makeListData('Before Restart')),
          refStatus: vi.fn(async () => ({ available: true as const, prs: { 42: 'ready' as const }, issues: {}, conflicts: [], recheckAfterMs: 60_000 })),
        },
      }), repoRoot, FAKE_FORGE_REMOTE);
      const cached1 = new CachedForgeClient({ projectForge: pf1, repoRoot, coordinator: coord1, swr: false, now: clock.now });
      await cached1.list!();
      await cached1.refStatus!({ prs: [42] });
      store1.close();

      // Restart with an UNOPENED lazy coordinator: live mutation before first read must open & evict disk rows,
      // and live refStatus reads must write through to override older disk statuses without overwriting newer mutations.
      const lazyCoord = new ForgeCacheCoordinator(() => trackStore(new ForgeCacheStore({ home, now: clock.now })));
      const listAfter = vi.fn(async () => makeListData('After Push'));
      const slowLiveRef = deferred<GithubRefStatusData>();
      const liveRefStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
        .mockResolvedValueOnce({ available: true, prs: { 42: 'open' }, issues: {}, conflicts: [], recheckAfterMs: 60_000 })
        .mockResolvedValueOnce({ available: true, prs: { 42: 'merged' }, issues: {}, conflicts: [], recheckAfterMs: null })
        .mockImplementationOnce(() => slowLiveRef.promise);
      const pf2 = openedForge(fakeForge({ client: { list: listAfter, refStatus: liveRefStatus } }), repoRoot, FAKE_FORGE_REMOTE);
      const live2 = wrapWriteThroughLiveProjectForge(pf2, repoRoot, lazyCoord, clock.now);
      expect(lazyCoord.hasOpenedStore()).toBe(false);
      live2.client.branchPushed!([42]);
      expect(lazyCoord.hasOpenedStore()).toBe(true);
      const cached2 = new CachedForgeClient({ projectForge: pf2, repoRoot, coordinator: lazyCoord, swr: false, now: clock.now });
      expect(cached2.cachedRefStatuses!([42])).toEqual({ prs: {}, issues: {} });
      expect((await cached2.list!()).issues[0]?.title).toBe('After Push');
      expect(listAfter).toHaveBeenCalledTimes(1);
      await cached2.refStatus!({ prs: [42] });
      await live2.client.refStatus!({ prs: [42] });
      expect(cached2.cachedRefStatuses!([42])).toEqual({ prs: { 42: 'merged' }, issues: {}, conflicts: [] });
      const pendingLiveRef = live2.client.refStatus!({ prs: [42] });
      live2.client.branchPushed!([42]);
      slowLiveRef.resolve({ available: true, prs: { 42: 'open' }, issues: {}, conflicts: [], recheckAfterMs: 60_000 });
      await pendingLiveRef;
      expect(cached2.cachedRefStatuses!([42])).toEqual({ prs: {}, issues: {} });

      // Explicit page-1 refresh invalidates cached later pages, cancels older in-flight page-2 writes, and evicts searchItems/checks.
      const inflightPage2 = deferred<GithubData>();
      const inflightDuringFail = deferred<GithubData>();
      const pagedList = vi.fn<NonNullable<ForgeProjectClient['list']>>()
        .mockResolvedValueOnce(makeListData('Page 1 v1'))
        .mockResolvedValueOnce(makeListData('Page 2 v1'))
        .mockImplementationOnce(() => inflightPage2.promise)
        .mockResolvedValueOnce(makeListData('Page 1 v2'))
        .mockResolvedValueOnce(makeListData('Page 2 v2'))
        .mockImplementationOnce(() => inflightDuringFail.promise)
        .mockResolvedValueOnce({ available: false, reason: 'network timeout', issues: [], prs: [] })
        .mockRejectedValueOnce(new ForgeRateLimitedError('rate limited', clock.now() + 30_000));
      const searchItems = vi.fn<NonNullable<ForgeProjectClient['searchItems']>>()
        .mockResolvedValueOnce({ available: true, items: makeListData('Search v1').issues })
        .mockResolvedValueOnce({ available: true, items: makeListData('Search v2').issues });
      const checks = vi.fn<NonNullable<ForgeProjectClient['checks']>>()
        .mockResolvedValueOnce({ available: true, checks: { 42: 'pending' } })
        .mockResolvedValueOnce({ available: true, checks: { 42: 'passing' } });
      const pf3 = openedForge(fakeForge({
        client: {
          cacheContextKey: () => ({ key: 'acct-refresh', persistOnDisk: true }),
          list: pagedList, searchItems, checks,
          cachedRefStatuses: () => ({ prs: { 42: 'ready' }, issues: {} }),
        },
      }), repoRoot, FAKE_FORGE_REMOTE);
      const cached3 = new CachedForgeClient({ projectForge: pf3, repoRoot, coordinator: lazyCoord, swr: false, now: clock.now });
      await cached3.list!({ limit: 30 });
      await cached3.list!({ limit: 30, issuesCursor: 'c1' });
      await cached3.searchItems!('pr', 'review-requested:@me');
      await cached3.checks!([42]);
      const stalePage2Flight = cached3.list!({ limit: 30, issuesCursor: 'c2' });
      expect((await cached3.list!({ limit: 30, refresh: true })).issues[0]?.title).toBe('Page 1 v2');
      inflightPage2.resolve(makeListData('Stale Page 2'));
      await stalePage2Flight;
      const firstCtx = resolveForgeCacheContext(pf3, repoRoot).key;
      expect(lazyCoord.store.get({ contextKey: firstCtx, forgeId: 'fake', method: 'list', argsKey: JSON.stringify({ limit: 30, issuesCursor: 'c2', prsCursor: null, issuesDone: false, prsDone: false }) })).toBeUndefined();
      expect((await cached3.list!({ limit: 30, issuesCursor: 'c1' })).issues[0]?.title).toBe('Page 2 v2');
      expect((await cached3.searchItems!('pr', 'review-requested:@me')).items[0]?.title).toBe('Search v2');
      expect(await cached3.checks!([42])).toEqual({ available: true, checks: { 42: 'passing' } });

      // Under swr:true, failed page-1 refresh preserves later pages, dependents, and concurrent in-flight page-2 writes.
      const swr3 = new CachedForgeClient({ projectForge: pf3, repoRoot, coordinator: lazyCoord, swr: true, now: clock.now });
      const livePage2 = swr3.list!({ limit: 30, issuesCursor: 'c3' });
      expect((await swr3.list!({ limit: 30, refresh: true })).issues[0]?.title).toBe('Page 1 v2');
      inflightDuringFail.resolve(makeListData('Page 2 Fresh'));
      await livePage2;
      expect((await swr3.list!({ limit: 30, issuesCursor: 'c3' })).issues[0]?.title).toBe('Page 2 Fresh');
      expect((await swr3.list!({ limit: 30, refresh: true })).issues[0]?.title).toBe('Page 1 v2');
      expect((await swr3.list!({ limit: 30, issuesCursor: 'c1' })).issues[0]?.title).toBe('Page 2 v2');
      expect((await swr3.searchItems!('pr', 'review-requested:@me')).items[0]?.title).toBe('Search v2');
      expect(await swr3.checks!([42])).toEqual({ available: true, checks: { 42: 'passing' } });
      expect(searchItems).toHaveBeenCalledTimes(2);
      expect(checks).toHaveBeenCalledTimes(2);

      // Eviction overflow (>256 evicted contexts) fails closed until a live observation reactivates the context.
      lazyCoord.evictContext(firstCtx);
      for (let i = 0; i < 270; i++) lazyCoord.evictContext(`other-evicted-${i}`);
      expect(cached3.cachedRefStatuses!([42])).toEqual({ prs: {}, issues: {} });
      lazyCoord.markContextActive(firstCtx);
      expect(cached3.cachedRefStatuses!([42])).toEqual({ prs: { 42: 'ready' }, issues: {} });
      lazyCoord.close();
    });

    it('forwards optional canonicalRepository and forgetRepository when present and omits them when absent', async () => {
      const store = trackStore(new ForgeCacheStore({ home }));
      const coordinator = new ForgeCacheCoordinator(store);
      const canonicalRepository = vi.fn(async (_signal?: AbortSignal) => ({ owner: 'acme', repo: 'renamed' }));
      const forgetRepository = vi.fn();

      const withMembers = openedForge(fakeForge({ client: { canonicalRepository, forgetRepository } }), repoRoot, FAKE_FORGE_REMOTE);
      const cached = new CachedForgeClient({ projectForge: withMembers, repoRoot, coordinator });
      const live = wrapWriteThroughLiveProjectForge(withMembers, repoRoot, coordinator).client;
      const controller = new AbortController();

      expect(await cached.canonicalRepository!(controller.signal)).toEqual({ owner: 'acme', repo: 'renamed' });
      expect(await live.canonicalRepository!(controller.signal)).toEqual({ owner: 'acme', repo: 'renamed' });
      expect(canonicalRepository).toHaveBeenNthCalledWith(1, controller.signal);
      expect(canonicalRepository).toHaveBeenNthCalledWith(2, controller.signal);
      cached.forgetRepository!();
      live.forgetRepository!();
      expect(forgetRepository).toHaveBeenCalledTimes(2);

      const withoutMembers = openedForge(fakeForge(), repoRoot, FAKE_FORGE_REMOTE);
      const cachedPlain = new CachedForgeClient({ projectForge: withoutMembers, repoRoot, coordinator });
      const livePlain = wrapWriteThroughLiveProjectForge(withoutMembers, repoRoot, coordinator).client;
      expect(cachedPlain.canonicalRepository).toBeUndefined();
      expect(cachedPlain.forgetRepository).toBeUndefined();
      expect(livePlain.canonicalRepository).toBeUndefined();
      expect(livePlain.forgetRepository).toBeUndefined();
      coordinator.close();
    });

    it('isolates all 8 cached read surfaces across live GH_TOKEN, hosts.yml, and git remote set-url switches', async () => {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
      execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/alpha.git'], { cwd: repoRoot });
      const ghConfigDir = join(tempDir, 'gh-config-iso');
      mkdirSync(ghConfigDir, { recursive: true });
      vi.stubEnv('GH_CONFIG_DIR', ghConfigDir);
      vi.stubEnv('GH_TOKEN', '');
      vi.stubEnv('GITHUB_TOKEN', '');
      vi.stubEnv('GH_HOST', '');

      const ghRemote = { host: 'github.com', owner: 'acme', repo: 'alpha' };
      const ghClient = githubForge.open({ repoRoot, remote: ghRemote });
      const clock = makeClock();
      const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));

      let label = 'A';
      const pf = openedForge(fakeForge({
        id: 'github',
        client: {
          cacheContextKey: () => ghClient.cacheContextKey!(),
          list: vi.fn(async () => makeListData(`List ${label}`)),
          // oxlint-disable-next-line cez/test-enum-literal -- GitHub item kind literal, not a wait kind
          item: vi.fn(async () => ({ available: true as const, item: { kind: 'pr' as const, number: 42, title: `Item ${label}`, author: label, createdAt: '2026-12-18T12:00:00.000Z', labels: [], url: 'https://github.com/acme/alpha/pull/42', comments: 0 } })),
          pullRequestComments: vi.fn(async () => ({ available: true as const, comments: [{ id: 1, author: label, createdAt: '2026-12-18T12:00:00.000Z', body: `Comment ${label}`, kind: 'comment' as const, url: 'https://github.com/acme/alpha/pull/42#c1' }] })),
          commentCounts: vi.fn(async () => ({ available: true as const, counts: { 42: label.charCodeAt(0) } })),
          checks: vi.fn(async () => ({ available: true as const, checks: { 42: label === 'A' ? 'passing' as const : 'failing' as const } })),
          refStatus: vi.fn(async () => ({ available: true as const, prs: { 42: label === 'A' ? 'open' as const : 'merged' as const }, issues: {}, conflicts: [], recheckAfterMs: 60_000 })),
          prDiff: vi.fn(async () => ({ available: true as const, number: 42, headSha: label === 'A' ? SHA_1 : SHA_2, files: [], additions: 0, deletions: 0, truncated: false })),
          prMergeState: vi.fn(async () => makeMergeState(label === 'A' ? SHA_1 : SHA_2, true)),
        },
      }), repoRoot, ghRemote);
      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, store, swr: false, now: clock.now });

      const readAll = async () => {
        const list = await cached.list!();
        const item = await cached.item!('pr', 42);
        const comments = await cached.pullRequestComments(42);
        const counts = await cached.commentCounts!('pr', [42]);
        const checks = await cached.checks!([42]);
        const refStatus = await cached.refStatus!({ prs: [42] });
        const prDiff = await cached.prDiff!(42);
        const prMergeState = await cached.prMergeState!(42);
        return {
          list: list.issues[0]?.title,
          item: item.available ? item.item?.title : '',
          comments: comments.comments[0]?.author,
          commentCounts: counts.available ? counts.counts[42] : -1,
          checks: checks.available ? checks.checks[42] : '',
          refStatus: refStatus.available ? refStatus.prs[42] : '',
          prDiff: prDiff.available ? prDiff.headSha : '',
          prMergeState: prMergeState.available ? prMergeState.mergeState.headSha : '',
        };
      };

      const expectSnapshot = (snap: Awaited<ReturnType<typeof readAll>>, expected: string) => {
        expect(snap).toEqual({
          list: `List ${expected}`,
          item: `Item ${expected}`,
          comments: expected,
          commentCounts: expected.charCodeAt(0),
          checks: expected === 'A' ? 'passing' : 'failing',
          refStatus: expected === 'A' ? 'open' : 'merged',
          prDiff: expected === 'A' ? SHA_1 : SHA_2,
          prMergeState: expected === 'A' ? SHA_1 : SHA_2,
        });
      };

      // 1. GH_TOKEN switch.
      vi.stubEnv('GH_TOKEN', 'ghp_token_alpha');
      label = 'A';
      expectSnapshot(await readAll(), 'A');
      vi.stubEnv('GH_TOKEN', 'ghp_token_beta');
      label = 'B';
      expectSnapshot(await readAll(), 'B');

      // 2. hosts.yml active-user switch (with no env token).
      vi.stubEnv('GH_TOKEN', '');
      writeFileSync(join(ghConfigDir, 'hosts.yml'), 'github.com:\n    user: alice\n    oauth_token: gho_alice\n');
      label = 'A';
      expectSnapshot(await readAll(), 'A');
      writeFileSync(join(ghConfigDir, 'hosts.yml'), 'github.com:\n    user: bob\n    oauth_token: gho_bob\n');
      label = 'C';
      expectSnapshot(await readAll(), 'C');

      // 3. git remote set-url switch.
      execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/acme/beta.git'], { cwd: repoRoot });
      label = 'D';
      expectSnapshot(await readAll(), 'D');
    });

    it('supports boot-warm cachedRefStatuses and branchPushed invalidation when raw.cachedRefStatuses is omitted', async () => {
      // Real GithubProjectClient omits cachedRefStatuses; ForgeCacheStore is its sole refStatus cache.
      const realGh = githubForge.open({ repoRoot, remote: { host: 'github.com', owner: 'acme', repo: 'demo' } });
      expect(realGh.cachedRefStatuses).toBeUndefined();

      const clock = makeClock();
      const store = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const branchPushed = vi.fn();
      const refStatus = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>()
        .mockResolvedValueOnce({ available: true, prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42], recheckAfterMs: 60_000 });
      const pf = openedForge(fakeForge({ client: { refStatus, branchPushed } }), repoRoot, FAKE_FORGE_REMOTE);
      expect(pf.client.cachedRefStatuses).toBeUndefined();

      const cached = new CachedForgeClient({ projectForge: pf, repoRoot, store, swr: true, now: clock.now });
      expect(typeof cached.cachedRefStatuses).toBe('function');
      await cached.refStatus!({ prs: [42], issues: [7] });

      // Boot-warm read from SQLite store with zero upstream calls.
      const coldStore = trackStore(new ForgeCacheStore({ home, now: clock.now }));
      const coldRefSpy = vi.fn<NonNullable<ForgeProjectClient['refStatus']>>();
      const coldPf = openedForge(fakeForge({ client: { refStatus: coldRefSpy, branchPushed } }), repoRoot, FAKE_FORGE_REMOTE);
      const coldCached = new CachedForgeClient({ projectForge: coldPf, repoRoot, store: coldStore, swr: true, now: clock.now });
      expect(coldCached.cachedRefStatuses!([42, 7])).toEqual({ prs: { 42: 'ready' }, issues: { 7: 'open' }, conflicts: [42] });
      const readAt = clock.now();
      clock.advance(5_000);
      expect(coldCached.cachedPullRequestReads!([42, 43])).toEqual({ 42: { statusAt: readAt }, 43: {} });
      expect(coldRefSpy).not.toHaveBeenCalled();

      // branchPushed invalidates the SQLite row and forwards to raw.branchPushed.
      coldCached.branchPushed!([42]);
      expect(branchPushed).toHaveBeenCalledWith([42]);
      expect(coldCached.cachedRefStatuses!([42, 7])).toEqual({ prs: {}, issues: { 7: 'open' } });
      expect(coldCached.cachedPullRequestReads!([42])).toEqual({ 42: {} });

      const row = { contextKey: resolveForgeCacheContext(coldPf, repoRoot).key, forgeId: coldPf.forge.id, method: 'prMergeState' };
      coldStore.set({ ...row, argsKey: '42' }, { payloadJson: JSON.stringify({ available: true, mergeState: { state: 'closed' } }) });
      coldStore.set({ ...row, argsKey: '43' }, { payloadJson: '{"mergeState":{"state":"gone"}}' });
      coldStore.set({ ...row, argsKey: '44' }, { payloadJson: 'not json' });
      expect(coldCached.cachedPullRequestReads!([42, 43, 44])).toEqual({ 42: { merge: { at: clock.now(), state: 'closed' } }, 43: {}, 44: {} });
    });
  });
});
