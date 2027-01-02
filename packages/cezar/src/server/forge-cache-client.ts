/**
 * Forge-neutral SWR / fresh-TTL read cache decorator over `ForgeProjectClient`, backed by
 * `ForgeCacheStore` (spec `.ai/specs/2026-12-18-forge-local-cache.md`, ADR 0074, ADR 0077).
 *
 * Lives in `server/` (`shell` layer) with zero imports from `features/github/`.
 */
import {
  ForgePrNotFoundError,
  ForgeRateLimitedError,
  type ForgeCacheContextKey,
  type ForgeProjectClient,
} from '../core/forge-registry.ts';
import { githubCallLogin, HOST_LOGIN } from '../core/github-request-gate.ts';
import type { Home } from '../home/home.ts';
import {
  DEFAULT_FRESH_TTL_MS,
  DEFAULT_RATE_LIMIT_RETRY_MS,
  ForgeCacheCoordinator,
  REF_STATUS_CLOSED_TTL_MS,
  REF_STATUS_MERGED_TTL_MS,
  SWR_COOLDOWN_MS,
  SWR_POLL_AFTER_MS,
  classifyForgeError,
  errorMessageOf,
  invalidateForgeCacheForMutation,
  isoTime,
  listArgsKey,
  normalizeNumbers,
  notifyActiveForgeSyncObserver,
  observeForgeSync,
  persistRefStatusData,
  resolveForgeCacheContext,
  sameCacheContext,
  searchArgsKey,
  withForgeSyncObserver,
  writeThroughForgeObservation,
  type FlightRecord,
  type ForgeCacheMutation,
  type ForgeCacheObservation,
  type ForgeErrorClass,
  type ForgeSyncState,
  type ForgeSyncStatus,
} from './forge-cache-coordinator.ts';
import {
  readCachedPullRequestReads,
  readCachedRefStatusesFromStore,
  readRefStatusThroughCache,
  type RefStatusReaderEnv,
} from './forge-cache-ref-status.ts';
import { isUnreadThread, readCardThreads, type CardThreadsRead } from './card-threads.ts';
import { readForgePrFacts, type ForgePrFactsRead } from './forge-pr-facts.ts';
import { ForgeCacheStore, type ForgeCacheEntry, type ForgeCacheKey } from './forge-cache-store.ts';
import { liveProjectForgeResolver, type ProjectForge, type ProjectForgeResolver } from './project-forge.ts';

export {
  DEFAULT_FRESH_TTL_MS,
  DEFAULT_RATE_LIMIT_RETRY_MS,
  ForgeCacheCoordinator,
  REF_STATUS_CLOSED_TTL_MS,
  REF_STATUS_MERGED_TTL_MS,
  SWR_COOLDOWN_MS,
  SWR_POLL_AFTER_MS,
  classifyForgeError,
  invalidateForgeCacheForMutation,
  observeForgeSync,
  resolveForgeCacheContext,
  withForgeSyncObserver,
  writeThroughForgeObservation,
  type ForgeCacheMutation,
  type ForgeCacheObservation,
  type ForgeErrorClass,
  type ForgeSyncState,
  type ForgeSyncStatus,
};

interface CachedReadSpec<T> {
  readonly method: string;
  readonly argsKey: string | ((contextKey: string) => string);
  readonly scope: 'repo' | 'item';
  readonly forceRefresh: boolean;
  readonly freshTtlMs: number;
  readonly unavailable: (reason: string) => NoInfer<T>;
  readonly fetchLive: () => Promise<T>;
  readonly isPersistable: (value: T) => boolean;
  readonly isSingleItemMissing?: ((value: T) => boolean) | undefined;
  readonly unavailableReason?: ((value: T) => string | undefined) | undefined;
  readonly beforePersist?: ((contextKey: string, value: T) => void) | undefined;
  readonly onLiveSuccess?: ((contextKey: string, value: T) => void) | undefined;
  readonly onPayloadObserved?: ((contextKey: string, value: T) => void) | undefined;
}

export interface CachedForgeClientOptions {
  readonly projectForge: ProjectForge;
  readonly repoRoot: string;
  readonly coordinator?: ForgeCacheCoordinator | undefined;
  readonly store?: ForgeCacheStore | undefined;
  /** When explicitly false, uses fresh-TTL disk write-through mode and keeps `prMergeState` live-only. */
  readonly swr?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly pausedUntil?: (() => number | undefined) | undefined;
  readonly onSync?: ((sync: ForgeSyncState) => void) | undefined;
}

/** Local to the server: a joined read must be dated when its shared read started, not
 * when a second caller joined or its response arrived. */
const flightStarts = new WeakMap<FlightRecord, number>();
const DATED_METHODS: ReadonlySet<string> = new Set(['checks', 'list']);
/** When the read behind the last stored list of each context began: a page mostly polls the stored
 *  list, and its `syncedAt` is the end of that read. */
const listStarts = new WeakMap<ForgeCacheCoordinator, Map<string, { syncedAt: number; startedAt: number }>>();

async function datedRead<T>(read: () => Promise<T>) {
  let sync: ForgeSyncState | undefined;
  let startedAt: number | undefined;
  const value = await withForgeSyncObserver((state, start) => {
    sync = state;
    startedAt = start;
  }, read);
  return { ...value, ...(sync && { sync }), ...(startedAt !== undefined && { startedAt }) };
}

