import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract';
import { pullRequestHost } from '../runs/pull-requests.ts';
import { forgeForPullRequest, type ForgeDefinition, type ForgeProjectLogin, type ProjectLogins } from './forge-registry.ts';

/**
 * The merged PRs among `identities`, asked of the forge that serves each one: one
 * `mergedPullRequests` batch per forge and host. Each PR's forge is matched on its own
 * repository, so two forges that share a host get only their own PRs. A PR that no forge serves
 * is not asked, so it stays unconfirmed and keeps its family visible. Never sends a PR to another
 * host's forge. `logins` are those of the project that asks, whatever repository a PR is in.
 */
export async function mergedPullRequestsByHost(
  identities: readonly ArchivePullRequestIdentity[],
  signal: AbortSignal,
  logins: ProjectLogins,
  forgeFor: (identity: ArchivePullRequestIdentity) => ForgeDefinition | null = forgeForPullRequest,
): Promise<MergedPullRequest[]> {
  const batches = new Map<ForgeDefinition, Map<string, ArchivePullRequestIdentity[]>>();
  for (const identity of identities) {
    const forge = forgeFor(identity);
    if (!forge) continue;
    const hosts = batches.get(forge) ?? new Map<string, ArchivePullRequestIdentity[]>();
    batches.set(forge, hosts);
    const host = pullRequestHost(identity);
    hosts.set(host, [...(hosts.get(host) ?? []), identity]);
  }
  const merged: MergedPullRequest[] = [];
  for (const [forge, hosts] of batches) {
    const login = logins(forge);
    for (const group of hosts.values()) {
      if (signal.aborted) return merged;
      merged.push(...await askedMerged(forge, group, signal, login));
    }
  }
  return merged;
}

/** One forge's answer, counted only for a PR it was asked about, under the identity it was
 *  asked with: a forge cannot confirm a PR it was not asked about. */
async function askedMerged(
  forge: ForgeDefinition,
  group: ArchivePullRequestIdentity[],
  signal: AbortSignal,
  login: ForgeProjectLogin | undefined,
): Promise<MergedPullRequest[]> {
  const asked = new Map(group.map((identity) => [repositoryNumber(identity), identity]));
  return (await forge.mergedPullRequests(group, signal, login)).flatMap((pr) => {
    const identity = asked.get(repositoryNumber(pr));
    return identity ? [{ ...identity, mergedAt: pr.mergedAt }] : [];
  });
}

function repositoryNumber(pr: Pick<ArchivePullRequestIdentity, 'owner' | 'repo' | 'number'>): string {
  return `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
}
