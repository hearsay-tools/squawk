/**
 * Per-number `refStatus` and boot-warm `cachedRefStatuses` engine over `ForgeCacheStore`
 * (spec `.ai/specs/2026-12-18-forge-local-cache.md` Decision 4).
 */
import { githubPrMergeStateSchema, type GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import {
  ForgeRateLimitedError,
  type ForgeCacheContextKey,
  type ForgeProjectClient,
  type ForgePrMergeState,
  type ForgePullRequestReads,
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
  sameCacheContext,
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
  readonly emitSync: (sync: ForgeSyncState, startedAt?: number) => void;
}

const refStarts = new WeakMap<FlightRecord, number>();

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
  if (unique.size === 0) return { prs: {}, issues: {} };
  const hits: RefHitMap = new Map();
  const ctx = resolveForgeCacheContext(env.projectForge, env.repoRoot);
  const persisted = env.coordinator.isClosed()
    ? []
    : env.coordinator.store.listEntries(
        ctx.key,
        env.projectForge.forge.id,
        'refStatus',
        { persistOnDisk: ctx.persistOnDisk },
      );
  for (const entry of persisted) {
    const parsed = parseStoredRefEntry(entry.payloadJson);
    if (!parsed || !unique.has(parsed.number)) continue;
    hits.set(parsed.number, { entry, parsed });
  }

  const { prs, issues, conflicts } = assembleRefStatus(hits);
  const result = { prs, issues, ...(conflicts && { conflicts }) };
  if (!raw.cachedRefStatuses || env.coordinator.isContextEvicted(ctx.key)) return result;
  return supplementFromMemory(result, raw.cachedRefStatuses([...unique]), unique);
}

/** The pull request state in a stored `prMergeState` answer; undefined when the row does not read. */
function storedMergeState(payloadJson: string): ForgePrMergeState['state'] | undefined {
  try {
    const answer = JSON.parse(payloadJson) as { mergeState?: { state?: unknown } } | null;
    return githubPrMergeStateSchema.shape.state.safeParse(answer?.mergeState?.state).data;
  } catch {
    return undefined;
  }
}

/** What the stored rows say of each pull request; the driver's own memory keeps no times. */
export function readCachedPullRequestReads(
  env: Pick<RefStatusReaderEnv, 'coordinator' | 'projectForge' | 'repoRoot'>,
  numbers: Iterable<number>,
): Record<number, ForgePullRequestReads> {
  const ctx = resolveForgeCacheContext(env.projectForge, env.repoRoot);
  const row = (method: string, number: number) => env.coordinator.isClosed() ? undefined : env.coordinator.store.get(
    { contextKey: ctx.key, forgeId: env.projectForge.forge.id, method, argsKey: String(number) },
    { persistOnDisk: ctx.persistOnDisk },
  );
  return Object.fromEntries([...new Set(numbers)].map((number) => {
    const status = row('refStatus', number);
    const merge = row('prMergeState', number);
    const state = merge && storedMergeState(merge.payloadJson);
    return [number, { ...(status ? { statusAt: status.syncedAt } : {}), ...(merge && state ? { merge: { at: merge.syncedAt, state } } : {}) }];
  }));
}