export function cachedCheckPort(client: ForgeProjectClient) {
  const { checks, refStatus } = client;
  return {
    ...(client.cachedRefStatuses && { cachedRefStatuses: client.cachedRefStatuses.bind(client) }),
    ...(client.cachedPullRequestReads && { cachedPullRequestReads: client.cachedPullRequestReads.bind(client) }),
    ...(refStatus && { refStatus: (input: { prs: number[] }, options: { refresh: true }) =>
      datedRead(() => refStatus.call(client, input, options)) }),
    ...(checks && { checks: (numbers: number[], options: { refresh: true }) =>
      datedRead(() => checks.call(client, numbers, options)) }),
  };
}

/**
 * Forge-neutral cache decorator implementing `ForgeProjectClient`. Preserves exact optional method
 * presence from the wrapped client so routes degrade identically for forges lacking optional methods.
 */
export class CachedForgeClient implements ForgeProjectClient {
  readonly detect: ForgeProjectClient['detect'];
  readonly webUrl: ForgeProjectClient['webUrl'];
  readonly createPullRequest: ForgeProjectClient['createPullRequest'];
  readonly pullRequestComments: ForgeProjectClient['pullRequestComments'];

  readonly cacheContextKey?: NonNullable<ForgeProjectClient['cacheContextKey']>;
  readonly detectCached?: NonNullable<ForgeProjectClient['detectCached']>;
  readonly discoverRepository?: NonNullable<ForgeProjectClient['discoverRepository']>;
  readonly resolveRepository?: NonNullable<ForgeProjectClient['resolveRepository']>;
  readonly canonicalRepository?: NonNullable<ForgeProjectClient['canonicalRepository']>;
  readonly forgetRepository?: NonNullable<ForgeProjectClient['forgetRepository']>;
  readonly list?: NonNullable<ForgeProjectClient['list']>;
  readonly item?: NonNullable<ForgeProjectClient['item']>;
  readonly issueComments?: NonNullable<ForgeProjectClient['issueComments']>;
  readonly commentCounts?: NonNullable<ForgeProjectClient['commentCounts']>;
  readonly checks?: NonNullable<ForgeProjectClient['checks']>;
  readonly searchItems?: NonNullable<ForgeProjectClient['searchItems']>;
  readonly viewItem?: NonNullable<ForgeProjectClient['viewItem']>;
  readonly refStatus?: NonNullable<ForgeProjectClient['refStatus']>;
  readonly cachedRefStatuses?: NonNullable<ForgeProjectClient['cachedRefStatuses']>;
  readonly cachedPullRequestReads?: NonNullable<ForgeProjectClient['cachedPullRequestReads']>;
  readonly branchPushed?: NonNullable<ForgeProjectClient['branchPushed']>;
  readonly branchPullRequests?: NonNullable<ForgeProjectClient['branchPullRequests']>;
  readonly commitPullRequests?: NonNullable<ForgeProjectClient['commitPullRequests']>;
  readonly openPullRequests?: NonNullable<ForgeProjectClient['openPullRequests']>;
  readonly prDiff?: NonNullable<ForgeProjectClient['prDiff']>;
  readonly prMergeState?: NonNullable<ForgeProjectClient['prMergeState']>;
  readonly prOverview?: NonNullable<ForgeProjectClient['prOverview']>;
  readonly prReviewThreads?: NonNullable<ForgeProjectClient['prReviewThreads']>;
  readonly mutateReviewThread?: NonNullable<ForgeProjectClient['mutateReviewThread']>;
  readonly readyPR?: NonNullable<ForgeProjectClient['readyPR']>;
  readonly mergePR?: NonNullable<ForgeProjectClient['mergePR']>;
  readonly enqueuePR?: NonNullable<ForgeProjectClient['enqueuePR']>;
  readonly enableAutoMerge?: NonNullable<ForgeProjectClient['enableAutoMerge']>;

  readonly coordinator: ForgeCacheCoordinator;
  private readonly projectForge: ProjectForge;
  private readonly repoRoot: string;
  private readonly swr: boolean;
  private readonly now: () => number;
  private readonly pausedUntil: (() => number | undefined) | undefined;
  private readonly onSync: ((sync: ForgeSyncState) => void) | undefined;

  constructor(options: CachedForgeClientOptions) {
    this.projectForge = options.projectForge;
    this.repoRoot = options.repoRoot;
    if (options.coordinator) {
      this.coordinator = options.coordinator;
    } else if (options.store) {
      this.coordinator = new ForgeCacheCoordinator(options.store);
    } else {
      throw new Error('CachedForgeClient requires either `coordinator` or `store`.');
    }
    this.swr = options.swr ?? true;
    this.now = options.now ?? Date.now;
    this.pausedUntil = options.pausedUntil
      ?? (options.projectForge.forge.id === 'github' ? () => githubCallLogin(options.projectForge.login ?? HOST_LOGIN).gate.pausedUntil() : undefined);
    this.onSync = options.onSync;

    const raw = options.projectForge.client;

    this.detect = () => raw.detect();
    this.webUrl = (kind, ref) => raw.webUrl(kind, ref);
    const mutations = wrapWriteThroughLiveProjectForge(this.projectForge, this.repoRoot, this.coordinator, this.now).client;
    this.createPullRequest = mutations.createPullRequest;
    this.pullRequestComments = this.cachedThread(raw, 'pullRequestComments');

    this.attachPassthroughMethods(raw, mutations);
    this.attachCachedReadMethods(raw);
  }

