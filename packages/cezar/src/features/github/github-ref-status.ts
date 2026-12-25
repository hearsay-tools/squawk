import { productEnv } from '../../core/product-env.ts';
import { githubContext, type GithubContext, type GithubProject } from './github-cli.ts';
import {
  assertInteractiveGithubGateReady,
  ghUnavailableReason,
  mockGithub,
  refStatusGraphql,
  resolveRepoHandleStrict,
} from './github-shared.ts';
import { BATCH_FLIGHTS_MAX, BatchedSingleflight } from './singleflight.ts';
import type { ChecksGlyph } from './github-checks.ts';
import {
  derivePrReferenceStatus,
  fetchRefStatuses,
  GH_REF_STATUS_MAX,
  type GithubRefStatusData,
  type ReferenceStatus,
  type ResolvedReference,
} from './github-ref-status-derive.ts';

/**
 * Timestamp-only tracker for when a PR was first observed with `mergeable === 'unknown'`, so
 * `refStatusRecheckAfter` backs off from 5s to 60s after `MERGEABILITY_UNKNOWN_WINDOW_MS`.
 * Stores zero payloads and skips zero `gh` spawns.
 */
const mergeabilityUnknownSince = new Map<string, number>();
const MERGEABILITY_UNKNOWN_MAX = 500;

type RefStatusResult = { resolved: ResolvedReference | null; unknownSince?: number } | { reason: string };
const refStatusFlights = new BatchedSingleflight<RefStatusResult>(BATCH_FLIGHTS_MAX);

/** Test-only: clear in-flight ref-status flights and UNKNOWN mergeability timestamps. */
export function __clearRefStatusCacheForTests(): void {
  mergeabilityUnknownSince.clear();
  refStatusFlights.clear();
}

/**
 * Detach in-flight reads and reset UNKNOWN mergeability backoff for one reference after a mutation.
 */
export function forgetRefStatus(project: GithubProject, number: number): void {
  const key = refStatusKey(githubContext(project), number);
  mergeabilityUnknownSince.delete(key);
  refStatusFlights.invalidate(key);
}

export function evictGithubRefStatusCaches(contextKey: string): void {
  const prefix = `${contextKey}\0`;
  for (const key of [...mergeabilityUnknownSince.keys()]) {
    if (key.startsWith(prefix)) mergeabilityUnknownSince.delete(key);
  }
  refStatusFlights.invalidateMatching((key) => key.startsWith(prefix));
}

const REF_STATUS_OPEN_RECHECK_MS = 60_000;
const REF_STATUS_CLOSED_RECHECK_MS = 10 * 60_000;
const MERGEABILITY_UNKNOWN_RECHECK_MS = 5_000;
const MERGEABILITY_UNKNOWN_WINDOW_MS = 60_000;
const REF_STATUS_RETRY_MS = 5 * 60_000;

function refStatusRecheckAfter(entry: ResolvedReference | null, unknownSince?: number, now = Date.now()): number | null {
  if (!entry) return REF_STATUS_OPEN_RECHECK_MS;
  if (entry.status === 'merged') return null;
  if (
    entry.mergeable === 'unknown' &&
    unknownSince !== undefined &&
    now - unknownSince < MERGEABILITY_UNKNOWN_WINDOW_MS
  ) {
    return MERGEABILITY_UNKNOWN_RECHECK_MS;
  }
  switch (entry.status) {
    case 'closed':
    case 'completed':
    case 'not-planned':
      return REF_STATUS_CLOSED_RECHECK_MS;
    default:
      return REF_STATUS_OPEN_RECHECK_MS;
  }
}

function batchRecheckAfter(rechecks: (number | null)[]): number | null {
  let soonest: number | null = null;
  for (const after of rechecks) {
    if (after === null) continue;
    soonest = soonest === null ? after : Math.min(soonest, after);
  }
  return soonest;
}

function recordUnknownMergeability(key: string, since: number): void {
  mergeabilityUnknownSince.delete(key);
  mergeabilityUnknownSince.set(key, since);
  while (mergeabilityUnknownSince.size > MERGEABILITY_UNKNOWN_MAX) {
    const oldest = mergeabilityUnknownSince.keys().next().value;
    if (oldest === undefined) break;
    mergeabilityUnknownSince.delete(oldest);
  }
}

