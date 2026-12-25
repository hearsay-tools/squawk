import { parsePluginInstallSource } from '@open-mercato/cezar-contract/plugin-management';
import type { PluginMarketplaceTier } from '@open-mercato/cezar-contract/plugin-marketplace';
import type { InstalledPluginSource } from '../../plugin/trust-store.ts';

/**
 * Who made a listed or installed plugin (spec 2026-12-25-plugin-marketplace § Provenance, ADR 0092
 * § 5). Only the npm name and the answer of the GitHub API decide. A `repository` field is a claim
 * that pairing must prove from the repository's own side.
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

/** The npm name of a recorded source, or null for a spec that npm may read from the host. */
export function npmSourceName(spec: string): string | null {
  const source = parsePluginInstallSource(spec);
  return source?.kind === 'npm' ? source.name : null;
}

/** The full name of a GitHub repository whose recorded URL proves the host: https or ssh. */
export function secureGithubRepository(url: string): string | null {
  return /^(?:https:\/\/|ssh:\/\/|git@)/i.test(url) ? claimedRepository(url) : null;
}

/**
 * The tier of an installed plugin from its recorded source, without a request. It repeats the name
 * rule: the proof ran in the review. A git ref counts too, because a pull request of a stranger is
 * a ref of the official repository.
 */
export function installedTier(source: InstalledPluginSource): PluginMarketplaceTier | 'local' {
  if (source.kind === 'npm') return npmTier(npmSourceName(source.spec) ?? '');
  if (source.kind !== 'git' || claimedRepository(source.url) === null) return 'local';
  const fullName = secureGithubRepository(source.url);
  return fullName !== null && isOfficialRepository(fullName) && ownedRefs(source.ref) !== null ? 'official' : 'third-party';
}

/** Whether the owner is ours. GitHub ignores the case of a name in a URL. */
export function isOfficialRepository(fullName: string): boolean {
  return fullName.toLowerCase().startsWith(`${OFFICIAL_OWNER}/`);
}

/**
 * The names that GitHub's commits API gives a git ref which only the repository's own people can
 * set: the default branch, a branch or a tag. Null for every other ref. git also fetches
 * `pull/<n>/head`, and GitHub serves a commit of any fork by its SHA. The API finds an annotated
 * tag only with the full `refs/tags/`.
 */
export function ownedRefs(ref: string | undefined): readonly string[] | null {
  if (ref === undefined || ref === 'HEAD') return ['HEAD'];
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref) || ref.split('/').some(part => ['', '.', '..'].includes(part))) return null;
  const qualified = /^(?:refs\/)?((?:heads|tags)\/.+)$/.exec(ref);
  if (qualified) return [`refs/${qualified[1]!}`];
  return /^(?:refs|pull)(?:\/|$)/i.test(ref) ? null : [`refs/tags/${ref}`, `refs/heads/${ref}`];
}
