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
import { githubRequestGate } from '../core/github-request-gate.ts';
import type { Home } from '../home/home.ts';
import {
  DEFAULT_FRESH_TTL_MS,
  DEFAULT_RATE_LIMIT_RETRY_MS,
  FORGE_POLL_AFTER_HEADER,
  FORGE_RETRY_AFTER_HEADER,
  FORGE_SYNCED_AT_HEADER,
  FORGE_SYNC_HEADER,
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
  readCachedRefStatusesFromStore,
  readRefStatusThroughCache,
  type RefStatusReaderEnv,
} from './forge-cache-ref-status.ts';
import { ForgeCacheStore, type ForgeCacheEntry, type ForgeCacheKey } from './forge-cache-store.ts';
import { resolveLiveProjectForge, type ProjectForge, type ProjectForgeResolver } from './project-forge.ts';

export {
  DEFAULT_FRESH_TTL_MS,
  DEFAULT_RATE_LIMIT_RETRY_MS,
  FORGE_POLL_AFTER_HEADER,
  FORGE_RETRY_AFTER_HEADER,
  FORGE_SYNCED_AT_HEADER,
  FORGE_SYNC_HEADER,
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
  /** When false (Phase 1 default), uses fresh-TTL disk write-through mode and keeps `prMergeState` live-only. */
  readonly swr?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  readonly pausedUntil?: (() => number | undefined) | undefined;
  readonly onSync?: ((sync: ForgeSyncState) => void) | undefined;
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
  readonly list?: NonNullable<ForgeProjectClient['list']>;
  readonly item?: NonNullable<ForgeProjectClient['item']>;
  readonly issueComments?: NonNullable<ForgeProjectClient['issueComments']>;
  readonly commentCounts?: NonNullable<ForgeProjectClient['commentCounts']>;
  readonly checks?: NonNullable<ForgeProjectClient['checks']>;
  readonly searchItems?: NonNullable<ForgeProjectClient['searchItems']>;
  readonly viewItem?: NonNullable<ForgeProjectClient['viewItem']>;
  readonly refStatus?: NonNullable<ForgeProjectClient['refStatus']>;
  readonly cachedRefStatuses?: NonNullable<ForgeProjectClient['cachedRefStatuses']>;
  readonly branchPushed?: NonNullable<ForgeProjectClient['branchPushed']>;
  readonly branchPullRequests?: NonNullable<ForgeProjectClient['branchPullRequests']>;
  readonly commitPullRequests?: NonNullable<ForgeProjectClient['commitPullRequests']>;
  readonly openPullRequests?: NonNullable<ForgeProjectClient['openPullRequests']>;
  readonly prDiff?: NonNullable<ForgeProjectClient['prDiff']>;
  readonly prMergeState?: NonNullable<ForgeProjectClient['prMergeState']>;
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
    this.swr = options.swr === true;
    this.now = options.now ?? Date.now;
    this.pausedUntil = options.pausedUntil
      ?? (options.projectForge.forge.id === 'github' ? () => githubRequestGate.pausedUntil() : undefined);
    this.onSync = options.onSync;

    const raw = options.projectForge.client;

    this.detect = () => raw.detect();
    this.webUrl = (kind, ref) => raw.webUrl(kind, ref);
    this.createPullRequest = async (input) => {
      const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
      const outcome = await raw.createPullRequest(input);
      if (outcome.ok) {
        const parsed = this.projectForge.forge.parsePullRequestUrl(outcome.url);
        invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
          kind: 'createPullRequest',
          prNumber: parsed?.number,
        }, startCtx);
      }
      return outcome;
    };
    this.pullRequestComments = (number, opts) =>
      this.readCached({
        method: 'pullRequestComments',
        argsKey: String(number),
        scope: 'item',
        forceRefresh: opts?.refresh === true,
        freshTtlMs: DEFAULT_FRESH_TTL_MS,
        fetchLive: () => raw.pullRequestComments(number, { refresh: true }),
        isPersistable: (value) => value.available === true,
        unavailableReason: (value) => (value.available ? undefined : value.reason),
      });

    if (raw.cacheContextKey) this.cacheContextKey = () => raw.cacheContextKey!();
    if (raw.detectCached) this.detectCached = () => raw.detectCached!();
    if (raw.discoverRepository) this.discoverRepository = (signal) => raw.discoverRepository!(signal);
    if (raw.resolveRepository) this.resolveRepository = (signal) => raw.resolveRepository!(signal);
    if (raw.viewItem) this.viewItem = (kind, number) => raw.viewItem!(kind, number);
    if (raw.branchPullRequests) this.branchPullRequests = (heads) => raw.branchPullRequests!(heads);
    if (raw.commitPullRequests) this.commitPullRequests = (commits) => raw.commitPullRequests!(commits);
    if (raw.openPullRequests) this.openPullRequests = () => raw.openPullRequests!();

    this.attachCachedReadMethods(raw);
    this.attachMutationMethods(raw);
  }

  private refStatusEnv(): RefStatusReaderEnv {
    return {
      coordinator: this.coordinator,
      projectForge: this.projectForge,
      repoRoot: this.repoRoot,
      swr: this.swr,
      now: this.now,
      pausedUntil: this.pausedUntil,
      emitSync: (sync) => this.emitForegroundSync(sync),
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
          fetchLive: () => raw.item!(itemType, number, { refresh: true }),
          isPersistable: (value) => value.available === true && value.item !== null,
          isSingleItemMissing: (value) => value.available === true && value.item === null,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.issueComments) {
      target.issueComments = (number, opts) =>
        this.readCached({
          method: 'issueComments',
          argsKey: String(number),
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          fetchLive: () => raw.issueComments!(number, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.commentCounts) {
      target.commentCounts = (itemType, numbers, opts) => {
        const normalized = normalizeNumbers(numbers);
        return this.readCached({
          method: 'commentCounts',
          argsKey: JSON.stringify([itemType, normalized]),
          scope: 'repo',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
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
          forceRefresh: false,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          fetchLive: () => raw.searchItems!(itemType, query, opts),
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

    if (raw.prDiff) {
      target.prDiff = (number, opts) =>
        this.readCached({
          method: 'prDiff',
          argsKey: String(number),
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          fetchLive: () => raw.prDiff!(number, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
    }

    if (raw.prMergeState) {
      target.prMergeState = (number, opts) => {
        // Phase 1 default (`swr: false`) keeps `prMergeState` strictly live-only.
        if (!this.swr) {
          return raw.prMergeState!(number, opts);
        }
        return this.readCached({
          method: 'prMergeState',
          argsKey: String(number),
          scope: 'item',
          forceRefresh: opts?.refresh === true,
          freshTtlMs: DEFAULT_FRESH_TTL_MS,
          fetchLive: () => raw.prMergeState!(number, { refresh: true }),
          isPersistable: (value) => value.available === true,
          unavailableReason: (value) => (value.available ? undefined : value.reason),
        });
      };
    }
  }

  private attachMutationMethods(raw: ForgeProjectClient): void {
    const target = this as {
      branchPushed?: ForgeProjectClient['branchPushed'];
      readyPR?: ForgeProjectClient['readyPR'];
      mergePR?: ForgeProjectClient['mergePR'];
      enqueuePR?: ForgeProjectClient['enqueuePR'];
      enableAutoMerge?: ForgeProjectClient['enableAutoMerge'];
    };

    target.branchPushed = (numbers) => {
      const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
      raw.branchPushed?.(numbers);
      invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
        kind: 'branchPushed',
        prNumbers: numbers,
      }, startCtx);
    };
    if (raw.readyPR) {
      target.readyPR = async (number, input) => {
        const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
        const result = await raw.readyPR!(number, input);
        invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
          kind: 'readyPR',
          prNumber: number,
        }, startCtx);
        if (result.available) {
          writeThroughForgeObservation(this.coordinator, this.projectForge, this.repoRoot, {
            kind: 'prMergeState',
            prNumber: number,
            mergeState: result.mergeState,
          }, this.now, startCtx);
        }
        return result;
      };
    }
    if (raw.mergePR) {
      target.mergePR = async (number, input) => {
        const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
        const result = await raw.mergePR!(number, input);
        if (result.merged) {
          invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
            kind: 'mergePR',
            prNumber: number,
          }, startCtx);
        } else if (result.current) {
          writeThroughForgeObservation(this.coordinator, this.projectForge, this.repoRoot, {
            kind: 'prMergeState',
            prNumber: number,
            mergeState: result.current,
          }, this.now, startCtx);
        }
        return result;
      };
    }
    if (raw.enqueuePR) {
      target.enqueuePR = async (number, input) => {
        const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
        const result = await raw.enqueuePR!(number, input);
        if (result.queued) {
          invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
            kind: 'enqueuePR',
            prNumber: number,
          }, startCtx);
        }
        return result;
      };
    }
    if (raw.enableAutoMerge) {
      target.enableAutoMerge = async (number, input) => {
        const startCtx = resolveForgeCacheContext(this.projectForge, this.repoRoot);
        const result = await raw.enableAutoMerge!(number, input);
        if (result.enabled) {
          invalidateForgeCacheForMutation(this.coordinator, this.projectForge, this.repoRoot, {
            kind: 'enableAutoMerge',
            prNumber: number,
          }, startCtx);
        }
        return result;
      };
    }
  }

  private emitForegroundSync(sync: ForgeSyncState): void {
    this.onSync?.(sync);
    notifyActiveForgeSyncObserver(sync);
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
        this.emitForegroundSync({ status: 'fresh', syncedAt: isoTime(stored.entry.syncedAt) });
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
      this.emitForegroundSync({ status: 'fresh', syncedAt });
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
        this.applyFetchValue(flight, key, access, ctx, spec, value);
        return value;
      } catch (err) {
        this.applyFetchThrow(flight, key, access, ctx, spec, err);
        throw err;
      }
    })();
    flight = this.coordinator.registerFlight(key, ctx.persistOnDisk, promise);
    return flight;
  }

  private applyFetchValue<T>(
    flight: FlightRecord<T>,
    key: ForgeCacheKey,
    access: { persistOnDisk: boolean },
    ctx: ForgeCacheContextKey,
    spec: CachedReadSpec<T>,
    value: T,
  ): void {
    if (this.coordinator.isClosed() || flight.cancelled || !sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx)) return;
    const now = this.now();
    if (spec.isSingleItemMissing?.(value)) {
      this.coordinator.deleteKey(key, access);
      return;
    }
    if (spec.isPersistable(value)) {
      spec.beforePersist?.(ctx.key, value);
      this.coordinator.store.set(key, { payloadJson: JSON.stringify(value), syncedAt: now }, access);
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
    const activeFallback = () =>
      (!flight.cancelled && sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx))
        ? storedFallback
        : undefined;
    try {
      const value = await flight.promise;
      if (spec.isPersistable(value) || spec.isSingleItemMissing?.(value)) {
        if (!flight.cancelled && sameCacheContext(resolveForgeCacheContext(this.projectForge, this.repoRoot), ctx)) {
          spec.onLiveSuccess?.(ctx.key, value);
        }
        this.emitForegroundSync({ status: 'fresh', syncedAt: isoTime(this.now()) });
        return value;
      }
      return this.maybePreserveOnUnavailable(spec, value, activeFallback()) ?? value;
    } catch (err) {
      const fallback = this.maybePreserveOnThrow(spec, err, activeFallback());
      if (fallback !== undefined) return fallback;
      throw err;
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
    forge: projectForge.forge,
    remote: projectForge.remote,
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
  if (raw.list) client.list = (opts) => raw.list!(opts);
  if (raw.item) client.item = (itemType, number, opts) => raw.item!(itemType, number, opts);
  if (raw.issueComments) client.issueComments = (number, opts) => raw.issueComments!(number, opts);
  if (raw.commentCounts) client.commentCounts = (itemType, numbers, opts) => raw.commentCounts!(itemType, numbers, opts);
  if (raw.checks) client.checks = (numbers, opts) => raw.checks!(numbers, opts);
  if (raw.searchItems) client.searchItems = (itemType, query, opts) => raw.searchItems!(itemType, query, opts);
  if (raw.viewItem) client.viewItem = (itemType, number) => raw.viewItem!(itemType, number);
  if (raw.refStatus) client.refStatus = (input, opts) => raw.refStatus!(input, opts);
  if (raw.cachedRefStatuses) client.cachedRefStatuses = (numbers) => raw.cachedRefStatuses!(numbers);
  if (raw.branchPullRequests) client.branchPullRequests = (heads) => raw.branchPullRequests!(heads);
  if (raw.commitPullRequests) client.commitPullRequests = (commits) => raw.commitPullRequests!(commits);
  if (raw.openPullRequests) client.openPullRequests = () => raw.openPullRequests!();
  if (raw.prDiff) client.prDiff = (number, opts) => raw.prDiff!(number, opts);
  return client;
}

