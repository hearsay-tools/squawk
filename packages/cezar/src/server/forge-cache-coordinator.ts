/**
 * Shared runtime coordinator, context/error classifiers, and mutation write-through helpers for
 * `CachedForgeClient` (spec `.ai/specs/2026-12-18-forge-local-cache.md`, ADR 0074).
 *
 * Lives in `server/` (`shell` layer) with zero imports from `features/github/`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import type {
  ForgeCacheContextKey,
  ForgeListOptions,
  ForgePrMergeState,
} from '../core/forge-registry.ts';
import { isGithubRateLimit } from '../core/github-request-gate.ts';
import type { ForgeCacheEntry, ForgeCacheKey, ForgeCacheStore } from './forge-cache-store.ts';
import type { ProjectForge } from './project-forge.ts';

export const SWR_COOLDOWN_MS = 20_000;
export const SWR_POLL_AFTER_MS = 1_500;
export const DEFAULT_FRESH_TTL_MS = 60_000;
export const REF_STATUS_CLOSED_TTL_MS = 10 * 60_000;
export const REF_STATUS_MERGED_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;

export const FORGE_SYNC_HEADER = 'X-Squawk-Forge-Sync';
export const FORGE_SYNCED_AT_HEADER = 'X-Squawk-Forge-Synced-At';
export const FORGE_POLL_AFTER_HEADER = 'X-Squawk-Forge-Poll-After-Ms';
export const FORGE_RETRY_AFTER_HEADER = 'X-Squawk-Forge-Retry-After';

export type ForgeSyncStatus = 'fresh' | 'refreshing' | 'stale' | 'rate-limited';

export interface ForgeSyncState {
  readonly status: ForgeSyncStatus;
  readonly syncedAt?: string | undefined;
  readonly error?: string | undefined;
  readonly retryAfter?: string | undefined;
  readonly pollAfterMs?: number | undefined;
}

export type ForgeCacheMutation =
  | { readonly kind: 'branchPushed'; readonly prNumbers: readonly number[] }
  | { readonly kind: 'createPullRequest'; readonly prNumber?: number | undefined }
  | { readonly kind: 'mergePR'; readonly prNumber: number }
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
  readonly conflicting: boolean;
  readonly recheckAfterMs: number | null;
}

export interface FlightRecord<T = unknown> {
  readonly contextKey: string;
  readonly forgeId: string;
  readonly method: string;
  readonly argsKey: string;
  readonly persistOnDisk: boolean;
  readonly promise: Promise<T>;
  cancelled: boolean;
}

const MAX_FAILED_TRACKED = 2_000;
const MAX_VIEWER_LOGINS = 256;

const syncObserverStorage = new AsyncLocalStorage<(sync: ForgeSyncState) => void>();

/** Run `fn` with a request-scoped sync observer; foreground reads invoke `onSync` without cross-request races. */
export function withForgeSyncObserver<T>(onSync: (sync: ForgeSyncState) => void, fn: () => Promise<T>): Promise<T> {
  return syncObserverStorage.run(onSync, fn);
}

/** Run `fn` and capture the foreground `ForgeSyncState` emitted during the call. */
export async function observeForgeSync<T>(fn: () => Promise<T>): Promise<{ value: T; sync?: ForgeSyncState | undefined }> {
  let sync: ForgeSyncState | undefined;
  const value = await withForgeSyncObserver((next) => { sync = next; }, fn);
  return sync ? { value, sync } : { value };
}

/** Emit sync metadata to the active request-scoped observer, if any. */
export function notifyActiveForgeSyncObserver(sync: ForgeSyncState): void {
  syncObserverStorage.getStore()?.(sync);
}

/**
 * Resolve the current cache context key live on every operation (never cached across calls).
 * Non-GitHub forges without `cacheContextKey()` default to `[forge.id, repoRoot, host, owner, repo]`.
 */
