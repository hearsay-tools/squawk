import { runPullRequestSchema, type ArchivePullRequestIdentity } from '@open-mercato/cezar-contract/runs';
import { DEFAULT_PULL_REQUEST_HOST, pullRequestHost, pullRequestKey, pullRequestUrlParts } from '@open-mercato/cezar-contract/pull-request-urls';
import type { RunPullRequest, RunSummary } from '@open-mercato/cezar-contract';

export { pullRequestHost, pullRequestKey };

/** Compare repository identities rather than URL formatting or reference numbers alone. */
function repository(url: string): string {
  const parsed = new URL(url);
  return `${parsed.host}${parsed.pathname.split('/').slice(0, 3).join('/')}`.toLowerCase();
}

/** A repository handle's web root; a handle without `host` names `github.com`. */
export function repositoryWebRoot(handle: { host?: string | undefined; owner: string; name: string }): string {
  return `https://${handle.host ?? DEFAULT_PULL_REQUEST_HOST}/${handle.owner}/${handle.name}`;
}

/** The web root of each name a handle proves for its repository, the current one first. */
export function repositoryWebRoots(handle: { host?: string | undefined; owner: string; name: string; remote?: { owner: string; name: string } }): string[] {
  return [handle, ...(handle.remote ? [{ host: handle.host, ...handle.remote }] : [])].map(repositoryWebRoot);
}

/** Stable, immutable union. Numeric declarations belong to the project only when it is known.
 *  `repoBase` lists every name of a renamed project: they are one repository. */
export function mergePullRequests(
  current: readonly RunPullRequest[] | undefined,
  incoming: readonly RunPullRequest[],
  repoBase?: string | readonly string[],
): RunPullRequest[] {
  const names = (typeof repoBase === 'string' ? [repoBase] : repoBase ?? []).map(repository);
  const own = names[0];
  const result: RunPullRequest[] = [];
  const identity = (entry: RunPullRequest) => {
    const named = entry.url ? repository(entry.url) : undefined;
    return `${named === undefined || names.includes(named) ? own ?? 'unscoped' : named}:${entry.number}`;
  };
  for (const entry of [...(current ?? []), ...incoming]) {
    const index = result.findIndex((previous) => identity(previous) === identity(entry));
    if (index < 0) result.push({ ...entry });
    else {
      const previous = result[index]!;
      result[index] = {
        ...previous,
        ...(previous.url === undefined && entry.url !== undefined ? { url: entry.url } : {}),
        source: previous.source === 'created' || entry.source === 'created' ? 'created' : 'declared',
      };
    }
  }
  return result;
}

/** Cache invalidation is project-scoped; foreign links never address the local number. */
export function ownPullRequestNumbers(
  run: Pick<RunSummary, 'pullRequests' | 'pullRequestUrl' | 'referencedPullRequestUrl' | 'prNumber' | 'markerRefs'>,
  repoBase?: string,
): number[] {
  const own = repoBase ? repository(repoBase) : undefined;
  const legacyUrls = [run.pullRequestUrl, run.referencedPullRequestUrl].filter((url): url is string => url !== undefined);
  const entries: RunPullRequest[] = [...(run.pullRequests ?? [])];
  for (const url of legacyUrls) {
    const number = parsePullRequestUrl(url)?.number;
    if (number !== undefined) entries.push({ number, url, source: 'created' });
  }
  for (const number of [run.prNumber, run.markerRefs?.pr]) {
    if (number === undefined || legacyUrls.some(url => parsePullRequestUrl(url)?.number === number)) continue;
    entries.push({ number, source: 'declared' });
  }
  return [...new Set(entries.filter(entry => {
    if (!entry.url) return true;
    try { return own !== undefined && repository(entry.url) === own; } catch { return false; }
  }).map(entry => entry.number))];
}

/** Fail closed over the COMPLETE collection, including unresolved or malformed members. */
export function archivePullRequests(
  family: readonly { pullRequests?: unknown; pullRequestUrl?: string | undefined; referencedPullRequestUrl?: string | undefined; prNumber?: number | undefined }[],
  repoBase?: string,
): ArchivePullRequestIdentity[] | undefined {
  const own = repoBase ? parsePullRequestUrl(`${repoBase.replace(/\/$/, '')}/pull/1`) : undefined;
  const result = new Map<string, ArchivePullRequestIdentity>();
  for (const run of family) {
    if (run.pullRequests !== undefined) {
      if (!Array.isArray(run.pullRequests)) return undefined;
      for (const raw of run.pullRequests) {
        const parsed = runPullRequestSchema.safeParse(raw);
        if (!parsed.success) return undefined;
        const entry = parsed.data;
        const identity = entry.url ? parsePullRequestUrl(entry.url) : own ? { ...own, number: entry.number } : undefined;
        if (!identity || identity.number !== entry.number) return undefined;
        result.set(pullRequestKey(identity), identity);
      }
    } else if (run.pullRequestUrl !== undefined) {
      const identity = parsePullRequestUrl(run.pullRequestUrl);
      if (!identity || !own || !sameRepository(identity, own)) return undefined;
      result.set(pullRequestKey(identity), identity);
    }
  }
  return result.size ? [...result].sort(([a], [b]) => a.localeCompare(b)).map(([, identity]) => identity) : undefined;
}

export function sameRepository(a: ArchivePullRequestIdentity, b: ArchivePullRequestIdentity): boolean {
  return pullRequestHost(a) === pullRequestHost(b) && a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
}

/**
 * The PR identity a web URL names, on any host (`pullRequestUrlParts`), or undefined. Owner and
 * repo are lowercase. A `github.com` identity has no `host`, so it equals the identity saved
 * before other hosts existed.
 */
export function parsePullRequestUrl(value: string): ArchivePullRequestIdentity | undefined {
  const parts = pullRequestUrlParts(value);
  if (!parts) return undefined;
  const identity = { owner: parts.owner.toLowerCase(), repo: parts.repo.toLowerCase(), number: parts.number };
  return parts.host === DEFAULT_PULL_REQUEST_HOST ? identity : { host: parts.host, ...identity };
}
