/**
 * A project's forge (spec 2026-11-28-forge-plugin-seam, S3): the project's `origin` remote,
 * matched through the forge registry, and the project client the matched definition opens for
 * the checkout. Every server caller that talks to a forge for one project goes through here.
 */
import { getRepoInfo, getRepoRemote } from '../core/git.ts';
import { forgeForRemote, type ForgeDefinition, type ForgeProjectClient, type ForgeProjectLogin, type ForgeRemote, type ProjectLogins } from '../core/forge-registry.ts';
import { projectLogins } from '../core/project-forge-login.ts';
import type { RepoHandleDiscovery } from '../core/repo-handle-discovery.ts';
import type { Home } from '../home/home.ts';
import { sameRepository } from '../runs/pull-requests.ts';
import type { RepoHandle } from '../runs/store.ts';
import { heldObservations, type HeldPullRequestReader } from '../workflows/run/pull-request-facts.ts';

export interface ProjectForge {
  readonly forge: ForgeDefinition;
  readonly remote: ForgeRemote;
  readonly client: ForgeProjectClient;
  /** The project's Cockpit login on this forge, for the reads of the definition; undefined for the host login. */
  readonly login: ForgeProjectLogin | undefined;
}

/** The forge of a project root, or null when no forge serves its remote. */
export type ProjectForgeResolver = (repoRoot: string) => Promise<ProjectForge | null>;

/** Why a project has no forge. */
export const NO_FORGE_REASON = 'No forge serves this repository: its origin remote is missing or on a host no forge matches.';

/** Why a project's forge lacks an optional ability. */
export function missingForgeAbility(projectForge: ProjectForge | null, ability: string): string {
  return projectForge ? `Forge \`${projectForge.forge.id}\` cannot ${ability}.` : NO_FORGE_REASON;
}

/** The matched definition and its project client for a remote; null when none matches. */
export function openRemoteForge(repoRoot: string, remote: string | undefined, logins: ProjectLogins): ProjectForge | null {
  const match = forgeForRemote(remote);
  if (!match) return null;
  const login = logins(match.forge);
  return { forge: match.forge, remote: match.remote, login, client: match.forge.open({ repoRoot, remote: match.remote, login }) };
}

/** The remote a project's forge reads: the cached repo info's, or, on an unborn HEAD (no repo
 *  info before the first commit), the remote read on its own. */
export async function projectRemote(repoRoot: string): Promise<string | undefined> {
  const info = await getRepoInfo(repoRoot);
  return info ? info.remote : getRepoRemote(repoRoot);
}

/** The live registry resolver (never reads from `ForgeCacheStore`): the project's remote, the first
 *  matching forge, and the project's Cockpit login from the store of `home`. */
export function liveProjectForgeResolver(home: Home): ProjectForgeResolver {
  return async (repoRoot) => openRemoteForge(repoRoot, await projectRemote(repoRoot), projectLogins(repoRoot, home));
}

/** Reads what `resolve`'s client holds for a project's own pull requests; `resolve` is the cached resolver. */
export function heldPullRequestReader(repoRoot: string, resolve: ProjectForgeResolver): HeldPullRequestReader {
  return async (repository, numbers) => {
    const projectForge = await resolve(repoRoot);
    const same = projectForge && sameRepository({ ...projectForge.remote, number: 0 }, { ...repository, number: 0 });
    return same ? heldObservations(projectForge.client, numbers) : new Map();
  };
}

/** The web root of a project forge's repository: `https://<host>/<owner>/<repo>`, from the parsed
 *  remote, so remote credentials never reach it. */
export function projectForgeWebRoot({ remote }: ProjectForge): string {
  return `https://${remote.host}/${remote.owner}/${remote.repo}`;
}

/** A repository the forge named, qualified with the forge's host when it is not `github.com`. */
export function hostedRepoHandle({ remote }: ProjectForge, handle: { owner: string; name: string }): RepoHandle {
  return remote.host === 'github.com' ? { owner: handle.owner, name: handle.name } : { host: remote.host, owner: handle.owner, name: handle.name };
}

/** The repository discovery of a project's forge, for `armRepoHandle`; null without a forge or
 *  without discovery, which the caller reads as an unknown repository. */
export async function projectRepositoryDiscovery(
  resolve: ProjectForgeResolver, repoRoot: string,
): Promise<{ discoverRepository(signal?: AbortSignal): Promise<RepoHandleDiscovery & { handle?: RepoHandle }> } | null> {
  const projectForge = await resolve(repoRoot);
  const discover = projectForge?.client.discoverRepository;
  if (!projectForge || !discover) return null;
  return {
    discoverRepository: async (signal) => {
      const result = await discover.call(projectForge.client, signal);
      return result.status === 'resolved' ? { status: 'resolved', handle: hostedRepoHandle(projectForge, result.handle) } : result;
    },
  };
}
