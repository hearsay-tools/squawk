/**
 * A project's forge (spec 2026-11-28-forge-plugin-seam, S3): the project's `origin` remote,
 * matched through the forge registry, and the project client the matched definition opens for
 * the checkout. Every server caller that talks to a forge for one project goes through here.
 */
import { getRepoInfo, getRepoRemote } from '../core/git.ts';
import { forgeForRemote, parseRemote, type ForgeDefinition, type ForgeProjectClient, type ForgeProjectLogin, type ForgeRemote, type ProjectLogins } from '../core/forge-registry.ts';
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

/** The repository the forge named, with the remote's own name when the forge renamed it. The host is
 *  left out for `github.com`. */
export function hostedRepoHandle({ remote }: Pick<ProjectForge, 'remote'>, { owner, name }: { owner: string; name: string }): RepoHandle {
  const renamed = `${owner}/${name}`.toLowerCase() !== `${remote.owner}/${remote.repo}`.toLowerCase();
  return {
    ...(remote.host === 'github.com' ? {} : { host: remote.host }), owner, name,
    ...(renamed ? { remote: { owner: remote.owner, name: remote.repo } } : {}),
  };
}

/** The remote's own name, which no forge confirmed. */
function remoteRepoHandle(remote: ForgeRemote): RepoHandle {
  return { ...hostedRepoHandle({ remote }, { owner: remote.owner, name: remote.repo }), unconfirmed: true };
}

/** What an answer of the forge is about: the forge, the remote and the login that asked. Throws when
 *  the login cannot be read. */
export function projectForgeKey({ forge, remote, login }: ProjectForge): string {
  return JSON.stringify([forge.id, remote.host, remote.owner, remote.repo, login?.key() ?? null]);
}

/** Whether the project still has the forge, remote and login that `key` names. */
export async function isCurrentProjectForge(resolve: ProjectForgeResolver, repoRoot: string, key: string): Promise<boolean> {
  const now = await resolve(repoRoot);
  return now !== null && projectForgeKey(now) === key;
}

/** The repository discovery of a project, for `armRepoHandle`: the remote's own name, and the
 *  forge's answer when it can give one. Null without a remote that names a repository. */
export async function projectRepositoryDiscovery(
  resolve: ProjectForgeResolver, repoRoot: string,
): Promise<{ remote: RepoHandle; discoverRepository?(signal?: AbortSignal): Promise<RepoHandleDiscovery & { handle?: RepoHandle }> } | null> {
  const projectForge = await resolve(repoRoot);
  if (!projectForge) {
    const remote = parseRemote(await projectRemote(repoRoot) ?? '');
    return remote && { remote: remoteRepoHandle(remote) };
  }
  const remote = remoteRepoHandle(projectForge.remote);
  const discover = projectForge.client.discoverRepository;
  if (!discover) return { remote };
  return {
    remote,
    discoverRepository: async (signal) => {
      const key = projectForgeKey(projectForge);
      const result = await discover.call(projectForge.client, signal);
      if (result.status !== 'resolved') return result;
      if (!await isCurrentProjectForge(resolve, repoRoot, key)) return { status: 'retryable' };
      return { status: 'resolved', handle: hostedRepoHandle(projectForge, result.handle) };
    },
  };
}