  private attachPassthroughMethods(raw: ForgeProjectClient, mutations: ForgeProjectClient): void {
    const target = this as {
      branchPushed?: ForgeProjectClient['branchPushed'];
      mutateReviewThread?: ForgeProjectClient['mutateReviewThread'];
      readyPR?: ForgeProjectClient['readyPR'];
      mergePR?: ForgeProjectClient['mergePR'];
      enqueuePR?: ForgeProjectClient['enqueuePR'];
      enableAutoMerge?: ForgeProjectClient['enableAutoMerge'];
      cacheContextKey?: ForgeProjectClient['cacheContextKey'];
      detectCached?: ForgeProjectClient['detectCached'];
      discoverRepository?: ForgeProjectClient['discoverRepository'];
      resolveRepository?: ForgeProjectClient['resolveRepository'];
      canonicalRepository?: ForgeProjectClient['canonicalRepository'];
      forgetRepository?: ForgeProjectClient['forgetRepository'];
      viewItem?: ForgeProjectClient['viewItem'];
      branchPullRequests?: ForgeProjectClient['branchPullRequests'];
      commitPullRequests?: ForgeProjectClient['commitPullRequests'];
      openPullRequests?: ForgeProjectClient['openPullRequests'];
      prOverview?: ForgeProjectClient['prOverview'];
      prReviewThreads?: ForgeProjectClient['prReviewThreads'];
    };
    if (mutations.branchPushed) target.branchPushed = mutations.branchPushed;
    if (mutations.mutateReviewThread) target.mutateReviewThread = mutations.mutateReviewThread;
    if (mutations.readyPR) target.readyPR = mutations.readyPR;
    if (mutations.mergePR) target.mergePR = mutations.mergePR;
    if (mutations.enqueuePR) target.enqueuePR = mutations.enqueuePR;
    if (mutations.enableAutoMerge) target.enableAutoMerge = mutations.enableAutoMerge;
    if (raw.cacheContextKey) target.cacheContextKey = () => raw.cacheContextKey!();
    if (raw.detectCached) target.detectCached = () => raw.detectCached!();
    if (raw.discoverRepository) target.discoverRepository = (signal) => raw.discoverRepository!(signal);
    if (raw.resolveRepository) target.resolveRepository = (signal) => raw.resolveRepository!(signal);
    if (raw.canonicalRepository) target.canonicalRepository = (signal) => raw.canonicalRepository!(signal);
    if (raw.forgetRepository) target.forgetRepository = () => raw.forgetRepository!();
    if (raw.viewItem) target.viewItem = (kind, number) => raw.viewItem!(kind, number);
    if (raw.branchPullRequests) target.branchPullRequests = (heads) => raw.branchPullRequests!(heads);
    if (raw.commitPullRequests) target.commitPullRequests = (commits) => raw.commitPullRequests!(commits);
    if (raw.openPullRequests) target.openPullRequests = () => raw.openPullRequests!();
    if (raw.prOverview) target.prOverview = (number) => raw.prOverview!(number);
    if (raw.prReviewThreads) target.prReviewThreads = (number, threadIds) => raw.prReviewThreads!(number, threadIds);
  }

  private cachedThread(raw: ForgeProjectClient, method: 'pullRequestComments' | 'issueComments'): ForgeProjectClient['pullRequestComments'] {
    return (number, opts) => this.readCached({
      method,
      argsKey: String(number),
      scope: 'item',
      forceRefresh: opts?.refresh === true,
      freshTtlMs: DEFAULT_FRESH_TTL_MS,
      unavailable: (reason) => ({ available: false, reason, comments: [] }),
      fetchLive: () => raw[method]!(number, { refresh: true }),
      isPersistable: (value) => value.available === true,
      unavailableReason: (value) => (value.available ? undefined : value.reason),
    });
  }

  /** What the cockpit shows about a PR for a decision. Kept only when its head could be read. */
  prFacts(number: number, options?: { refresh?: boolean }): Promise<ForgePrFactsRead> {
    return this.readCached<ForgePrFactsRead>({
      method: 'prFacts',
      argsKey: String(number),
      scope: 'item',
      forceRefresh: options?.refresh === true,
      freshTtlMs: DEFAULT_FRESH_TTL_MS,
      unavailable: (reason) => ({ available: false, reason }),
      fetchLive: async () => ({ available: true, facts: await readForgePrFacts(this.projectForge, number) }),
      isPersistable: (value) => value.available && value.facts.head.available,
      unavailableReason: (value) => (value.available ? (value.facts.head.available ? undefined : value.facts.head.reason) : value.reason),
    });
  }

  /** The threads of a review-threads card, for the cockpit. Kept only when each one could be read. */
  cardThreads(number: number, threadIds: readonly string[], options?: { refresh?: boolean }): Promise<CardThreadsRead> {
    return this.readCached<CardThreadsRead>({
      method: 'cardThreads',
      argsKey: JSON.stringify([number, ...threadIds]),
      scope: 'item',
      forceRefresh: options?.refresh === true,
      freshTtlMs: DEFAULT_FRESH_TTL_MS,
      unavailable: (reason) => ({ available: false, reason }),
      fetchLive: () => readCardThreads(this.projectForge, number, threadIds),
      isPersistable: (value) => value.available && !value.threads.some(isUnreadThread),
      unavailableReason: (value) => (value.available ? value.threads.find(isUnreadThread)?.reason : value.reason),
    });
  }

  private refStatusEnv(): RefStatusReaderEnv {
    return {
      coordinator: this.coordinator,
      projectForge: this.projectForge,
      repoRoot: this.repoRoot,
      swr: this.swr,
      now: this.now,
      pausedUntil: this.pausedUntil,
      emitSync: (sync, start) => this.emitForegroundSync(sync, start),
    };
  }

