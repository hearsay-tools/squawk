import type { PluginMarketplaceTier } from '@open-mercato/cezar-contract/plugin-marketplace';

/**
 * Who made a listed plugin (spec 2026-12-25-plugin-marketplace § Provenance, ADR 0092 § 5). Only
 * the npm name and the answer of the GitHub API decide. A `repository` field is a claim that
 * pairing must prove from the repository's own side.
 */

const OFFICIAL_OWNER = 'hearsay-tools';

export function npmTier(packageName: string): PluginMarketplaceTier {
  return packageName.startsWith(`@${OFFICIAL_OWNER}/`) ? 'official' : 'third-party';
}

export function githubTier(repository: { readonly fullName: string; readonly fork: boolean }): PluginMarketplaceTier {
  return repository.fullName.startsWith(`${OFFICIAL_OWNER}/`) && !repository.fork ? 'official' : 'third-party';
}

const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/** Whether `value` is a GitHub `<owner>/<repo>` that is safe in a URL path. */
export function isGithubFullName(value: string): boolean {
  return value.length <= 140 && FULL_NAME.test(value);
}

/** The forms npm keeps for a GitHub repository. The host must be exactly github.com. */
const GITHUB_REPOSITORY = /^(?:github:|(?:git\+)?(?:https?|ssh|git):\/\/(?:git@)?(?:www\.)?github\.com\/|git@github\.com:)?([^\s/:#?]+\/[^\s/:#?]+?)(?:\.git)?\/?(?:#.*)?$/i;

/** The GitHub full name that a `repository` field of a `package.json` claims, or null. */
export function claimedRepository(repository: unknown): string | null {
  const url = typeof repository === 'object' && repository !== null ? (repository as { url?: unknown }).url : repository;
  if (typeof url !== 'string' || url.length > 512) return null;
  const fullName = GITHUB_REPOSITORY.exec(url)?.[1];
  return fullName !== undefined && isGithubFullName(fullName) ? fullName : null;
}
