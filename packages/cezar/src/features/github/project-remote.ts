import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote each open GitHub project was matched by, as `git` resolved it with every config file and
 * `insteadOf` rule, and the remote that `.git/config` itself held then. A changed `.git/config` ends
 * the match, so a client that is already open follows `git remote set-url` at once. Every cache key
 * and every `gh` command of a project read the remote here, so they see the same one.
 */
const remotes = new Map<string, { resolved: ForgeRemote; configured: string }>();

const nameOf = (remote: ForgeRemote | null): string => remote ? `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() : '';

export function setProjectRemote(repoRoot: string, resolved: ForgeRemote | null, configured: ForgeRemote | null = null): void {
  if (resolved) remotes.set(repoRoot, { resolved, configured: nameOf(configured) });
  else remotes.delete(repoRoot);
}

/** The remote `git` resolved, while `.git/config` still holds the `configured` remote of that time. */
export function projectRemote(repoRoot: string, configured: ForgeRemote | null): ForgeRemote | null {
  const match = remotes.get(repoRoot);
  return match?.configured === nameOf(configured) ? match.resolved : null;
}
