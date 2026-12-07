import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract';
import type { CardForgeServices, CardProjectForge } from '../../core/card-kind-registry.ts';
import { forgeForRemote, forgesSealed } from '../../core/forge-registry.ts';
import { getBranchHead, getRepoInfo, getRepoRemote } from '../../core/git.ts';
import { mergedPullRequestsByHost } from '../../core/merged-pull-requests.ts';

/**
 * Core-safe `CardForgeServices` factory built solely over `core/forge-registry.ts`,
 * `core/merged-pull-requests.ts`, and `core/git.ts` (zero imports from `server/`).
 */
export function createCoreCardForgeServices(
  repoRoot: string,
  resolveForge?: (root: string) => Promise<CardProjectForge | null>,
): CardForgeServices {
  return {
    async resolveProjectForge(): Promise<CardProjectForge | null> {
      if (resolveForge) return resolveForge(repoRoot);
      if (!forgesSealed()) return null;
      const info = await getRepoInfo(repoRoot);
      const remote = info ? info.remote : await getRepoRemote(repoRoot);
      const match = forgeForRemote(remote);
      if (!match) return null;
      return {
        forge: match.forge,
        remote: match.remote,
        client: match.forge.open({ repoRoot, remote: match.remote }),
      };
    },
    getBranchHead(branch: string): Promise<string | undefined> {
      return getBranchHead(repoRoot, branch);
    },
    lookupMergedPullRequests(
      identities: readonly ArchivePullRequestIdentity[],
      signal: AbortSignal,
    ): Promise<MergedPullRequest[]> {
      return mergedPullRequestsByHost(identities, signal);
    },
  };
}