  private attachCachedReadMethods(raw: ForgeProjectClient): void {
    const target = this as {
      list?: ForgeProjectClient['list'];
      item?: ForgeProjectClient['item'];
      issueComments?: ForgeProjectClient['issueComments'];
      commentCounts?: ForgeProjectClient['commentCounts'];
      checks?: ForgeProjectClient['checks'];
      searchItems?: ForgeProjectClient['searchItems'];
      refStatus?: ForgeProjectClient['refStatus'];
      cachedRefStatuses?: ForgeProjectClient['cachedRefStatuses'];
      cachedPullRequestReads?: ForgeProjectClient['cachedPullRequestReads'];
      prDiff?: ForgeProjectClient['prDiff'];
      prMergeState?: ForgeProjectClient['prMergeState'];
    };

    if (raw.list) {
      target.list = async (opts) => {
        const forceRefresh = opts?.refresh === true;
        const isFirstPage = !opts?.issuesCursor && !opts?.prsCursor && !opts?.issuesDone && !opts?.prsDone;
        const argsKey = listArgsKey(opts);
        const forgeId = this.projectForge.forge.id;
        let invalidatedOnPersist = false;
        return this.readCached({
          method: 'list',
          argsKey,
          scope: 'repo',
          forceRefresh,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason, issues: [], prs: [] }),
          fetchLive: () => raw.list!({ ...opts, refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
          beforePersist: forceRefresh && isFirstPage
            ? (ctxKey) => {
                invalidatedOnPersist = true;
                this.coordinator.invalidateExplicitListRefresh(ctxKey, forgeId, argsKey, 'before-persist');
              }
            : undefined,
          onLiveSuccess: forceRefresh && isFirstPage
            ? (ctxKey) => {
                if (!invalidatedOnPersist) {
                  this.coordinator.invalidateExplicitListRefresh(ctxKey, forgeId, argsKey, 'after-join');
                }
              }
            : undefined,
          onPayloadObserved: (ctxKey, value) => {
            if (value.available && value.viewerLogin) {
              this.coordinator.recordViewerLogin(ctxKey, value.viewerLogin);
            }
          },
        });
      };
    }

    if (raw.item) {
      target.item = (itemType, number, opts) =>
        this.readCached({
          method: 'item',
          argsKey: `${itemType}:${number}`,
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason }),
          fetchLive: () => raw.item!(itemType, number, { refresh: true }),
          isPersistable: (value) => value.available === true && value.item !== null,
          isSingleItemMissing: (value) => value.available === true && value.item === null,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.issueComments) target.issueComments = this.cachedThread(raw, 'issueComments');

    if (raw.commentCounts) {
      target.commentCounts = (itemType, numbers, opts) => {
        const normalized = normalizeNumbers(numbers);
        return this.readCached({
          method: 'commentCounts',
          argsKey: JSON.stringify([itemType, normalized]),
          scope: 'repo',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason }),
          fetchLive: () => raw.commentCounts!(itemType, normalized, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
      };
    }

    if (raw.checks) {
      target.checks = (numbers, opts) => {
        const normalized = normalizeNumbers(numbers);
        return this.readCached({
          method: 'checks',
          argsKey: JSON.stringify(normalized),
          scope: 'repo',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason }),
          fetchLive: () => raw.checks!(normalized, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
      };
    }

    if (raw.searchItems) {
      target.searchItems = (itemType, query, opts) =>
        this.readCached({
          method: 'searchItems',
          argsKey: (ctxKey) => searchArgsKey(itemType, query, opts?.limit, this.coordinator.getViewerLogin(ctxKey)),
          scope: 'repo',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason, items: [] }),
          fetchLive: () => raw.searchItems!(itemType, query, { ...opts, refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.refStatus) {
      target.refStatus = (input, opts) => readRefStatusThroughCache(this.refStatusEnv(), raw, input, opts?.refresh === true);
    }

    if (raw.cachedRefStatuses || raw.refStatus) {
      target.cachedRefStatuses = (numbers) => readCachedRefStatusesFromStore(this.refStatusEnv(), raw, numbers);
    }
    target.cachedPullRequestReads = (numbers) => readCachedPullRequestReads(this.refStatusEnv(), numbers);

    if (raw.prDiff) {
      target.prDiff = (number, opts) =>
        this.readCached({
          method: 'prDiff',
          argsKey: String(number),
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason }),
          fetchLive: () => raw.prDiff!(number, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.prMergeState) {
      target.prMergeState = (number, opts) => {
        // Explicit fresh-TTL mode keeps `prMergeState` strictly live-only.
        if (!this.swr) {
          return raw.prMergeState!(number, { ...opts, refresh: true }).then((result) => {
            if (result.available) this.emitForegroundSync({ status: 'fresh', syncedAt: isoTime(this.now()) });
            return result;
          });
        }
        return this.readCached({
          method: 'prMergeState',
          argsKey: String(number),
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          unavailable: (reason) => ({ available: false as const, reason }),
          fetchLive: () => raw.prMergeState!(number, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
      };
    }
  }

  private emitForegroundSync(sync: ForgeSyncState, startedAt?: number): void {
    this.onSync?.(sync);
    notifyActiveForgeSyncObserver(sync, startedAt);
  }

  private storedStart(spec: Pick<CachedReadSpec<unknown>, 'method'>, { contextKey, syncedAt }: ForgeCacheEntry): number | undefined {
    const last = spec.method === 'list' ? listStarts.get(this.coordinator)?.get(contextKey) : undefined;
    return last?.syncedAt === syncedAt ? last.startedAt : undefined;
  }

  private readStoredPayload<T>(
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
  ): { entry: ForgeCacheEntry; payload: T } | undefined {
    if (this.coordinator.isClosed()) return undefined;
    const entry = this.coordinator.store.get(key, access);
    if (!entry) return undefined;
    try {
      return { entry, payload: JSON.parse(entry.payloadJson) as T };
    } catch {
      this.coordinator.deleteKey(key, access);
      return undefined;
    }
  }

  private async readCached<T>(spec: CachedReadSpec<T>): Promise<T> {
    const ctx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
    const argsKey = typeof spec.argsKey === 'function' ? spec.argsKey(ctx.key) : spec.argsKey;
    const key: ForgeCacheKey = {
      contextKey: ctx.key,
      forgeId: this.projectForge.forge.id,
      method: spec.method,
      argsKey,
    };
    const access = { persistOnDisk: ctx.persistOnDisk };
    const now = this.now();
    const stored = this.readStoredPayload<T>(key, access);

    if (spec.forceRefresh || !stored) {
      return this.runForegroundFetch(key, access, ctx, spec, this.swr ? stored : undefined);
    }

    if (!this.swr) {
      if (now - stored.entry.syncedAt < spec.freshTtlMs) {
        spec.onPayloadObserved?.(ctx.key, stored.payload);
        this.emitForegroundSync({ status: 'fresh', syncedAt: isoTime(stored.entry.syncedAt) }, this.storedStart(spec, stored.entry));
        return stored.payload;
      }
      return this.runForegroundFetch(key, access, ctx, spec, undefined);
    }

    return this.serveSwrHit(key, access, ctx, spec, stored, now);
  }

  private serveSwrHit<T>(
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
    stored: { entry: ForgeCacheEntry; payload: T },
    now: number,
  ): T {
    spec.onPayloadObserved?.(ctx.key, stored.payload);
    const syncedAt = isoTime(stored.entry.syncedAt);

    if (this.coordinator.getFlight(key, ctx.persistOnDisk)) {
      this.emitForegroundSync({ status: 'refreshing', syncedAt, pollAfterMs: SWR_POLL_AFTER_MS });
      return stored.payload;
    }

    if (stored.entry.retryAfter !== null && stored.entry.retryAfter > now) {
      this.emitForegroundSync({
        status: 'rate-limited',
        syncedAt,
        error: stored.entry.lastError ?? 'Forge rate limited',
        retryAfter: isoTime(stored.entry.retryAfter),
      });
      return stored.payload;
    }

    if (stored.entry.lastError !== null && this.coordinator.isFailureCoolingDown(key, ctx.persistOnDisk, now)) {
      this.emitForegroundSync({ status: 'stale', syncedAt, error: stored.entry.lastError });
      return stored.payload;
    }

    if (stored.entry.lastError === null && now - stored.entry.syncedAt < SWR_COOLDOWN_MS) {
      this.emitForegroundSync({ status: 'fresh', syncedAt }, this.storedStart(spec, stored.entry));
      return stored.payload;
    }

    const paused = this.pausedUntil?.();
    if (paused !== undefined && paused > now) {
      const error = `GitHub rate limit; next request after ${isoTime(paused)}.`;
      if (!this.coordinator.isClosed()) {
        this.coordinator.store.recordError(key, { lastError: error, retryAfter: paused }, access);
      }
      this.emitForegroundSync({ status: 'rate-limited', syncedAt, error, retryAfter: isoTime(paused) });
      return stored.payload;
    }

    const flight = this.startFlight(key, access, ctx, spec);
    this.coordinator.trackBackground(flight.promise.then(() => undefined, () => undefined));
    this.emitForegroundSync({ status: 'refreshing', syncedAt, pollAfterMs: SWR_POLL_AFTER_MS });
    return stored.payload;
  }

  private startFlight<T>(
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
  ): FlightRecord<T> {
    const existing = this.coordinator.getFlight<T>(key, ctx.persistOnDisk);
    if (existing) return existing;

    let flight!: FlightRecord<T>;
    const promise = (async () => {
      await Promise.resolve();
      try {
        const value = await spec.fetchLive();
        const syncedAt = this.now();
        this.applyFetchValue(flight, key, access, ctx, spec, value, syncedAt);
        return { value, syncedAt };
      } catch (err) {
        this.applyFetchThrow(flight, key, access, ctx, spec, err);
        throw err;
      }
    })();
    flight = this.coordinator.registerFlight(key, ctx.persistOnDisk, promise);
    if (DATED_METHODS.has(spec.method)) flightStarts.set(flight, this.now());
    return flight;
  }

  private applyFetchValue<T>(
    flight: FlightRecord<T>,
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
    value: T,
    now: number,
  ): void {
    if (this.coordinator.isClosed() || flight.cancelled || !sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx)) return;
    if (spec.isSingleItemMissing?.(value)) {
      this.coordinator.recordMissing(key, access.persistOnDisk);
      return;
    }
    if (spec.isPersistable(value)) {
      spec.beforePersist?.(ctx.key, value);
      this.coordinator.store.set(key, { payloadJson: JSON.stringify(value), syncedAt: now }, access);
      const startedAt = flightStarts.get(flight);
      if (spec.method === 'list' && startedAt !== undefined) {
        const starts = listStarts.get(this.coordinator) ?? new Map<string, { syncedAt: number; startedAt: number }>();
        listStarts.set(this.coordinator, starts.set(ctx.key, { syncedAt: now, startedAt }));
      }
      this.coordinator.clearFailure(key, ctx.persistOnDisk);
      this.coordinator.markContextActive(ctx.key);
      spec.onPayloadObserved?.(ctx.key, value);
      return;
    }
    const reason = spec.unavailableReason?.(value) ?? 'Forge unavailable';
    this.recordFailureByClass(key, access, ctx, reason, classifyForgeError(reason, spec.scope), now);
  }

  private applyFetchThrow<T>(
    flight: FlightRecord<T>,
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
    err: unknown,
  ): void {
    if (this.coordinator.isClosed() || flight.cancelled || !sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx)) return;
    const now = this.now();
    if (err instanceof ForgePrNotFoundError) {
      this.coordinator.deleteKey(key, access);
      return;
    }
    if (err instanceof ForgeRateLimitedError) {
      const retryAfter = err.until ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
      this.coordinator.store.recordError(key, { lastError: err.message, retryAfter }, access);
      return;
    }
    const message = errorMessageOf(err);
    this.recordFailureByClass(key, access, ctx, message, classifyForgeError(message, spec.scope), now);
  }

  private recordFailureByClass(
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    message: string,
    errorClass: ForgeErrorClass,
    now: number,
  ): void {
    if (this.coordinator.isClosed()) return;
    if (errorClass === 'evict-context') {
      this.coordinator.evictContext(ctx.key);
    } else if (errorClass === 'evict-item') {
      this.coordinator.deleteKey(key, access);
    } else if (errorClass === 'rate-limit') {
      const retryAfter = this.pausedUntil?.() ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
      this.coordinator.store.recordError(key, { lastError: message, retryAfter }, access);
    } else {
      this.coordinator.store.recordError(key, { lastError: message, retryAfter: null }, access);
      this.coordinator.markFailed(key, ctx.persistOnDisk, now);
    }
  }

  private async runForegroundFetch<T>(
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
    storedFallback: { entry: ForgeCacheEntry; payload: T } | undefined,
  ): Promise<T> {
    const flight = this.startFlight(key, access, ctx, spec);
    const observation = this.coordinator.observe(key);
    const current = () => !flight.cancelled && observation.current()
      && sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx);
    try {
      const { value, syncedAt } = await flight.promise;
      if (spec.isPersistable(value) || spec.isSingleItemMissing?.(value)) {
        if (!current()) return spec.unavailable('Read superseded. Refresh to try again.');
        spec.onLiveSuccess?.(ctx.key, value);
        this.emitForegroundSync({ status: 'fresh', syncedAt: isoTime(syncedAt) }, flightStarts.get(flight));
        return value;
      }
      return this.maybePreserveOnUnavailable(spec, value, current() ? storedFallback : undefined) ?? value;
    } catch (err) {
      if (!(err instanceof ForgePrNotFoundError || err instanceof ForgeRateLimitedError)) {
        const reason = errorMessageOf(err);
        if (classifyForgeError(reason, spec.scope).startsWith('evict-')) return spec.unavailable(reason);
      }
      const fallback = this.maybePreserveOnThrow(spec, err, current() ? storedFallback : undefined);
      if (fallback !== undefined) return fallback;
      throw err;
    } finally {
      observation.release();
    }
  }

  private maybePreserveOnUnavailable<T>(
    spec: CachedReadSpec<T>,
    value: T,
    storedFallback: { entry: ForgeCacheEntry; payload: T } | undefined,
  ): T | undefined {
    if (!storedFallback) return undefined;
    const reason = spec.unavailableReason?.(value) ?? 'Forge unavailable';
    const errorClass = classifyForgeError(reason, spec.scope);
    if (errorClass === 'evict-context' || errorClass === 'evict-item') return undefined;
    const syncedAt = isoTime(storedFallback.entry.syncedAt);
    if (errorClass === 'rate-limit') {
      const retryAfter = this.pausedUntil?.() ?? this.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
      this.emitForegroundSync({ status: 'rate-limited', syncedAt, error: reason, retryAfter: isoTime(retryAfter) });
      return storedFallback.payload;
    }
    this.emitForegroundSync({ status: 'stale', syncedAt, error: reason });
    return storedFallback.payload;
  }

  private maybePreserveOnThrow<T>(
    spec: CachedReadSpec<T>,
    err: unknown,
    storedFallback: { entry: ForgeCacheEntry; payload: T } | undefined,
  ): T | undefined {
    if (!storedFallback || err instanceof ForgePrNotFoundError) return undefined;
    const syncedAt = isoTime(storedFallback.entry.syncedAt);
    if (err instanceof ForgeRateLimitedError) {
      const retryAfter = err.until ?? this.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
      this.emitForegroundSync({ status: 'rate-limited', syncedAt, error: err.message, retryAfter: isoTime(retryAfter) });
      return storedFallback.payload;
    }
    const message = errorMessageOf(err);
    const errorClass = classifyForgeError(message, spec.scope);
    if (errorClass === 'evict-context' || errorClass === 'evict-item') return undefined;
    if (errorClass === 'rate-limit') {
      const retryAfter = this.pausedUntil?.() ?? this.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
      this.emitForegroundSync({ status: 'rate-limited', syncedAt, error: message, retryAfter: isoTime(retryAfter) });
      return storedFallback.payload;
    }
    this.emitForegroundSync({ status: 'stale', syncedAt, error: message });
    return storedFallback.payload;
  }
}

/** Wrap a `ProjectForge` with `CachedForgeClient` sharing `coordinator`. */
export function wrapCachedProjectForge(
  projectForge: ProjectForge,
  repoRoot: string,
  coordinator: ForgeCacheCoordinator,
  options?: { swr?: boolean | undefined; now?: (() => number) | undefined; pausedUntil?: (() => number | undefined) | undefined },
): ProjectForge {
  return {
    ...projectForge,
    client: new CachedForgeClient({
      projectForge,
      repoRoot,
      coordinator,
      swr: options?.swr,
      now: options?.now,
      pausedUntil: options?.pausedUntil,
    }),
  };
}

/** Build a cached `ProjectForgeResolver` for cockpit read routes and boot `runs-index`. */
export function createCachedProjectForgeResolver(
  liveResolver: ProjectForgeResolver,
  coordinator: ForgeCacheCoordinator,
  options?: { swr?: boolean | undefined; now?: (() => number) | undefined; pausedUntil?: (() => number | undefined) | undefined },
): ProjectForgeResolver {
  return async (repoRoot) => {
    const resolved = await liveResolver(repoRoot);
    if (!resolved) return null;
    return wrapCachedProjectForge(resolved, repoRoot, coordinator, options);
  };
}

function forwardPullRequestReads(raw: ForgeProjectClient, client: ForgeProjectClient): void {
  if (raw.branchPullRequests) client.branchPullRequests = (heads) => raw.branchPullRequests!(heads);
  if (raw.commitPullRequests) client.commitPullRequests = (commits) => raw.commitPullRequests!(commits);
  if (raw.openPullRequests) client.openPullRequests = () => raw.openPullRequests!();
  if (raw.prDiff) client.prDiff = (number, opts) => raw.prDiff!(number, opts);
  if (raw.prOverview) client.prOverview = (number) => raw.prOverview!(number);
  if (raw.prReviewThreads) client.prReviewThreads = (number, threadIds) => raw.prReviewThreads!(number, threadIds);
}

function forwardLiveReads(raw: ForgeProjectClient): ForgeProjectClient {
  const client: ForgeProjectClient = {
    detect: () => raw.detect(),
    webUrl: (kind, ref) => raw.webUrl(kind, ref),
    createPullRequest: (input) => raw.createPullRequest(input),
    pullRequestComments: (number, opts) => raw.pullRequestComments(number, opts),
  };
  if (raw.cacheContextKey) client.cacheContextKey = () => raw.cacheContextKey!();
  if (raw.detectCached) client.detectCached = () => raw.detectCached!();
  if (raw.discoverRepository) client.discoverRepository = (signal) => raw.discoverRepository!(signal);
  if (raw.resolveRepository) client.resolveRepository = (signal) => raw.resolveRepository!(signal);
  if (raw.canonicalRepository) client.canonicalRepository = (signal) => raw.canonicalRepository!(signal);
  if (raw.forgetRepository) client.forgetRepository = () => raw.forgetRepository!();
  if (raw.list) client.list = (opts) => raw.list!(opts);
  if (raw.item) client.item = (itemType, number, opts) => raw.item!(itemType, number, opts);
  if (raw.issueComments) client.issueComments = (number, opts) => raw.issueComments!(number, opts);
  if (raw.commentCounts) client.commentCounts = (itemType, numbers, opts) => raw.commentCounts!(itemType, numbers, opts);
  if (raw.checks) client.checks = (numbers, opts) => raw.checks!(numbers, opts);
  if (raw.searchItems) client.searchItems = (itemType, query, opts) => raw.searchItems!(itemType, query, { ...opts, refresh: true });
  if (raw.viewItem) client.viewItem = (itemType, number) => raw.viewItem!(itemType, number);
  if (raw.refStatus) client.refStatus = (input, opts) => raw.refStatus!(input, opts);
  if (raw.cachedRefStatuses) client.cachedRefStatuses = (numbers) => raw.cachedRefStatuses!(numbers);
  forwardPullRequestReads(raw, client);
  return client;
}

function wrapLiveRefStatus(
  projectForge: ProjectForge,
  repoRoot: string,
  coordinator: ForgeCacheCoordinator,
  now: () => number,
): NonNullable<ForgeProjectClient['refStatus']> {
  const raw = projectForge.client;
  return async (input, opts) => {
    const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
    const numbers = normalizeNumbers([...(input.prs ?? []), ...(input.issues ?? [])]);
    const forgeId = projectForge.forge.id;
    const refSeq = numbers.length > 0 && !coordinator.isClosed()
      ? coordinator.claimRefNumbers(startCtx.key, forgeId, numbers, startCtx.persistOnDisk)
      : undefined;
    const result = await raw.refStatus!(input, opts);
    if (
      result.available
      && refSeq !== undefined
      && !coordinator.isClosed()
      && sameCacheContext(resolveForgeCacheContext(projectForge, repoRoot), startCtx)
    ) {
      persistRefStatusData(coordinator, startCtx, forgeId, result, numbers, now(), refSeq);
    }
    return result;
  };
}

/**
 * Wrap a live `ProjectForge` so ALL reads bypass `ForgeCacheStore` completely (safety-critical
 * callers never read cached entries), while live mutations and `prMergeState`/`refStatus`
 * observations write through or invalidate `ForgeCacheStore`. Delegates explicitly to `raw` so
 * class-based clients preserve prototype methods and private state.
 */
export function wrapWriteThroughLiveProjectForge(
  projectForge: ProjectForge,
  repoRoot: string,
  coordinator: ForgeCacheCoordinator,
  now: () => number = Date.now,
): ProjectForge {
  const raw = projectForge.client;
  const wrapped = forwardLiveReads(raw);
  if (raw.refStatus) wrapped.refStatus = wrapLiveRefStatus(projectForge, repoRoot, coordinator, now);

  wrapped.createPullRequest = async (input) => {
    const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
    const outcome = await raw.createPullRequest(input);
    if (outcome.ok) {
      const parsed = projectForge.forge.parsePullRequestUrl(outcome.url);
      invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, {
        kind: 'createPullRequest',
        prNumber: parsed?.number,
      }, startCtx);
    }
    return outcome;
  };
  wrapped.branchPushed = (numbers) => {
    const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
    raw.branchPushed?.(numbers);
    invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, {
      kind: 'branchPushed',
      prNumbers: numbers,
    }, startCtx);
  };
  const writeMergeState = (
    prNumber: number,
    mergeState: Extract<ForgeCacheObservation, { kind: 'prMergeState' }>['mergeState'],
    startCtx: ForgeCacheContextKey,
  ) => {
    writeThroughForgeObservation(coordinator, projectForge, repoRoot, {
      kind: 'prMergeState',
      prNumber,
      mergeState,
    }, now, startCtx);
  };

  const mergeKey = (ctx: ForgeCacheContextKey, number: number) => ({
    contextKey: ctx.key, forgeId: projectForge.forge.id, method: 'prMergeState', argsKey: String(number),
  });
  if (raw.prMergeState) {
    wrapped.prMergeState = (number) => {
      const ctx = resolveForgeCacheContext(projectForge, repoRoot);
      return coordinator.observeMerge(mergeKey(ctx, number), () => raw.prMergeState!(number, { refresh: true }), (result, current) => {
        if (current && result.available) writeMergeState(number, result.mergeState, ctx);
      });
    };
  }
  if (raw.mutateReviewThread) {
    wrapped.mutateReviewThread = async (number, input) => {
      const ctx = resolveForgeCacheContext(projectForge, repoRoot);
      try {
        return await raw.mutateReviewThread!(number, input);
      } finally {
        // A lost response can mean a successful mutation.
        invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'mutateReviewThread', prNumber: number }, ctx);
      }
    };
  }
  if (raw.readyPR) {
    wrapped.readyPR = (number, input) => {
      const ctx = resolveForgeCacheContext(projectForge, repoRoot);
      return coordinator.observeMerge(mergeKey(ctx, number), () => raw.readyPR!(number, input), (result, current) => {
        invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'readyPR', prNumber: number }, ctx);
        if (current && result.available) writeMergeState(number, result.mergeState, ctx);
      });
    };
  }
  if (raw.mergePR) {
    wrapped.mergePR = (number, input) => {
      const ctx = resolveForgeCacheContext(projectForge, repoRoot);
      return coordinator.observeMerge(mergeKey(ctx, number), () => raw.mergePR!(number, input), (result, current) => {
        if (result.merged) {
          invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'mergePR', prNumber: number }, ctx);
        } else if (current && result.current) {
          writeMergeState(number, result.current, ctx);
        }
      });
    };
  }
  if (raw.enqueuePR) {
    wrapped.enqueuePR = async (number, input) => {
      const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
      const result = await raw.enqueuePR!(number, input);
      if (result.queued) {
        invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'enqueuePR', prNumber: number }, startCtx);
      }
      return result;
    };
  }
  if (raw.enableAutoMerge) {
    wrapped.enableAutoMerge = async (number, input) => {
      const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
      const result = await raw.enableAutoMerge!(number, input);
      if (result.enabled) {
        invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'enableAutoMerge', prNumber: number }, startCtx);
      }
      return result;
    };
  }

  return { ...projectForge, client: wrapped };
}

