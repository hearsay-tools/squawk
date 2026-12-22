import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote each open GitHub project was matched by, as `git` resolved it. Each request makes a
 * client from the remote that `getRepoInfo` keeps while the config files are unchanged, so a changed
 * `origin` replaces the entry. Every cache key and every `gh` command of a project therefore see the
 * same remote.
 */
const remotes = new Map<string, ForgeRemote>();

export function setProjectRemote(repoRoot: string, remote: ForgeRemote | null): void {
  if (remote) remotes.set(repoRoot, remote);
  else remotes.delete(repoRoot);
}

export function projectRemote(repoRoot: string): ForgeRemote | null {
  return remotes.get(repoRoot) ?? null;
}
