/**
 * Shared runtime coordinator, context/error classifiers, and mutation write-through helpers for
 * `CachedForgeClient` (spec `.ai/specs/2026-12-18-forge-local-cache.md`, ADR 0074).
 *
 * Lives in `server/` (`shell` layer) with zero imports from `features/github/`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ForgeSyncState, GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import type {
  ForgeCacheContextKey,
  ForgeListOptions,
  ForgePrMergeState,
} from '../core/forge-registry.ts';
import { githubCallLogin, isGithubRateLimit } from '../core/github-request-gate.ts';
import type { ForgeCacheEntry, ForgeCacheKey, ForgeCacheStore } from './forge-cache-store.ts';
import type { ProjectForge } from './project-forge.ts';

export const SWR_COOLDOWN_MS = 20_000;
export const SWR_POLL_AFTER_MS = 1_500;
export const DEFAULT_FRESH_TTL_MS = 60_000;
export const REF_STATUS_CLOSED_TTL_MS = 10 * 60_000;
export const REF_STATUS_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;

export const EXPLICIT_REFRESH_DEPENDENT_METHODS = [
  'searchItems',
  'checks',
  'commentCounts',
  'refStatus',
  'pullRequestComments',
  'issueComments',
] as const;

export type { ForgeSyncState };
export type ForgeSyncStatus = ForgeSyncState['status'];

export type ForgeCacheMutation =
  | { readonly kind: 'branchPushed'; readonly prNumbers: readonly number[] }
  | { readonly kind: 'createPullRequest'; readonly prNumber?: number | undefined }
  | { readonly kind: 'mergePR'; readonly prNumber: number }
  | { readonly kind: 'mutateReviewThread'; readonly prNumber: number }
  | { readonly kind: 'readyPR'; readonly prNumber: number }
  | { readonly kind: 'enqueuePR'; readonly prNumber: number }
  | { readonly kind: 'enableAutoMerge'; readonly prNumber: number };

export type ForgeCacheObservation =
  | { readonly kind: 'prMergeState'; readonly prNumber: number; readonly mergeState: ForgePrMergeState }
  | { readonly kind: 'refStatus'; readonly data: Extract<GithubRefStatusData, { available: true }> };

export interface StoredRefStatusEntry {
  readonly number: number;
  readonly refType: 'pr' | 'issue';
  readonly status: ReferenceStatus;
  readonly conflicting: boolean | undefined;
  readonly recheckAfterMs: number | null;
}

export interface FlightRecord<T = unknown> {
  readonly contextKey: string;
  readonly forgeId: string;
  readonly method: string;
  readonly argsKey: string;
  readonly persistOnDisk: boolean;
  readonly promise: Promise<{ value: T; syncedAt: number }>;
  readonly refSeq?: number | undefined;
  cancelled: boolean;
}

/** True when two live-resolved cache contexts share both key and disk eligibility. */
export function sameCacheContext(a: ForgeCacheContextKey, b: ForgeCacheContextKey): boolean {
  return a.key === b.key && a.persistOnDisk === b.persistOnDisk;
}

const MAX_FAILED_TRACKED = 2_000;
const MAX_VIEWER_LOGINS = 256;
const MAX_REF_SEQ_TRACKED = 4_000;

type SyncObserver = (sync: ForgeSyncState, startedAt?: number) => void;
const syncObserverStorage = new AsyncLocalStorage<SyncObserver>();

/** Run `fn` with a request-scoped sync observer; foreground reads invoke `onSync` without cross-request races. */
export function withForgeSyncObserver<T>(onSync: SyncObserver, fn: () => Promise<T>): Promise<T> {
  return syncObserverStorage.run(onSync, fn);
}

/** Run `fn` and capture the foreground `ForgeSyncState` emitted during the call. */
export async function observeForgeSync<T>(fn: () => Promise<T>): Promise<{ value: T; sync?: ForgeSyncState | undefined; startedAt?: number | undefined }> {
  let sync: ForgeSyncState | undefined;
  let startedAt: number | undefined;
  const value = await withForgeSyncObserver((next, start) => { sync = next; startedAt = start; }, fn);
  return sync ? { value, sync, ...(startedAt === undefined ? {} : { startedAt }) } : { value };
}

/** Emit sync metadata to the active request-scoped observer, if any. */
export function notifyActiveForgeSyncObserver(sync: ForgeSyncState, startedAt?: number): void {
  syncObserverStorage.getStore()?.(sync, startedAt);
}

