/**
 * PR web URLs on any forge host (hearsay-tools/squawk#4472). Node-free: the run record, the PR
 * wait request and the service's PR identity parser (`runs/pull-requests.ts`) share this grammar.
 */

/** The host a PR URL or identity names when it names none. */
export const DEFAULT_PULL_REQUEST_HOST = 'github.com';

/** The identity's host; an identity without one names `github.com`. */
export function pullRequestHost(identity: { host?: string | undefined }): string {
  return identity.host?.toLowerCase() ?? DEFAULT_PULL_REQUEST_HOST;
}

/** `owner/repo#n` on `github.com`, as keys saved before other hosts read; `host/owner/repo#n` elsewhere. */
export function pullRequestKey(identity: { host?: string | undefined; owner: string; repo: string; number: number }): string {
  const host = pullRequestHost(identity);
  const repository = `${identity.owner.toLowerCase()}/${identity.repo.toLowerCase()}#${identity.number}`;
  return host === DEFAULT_PULL_REQUEST_HOST ? repository : `${host}/${repository}`;
}

/** The parts of a PR web URL (decision 7 of `.ai/specs/2026-11-28-forge-plugin-seam.md`). */
export interface PullRequestUrlParts { host: string; owner: string; repo: string; number: number }

const PULL_REQUEST_URL = /^(https?):\/\/([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9]+))?\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/pulls?\/([1-9][0-9]*)\/?(?:[?#][^\s]*)?$/i;

/**
 * `https://<host>/<owner>/<repo>/pull/N` or `.../pulls/N`, with an optional trailing slash,
 * query or fragment. The host keeps a non-default port (`git.example.com:3000`); an explicit
 * `:443` is refused. `github.com` takes no port and also `http`, as saved records hold it. A
 * GitLab `/-/merge_requests/N` path is refused. Host is lowercase; owner and repo keep their case.
 */
export function pullRequestUrlParts(value: string): PullRequestUrlParts | undefined {
  const match = PULL_REQUEST_URL.exec(value);
  if (!match) return undefined;
  const [, scheme, hostname, port, owner, repo, digits] = match as unknown as [string, string, string, string | undefined, string, string, string];
  const host = hostname.toLowerCase();
  const number = Number(digits);
  if (host === DEFAULT_PULL_REQUEST_HOST ? port !== undefined : scheme.toLowerCase() !== 'https' || (port !== undefined && !serverPort(port))) return undefined;
  if ([owner, repo].some((segment) => segment === '.' || segment === '..') || !Number.isSafeInteger(number)) return undefined;
  return { host: port === undefined ? host : `${host}:${port}`, owner, repo, number };
}

function serverPort(port: string): boolean {
  const value = Number(port);
  return /^[1-9][0-9]*$/.test(port) && value <= 65_535 && value !== 443;
}