function sharedRefStatusMisses(
  repoRoot: string,
  numbers: number[],
  context: GithubContext,
  refresh: boolean,
): Promise<Array<[number, RefStatusResult]>> {
  return refStatusFlights.run(
    numbers,
    (n) => refStatusKey(context, n),
    refresh,
    (owned) => {
      assertInteractiveGithubGateReady(context);
      return (async () => {
        const handle = await resolveRepoHandleStrict(repoRoot, context, 'refStatus');
        if (!handle) throw new Error('repository handle unavailable');
        return fetchRefStatuses(refStatusGraphql(repoRoot, context, 'refStatus'), handle.owner, handle.name, owned, context.login.key);
      })();
    },
    (n, key, result, canStore) => {
      if (result.failed.includes(n)) return { reason: result.reason ?? 'GitHub could not be reached' };
      const now = Date.now();
      const entry = result.resolved[n] ?? null;
      const unknownSince = entry?.mergeable === 'unknown'
        ? (mergeabilityUnknownSince.get(key) ?? now) : undefined;
      if (canStore()) {
        if (unknownSince !== undefined) recordUnknownMergeability(key, unknownSince);
        else mergeabilityUnknownSince.delete(key);
      }
      return { resolved: entry, ...(unknownSince === undefined ? {} : { unknownSince }) };
    },
  );
}

/**
 * Route-facing reference status.
 */
export async function fetchGithubRefStatus(
  project: GithubProject,
  input: { prs?: number[]; issues?: number[] },
  options?: { refresh?: boolean },
): Promise<GithubRefStatusData> {
  const context = githubContext(project);
  const refresh = options?.refresh === true;
  const asPrs = sanitizeRefNumbers(input.prs);
  const asIssues = sanitizeRefNumbers(input.issues);
  if (productEnv('DRY_RUN') === '1') return mockGithubRefStatus(asPrs, asIssues);
  const wanted = [...new Set([...asPrs, ...asIssues])];
  if (wanted.length === 0) {
    return { available: true, prs: {}, issues: {}, conflicts: [], recheckAfterMs: null };
  }

  const resolved = { prs: {} as Record<number, ReferenceStatus>, issues: {} as Record<number, ReferenceStatus> };
  const rechecks: (number | null)[] = [];
  const conflicts: number[] = [];
  const file = (number: number, entry: ResolvedReference | null, unknownSince?: number) => {
    rechecks.push(refStatusRecheckAfter(entry, unknownSince));
    if (!entry) return;
    resolved[entry.kind === 'pr' ? 'prs' : 'issues'][number] = entry.status;
    if (entry.mergeable === 'conflicting') conflicts.push(number);
  };
  try {
    const entries = await sharedRefStatusMisses(project.repoRoot, wanted, context, refresh);
    let failure: string | undefined;
    for (const [n, result] of entries) {
      if ('reason' in result) failure ??= result.reason;
      else file(n, result.resolved, result.unknownSince);
    }
    if (failure !== undefined) {
      return {
        available: false,
        reason: failure,
        recheckAfterMs: REF_STATUS_RETRY_MS,
      };
    }
    return {
      available: true,
      prs: resolved.prs,
      issues: resolved.issues,
      conflicts,
      recheckAfterMs: batchRecheckAfter(rechecks),
    };
  } catch (err) {
    return {
      available: false,
      reason: ghUnavailableReason(err),
      recheckAfterMs: REF_STATUS_RETRY_MS,
    };
  }
}

function refStatusKey(context: GithubContext, number: number): string {
  return `${context.key}\0#${number}`;
}

function sanitizeRefNumbers(numbers: number[] | undefined): number[] {
  return [...new Set(numbers ?? [])].filter((n) => Number.isInteger(n) && n > 0).slice(0, GH_REF_STATUS_MAX);
}

function mockGithubRefStatus(prs: number[], issues: number[]): GithubRefStatusData {
  const catalog = mockGithub();
  const byPr = new Map(catalog.prs.map((p) => [p.number, p]));
  const byIssue = new Set(catalog.issues.map((i) => i.number));
  const out: GithubRefStatusData = { available: true, prs: {}, issues: {}, recheckAfterMs: REF_STATUS_OPEN_RECHECK_MS };
  for (const n of prs) {
    const pr = byPr.get(n);
    if (pr) {
      out.prs[n] = derivePrReferenceStatus({
        state: 'OPEN',
        isDraft: pr.isDraft,
        reviewDecision: null,
        checks: (pr.checks ?? null) as ChecksGlyph,
      });
    }
  }
  for (const n of issues) if (byIssue.has(n)) out.issues[n] = 'open';
  return out;
}
