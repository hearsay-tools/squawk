import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote of each open GitHub project as `git` resolves it, with every config file and `insteadOf`
 * rule, and the text of the project's own config files then. Git answers again when that text changes,
 * so a client that is already open follows `git remote set-url` at once. A change outside those files
 * counts from the next client. Every cache key and every `gh` command of a project read the remote
 * here, so they see the same one.
 */
interface ProjectRemote {
  resolved: ForgeRemote | null;
  /** The remote that the config files name without `git`. */
  configured: ForgeRemote | null;
  config: string;
}
/** What `git` answers now; undefined when it fails. */
type AskGit = () => ForgeRemote | null | undefined;

const remotes = new Map<string, ProjectRemote & { askGit: AskGit }>();

const nameOf = (remote: ForgeRemote | null): string => remote ? `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() : '';

export function setProjectRemote(repoRoot: string, match: ProjectRemote, askGit: AskGit): void {
  if (match.resolved) remotes.set(repoRoot, { ...match, askGit });
  else remotes.delete(repoRoot);
}

/**
 * The remote of an open project; `configured` without a client. A failed `git` is not kept, so the next
 * read asks again. Until then the last answer counts, if the config files still name the same remote.
 */
export function projectRemote(repoRoot: string, config: string, configured: ForgeRemote | null): ForgeRemote | null {
  const match = remotes.get(repoRoot);
  if (!match) return configured;
  if (match.config !== config) {
    const resolved = match.askGit();
    if (resolved === undefined) return nameOf(match.configured) === nameOf(configured) ? match.resolved : configured;
    Object.assign(match, { resolved, configured, config });
  }
  return match.resolved;
}
