/**
 * Per-number `refStatus` and boot-warm `cachedRefStatuses` engine over `ForgeCacheStore`
 * (spec `.ai/specs/2026-12-18-forge-local-cache.md` § Decisions #4).
 */
import type { GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import {
  ForgeRateLimitedError,
  type ForgeCacheContextKey,
  type ForgeProjectClient,
  type ForgeRefStatuses,
} from '../core/forge-registry.ts';
import {
  DEFAULT_RATE_LIMIT_RETRY_MS,
  SWR_COOLDOWN_MS,
  SWR_POLL_AFTER_MS,
  assembleRefStatus,
  classifyForgeError,
  errorMessageOf,
  findActiveRefRateLimit,
  findCoolingRefError,
  isoTime,
  mergeRefStatusResponses,
  normalizeNumbers,
  oldestSyncedAt,
  parseStoredRefEntry,
  persistRefStatusData,
  recordRefBatchError,
  refStatusTtlMs,
  resolveForgeCacheContext,
  type FlightRecord,
  type ForgeCacheCoordinator,
  type ForgeSyncState,
  type StoredRefStatusEntry,
} from './forge-cache-coordinator.ts';
import type { ForgeCacheEntry, ForgeCacheKey } from './forge-cache-store.ts';
import type { ProjectForge } from './project-forge.ts';

export interface RefStatusReaderEnv {
  readonly coordinator: ForgeCacheCoordinator;
  readonly projectForge: ProjectForge;
  readonly repoRoot: string;
  readonly swr: boolean;
  readonly now: () => number;
  readonly pausedUntil: (() => number | undefined) | undefined;
  readonly emitSync: (sync: ForgeSyncState) => void;
}

type RefHitMap = Map<number, { entry: ForgeCacheEntry; parsed: StoredRefStatusEntry }>;

/** Synchronously read persisted `refStatus` rows for `numbers` on boot (0 upstream spawns). */
export function readCachedRefStatusesFromStore(
  env: Pick<RefStatusReaderEnv, 'coordinator' | 'projectForge' | 'repoRoot'>,
  raw: ForgeProjectClient,
  numbers: Iterable<number>,
): ForgeRefStatuses {
  const unique = new Set<number>();
  for (const n of numbers) {
    if (Number.isInteger(n) && n > 0) unique.add(n);
  }
  const prs: Record<number, ReferenceStatus> = {};
  const issues: Record<number, ReferenceStatus> = {};
  if (unique.size === 0) {
    return raw.cachedRefStatuses ? raw.cachedRefStatuses(numbers) : { prs, issues };
  }

  const ctx = resolveForgeCacheContext(env.projectForge, env.repoRoot);
  const persisted = env.coordinator.store.listEntries(
    ctx.key,
    env.projectForge.forge.id,
    'refStatus',
    { persistOnDisk: ctx.persistOnDisk },
  );
  for (const entry of persisted) {
    const parsed = parseStoredRefEntry(entry.payloadJson);
    if (!parsed || !unique.has(parsed.number)) continue;
    if (parsed.refType === 'pr') prs[parsed.number] = parsed.status;
    else issues[parsed.number] = parsed.status;
  }

  if (raw.cachedRefStatuses) {
    const liveMem = raw.cachedRefStatuses([...unique]);
    Object.assign(prs, liveMem.prs);
    Object.assign(issues, liveMem.issues);
  }
  return { prs, issues };
}

/** Read `refStatus` in either fresh-TTL disk write-through mode or full SWR mode. */
export async function readRefStatusThroughCache(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  input: { prs?: number[]; issues?: number[] },
  forceRefresh: boolean,
): Promise<GithubRefStatusData> {
  const prsWanted = normalizeNumbers(input.prs ?? []);
  const issuesWanted = normalizeNumbers(input.issues ?? []);
  const allWanted = normalizeNumbers([...prsWanted, ...issuesWanted]);
  if (allWanted.length === 0) return raw.refStatus!(input, forceRefresh ? { refresh: true } : undefined);

  const ctx = resolveForgeCacheContext(env.projectForge, env.repoRoot);
  const forgeId = env.projectForge.forge.id;
  const access = { persistOnDisk: ctx.persistOnDisk };
  const now = env.now();

  const hits: RefHitMap = new Map();
  for (const n of allWanted) {
    const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(n) };
    const row = env.coordinator.store.get(key, access);
    if (!row) continue;
    const parsed = parseStoredRefEntry(row.payloadJson);
    if (parsed) hits.set(n, { entry: row, parsed });
    else env.coordinator.deleteKey(key, access);
  }

  if (forceRefresh) {
    return fetchRefBatchForeground(env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, hits);
  }
  if (!env.swr) {
    return readRefStatusFreshTtl(env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, hits, now);
  }
  return readRefStatusSwr(env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, hits, now);
}

