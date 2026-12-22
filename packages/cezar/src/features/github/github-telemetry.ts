/**
 * Lightweight in-process telemetry counters for GitHub driver `gh` spawns and `detect` probe cache
 * hits (spec 2026-12-18-forge-local-cache, hearsay-tools/squawk#5555). Read-surface caching lives
 * in `ForgeCacheStore`; `cacheHits` tracks only in-driver `detect` availability cache hits.
 */
export type GithubTelemetrySurface =
  | 'list'
  | 'item'
  | 'comments'
  | 'commentCounts'
  | 'checks'
  | 'refStatus'
  | 'prDiff'
  | 'prMergeState'
  | 'prOverview'
  | 'prReviewThreads'
  | 'searchItems'
  | 'viewItem'
  | 'detect'
  | 'other';

export interface GithubTelemetryCounts {
  spawns: number;
  cacheHits: number;
}

export interface GithubTelemetrySnapshot {
  totalSpawns: number;
  totalCacheHits: number;
  bySurface: Partial<Record<GithubTelemetrySurface, GithubTelemetryCounts>>;
}

const counters = new Map<GithubTelemetrySurface, GithubTelemetryCounts>();

function bucket(surface: GithubTelemetrySurface): GithubTelemetryCounts {
  let entry = counters.get(surface);
  if (!entry) {
    entry = { spawns: 0, cacheHits: 0 };
    counters.set(surface, entry);
  }
  return entry;
}

export function recordGithubSpawn(surface: GithubTelemetrySurface): void {
  bucket(surface).spawns++;
}

export function recordGithubCacheHit(surface: GithubTelemetrySurface): void {
  bucket(surface).cacheHits++;
}

export function getGithubTelemetrySnapshot(): GithubTelemetrySnapshot {
  let totalSpawns = 0;
  let totalCacheHits = 0;
  const bySurface: Partial<Record<GithubTelemetrySurface, GithubTelemetryCounts>> = {};
  for (const [surface, counts] of counters) {
    totalSpawns += counts.spawns;
    totalCacheHits += counts.cacheHits;
    bySurface[surface] = { spawns: counts.spawns, cacheHits: counts.cacheHits };
  }
  return { totalSpawns, totalCacheHits, bySurface };
}

export function resetGithubTelemetryForTests(): void {
  counters.clear();
}
