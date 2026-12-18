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

/**
 * Persistent-store context key and fail-closed disk eligibility for `ForgeProjectClient.cacheContextKey()`.
 */
export function githubCacheContextKey(
  repoRoot: string,
  remote?: ForgeRemote | null,
  env?: NodeJS.ProcessEnv,
): GithubCacheContextKey {
  const { key, persistOnDisk } = githubContext(repoRoot, { remote, env });
  return { key, persistOnDisk };
}