/** A stored row wins over driver memory, including an explicit conflict clear. */
function supplementFromMemory(stored: ForgeRefStatuses, memory: ForgeRefStatuses, requested: Set<number>): ForgeRefStatuses {
  const marks = memory.conflicts && new Set(memory.conflicts);
  for (const n of requested) {
    if (stored.prs[n] !== undefined || stored.issues[n] !== undefined) continue;
    if (memory.prs[n] !== undefined) {
      stored.prs[n] = memory.prs[n];
      if (marks) {
        stored.conflicts ??= [];
        if (marks.has(n)) stored.conflicts.push(n);
      }
    } else if (memory.issues[n] !== undefined) {
      stored.issues[n] = memory.issues[n];
    }
  }
  stored.conflicts?.sort((a, b) => a - b);
  return stored;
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
  if (!env.coordinator.isClosed()) {
    for (const n of allWanted) {
      const key: ForgeCacheKey = { contextKey: ctx.key, forgeId, method: 'refStatus', argsKey: String(n) };
      const row = env.coordinator.store.get(key, access);
      if (!row) continue;
      const parsed = parseStoredRefEntry(row.payloadJson);
      if (parsed) hits.set(n, { entry: row, parsed });
      else env.coordinator.deleteKey(key, access);
    }
  }

  const ctxState: RefBatchQuery = { env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, hits, now };
  if (forceRefresh) {
    return fetchRefBatchForeground(env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, { storedFallback: hits });
  }
  return env.swr ? readRefStatusSwr(ctxState) : readRefStatusFreshTtl(ctxState);
}

interface RefBatchQuery {
  readonly env: RefStatusReaderEnv;
  readonly raw: ForgeProjectClient;
  readonly ctx: ForgeCacheContextKey;
  readonly forgeId: string;
  readonly prsWanted: number[];
  readonly issuesWanted: number[];
  readonly allWanted: number[];
  readonly hits: RefHitMap;
  readonly now: number;
}

async function fetchSubsetAndMerge(query: RefBatchQuery, toFetch: ReadonlySet<number>, keepHits: RefHitMap): Promise<GithubRefStatusData> {
  const fetchPrs = query.prsWanted.filter((n) => toFetch.has(n));
  const fetchIssues = query.issuesWanted.filter((n) => toFetch.has(n));
  return fetchRefBatchForeground(
    query.env,
    query.raw,
    query.ctx,
    query.forgeId,
    fetchPrs,
    fetchIssues,
    [...toFetch],
    { keepHits },
  );
}

async function readRefStatusFreshTtl(query: RefBatchQuery): Promise<GithubRefStatusData> {
  const freshHits: RefHitMap = new Map();
  const missingSet = new Set<number>();
  for (const n of query.allWanted) {
    const hit = query.hits.get(n);
    if (hit && query.now - hit.entry.syncedAt < refStatusTtlMs(hit.parsed)) freshHits.set(n, hit);
    else missingSet.add(n);
  }
  if (missingSet.size === 0) {
    const assembled = assembleRefStatus(freshHits);
    query.env.emitSync({ status: 'fresh', syncedAt: isoTime(oldestSyncedAt(freshHits, query.now)) });
    return assembled;
  }
  return fetchSubsetAndMerge(query, missingSet, freshHits);
}

async function readRefStatusSwr(query: RefBatchQuery): Promise<GithubRefStatusData> {
  const { env, raw, ctx, forgeId, prsWanted, issuesWanted, allWanted, hits, now } = query;
  const cold = allWanted.filter((n) => !hits.has(n));
  if (cold.length > 0) {
    const toFetch = new Set(cold);
    for (const [n, hit] of hits) {
      if (now - hit.entry.syncedAt >= SWR_COOLDOWN_MS) toFetch.add(n);
    }
    const remainingHits: RefHitMap = new Map([...hits].filter(([n]) => !toFetch.has(n)));
    return fetchSubsetAndMerge(query, toFetch, remainingHits);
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
    await Promise.resolve();
    try {
      const result = await raw.refStatus!({ prs, issues }, { refresh: true });
      const now = env.now();
      const stillSameCtx = sameCacheContext(resolveForgeCacheContext(env.projectForge, env.repoRoot), ctx);
      if (!env.coordinator.isClosed() && !flight.cancelled && stillSameCtx) {
        if (result.available) {
          persistRefStatusData(env.coordinator, ctx, forgeId, result, allNumbers, now, flight.refSeq);
        } else {
          handleRefBatchUnavailable(env, ctx, forgeId, allNumbers, result.reason, now, flight.refSeq);
        }
      }
      return { value: result, syncedAt: now };
    } catch (err) {
      const stillSameCtx = sameCacheContext(resolveForgeCacheContext(env.projectForge, env.repoRoot), ctx);
      if (!env.coordinator.isClosed() && !flight.cancelled && stillSameCtx) {
        handleRefBatchThrow(env, ctx, forgeId, allNumbers, err, env.now(), flight.refSeq);
      }
      throw err;
    }
  })();
  flight = env.coordinator.registerRefBatchFlight(ctx.key, forgeId, batchKey, allNumbers, ctx.persistOnDisk, promise);
  refStarts.set(flight, env.now());
  return flight;
}