export function resolveForgeCacheContext(
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client'>,
  repoRoot: string,
): ForgeCacheContextKey {
  if (projectForge.client.cacheContextKey) {
    return projectForge.client.cacheContextKey();
  }
  return {
    key: JSON.stringify([
      projectForge.forge.id,
      repoRoot,
      projectForge.remote.host.toLowerCase(),
      projectForge.remote.owner.toLowerCase(),
      projectForge.remote.repo.toLowerCase(),
    ]),
    persistOnDisk: true,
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
        conflicting: parsed.conflicting === true,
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

  private readonly inFlight = new Map<string, FlightRecord>();
  private readonly refInFlight = new Map<string, FlightRecord>();
  private readonly refBatchInFlight = new Map<string, FlightRecord>();
  private readonly failedAt = new Map<string, number>();
  private readonly viewerLogins = new Map<string, string>();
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

  registerFlight<T>(key: ForgeCacheKey, persistOnDisk: boolean, promise: Promise<T>): FlightRecord<T> {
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
    return flight && !flight.cancelled ? (flight as FlightRecord<T>) : undefined;
  }

  hasRefInFlight(contextKey: string, forgeId: string, number: number, persistOnDisk: boolean): boolean {
    const flight = this.refInFlight.get(refFlightMapKey(contextKey, forgeId, number, persistOnDisk));
    return flight !== undefined && !flight.cancelled;
  }

  registerRefBatchFlight<T>(
    contextKey: string,
    forgeId: string,
    batchKey: string,
    numbers: readonly number[],
    persistOnDisk: boolean,
    promise: Promise<T>,
  ): FlightRecord<T> {
    const flight: FlightRecord<T> = {
      contextKey,
      forgeId,
      method: 'refStatus',
      argsKey: numbers.join(','),
      persistOnDisk,
      promise,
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

  evictContext(contextKey: string): number {
    this.cancelFlights((flight) => flight.contextKey === contextKey);
    this.clearFailuresWhere((k) => k.includes(JSON.stringify(contextKey)));
    this.viewerLogins.delete(contextKey);
    if (!this.hasOpenedStore()) return 0;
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
    this.clearFailuresWhere((k) => k.startsWith(prefixWithDisk) || k.startsWith(prefixNoDisk));
    if (!this.hasOpenedStore()) return 0;
    return this.store.evictPrefix(contextKey, forgeId, method);
  }

  deleteKey(key: ForgeCacheKey, options?: { persistOnDisk?: boolean | undefined }): boolean {
    this.cancelFlights((flight) =>
      flight.contextKey === key.contextKey
      && flight.forgeId === key.forgeId
      && flight.method === key.method
      && (flight.argsKey === key.argsKey || (key.method === 'refStatus' && flight.argsKey.split(',').includes(key.argsKey))),
    );
    if (options?.persistOnDisk === false) {
      this.failedAt.delete(flightMapKey(key, false));
    } else if (options?.persistOnDisk === true) {
      this.failedAt.delete(flightMapKey(key, true));
    } else {
      this.failedAt.delete(flightMapKey(key, true));
      this.failedAt.delete(flightMapKey(key, false));
    }
    if (!this.hasOpenedStore()) return false;
    return this.store.delete(key, options);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cancelFlights(() => true);
    this.failedAt.clear();
    this.viewerLogins.clear();
    this.ownedStore?.close();
    this.ownedStore = undefined;
  }

  private cancelFlights(predicate: (flight: FlightRecord) => boolean): void {
    for (const map of [this.inFlight, this.refInFlight, this.refBatchInFlight]) {
      for (const [k, flight] of map) {
        if (!predicate(flight)) continue;
        flight.cancelled = true;
        map.delete(k);
      }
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
): void {
  const access = { persistOnDisk: ctx.persistOnDisk };
  const conflictSet = new Set(data.conflicts ?? []);
  const seen = new Set<number>();

  for (const [rawNum, status] of Object.entries(data.prs)) {
    const number = Number(rawNum);
    if (!Number.isInteger(number) || number <= 0) continue;
    seen.add(number);
    const entry: StoredRefStatusEntry = {
      number,
      refType: 'pr',
      status,
      conflicting: conflictSet.has(number),
      recheckAfterMs: status === 'merged' ? null : (data.recheckAfterMs ?? DEFAULT_FRESH_TTL_MS),
    };
    const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(number) };
    coordinator.store.set(key, { payloadJson: JSON.stringify(entry), syncedAt }, access);
    coordinator.clearFailure(key, ctx.persistOnDisk);
  }

  for (const [rawNum, status] of Object.entries(data.issues)) {
    const number = Number(rawNum);
    if (!Number.isInteger(number) || number <= 0) continue;
    seen.add(number);
    const entry: StoredRefStatusEntry = {
      number,
      refType: 'issue',
      status,
      conflicting: false,
      recheckAfterMs: data.recheckAfterMs ?? DEFAULT_FRESH_TTL_MS,
    };
    const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(number) };
    coordinator.store.set(key, { payloadJson: JSON.stringify(entry), syncedAt }, access);
    coordinator.clearFailure(key, ctx.persistOnDisk);
  }

  for (const number of requestedNumbers) {
    if (!seen.has(number)) {
      coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(number) }, access);
    }
  }
}

/** Write a fresh live observation through to `ForgeCacheStore` without reading from the cache. */
export function writeThroughForgeObservation(
  coordinator: ForgeCacheCoordinator,
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client'>,
  repoRoot: string,
  observation: ForgeCacheObservation,
  now: () => number = Date.now,
): void {
  const ctx = resolveForgeCacheContext(projectForge, repoRoot);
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
    return;
  }
  persistRefStatusData(coordinator, ctx, forgeId, observation.data, [], syncedAt);
}

