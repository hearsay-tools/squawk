/** A git remote as a GitHub web root (`https://github.com/owner/repo`) — the caller passes the
 *  remote `/api/v1/health` reports (`repo.remote`), via `useProjectRepoBase`. Handles the scheme forms
 *  (`https://`, `ssh://`, credentials, port) and the scp-like `git@github.com:owner/repo.git`;
 *  undefined for every non-github.com host, local path, or absent remote — the cockpit only knows
 *  how to spell GitHub issue URLs. Mirrors the server's `parseRemote` (`src/core/forge-registry.ts`),
 *  duplicated rather than imported because that module is server-only. */
export function githubRepoBase(remote: string | undefined): string | undefined {
  if (!remote) return undefined
  const trimmed = remote.trim().replace(/\/+$/, '')
  const url = /^(?:https?|ssh|git|git\+ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(trimmed)
  // scp-like: [user@]host:owner/repo(.git) — a leading '/' (local path) can't match the host group.
  const scp = url ? null : /^(?:[^@/:]+@)?([^:/]+):(.+)$/.exec(trimmed)
  const match = url ?? scp
  if (!match) return undefined
  const [, host, path] = match
  if (!path || host?.toLowerCase() !== 'github.com') return undefined
  const parts = path.replace(/\.git$/i, '').split('/').filter(Boolean)
  const owner = parts[parts.length - 2]
  const repo = parts[parts.length - 1]
  return owner && repo ? `https://github.com/${owner}/${repo}` : undefined
}

/** A project's repository: its remote's web root, led by the current one once GitHub reports a rename. */
export type RepoBase = string | readonly [current: string, remote: string]

/** Task URLs can predate a rename. Keep the remote alongside GitHub's current name. */
export function withCurrentRepoName(base: string | undefined, repo: string | undefined): RepoBase | undefined {
  if (!base || !repo) return base
  try {
    const remote = new URL(base)
    if (remote.pathname.toLowerCase() === `/${repo.toLowerCase()}`) return base
    return [`${remote.origin}/${repo}`, base]
  } catch {
    return base
  }
}

/** The address links are built on: always the remote's, whatever GitHub calls the repository now. */
export const remoteRepoBase = (base: RepoBase | undefined): string | undefined => typeof base === 'object' ? base[1] : base