/**
 * Resolve the current cache context key live on every operation (never cached across calls).
 * Non-GitHub forges without `cacheContextKey()` default to `[forge.id, repoRoot, host, owner, repo]`.
 * The key of the project's login comes after that for every forge, so a forge that leaves the login
 * out of its own key still never shows the data of another login.
 */
export function resolveForgeCacheContext(
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client' | 'login'>,
  repoRoot: string,
): ForgeCacheContextKey {
  const login = projectForge.login && githubCallLogin(projectForge.login);
  const usable = login?.usable ?? true;
  const base = [
    projectForge.forge.id,
    repoRoot,
    projectForge.remote.host.toLowerCase(),
    projectForge.remote.owner.toLowerCase(),
    projectForge.remote.repo.toLowerCase(),
    ...(login?.key === undefined ? [] : [`login:${login.key}`]),
  ];
  if (projectForge.client.cacheContextKey) {
    const scoped = projectForge.client.cacheContextKey();
    return {
      key: JSON.stringify([...base, scoped.key]),
      persistOnDisk: usable && scoped.persistOnDisk,
    };
  }
  return {
    key: JSON.stringify(base),
    persistOnDisk: usable,
  };
}

export type ForgeErrorClass = 'rate-limit' | 'evict-context' | 'evict-item' | 'transient';

const AUTH_FAILURE_RE = /\b401\b|bad credentials|unauthorized|not authorized|authentication failed|not logged into|not signed in|requires authentication/i;
const ACCESS_FORBIDDEN_RE = /\b403\b|forbidden|permission denied|resource not accessible|access denied/i;
const REPO_NOT_FOUND_RE = /could not resolve to a repository|did not resolve this repository|repository not found|repository handle unavailable/i;
const GENERIC_NOT_FOUND_RE = /\b404\b|not found|could not resolve to a pullrequest|could not resolve to an issue|no pull requests found/i;

/** Classify a forge error message into rate-limit, context eviction, single-item eviction, or transient. */
export function classifyForgeError(message: string, scope: 'repo' | 'item'): ForgeErrorClass {
  if (isGithubRateLimit(message)) return 'rate-limit';
  if (AUTH_FAILURE_RE.test(message)) return 'evict-context';
  if (/\bgh auth login\b/i.test(message) && !/gh CLI not found/i.test(message)) return 'evict-context';
  if (ACCESS_FORBIDDEN_RE.test(message)) return 'evict-context';
  if (REPO_NOT_FOUND_RE.test(message)) return 'evict-context';
  if (GENERIC_NOT_FOUND_RE.test(message)) return scope === 'repo' ? 'evict-context' : 'evict-item';
  return 'transient';
}