async function readRefStatusFreshTtl(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  prsWanted: number[],
  issuesWanted: number[],
  allWanted: number[],
  hits: RefHitMap,
  now: number,
): Promise<GithubRefStatusData> {
  const freshHits: RefHitMap = new Map();
  const missingSet = new Set<number>();
  for (const n of allWanted) {
    const hit = hits.get(n);
    if (hit && now - hit.entry.syncedAt < refStatusTtlMs(hit.parsed)) freshHits.set(n, hit);
    else missingSet.add(n);
  }
  if (missingSet.size === 0) {
    const assembled = assembleRefStatus(freshHits);
    env.emitSync({ status: 'fresh', syncedAt: isoTime(oldestSyncedAt(freshHits, now)) });
    return assembled;
  }

  const missPrs = prsWanted.filter((n) => missingSet.has(n));
  const missIssues = issuesWanted.filter((n) => missingSet.has(n));
  const fetched = await fetchRefBatchForeground(env, raw, ctx, forgeId, missPrs, missIssues, [...missingSet], undefined);
  if (!fetched.available) return fetched;
  return mergeRefStatusResponses(assembleRefStatus(freshHits), fetched);
}

async function readRefStatusSwr(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  prsWanted: number[],
  issuesWanted: number[],
  allWanted: number[],
  hits: RefHitMap,
  now: number,
): Promise<GithubRefStatusData> {
  const cold = allWanted.filter((n) => !hits.has(n));
  if (cold.length > 0) {
    const toFetch = new Set(cold);
    for (const [n, hit] of hits) {
      if (now - hit.entry.syncedAt >= SWR_COOLDOWN_MS) toFetch.add(n);
    }
    const fetchPrs = prsWanted.filter((n) => toFetch.has(n));
    const fetchIssues = issuesWanted.filter((n) => toFetch.has(n));
    const fetched = await fetchRefBatchForeground(env, raw, ctx, forgeId, fetchPrs, fetchIssues, [...toFetch], undefined);
    if (!fetched.available) return fetched;
    const remainingHits: RefHitMap = new Map([...hits].filter(([n]) => !toFetch.has(n)));
    return remainingHits.size === 0 ? fetched : mergeRefStatusResponses(assembleRefStatus(remainingHits), fetched);
  }

  const assembled = assembleRefStatus(hits);
  const syncedAt = isoTime(oldestSyncedAt(hits, now));

  if (allWanted.some((n) => env.coordinator.hasRefInFlight(ctx.key, forgeId, n, ctx.persistOnDisk))) {
    env.emitSync({ status: 'refreshing', syncedAt, pollAfterMs: SWR_POLL_AFTER_MS });
    return assembled;
  }

  const activeRateLimit = findActiveRefRateLimit(hits, now);
  if (activeRateLimit) {
    env.emitSync({
      status: 'rate-limited',
      syncedAt,
      error: activeRateLimit.error,
      retryAfter: isoTime(activeRateLimit.retryAfter),
    });
    return assembled;
  }

  const coolingError = findCoolingRefError(hits, env.coordinator, ctx, forgeId, now);
  if (coolingError) {
    env.emitSync({ status: 'stale', syncedAt, error: coolingError });
    return assembled;
  }

  const staleNumbers = allWanted.filter((n) => {
    const hit = hits.get(n)!;
    return hit.entry.lastError !== null || now - hit.entry.syncedAt >= SWR_COOLDOWN_MS;
  });
  if (staleNumbers.length === 0) {
    env.emitSync({ status: 'fresh', syncedAt });
    return assembled;
  }

  const paused = env.pausedUntil?.();
  if (paused !== undefined && paused > now) {
    const error = `GitHub rate limit; next request after ${isoTime(paused)}.`;
    recordRefBatchError(env.coordinator, ctx, forgeId, staleNumbers, error, paused, now);
    env.emitSync({ status: 'rate-limited', syncedAt, error, retryAfter: isoTime(paused) });
    return assembled;
  }

  const staleSet = new Set(staleNumbers);
  const bgPrs = prsWanted.filter((n) => staleSet.has(n));
  const bgIssues = issuesWanted.filter((n) => staleSet.has(n));
  const flight = startRefBatchFlight(env, raw, ctx, forgeId, bgPrs, bgIssues, staleNumbers);
  env.coordinator.trackBackground(flight.promise.then(() => undefined, () => undefined));
  env.emitSync({ status: 'refreshing', syncedAt, pollAfterMs: SWR_POLL_AFTER_MS });
  return assembled;
}

