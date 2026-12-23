import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';
import {
  githubContext,
  readLocalGitRemote,
  resolveGithubAuthFingerprint,
  type GithubAuthFingerprint,
  type GithubContext,
} from './github-shared.ts';

export type { GithubAuthFingerprint, GithubContext };
export { readLocalGitRemote, resolveGithubAuthFingerprint };

export interface GithubCacheContextKey {
  key: string;
  persistOnDisk: boolean;
}

/**
 * Full GitHub cache context (`[repoRoot, remote.host, remote.owner, remote.repo, GH_HOST,
 * GH_CONFIG_DIR, authFingerprint]`) derived locally without spawning `gh` or `git`.
 */
export function githubCacheContext(
  repoRoot: string,
  options?: { remote?: ForgeRemote | null | undefined; env?: NodeJS.ProcessEnv | undefined },
): GithubContext {
  return githubContext(repoRoot, options);
}

/** Marks entries read from the project's own remote. An entry saved without it can hold the upstream of
 *  a fork, and a merged state stays fresh for a day (hearsay-tools/squawk#5728). */
const OWN_REMOTE = 'own-remote';

/**
 * Persistent-store context key and fail-closed disk eligibility for `ForgeProjectClient.cacheContextKey()`.
 */
export function githubCacheContextKey(
  repoRoot: string,
  remote?: ForgeRemote | null,
  env?: NodeJS.ProcessEnv,
): GithubCacheContextKey {
  const { key, persistOnDisk } = githubContext(repoRoot, { remote, env });
  return { key: JSON.stringify([OWN_REMOTE, key]), persistOnDisk };
}