function wrapLiveRefStatus(
  projectForge: ProjectForge,
  repoRoot: string,
  coordinator: ForgeCacheCoordinator,
  now: () => number,
): NonNullable<ForgeProjectClient['refStatus']> {
  const rawRefStatus = projectForge.client.refStatus!;
  return async (input, opts) => {
    const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
    const numbers = normalizeNumbers([...(input.prs ?? []), ...(input.issues ?? [])]);
    const forgeId = projectForge.forge.id;
    const refSeq = numbers.length > 0 && !coordinator.isClosed()
      ? coordinator.claimRefNumbers(startCtx.key, forgeId, numbers, startCtx.persistOnDisk)
      : undefined;
    const result = await rawRefStatus(input, opts);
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

  if (raw.prMergeState) {
    wrapped.prMergeState = async (number, opts) => {
      const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
      const result = await raw.prMergeState!(number, opts);
      if (result.available) writeMergeState(number, result.mergeState, startCtx);
      return result;
    };
  }
  if (raw.readyPR) {
    wrapped.readyPR = async (number, input) => {
      const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
      const result = await raw.readyPR!(number, input);
      invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'readyPR', prNumber: number }, startCtx);
      if (result.available) writeMergeState(number, result.mergeState, startCtx);
      return result;
    };
  }
  if (raw.mergePR) {
    wrapped.mergePR = async (number, input) => {
      const startCtx = resolveForgeCacheContext(projectForge, repoRoot);
      const result = await raw.mergePR!(number, input);
      if (result.merged) {
        invalidateForgeCacheForMutation(coordinator, projectForge, repoRoot, { kind: 'mergePR', prNumber: number }, startCtx);
      } else if (result.current) {
        writeMergeState(number, result.current, startCtx);
      }
      return result;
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

  return { forge: projectForge.forge, remote: projectForge.remote, client: wrapped };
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
  readonly home: Pick<Home, 'cache'>;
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
  readonly swr: boolean;
  readonly close: () => void;
}

/** Assemble the shared `ForgeCacheCoordinator`, live safety-critical resolver, and cached cockpit resolver. */
export function createServerForgeResolvers(deps: ServerForgeResolversDeps): ServerForgeResolvers {
  const owned = deps.forgeCache
    ? undefined
    : new ForgeCacheCoordinator(deps.forgeCacheStore ?? (() => new ForgeCacheStore({ home: deps.home })));
  const forgeCache = deps.forgeCache ?? owned!;
  const base = deps.projectForge ?? resolveLiveProjectForge;
  const swr = deps.forgeCacheSwr === true;
  return {
    forgeCache,
    liveProjectForge: createWriteThroughLiveProjectForgeResolver(base, forgeCache, deps.forgeCacheNow),
    cachedProjectForge: createCachedProjectForgeResolver(base, forgeCache, { swr, now: deps.forgeCacheNow }),
    swr,
    close: () => { owned?.close(); },
  };
}
