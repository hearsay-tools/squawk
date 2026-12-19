import { ForgeRateLimitedError, z } from '@hearsay-tools/squawk/plugin';
import { CHECKS_MAX } from '@hearsay-tools/squawk/plugin/contract/github';
import { productEnv } from '../../core/product-env.ts';
import { githubContext, type GithubContext } from '../../server/github-cli.ts';
import {
  assertInteractiveGithubGateReady,
  CACHE_MS,
  forgettingNameOnMiss,
  refStatusGraphql,
  ghUnavailableReason,
  mockGithub,
  resolveRepoHandleStrict,
  rollupToChecks,
  type GraphqlRunner,
} from './github-shared.ts';
import { recordGithubCacheHit } from './github-telemetry.ts';
import { BatchedSingleflight } from './singleflight.ts';
import type { ForgeTimelineEvent } from './types.ts';

/** SHAs per rollup query. Aliases resolve independently, so a chunk that fails costs only its own
 *  glyphs — but an unbounded alias list would eventually blow the query size limit. */
export const COMMIT_CHECKS_CHUNK = 50;

function commitChecksQuery(shas: string[]): string {
  const aliases = shas
    .map((sha, i) => `    c${i}: object(oid: "${sha}") { ... on Commit { statusCheckRollup { state } } }`)
    .join('\n');
  return `query ($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n${aliases}\n  }\n}`;
}

const ghCommitChecksSchema = z.record(
  z.string(),
  z.object({ statusCheckRollup: z.object({ state: z.string().nullish() }).nullish() }).nullish(),
);

/**
 * Rolled-up CI state per commit SHA, as a `sha → checks` map.
 */
export async function fetchCommitChecks(
  runGraphql: GraphqlRunner,
  owner: string,
  name: string,
  shas: string[],
  chunkSize = COMMIT_CHECKS_CHUNK,
): Promise<Record<string, ForgeTimelineEvent['checks']>> {
  const out: Record<string, ForgeTimelineEvent['checks']> = {};
  if (shas.length === 0) return out;

  for (let i = 0; i < shas.length; i += chunkSize) {
    const chunk = shas.slice(i, i + chunkSize);
    try {
      const raw = JSON.parse(await runGraphql(commitChecksQuery(chunk), { owner, name })) as {
        data?: { repository?: unknown };
      };
      const repository = ghCommitChecksSchema.parse(raw?.data?.repository ?? {});
      chunk.forEach((sha, index) => {
        const node = repository[`c${index}`];
        if (!node) return;
        out[sha] = node.statusCheckRollup
          ? rollupToChecks([{ state: node.statusCheckRollup.state, status: null, conclusion: null }])
          : null;
      });
    } catch (err) {
      if (err instanceof ForgeRateLimitedError) throw err;
      // A failed chunk costs only its own glyphs; the rest still resolve.
    }
  }
  return out;
}

/** The single enum a PR row's checks glyph renders (never `undefined` on the wire). */
export type ChecksGlyph = 'passing' | 'failing' | 'pending' | null;

export type GithubChecksData =
  | { available: true; checks: Record<number, ChecksGlyph> }
  | { available: false; reason: string };

/** PR numbers per checks query. */
export const GH_CHECKS_MAX = CHECKS_MAX;

function prChecksQuery(numbers: number[]): string {
  const aliases = numbers
    .map(
      (n, i) =>
        `    p${i}: pullRequest(number: ${n}) { commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }`,
    )
    .join('\n');
  return `query ($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n${aliases}\n  }\n}`;
}

const ghPrChecksSchema = z.record(
  z.string(),
  z
    .object({
      commits: z.object({
        nodes: z.array(
          z.object({
            commit: z.object({
              statusCheckRollup: z.object({ state: z.string().nullish() }).nullish(),
            }),
          }),
        ),
      }),
    })
    .nullish(),
);

/**
 * Rolled-up CI state per PR number, as a `number → glyph` map.
 */
export async function fetchPrChecks(
  runGraphql: GraphqlRunner,
  owner: string,
  name: string,
  numbers: number[],
  chunkSize = GH_CHECKS_MAX,
): Promise<Record<number, ChecksGlyph>> {
  const out: Record<number, ChecksGlyph> = {};
  if (numbers.length === 0) return out;

  for (let i = 0; i < numbers.length; i += chunkSize) {
    const chunk = numbers.slice(i, i + chunkSize);
    try {
      Object.assign(out, await readChecksChunk(runGraphql, owner, name, chunk));
    } catch (err) {
      if (err instanceof ForgeRateLimitedError) throw err;
      // A failed chunk costs only its own glyphs; the rest still resolve.
    }
  }
  return out;
}

