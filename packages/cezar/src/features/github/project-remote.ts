import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote each open GitHub project was matched by. `githubContext` reads `origin` from
 * `.git/config` and takes this one when that file has no `origin`, or when it includes other files. Every cache key and every `gh` command of a project therefore see the same remote.
 */
const remotes = new Map<string, ForgeRemote>();

export function setProjectRemote(repoRoot: string, remote: ForgeRemote | null): void {
  if (remote) remotes.set(repoRoot, remote);
  else remotes.delete(repoRoot);
}

export function projectRemote(repoRoot: string): ForgeRemote | null {
  return remotes.get(repoRoot) ?? null;
}
