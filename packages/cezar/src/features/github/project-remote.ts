import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote of each open GitHub project as `git` resolves it, with every config file and `insteadOf`
 * rule, and the text of the project's own config files then. Git answers again when that text changes,
 * so a client that is already open follows `git remote set-url` at once. A change outside those files
 * counts from the next client. Every cache key and every `gh` command of a project read the remote
 * here, so they see the same one.
 */
const remotes = new Map<string, { resolved: ForgeRemote | null; config: string; askGit: () => ForgeRemote | null }>();

export function setProjectRemote(repoRoot: string, resolved: ForgeRemote | null, config: string, askGit: () => ForgeRemote | null): void {
  if (resolved) remotes.set(repoRoot, { resolved, config, askGit });
  else remotes.delete(repoRoot);
}

/** The remote `git` resolves while the project's config files hold `config`; null when git names none. */
export function projectRemote(repoRoot: string, config: string): ForgeRemote | null {
  const match = remotes.get(repoRoot);
  if (match && match.config !== config) Object.assign(match, { resolved: match.askGit(), config });
  return match?.resolved ?? null;
}