/** Invalidate cached entries affected by a live forge mutation (cancelling matching in-flight reads). */
export function invalidateForgeCacheForMutation(
  coordinator: ForgeCacheCoordinator,
  projectForge: Pick<ProjectForge, 'forge' | 'remote' | 'client'>,
  repoRoot: string,
  mutation: ForgeCacheMutation,
): void {
  const ctx = resolveForgeCacheContext(projectForge, repoRoot);
  const forgeId = projectForge.forge.id;
  coordinator.evictPrefix(ctx.key, forgeId, 'list');
  coordinator.evictPrefix(ctx.key, forgeId, 'searchItems');

  const prNumbers: number[] = [];
  if (mutation.kind === 'branchPushed') {
    coordinator.evictPrefix(ctx.key, forgeId, 'checks');
    prNumbers.push(...mutation.prNumbers);
  } else if (mutation.kind === 'createPullRequest') {
    if (mutation.prNumber !== undefined) prNumbers.push(mutation.prNumber);
  } else {
    coordinator.evictPrefix(ctx.key, forgeId, 'checks');
    prNumbers.push(mutation.prNumber);
  }

  for (const number of normalizeNumbers(prNumbers)) {
    const id = String(number);
    coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: id });
    coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'item', argsKey: `pr:${number}` });
    coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'prMergeState', argsKey: id });
    coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'prDiff', argsKey: id });
    coordinator.deleteKey({ contextKey: ctx.key, forgeId, method: 'pullRequestComments', argsKey: id });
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
): void {
  const access = { persistOnDisk: ctx.persistOnDisk };
  for (const n of numbers) {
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
  const conflicts: number[] = [];
  let recheckAfterMs: number | null = null;
  for (const { parsed } of hits.values()) {
    if (parsed.refType === 'pr') {
      prs[parsed.number] = parsed.status;
      if (parsed.conflicting) conflicts.push(parsed.number);
    } else {
      issues[parsed.number] = parsed.status;
    }
    if (parsed.recheckAfterMs !== null) {
      recheckAfterMs = recheckAfterMs === null ? parsed.recheckAfterMs : Math.min(recheckAfterMs, parsed.recheckAfterMs);
    }
  }
  conflicts.sort((a, b) => a - b);
  return { available: true, prs, issues, conflicts, recheckAfterMs };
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
    conflicts,
    recheckAfterMs,
  };
}