function startRefBatchFlight(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  prs: number[],
  issues: number[],
  allNumbers: number[],
): FlightRecord<GithubRefStatusData> {
  const batchKey = JSON.stringify([prs, issues]);
  const existing = env.coordinator.getRefBatchFlight<GithubRefStatusData>(ctx.key, forgeId, batchKey, ctx.persistOnDisk);
  if (existing) return existing;

  let flight!: FlightRecord<GithubRefStatusData>;
  const promise = (async () => {
    try {
      const result = await raw.refStatus!({ prs, issues }, { refresh: true });
      if (!flight.cancelled) {
        const now = env.now();
        if (result.available) {
          persistRefStatusData(env.coordinator, ctx, forgeId, result, allNumbers, now);
        } else {
          handleRefBatchUnavailable(env, ctx, forgeId, allNumbers, result.reason, now);
        }
      }
      return result;
    } catch (err) {
      if (!flight.cancelled) {
        handleRefBatchThrow(env, ctx, forgeId, allNumbers, err, env.now());
      }
      throw err;
    }
  })();
  flight = env.coordinator.registerRefBatchFlight(ctx.key, forgeId, batchKey, allNumbers, ctx.persistOnDisk, promise);
  return flight;
}

function handleRefBatchUnavailable(
  env: RefStatusReaderEnv,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  numbers: readonly number[],
  reason: string,
  now: number,
): void {
  const errorClass = classifyForgeError(reason, 'repo');
  if (errorClass === 'evict-context') {
    env.coordinator.evictContext(ctx.key);
  } else if (errorClass === 'rate-limit') {
    const retryAfter = env.pausedUntil?.() ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, reason, retryAfter, now);
  } else {
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, reason, null, now);
  }
}

function handleRefBatchThrow(
  env: RefStatusReaderEnv,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  numbers: readonly number[],
  err: unknown,
  now: number,
): void {
  if (err instanceof ForgeRateLimitedError) {
    const retryAfter = err.until ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, err.message, retryAfter, now);
    return;
  }
  handleRefBatchUnavailable(env, ctx, forgeId, numbers, errorMessageOf(err), now);
}

async function fetchRefBatchForeground(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  prs: number[],
  issues: number[],
  allNumbers: number[],
  storedFallback: RefHitMap | undefined,
): Promise<GithubRefStatusData> {
  const flight = startRefBatchFlight(env, raw, ctx, forgeId, prs, issues, allNumbers);
  const canFallback = env.swr && storedFallback && storedFallback.size === allNumbers.length;
  try {
    const result = await flight.promise;
    if (result.available) {
      env.emitSync({ status: 'fresh', syncedAt: isoTime(env.now()) });
      return result;
    }
    if (canFallback) {
      const errorClass = classifyForgeError(result.reason, 'repo');
      if (errorClass !== 'evict-context' && errorClass !== 'evict-item') {
        const syncedAt = isoTime(oldestSyncedAt(storedFallback, env.now()));
        if (errorClass === 'rate-limit') {
          const retryAfter = env.pausedUntil?.() ?? env.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
          env.emitSync({ status: 'rate-limited', syncedAt, error: result.reason, retryAfter: isoTime(retryAfter) });
        } else {
          env.emitSync({ status: 'stale', syncedAt, error: result.reason });
        }
        return assembleRefStatus(storedFallback);
      }
    }
    return result;
  } catch (err) {
    if (canFallback) {
      const fallback = preserveRefBatchOnThrow(env, err, storedFallback);
      if (fallback) return fallback;
    }
    throw err;
  }
}

function preserveRefBatchOnThrow(
  env: RefStatusReaderEnv,
  err: unknown,
  storedFallback: RefHitMap,
): GithubRefStatusData | undefined {
  const syncedAt = isoTime(oldestSyncedAt(storedFallback, env.now()));
  if (err instanceof ForgeRateLimitedError) {
    const retryAfter = err.until ?? env.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
    env.emitSync({ status: 'rate-limited', syncedAt, error: err.message, retryAfter: isoTime(retryAfter) });
    return assembleRefStatus(storedFallback);
  }
  const message = errorMessageOf(err);
  const errorClass = classifyForgeError(message, 'repo');
  if (errorClass === 'evict-context' || errorClass === 'evict-item') return undefined;
  if (errorClass === 'rate-limit') {
    const retryAfter = env.pausedUntil?.() ?? env.now() + DEFAULT_RATE_LIMIT_RETRY_MS;
    env.emitSync({ status: 'rate-limited', syncedAt, error: message, retryAfter: isoTime(retryAfter) });
    return assembleRefStatus(storedFallback);
  }
  env.emitSync({ status: 'stale', syncedAt, error: message });
  return assembleRefStatus(storedFallback);
}