export function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeNumbers(numbers: readonly number[]): number[] {
  return [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
}

export function listArgsKey(options?: ForgeListOptions): string {
  return JSON.stringify({
    limit: options?.limit ?? 30,
    issuesCursor: options?.issuesCursor ?? null,
    prsCursor: options?.prsCursor ?? null,
    issuesDone: options?.issuesDone === true,
    prsDone: options?.prsDone === true,
  });
}

export function searchArgsKey(
  itemType: 'issue' | 'pr',
  query: string,
  limit: number | undefined,
  viewerLogin: string | undefined,
): string {
  const trimmed = query.trim();
  const hasViewerScope = /@me\b/i.test(trimmed);
  return hasViewerScope
    ? JSON.stringify([itemType, trimmed, limit ?? null, viewerLogin ?? null])
    : JSON.stringify([itemType, trimmed, limit ?? null]);
}

export function refStatusTtlMs(entry: StoredRefStatusEntry): number {
  let base: number;
  switch (entry.status) {
    case 'merged':
      base = REF_STATUS_MERGED_TTL_MS;
      break;
    case 'closed':
    case 'completed':
    case 'not-planned':
      base = REF_STATUS_CLOSED_TTL_MS;
      break;
    default:
      base = DEFAULT_FRESH_TTL_MS;
      break;
  }
  if (entry.recheckAfterMs !== null && entry.recheckAfterMs > 0) {
    return Math.min(base, entry.recheckAfterMs);
  }
  return base;
}

export function parseStoredRefEntry(raw: string): StoredRefStatusEntry | null {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredRefStatusEntry> | null;
    if (
      parsed
      && typeof parsed === 'object'
      && typeof parsed.number === 'number'
      && (parsed.refType === 'pr' || parsed.refType === 'issue')
      && typeof parsed.status === 'string'
    ) {
      return {
        number: parsed.number,
        refType: parsed.refType,
        status: parsed.status as ReferenceStatus,
        conflicting: typeof parsed.conflicting === 'boolean' ? parsed.conflicting : undefined,
        recheckAfterMs: typeof parsed.recheckAfterMs === 'number' ? parsed.recheckAfterMs : null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function flightMapKey(key: ForgeCacheKey, persistOnDisk: boolean): string {
  return JSON.stringify([persistOnDisk ? 1 : 0, key.contextKey, key.forgeId, key.method, key.argsKey]);
}

function refFlightMapKey(contextKey: string, forgeId: string, number: number, persistOnDisk: boolean): string {
  return JSON.stringify([persistOnDisk ? 1 : 0, contextKey, forgeId, 'refStatus', String(number)]);
}

function refBatchMapKey(contextKey: string, forgeId: string, batchKey: string, persistOnDisk: boolean): string {
  return JSON.stringify([persistOnDisk ? 1 : 0, contextKey, forgeId, 'refStatusBatch', batchKey]);
}

/**
 * Shared runtime coordinator for `CachedForgeClient` instances across one server: owns the lazy or
 * injected `ForgeCacheStore`, singleflight deduplication, in-flight cancellation on eviction or
 * mutation, transient failure cooldown tracking, and per-context `viewerLogin` tracking.
 */
export class ForgeCacheCoordinator {
  private readonly storeSource: ForgeCacheStore | (() => ForgeCacheStore);
  private ownedStore: ForgeCacheStore | undefined;
  private closed = false;

  private readonly observations = new Set<ForgeCacheKey>();
  private readonly inFlight = new Map<string, FlightRecord>();
  private readonly refInFlight = new Map<string, FlightRecord>();
  private readonly refBatchInFlight = new Map<string, FlightRecord>();
  private readonly refNumberSeq = new Map<string, number>();
  private nextRefSeq = 0;
  private minEvictedRefSeq = 0;
  private readonly failedAt = new Map<string, number>();
  private readonly viewerLogins = new Map<string, string>();
  private readonly evictedContexts = new Set<string>();
  private evictionOverflow = false;
  private readonly activeAfterOverflow = new Set<string>();
  private readonly backgroundPromises = new Set<Promise<void>>();

  constructor(storeOrFactory: ForgeCacheStore | (() => ForgeCacheStore)) {
    this.storeSource = storeOrFactory;
  }

  get store(): ForgeCacheStore {
    if (typeof this.storeSource !== 'function') return this.storeSource;
    if (!this.ownedStore) {
      this.ownedStore = this.storeSource();
      if (this.closed) this.ownedStore.close();
    }
    return this.ownedStore;
  }

  hasOpenedStore(): boolean {
    return typeof this.storeSource !== 'function' || this.ownedStore !== undefined;
  }

  isClosed(): boolean {
    return this.closed;
  }

  recordViewerLogin(contextKey: string, login: string | undefined): void {
    const normalized = login?.trim().toLowerCase();
    if (!normalized) return;
    this.viewerLogins.delete(contextKey);
    this.viewerLogins.set(contextKey, normalized);
    while (this.viewerLogins.size > MAX_VIEWER_LOGINS) {
      this.viewerLogins.delete(this.viewerLogins.keys().next().value!);
    }
  }

  getViewerLogin(contextKey: string): string | undefined {
    return this.viewerLogins.get(contextKey);
  }

  getFlight<T>(key: ForgeCacheKey, persistOnDisk: boolean): FlightRecord<T> | undefined {
    const flight = this.inFlight.get(flightMapKey(key, persistOnDisk));
    return flight && !flight.cancelled ? (flight as FlightRecord<T>) : undefined;
  }

  registerFlight<T>(key: ForgeCacheKey, persistOnDisk: boolean, promise: FlightRecord<T>['promise']): FlightRecord<T> {
    const mapKey = flightMapKey(key, persistOnDisk);
    const flight: FlightRecord<T> = { ...key, persistOnDisk, promise, cancelled: false };
    this.inFlight.set(mapKey, flight);
    void promise.finally(() => {
      if (this.inFlight.get(mapKey) === flight) this.inFlight.delete(mapKey);
    }).catch(() => undefined);
    return flight;
  }

  getRefBatchFlight<T>(
    contextKey: string,
    forgeId: string,
    batchKey: string,
    persistOnDisk: boolean,
  ): FlightRecord<T> | undefined {
    const flight = this.refBatchInFlight.get(refBatchMapKey(contextKey, forgeId, batchKey, persistOnDisk));
    if (!flight || !this.ownsBatch(flight)) return undefined;
    return flight as FlightRecord<T>;
  }

  ownsBatch(flight: FlightRecord): boolean {
    const { contextKey, forgeId, persistOnDisk, refSeq } = flight;
    return !flight.cancelled && refSeq !== undefined && flight.argsKey.split(',').every((n) =>
      this.isRefNumberOwned(contextKey, forgeId, Number(n), persistOnDisk, refSeq));
  }

  hasRefInFlight(contextKey: string, forgeId: string, number: number, persistOnDisk: boolean): boolean {
    const flight = this.refInFlight.get(refFlightMapKey(contextKey, forgeId, number, persistOnDisk));
    return flight !== undefined && !flight.cancelled;
  }

  claimRefNumbers(
    contextKey: string,
    forgeId: string,
    numbers: readonly number[],
    persistOnDisk: boolean,
  ): number {
    // A replacement claim also supersedes any response retaining this number as a warm sibling.
    const claimed = new Set(numbers);
    for (const token of this.observations) {
      if (token.contextKey === contextKey && token.forgeId === forgeId && token.method === 'refStatus'
        && token.argsKey.split(',').some(n => claimed.has(Number(n)))) this.observations.delete(token);
    }
    const seq = ++this.nextRefSeq;
    for (const n of numbers) {
      const k = refFlightMapKey(contextKey, forgeId, n, persistOnDisk);
      this.refNumberSeq.delete(k);
      this.refNumberSeq.set(k, seq);
    }
    while (this.refNumberSeq.size > MAX_REF_SEQ_TRACKED) {
      const oldestKey = this.refNumberSeq.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestSeq = this.refNumberSeq.get(oldestKey) ?? 0;
      if (oldestSeq > this.minEvictedRefSeq) this.minEvictedRefSeq = oldestSeq;
      this.refNumberSeq.delete(oldestKey);
    }
    return seq;
  }

  isRefNumberOwned(
    contextKey: string,
    forgeId: string,
    number: number,
    persistOnDisk: boolean,
    seq: number,
  ): boolean {
    if (seq <= this.minEvictedRefSeq) return false;
    return this.refNumberSeq.get(refFlightMapKey(contextKey, forgeId, number, persistOnDisk)) === seq;
  }

  registerRefBatchFlight<T>(
    contextKey: string,
    forgeId: string,
    batchKey: string,
    numbers: readonly number[],
    persistOnDisk: boolean,
    promise: FlightRecord<T>['promise'],
  ): FlightRecord<T> {
    const refSeq = this.claimRefNumbers(contextKey, forgeId, numbers, persistOnDisk);
    const flight: FlightRecord<T> = {
      contextKey,
      forgeId,
      method: 'refStatus',
      argsKey: numbers.join(','),
      persistOnDisk,
      promise,
      refSeq,
      cancelled: false,
    };
    const bKey = refBatchMapKey(contextKey, forgeId, batchKey, persistOnDisk);
    const numKeys = numbers.map((n) => refFlightMapKey(contextKey, forgeId, n, persistOnDisk));
    this.refBatchInFlight.set(bKey, flight);
    for (const k of numKeys) this.refInFlight.set(k, flight);
    void promise.finally(() => {
      if (this.refBatchInFlight.get(bKey) === flight) this.refBatchInFlight.delete(bKey);
      for (const k of numKeys) {
        if (this.refInFlight.get(k) === flight) this.refInFlight.delete(k);
      }
    }).catch(() => undefined);
    return flight;
  }

  trackBackground(promise: Promise<void>): void {
    this.backgroundPromises.add(promise);
    void promise.finally(() => {
      this.backgroundPromises.delete(promise);
    });
  }

  async waitForBackgroundRefreshes(): Promise<void> {
    while (this.backgroundPromises.size > 0) {
      await Promise.allSettled([...this.backgroundPromises]);
    }
  }

  markFailed(key: ForgeCacheKey, persistOnDisk: boolean, at: number): void {
    const mapKey = flightMapKey(key, persistOnDisk);
    this.failedAt.delete(mapKey);
    this.failedAt.set(mapKey, at);
    while (this.failedAt.size > MAX_FAILED_TRACKED) {
      this.failedAt.delete(this.failedAt.keys().next().value!);
    }
  }

  clearFailure(key: ForgeCacheKey, persistOnDisk: boolean): void {
    this.failedAt.delete(flightMapKey(key, persistOnDisk));
  }

  isFailureCoolingDown(key: ForgeCacheKey, persistOnDisk: boolean, now: number): boolean {
    const at = this.failedAt.get(flightMapKey(key, persistOnDisk));
    return at !== undefined && now - at < SWR_COOLDOWN_MS;
  }

  markContextActive(contextKey: string): void {
    if (this.evictionOverflow) {
      this.activeAfterOverflow.delete(contextKey);
      this.activeAfterOverflow.add(contextKey);
      while (this.activeAfterOverflow.size > MAX_VIEWER_LOGINS) {
        this.activeAfterOverflow.delete(this.activeAfterOverflow.values().next().value!);
      }
      return;
    }
    this.evictedContexts.delete(contextKey);
  }

  isContextEvicted(contextKey: string): boolean {
    if (this.evictionOverflow) return !this.activeAfterOverflow.has(contextKey);
    return this.evictedContexts.has(contextKey);
  }

  cancelOtherFlights(contextKey: string, forgeId: string, method: string, keepArgsKey: string): void {
    this.cancelFlights((flight) =>
      flight.contextKey === contextKey
      && flight.forgeId === forgeId
      && flight.method === method
      && flight.argsKey !== keepArgsKey,
    );
  }

  invalidateExplicitListRefresh(
    contextKey: string,
    forgeId: string,
    keepArgsKey: string,
    mode: 'before-persist' | 'after-join',
  ): void {
    this.cancelOtherFlights(contextKey, forgeId, 'list', keepArgsKey);
    const keepDisk = flightMapKey({ contextKey, forgeId, method: 'list', argsKey: keepArgsKey }, true);
    const keepMem = flightMapKey({ contextKey, forgeId, method: 'list', argsKey: keepArgsKey }, false);
    const prefixDisk = JSON.stringify([1, contextKey, forgeId, 'list']).slice(0, -1);
    const prefixMem = JSON.stringify([0, contextKey, forgeId, 'list']).slice(0, -1);
    this.clearFailuresWhere((k) =>
      (k.startsWith(prefixDisk) || k.startsWith(prefixMem)) && k !== keepDisk && k !== keepMem,
    );
    if (!this.closed) {
      if (mode === 'before-persist') {
        this.store.evictPrefix(contextKey, forgeId, 'list');
      } else {
        for (const persistOnDisk of [true, false]) {
          for (const entry of this.store.listEntries(contextKey, forgeId, 'list', { persistOnDisk })) {
            if (entry.argsKey !== keepArgsKey) this.store.delete(entry, { persistOnDisk });
          }
        }
      }
    }
    for (const method of EXPLICIT_REFRESH_DEPENDENT_METHODS) {
      this.evictPrefix(contextKey, forgeId, method);
    }
  }

  evictContext(contextKey: string): number {
    this.cancelFlights((flight) => flight.contextKey === contextKey);
    this.clearRefSeqWhere((k) => k.includes(JSON.stringify(contextKey)));
    this.clearFailuresWhere((k) => k.includes(JSON.stringify(contextKey)));
    this.viewerLogins.delete(contextKey);
    if (this.evictionOverflow) {
      this.activeAfterOverflow.delete(contextKey);
    } else {
      this.evictedContexts.add(contextKey);
      if (this.evictedContexts.size > MAX_VIEWER_LOGINS) {
        this.evictionOverflow = true;
        this.evictedContexts.clear();
        this.activeAfterOverflow.clear();
      }
    }
    if (this.closed) return 0;
    return this.store.evictContext(contextKey);
  }

  evictPrefix(contextKey: string, forgeId: string, method?: string): number {
    this.cancelFlights((flight) =>
      flight.contextKey === contextKey
      && flight.forgeId === forgeId
      && (method === undefined || flight.method === method),
    );
    const prefixWithDisk = JSON.stringify([1, contextKey, forgeId, ...(method ? [method] : [])]).slice(0, -1);
    const prefixNoDisk = JSON.stringify([0, contextKey, forgeId, ...(method ? [method] : [])]).slice(0, -1);
    if (method === undefined || method === 'refStatus') {
      const refDisk = JSON.stringify([1, contextKey, forgeId, 'refStatus']).slice(0, -1);
      const refMem = JSON.stringify([0, contextKey, forgeId, 'refStatus']).slice(0, -1);
      this.clearRefSeqWhere((k) => k.startsWith(refDisk) || k.startsWith(refMem));
    }
    this.clearFailuresWhere((k) => k.startsWith(prefixWithDisk) || k.startsWith(prefixNoDisk));
    if (this.closed) return 0;
    return this.store.evictPrefix(contextKey, forgeId, method);
  }

  deleteKey(key: ForgeCacheKey, options?: { persistOnDisk?: boolean | undefined }): boolean {
    this.cancelFlights((flight) =>
      flight.contextKey === key.contextKey
      && flight.forgeId === key.forgeId
      && flight.method === key.method
      && (flight.argsKey === key.argsKey || (key.method === 'refStatus' && flight.argsKey.split(',').includes(key.argsKey))),
    );
    if (key.method === 'refStatus') {
      const num = Number(key.argsKey);
      if (Number.isInteger(num) && num > 0) {
        if (options?.persistOnDisk !== false) this.refNumberSeq.delete(refFlightMapKey(key.contextKey, key.forgeId, num, true));
        if (options?.persistOnDisk !== true) this.refNumberSeq.delete(refFlightMapKey(key.contextKey, key.forgeId, num, false));
      }
    }
    if (options?.persistOnDisk === false) {
      this.failedAt.delete(flightMapKey(key, false));
    } else if (options?.persistOnDisk === true) {
      this.failedAt.delete(flightMapKey(key, true));
    } else {
      this.failedAt.delete(flightMapKey(key, true));
      this.failedAt.delete(flightMapKey(key, false));
    }
    if (this.closed) return false;
    return this.store.delete(key, options);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelFlights(() => true);
    this.refNumberSeq.clear();
    this.failedAt.clear();
    this.viewerLogins.clear();
    this.evictedContexts.clear();
    this.evictionOverflow = false;
    this.activeAfterOverflow.clear();
    this.ownedStore?.close();
    this.ownedStore = undefined;
  }

  // One token per response, independent of flight cleanup. Key invalidation revokes even
  // retained hits and reads that have finished writing but have not yet returned to the caller.
  observe(key: ForgeCacheKey) {
    const token = { ...key };
    this.observations.add(token);
    return {
      current: () => !this.closed && this.observations.has(token),
      release: () => this.observations.delete(token),
    };
  }

  async observeMerge<T>(key: ForgeCacheKey, read: () => Promise<T>, commit: (value: T, current: boolean) => void): Promise<T> {
    const observation = this.observe(key);
    try {
      const value = await read();
      commit(value, observation.current());
      return value;
    } finally {
      observation.release();
    }
  }

  // A definitive absence is a successful observation by the current owner, not a
  // mutation. Keep the claim so a partial batch cannot revoke its own response.
  recordMissing(key: ForgeCacheKey, persistOnDisk: boolean): void {
    this.clearFailure(key, persistOnDisk);
    this.store.delete(key, { persistOnDisk });
  }

  private cancelFlights(predicate: (flight: ForgeCacheKey) => boolean): void {
    for (const token of this.observations) {
      if (predicate(token)) this.observations.delete(token);
    }
    for (const map of [this.inFlight, this.refInFlight, this.refBatchInFlight]) {
      for (const [k, flight] of map) {
        if (!predicate(flight)) continue;
        flight.cancelled = true;
        map.delete(k);
      }
    }
  }

  private clearRefSeqWhere(predicate: (mapKey: string) => boolean): void {
    for (const key of this.refNumberSeq.keys()) {
      if (predicate(key)) this.refNumberSeq.delete(key);
    }
  }

  private clearFailuresWhere(predicate: (mapKey: string) => boolean): void {
    for (const key of this.failedAt.keys()) {
      if (predicate(key)) this.failedAt.delete(key);
    }
  }
}

export function persistRefStatusData(
  coordinator: ForgeCacheCoordinator,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  data: Extract<GithubRefStatusData, { available: true }>,
  requestedNumbers: readonly number[],
  syncedAt: number,
  ownerSeq?: number,
): void {
  if (coordinator.isClosed()) return;
  const access = { persistOnDisk: ctx.persistOnDisk };
  const conflictSet = data.conflicts && new Set(data.conflicts);
  // An older forge may report status without observing mergeability. Only an explicit
  // list can clear a mark; never carry one across a context or reference kind change.
  const conflictFor = (key: ForgeCacheKey, number: number) => {
    if (conflictSet) return conflictSet.has(number);
    const prior = coordinator.store.get(key, access);
    const parsed = prior && parseStoredRefEntry(prior.payloadJson);
    return parsed?.refType === 'pr' && parsed.number === number ? parsed.conflicting : undefined;
  };
  const seen = new Set<number>();
  const owns = (number: number) =>
    ownerSeq === undefined || coordinator.isRefNumberOwned(ctx.key, forgeId, number, ctx.persistOnDisk, ownerSeq);

  const writeGroup = (entries: Record<number, ReferenceStatus>, refType: 'pr' | 'issue') => {
    for (const [rawNum, status] of Object.entries(entries)) {
      const number = Number(rawNum);
      if (!Number.isInteger(number) || number <= 0) continue;
      seen.add(number);
      if (!owns(number)) continue;
      const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(number) };
      const entry: StoredRefStatusEntry = {
        number,
        refType,
        status,
        conflicting: refType === 'pr' ? conflictFor(key, number) : undefined,
        recheckAfterMs: refType === 'pr' && status === 'merged' ? null : (data.recheckAfterMs ?? DEFAULT_FRESH_TTL_MS),
      };
      coordinator.store.set(key, { payloadJson: JSON.stringify(entry), syncedAt }, access);
      coordinator.clearFailure(key, ctx.persistOnDisk);
    }
  };

  writeGroup(data.prs, 'pr');
  writeGroup(data.issues, 'issue');
  coordinator.markContextActive(ctx.key);

  for (const number of requestedNumbers) {
    if (!seen.has(number) && owns(number)) {
      coordinator.recordMissing({ contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(number) }, ctx.persistOnDisk);
    }
  }
}

/** Write a fresh live observation through to `ForgeCacheStore` without reading from the cache. */
export function writeThroughForgeObservation(
  coordinator: ForgeCacheCoordinator,
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client' | 'login'>,
  repoRoot: string,
  observation: ForgeCacheObservation,
  now: () => number = Date.now,
  capturedContext?: ForgeCacheContextKey,
): void {
  if (coordinator.isClosed()) return;
  const currentCtx = resolveForgeCacheContext(projectForge, repoRoot);
  if (capturedContext && !sameCacheContext(currentCtx, capturedContext)) {
    return;
  }
  const ctx = capturedContext ?? currentCtx;
  const access = { persistOnDisk: ctx.persistOnDisk };
  const forgeId = projectForge.forge.id;
  const syncedAt = now();
  if (observation.kind === 'prMergeState') {
    const key: ForgeCacheKey = {
      contextKey: ctx.key,
      forgeId,
      method: 'prMergeState',
      argsKey: String(observation.prNumber),
    };
    coordinator.deleteKey(key, access);
    coordinator.store.set(
      key,
      { payloadJson: JSON.stringify({ available: true, mergeState: observation.mergeState }), syncedAt },
      access,
    );
    coordinator.markContextActive(ctx.key);
    return;
  }
  const writtenNumbers = normalizeNumbers([
    ...Object.keys(observation.data.prs).map(Number),
    ...Object.keys(observation.data.issues).map(Number),
  ]);
  const seq = coordinator.claimRefNumbers(ctx.key, forgeId, writtenNumbers, ctx.persistOnDisk);
  persistRefStatusData(coordinator, ctx, forgeId, observation.data, [], syncedAt, seq);
}

function invalidateContextForMutation(
  coordinator: ForgeCacheCoordinator,
  contextKey: string,
  forgeId: string,
  mutation: ForgeCacheMutation,
): void {
  coordinator.evictPrefix(contextKey, forgeId, 'list');
  coordinator.evictPrefix(contextKey, forgeId, 'searchItems');
  coordinator.evictPrefix(contextKey, forgeId, 'cardThreads');

  const prNumbers: number[] = [];
  if (mutation.kind === 'branchPushed') {
    coordinator.evictPrefix(contextKey, forgeId, 'checks');
    prNumbers.push(...mutation.prNumbers);
  } else if (mutation.kind === 'createPullRequest') {
    if (mutation.prNumber !== undefined) prNumbers.push(mutation.prNumber);
  } else {
    coordinator.evictPrefix(contextKey, forgeId, 'checks');
    prNumbers.push(mutation.prNumber);
  }

  for (const number of normalizeNumbers(prNumbers)) {
    const id = String(number);
    coordinator.deleteKey({ contextKey, forgeId, method: 'refStatus', argsKey: id });
    coordinator.deleteKey({ contextKey, forgeId, method: 'item', argsKey: `pr:${number}` });
    coordinator.deleteKey({ contextKey, forgeId, method: 'prMergeState', argsKey: id });
    coordinator.deleteKey({ contextKey, forgeId, method: 'prDiff', argsKey: id });
    coordinator.deleteKey({ contextKey, forgeId, method: 'prFacts', argsKey: id });
    coordinator.deleteKey({ contextKey, forgeId, method: 'pullRequestComments', argsKey: id });
  }
}

/** Invalidate cached entries affected by a live forge mutation (cancelling matching in-flight reads). */
export function invalidateForgeCacheForMutation(
  coordinator: ForgeCacheCoordinator,
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client' | 'login'>,
  repoRoot: string,
  mutation: ForgeCacheMutation,
  capturedContext?: ForgeCacheContextKey,
): void {
  const currentCtx = resolveForgeCacheContext(projectForge, repoRoot);
  const forgeId = projectForge.forge.id;
  invalidateContextForMutation(coordinator, currentCtx.key, forgeId, mutation);
  if (capturedContext && capturedContext.key !== currentCtx.key) {
    invalidateContextForMutation(coordinator, capturedContext.key, forgeId, mutation);
  }
}

export function recordRefBatchError(
  coordinator: ForgeCacheCoordinator,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  numbers: readonly number[],
  error: string,
  retryAfter: number | null,
  now: number,
  ownerSeq?: number,
): void {
  if (coordinator.isClosed()) return;
  const access = { persistOnDisk: ctx.persistOnDisk };
  for (const n of numbers) {
    if (ownerSeq !== undefined && !coordinator.isRefNumberOwned(ctx.key, forgeId, n, ctx.persistOnDisk, ownerSeq)) {
      continue;
    }
    const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(n) };
    coordinator.store.recordError(key, { lastError: error, retryAfter }, access);
    if (retryAfter === null) coordinator.markFailed(key, ctx.persistOnDisk, now);
  }
}

export function oldestSyncedAt(
  hits: Map<number, { entry: ForgeCacheEntry; parsed: StoredRefStatusEntry }>,
  fallback: number,
): number {
  let oldest = Number.POSITIVE_INFINITY;
  for (const { entry } of hits.values()) {
    if (entry.syncedAt < oldest) oldest = entry.syncedAt;
  }
  return Number.isFinite(oldest) ? oldest : fallback;
}

export function findActiveRefRateLimit(
  hits: Map<number, { entry: ForgeCacheEntry; parsed: StoredRefStatusEntry }>,
  now: number,
): { error: string; retryAfter: number } | undefined {
  for (const { entry } of hits.values()) {
    if (entry.retryAfter !== null && entry.retryAfter > now) {
      return { error: entry.lastError ?? 'Forge rate limited', retryAfter: entry.retryAfter };
    }
  }
  return undefined;
}

export function findCoolingRefError(
  hits: Map<number, { entry: ForgeCacheEntry; parsed: StoredRefStatusEntry }>,
  coordinator: ForgeCacheCoordinator,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  now: number,
): string | undefined {
  for (const [n, { entry }] of hits) {
    if (entry.lastError === null) continue;
    const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(n) };
    if (coordinator.isFailureCoolingDown(key, ctx.persistOnDisk, now)) return entry.lastError;
  }
  return undefined;
}

export function assembleRefStatus(
  hits: Map<number, { entry: ForgeCacheEntry; parsed: StoredRefStatusEntry }>,
): Extract<GithubRefStatusData, { available: true }> {
  const prs: Record<number, ReferenceStatus> = {};
  const issues: Record<number, ReferenceStatus> = {};
  let conflicts: number[] | undefined;
  let recheckAfterMs: number | null = null;
  for (const { parsed } of hits.values()) {
    if (parsed.refType === 'pr') {
      prs[parsed.number] = parsed.status;
      if (parsed.conflicting !== undefined) conflicts ??= [];
      if (parsed.conflicting) conflicts?.push(parsed.number);
    } else {
      issues[parsed.number] = parsed.status;
    }
    if (parsed.recheckAfterMs !== null) {
      recheckAfterMs = recheckAfterMs === null ? parsed.recheckAfterMs : Math.min(recheckAfterMs, parsed.recheckAfterMs);
    }
  }
  conflicts?.sort((a, b) => a - b);
  return { available: true, prs, issues, ...(conflicts && { conflicts }), recheckAfterMs };
}

export function mergeRefStatusResponses(
  base: Extract<GithubRefStatusData, { available: true }>,
  next: Extract<GithubRefStatusData, { available: true }>,
): Extract<GithubRefStatusData, { available: true }> {
  const conflicts = [...new Set([...(base.conflicts ?? []), ...(next.conflicts ?? [])])].sort((a, b) => a - b);
  let recheckAfterMs: number | null = base.recheckAfterMs;
  if (next.recheckAfterMs !== null) {
    recheckAfterMs = recheckAfterMs === null ? next.recheckAfterMs : Math.min(recheckAfterMs, next.recheckAfterMs);
  }
  return {
    available: true,
    prs: { ...base.prs, ...next.prs },
    issues: { ...base.issues, ...next.issues },
    ...((base.conflicts || next.conflicts) && { conflicts }),
    recheckAfterMs,
  };
}
