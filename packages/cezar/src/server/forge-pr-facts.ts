/**
 * What the cockpit shows about a pull request to a person who decides on it (spec
 * 2026-12-22-decision-cards §1): head, checks, size, reviews and review threads. Each fact is read
 * alone, so one failed read leaves the others, and a forge that lacks a read leaves its fact out.
 */
import type { GithubPrFacts, GithubPrFactsResponse } from '@open-mercato/cezar-contract/github';
import type { ForgeCheck } from '../core/forge-pr-wait.ts';
import { ForgeRateLimitedError, type ForgePrOverview } from '../core/forge-registry.ts';
import type { ProjectForge } from './project-forge.ts';

export type ForgePrFactsRead =
  | Omit<Extract<GithubPrFactsResponse, { available: true }>, 'sync'>
  | Omit<Extract<GithubPrFactsResponse, { available: false }>, 'sync'>;

type Unread = { available: false; reason: string };
type Checks = Extract<NonNullable<GithubPrFacts['checks']>, { available: true }>;

/** One fact may not hold back the card for longer than this. */
export const PR_FACT_TIMEOUT_MS = 20_000;

const FACT_OF_BUCKET = { pass: 'passing', fail: 'failing', cancel: 'failing', pending: 'pending', skipping: 'skipped' } as const;

function checksFact(checks: readonly ForgeCheck[]): Checks {
  const count = (required: boolean) => {
    const counts = { passing: 0, failing: 0, pending: 0, skipped: 0 };
    for (const check of checks) if ((check.required === true) === required) counts[FACT_OF_BUCKET[check.bucket]]++;
    return counts;
  };
  return {
    available: true,
    required: count(true),
    optional: count(false),
    failing: checks.filter((check) => FACT_OF_BUCKET[check.bucket] === 'failing')
      .map((check) => ({ name: check.name, required: check.required === true, ...(check.link ? { url: check.link } : {}) }))
      .sort((a, b) => Number(b.required) - Number(a.required)),
  };
}

/** Runs the reads of one pull request: a timeout or an error ends one read, a rate limit ends all. */
class FactReads {
  private readonly stop = new AbortController();
  constructor(private readonly timeoutMs: number) {}

  async read<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | Unread> {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(this.timeoutMs)]);
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([run(signal), aborted]);
    } catch (error) {
      if (error instanceof ForgeRateLimitedError) {
        this.stop.abort(error);
        throw error;
      }
      if (signal.aborted) return { available: false, reason: 'The read took too long.' };
      return { available: false, reason: error instanceof Error ? error.message : String(error) };
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
}

/** Reads the facts live. Throws only a `ForgeRateLimitedError`. */
export async function readForgePrFacts(
  { forge, remote, client, login }: ProjectForge,
  number: number,
  timeoutMs = PR_FACT_TIMEOUT_MS,
): Promise<GithubPrFacts> {
  const reads = new FactReads(timeoutMs);
  const identity = { ...remote, number };

  const head = reads.read<GithubPrFacts['head']>(async (signal) => (
    { available: true, sha: (await forge.readPullRequest(identity, signal, login)).headSha.toLowerCase() }));
  const checks = forge.readChecks && head.then((read) => (read.available
    ? reads.read(async (signal) => checksFact((await forge.readChecks!({
        prUrl: forge.pullRequestUrl(identity), repository: `${remote.owner}/${remote.repo}`, prNumber: number, headSha: read.sha,
      }, signal, login)).checks))
    : read));
  // Async, so that a client that throws fails the three facts of the overview, not the whole answer.
  const overview = client.prOverview && (async () => client.prOverview!(number))();
  const part = <T extends object>(pick: (from: ForgePrOverview) => Promise<T>) =>
    overview && reads.read(async () => ({ ...await pick(await overview), available: true as const }));

  const [headFact, checksRead, size, reviews, threads] = await Promise.all(
    [head, checks, part((from) => from.size), part((from) => from.reviews), part((from) => from.threads)]);
  return {
    number,
    head: headFact,
    ...(checksRead ? { checks: checksRead } : {}),
    ...(size ? { size } : {}),
    ...(reviews ? { reviews } : {}),
    ...(threads ? { threads } : {}),
  };
}