/** Build a live, safety-critical `ProjectForgeResolver` with write-through and invalidation hooks. */
export function createWriteThroughLiveProjectForgeResolver(
  liveResolver: ProjectForgeResolver,
  coordinator: ForgeCacheCoordinator,
  now: () => number = Date.now,
): ProjectForgeResolver {
  return async (repoRoot) => {
    const resolved = await liveResolver(repoRoot);
    if (!resolved) return null;
    return wrapWriteThroughLiveProjectForge(resolved, repoRoot, coordinator, now);
  };
}

export interface ServerForgeResolversDeps {
  readonly home: Home;
  readonly projectForge?: ProjectForgeResolver | undefined;
  readonly forgeCache?: ForgeCacheCoordinator | undefined;
  readonly forgeCacheStore?: ForgeCacheStore | undefined;
  readonly forgeCacheSwr?: boolean | undefined;
  readonly forgeCacheNow?: (() => number) | undefined;
}

export interface ServerForgeResolvers {
  readonly forgeCache: ForgeCacheCoordinator;
  readonly liveProjectForge: ProjectForgeResolver;
  readonly cachedProjectForge: ProjectForgeResolver;
  readonly close: () => void;
}

/** Assemble the shared `ForgeCacheCoordinator`, live safety-critical resolver, and cached cockpit resolver. */
export function createServerForgeResolvers(deps: ServerForgeResolversDeps): ServerForgeResolvers {
  const owned = deps.forgeCache
    ? undefined
    : new ForgeCacheCoordinator(deps.forgeCacheStore ?? (() => new ForgeCacheStore({ home: deps.home })));
  const forgeCache = deps.forgeCache ?? owned!;
  const base = deps.projectForge ?? liveProjectForgeResolver(deps.home);
  const swr = deps.forgeCacheSwr ?? true;
  return {
    forgeCache,
    liveProjectForge: createWriteThroughLiveProjectForgeResolver(base, forgeCache, deps.forgeCacheNow),
    cachedProjectForge: createCachedProjectForgeResolver(base, forgeCache, { swr, now: deps.forgeCacheNow }),
    close: () => { owned?.close(); },
  };
}