// The route requests at most one chunk. Unlike the best-effort public helper it must
// distinguish a failed request from a successful read with missing PRs or no checks.
async function readChecksChunk(runGraphql: GraphqlRunner, owner: string, name: string, numbers: number[]) {
  const raw = JSON.parse(await runGraphql(prChecksQuery(numbers), { owner, name })) as {
    data?: { repository?: unknown };
  };
  if (raw?.data?.repository === null) throw new Error('repository handle unavailable');
  const repository = ghPrChecksSchema.parse(raw?.data?.repository);
  const checks: Record<number, ChecksGlyph> = {};
  numbers.forEach((number, index) => {
    const node = repository[`p${index}`];
    if (!node) return;
    const rollup = node.commits.nodes[0]?.commit.statusCheckRollup;
    checks[number] = rollup
      ? rollupToChecks([{ state: rollup.state, status: null, conclusion: null }]) ?? null
      : null;
  });
  return checks;
}

const checksCache = new Map<string, { at: number; glyph: ChecksGlyph }>();
export const CHECKS_CACHE_MAX = 500;

type ChecksFlightResult = { glyph: ChecksGlyph } | { reason: string };
const checksFlights = new BatchedSingleflight<ChecksFlightResult>(CHECKS_CACHE_MAX);

/** Test hook — the per-PR checks cache would otherwise leak state across cases in one process. */
export function __clearChecksCacheForTests(): void {
  checksCache.clear();
  checksFlights.clear();
}

export function evictGithubChecksCaches(contextKey: string): void {
  const prefix = `${contextKey}\0`;
  for (const key of [...checksCache.keys()]) {
    if (key.startsWith(prefix)) checksCache.delete(key);
  }
  checksFlights.invalidateMatching((key) => key.startsWith(prefix));
}

function sharedChecksMisses(
  repoRoot: string,
  numbers: number[],
  context: GithubContext,
  refresh: boolean,
): Promise<Array<[number, ChecksFlightResult]>> {
  return checksFlights.run(
    numbers,
    (n) => `${context.key}\0${n}`,
    refresh,
    (owned) => {
      assertInteractiveGithubGateReady();
      return (async (): Promise<{ fetched: Record<number, ChecksGlyph> } | { reason: string }> => {
        const ownerName = await resolveRepoHandleStrict(repoRoot, context, 'checks');
        if (!ownerName) return { reason: 'repository handle unavailable' };
        const runGraphql = refStatusGraphql(repoRoot, context, 'checks');
        const fetched = await forgettingNameOnMiss(repoRoot, () => readChecksChunk(runGraphql, ownerName.owner, ownerName.name, owned));
        return { fetched };
      })();
    },
    (n, key, result, canStore) => {
      if ('reason' in result) return { reason: result.reason };
      const glyph: ChecksGlyph = n in result.fetched ? result.fetched[n]! : null;
      if (canStore()) {
        checksCache.delete(key);
        checksCache.set(key, { at: Date.now(), glyph });
        while (checksCache.size > CHECKS_CACHE_MAX) {
          const oldest = checksCache.keys().next().value;
          if (oldest === undefined) break;
          checksCache.delete(oldest);
        }
      }
      return { glyph };
    },
  );
}

/**
 * Lazy checks glyphs for the given PR numbers (route-facing).
 */
export async function fetchGithubChecks(
  repoRoot: string,
  numbers: number[],
  options?: { refresh?: boolean },
): Promise<GithubChecksData> {
  if (productEnv('DRY_RUN') === '1') return mockGithubChecks(numbers);
  const refresh = options?.refresh === true;
  const wanted = [...new Set(numbers)].filter((n) => Number.isInteger(n) && n > 0).slice(0, GH_CHECKS_MAX);
  const checks: Record<number, ChecksGlyph> = {};
  const misses: number[] = [];
  let cacheHits = 0;
  const now = Date.now();
  const context = githubContext(repoRoot);
  for (const n of wanted) {
    const hit = checksCache.get(`${context.key}\0${n}`);
    if (!refresh && hit && now - hit.at < CACHE_MS) {
      cacheHits++;
      checks[n] = hit.glyph;
    } else misses.push(n);
  }
  if (cacheHits > 0) recordGithubCacheHit('checks');
  if (misses.length === 0) return { available: true, checks };
  try {
    const entries = await sharedChecksMisses(repoRoot, misses, context, refresh);
    for (const [n, result] of entries) {
      if ('reason' in result) return { available: false, reason: result.reason };
      checks[n] = result.glyph;
    }
    return { available: true, checks };
  } catch (err) {
    return { available: false, reason: checksUnavailableReason(err) };
  }
}

// execFile's first line is the command. The GitHub diagnostic is on stderr.
function checksUnavailableReason(err: unknown): string {
  if (err instanceof ForgeRateLimitedError) throw err;
  const stderr = err instanceof Error && 'stderr' in err && typeof err.stderr === 'string' && err.stderr.trim();
  return ghUnavailableReason(stderr || err);
}

function mockGithubChecks(numbers: number[]): GithubChecksData {
  const byNumber = new Map(mockGithub().prs.map((p) => [p.number, (p.checks ?? null) as ChecksGlyph]));
  const checks: Record<number, ChecksGlyph> = {};
  for (const n of numbers) checks[n] = byNumber.get(n) ?? null;
  return { available: true, checks };
}