function handleRefBatchUnavailable(
  env: RefStatusReaderEnv,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  numbers: readonly number[],
  reason: string,
  now: number,
  ownerSeq?: number,
): void {
  const errorClass = classifyForgeError(reason, 'repo');
  if (errorClass === 'evict-context') {
    env.coordinator.evictContext(ctx.key);
  } else if (errorClass === 'rate-limit') {
    const retryAfter = env.pausedUntil?.() ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, reason, retryAfter, now, ownerSeq);
  } else {
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, reason, null, now, ownerSeq);
  }
}

function handleRefBatchThrow(
  env: RefStatusReaderEnv,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  numbers: readonly number[],
  err: unknown,
  now: number,
  ownerSeq?: number,
): void {
  if (err instanceof ForgeRateLimitedError) {
    const retryAfter = err.until ?? now + DEFAULT_RATE_LIMIT_RETRY_MS;
    recordRefBatchError(env.coordinator, ctx, forgeId, numbers, err.message, retryAfter, now, ownerSeq);
    return;
  }
  handleRefBatchUnavailable(env, ctx, forgeId, numbers, errorMessageOf(err), now, ownerSeq);
}

async function fetchRefBatchForeground(
  env: RefStatusReaderEnv,
  raw: ForgeProjectClient,
  ctx: ForgeCacheContextKey,
  forgeId: string,
  prs: number[],
  issues: number[],
  allNumbers: number[],
  { storedFallback, keepHits }: { storedFallback?: RefHitMap; keepHits?: RefHitMap },
): Promise<GithubRefStatusData> {
  const flight = startRefBatchFlight(env, raw, ctx, forgeId, prs, issues, allNumbers);
  const observation = env.coordinator.observe({
    contextKey: ctx.key, forgeId, method: 'refStatus',
    argsKey: [...allNumbers, ...(keepHits?.keys() ?? [])].join(','),
  });
  const current = () => observation.current() && env.coordinator.ownsBatch(flight)
    && sameCacheContext(resolveForgeCacheContext(env.projectForge, env.repoRoot), ctx);
  const fallback = env.swr && storedFallback?.size === allNumbers.length ? storedFallback : undefined;
  try {
    const { value: result, syncedAt } = await flight.promise;
    if (!result.available && classifyForgeError(result.reason, 'repo') === 'evict-context') return result;
    if (!current()) return { available: false, reason: 'Read superseded. Refresh to try again.', recheckAfterMs: SWR_POLL_AFTER_MS };
    if (result.available) {
      const oldest = keepHits ? Math.min(syncedAt, oldestSyncedAt(keepHits, syncedAt)) : syncedAt;
      env.emitSync({ status: 'fresh', syncedAt: isoTime(oldest) }, refStarts.get(flight));
      return keepHits?.size ? mergeRefStatusResponses(assembleRefStatus(keepHits), result) : result;
    }
    return fallback ? preserveRefBatch(env, result.reason, fallback) ?? result : result;
  } catch (err) {
    if (fallback && current()) {
      const preserved = preserveRefBatch(env, err, fallback);
      if (preserved) return preserved;
    }
    const reason = errorMessageOf(err);
    if (classifyForgeError(reason, 'repo') === 'evict-context') return { available: false, reason, recheckAfterMs: null };
    throw err;
  } finally {
    observation.release();
  }
}

function preserveRefBatch(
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
