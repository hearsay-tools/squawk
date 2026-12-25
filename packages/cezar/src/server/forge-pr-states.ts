/**
 * PR state for a forge without `refStatus` (spec 2026-11-28-forge-plugin-seam § PR state without
 * `refStatus`): each PR's status comes from the definition's required `readPullRequest`, with a
 * per-PR cache, so the cockpit's PR chips work on every forge. Issue statuses stay unknown.
 */
import type { GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import type { ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import type { ForgePullRequest, ForgeRefStatuses } from '../core/forge-registry.ts';
import { githubCallLogin, HOST_LOGIN } from '../core/github-request-gate.ts';
import { readQueue } from './bounded-read-cache.ts';
import type { ProjectForge } from './project-forge.ts';

/** How long one answer is kept, by state: a merged PR is merged forever. */
const OPEN_TTL_MS = 60_000;
const CLOSED_TTL_MS = 10 * 60_000;
const MERGED_TTL_MS = 24 * 60 * 60_000;
/** When to ask again after a read failed. */
const RETRY_MS = 5 * 60_000;
/** Reads of one PR in one request, when the login changes during a read. */
const LOGIN_CHANGE_READS = 2;
const CACHE_MAX = 500;

const STATUS: Record<ForgePullRequest['state'], ReferenceStatus> = { open: 'open', closed: 'closed', merged: 'merged' };
const TTL: Record<ForgePullRequest['state'], number> = { open: OPEN_TTL_MS, closed: CLOSED_TTL_MS, merged: MERGED_TTL_MS };

const cache = new Map<string, { at: number; state: ForgePullRequest['state'] }>();
const reads = readQueue(4);

function cacheKey({ forge, remote, login }: ProjectForge, number: number): string {
  return `${githubCallLogin(login ?? HOST_LOGIN).key ?? ''}\0${forge.id}\0${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() + `#${number}`;
}

function cached(key: string, now: number): ForgePullRequest['state'] | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (now - hit.at < TTL[hit.state]) return hit.state;
  cache.delete(key);
  return undefined;
}

function remember(key: string, state: ForgePullRequest['state']): void {
  cache.delete(key);
  cache.set(key, { at: Date.now(), state });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

async function readState(projectForge: ProjectForge, number: number, readsLeft = LOGIN_CHANGE_READS): Promise<ForgePullRequest['state'] | undefined> {
  const key = cacheKey(projectForge, number);
  const hit = cached(key, Date.now());
  if (hit) return hit;
  const { forge, remote, login } = projectForge;
  try {
    const pr = await reads(() => forge.readPullRequest({ ...remote, number }, undefined, login));
    // After a change of the login, nobody can tell which login the forge read with.
    if (cacheKey(projectForge, number) !== key) return readsLeft > 1 ? readState(projectForge, number, readsLeft - 1) : undefined;
    remember(key, pr.state);
    return pr.state;
  } catch {
    return undefined;
  }
}

/** The ref-status answer from `readPullRequest`. `prs` is at most `REFERENCE_STATUS_MAX` long. */
export async function pullRequestRefStatuses(projectForge: ProjectForge, prs: readonly number[]): Promise<GithubRefStatusData> {
  const states = await Promise.all(prs.map(number => readState(projectForge, number)));
  const out: Record<number, ReferenceStatus> = {};
  let recheckAfterMs: number | null = null;
  const later = (ms: number) => { recheckAfterMs = recheckAfterMs === null ? ms : Math.min(recheckAfterMs, ms); };
  states.forEach((state, i) => {
    if (state === undefined) { later(RETRY_MS); return; }
    out[prs[i]!] = STATUS[state];
    if (state !== 'merged') later(TTL[state]);
  });
  if (prs.length > 0 && Object.keys(out).length === 0) {
    return { available: false, reason: `Forge \`${projectForge.forge.id}\` did not answer for these pull requests.`, recheckAfterMs: RETRY_MS };
  }
  return { available: true, prs: out, issues: {}, recheckAfterMs };
}

/** The PR statuses this module already holds. Never starts a request. */
export function cachedPullRequestStatuses(projectForge: ProjectForge, numbers: Iterable<number>): ForgeRefStatuses {
  const now = Date.now();
  const prs: Record<number, ReferenceStatus> = {};
  for (const number of new Set(numbers)) {
    const state = cached(cacheKey(projectForge, number), now);
    if (state) prs[number] = STATUS[state];
  }
  return { prs, issues: {} };
}

/** Forget PRs after Squawk pushed their branch or opened one. */
export function forgetPullRequestStatuses(projectForge: ProjectForge, numbers: readonly number[]): void {
  for (const number of numbers) cache.delete(cacheKey(projectForge, number));
}

/** Test-only: drop every cached answer. */
export function __clearPullRequestStatusesForTests(): void {
  cache.clear();
}
