/** The reply and the error of a request that Squawk sends for a GitHub App itself, without `gh`. */
export interface GithubAppReply { status: number; body: unknown }

/** A reply that is no success. `stderr` is what the request gate reads to find a rate limit. */
export class GithubAppRequestError extends Error {
  readonly stderr: string;
  constructor(message: string, readonly status?: number) { super(message); this.name = 'GithubAppRequestError'; this.stderr = message; }
}
