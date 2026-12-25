import type { ForgeRemote } from '@hearsay-tools/squawk/plugin';

/**
 * The remote of each open GitHub project as `git` resolves it, with every config file and `insteadOf`
 * rule, and the text of the project's own config files then. Git answers again when that text changes,
 * so a client that is already open follows `git remote set-url` at once. A change outside those files
 * counts from the next client. Every cache key, every `gh` command and every GitHub App token of a
 * project read the remote here, so they see the same one.
 */
interface ProjectRemote {
  resolved: ForgeRemote | null;
  /** The remote that the config files name without `git`. */
  configured: ForgeRemote | null;
  config: string;
}
/** What `git` answers now: the remote, and whether it is `origin` or only the first one. */
export interface GitRemoteAnswer { resolved: ForgeRemote | null; isOrigin: boolean }
/** Undefined when `git` fails. */
type AskGit = () => GitRemoteAnswer | undefined;

/** `isOrigin` is undefined when a client opened with a remote that has no name. */
const remotes = new Map<string, ProjectRemote & { askGit: AskGit; isOrigin?: boolean | undefined }>();

const nameOf = (remote: ForgeRemote | null): string => remote ? `${remote.host}/${remote.owner}/${remote.repo}`.toLowerCase() : '';
const sameRemote = (a: ForgeRemote | null, b: ForgeRemote | null): boolean => nameOf(a) === nameOf(b);

export function setProjectRemote(repoRoot: string, match: ProjectRemote, askGit: AskGit): void {
  if (!match.resolved) { remotes.delete(repoRoot); return; }
  const last = remotes.get(repoRoot);
  const isOrigin = last?.config === match.config && sameRemote(last.resolved, match.resolved) ? last.isOrigin : undefined;
  remotes.set(repoRoot, { ...match, askGit, isOrigin });
}

/**
 * The remote of an open project; `configured` without a client. A failed `git` is not kept, so the next
 * read asks again. Until then the last answer counts, if the config files still name the same remote.
 */
export function projectRemote(repoRoot: string, config: string, configured: ForgeRemote | null): ForgeRemote | null {
  const match = remotes.get(repoRoot);
  if (!match) return configured;
  if (match.config !== config) {
    const answer = match.askGit();
    if (answer === undefined) return sameRemote(match.configured, configured) ? match.resolved : configured;
    Object.assign(match, { ...answer, configured, config });
  }
  return match.resolved;
}

/**
 * The remote of `projectRemote` for a GitHub App token; null when it is not `origin`. Without a client it
 * asks `git` and keeps the answer, so `gh` reads the same one. `refresh` asks `git` now. Throws when `git`
 * fails and no last answer counts: the text of the config files is not what `git` uses.
 */
export function projectOrigin(repoRoot: string, config: string, configured: ForgeRemote | null, askGit: AskGit, refresh = false): ForgeRemote | null {
  const match = remotes.get(repoRoot);
  if (!refresh && match?.config === config && match.isOrigin !== undefined) return match.isOrigin ? match.resolved : null;
  const answer = askGit();
  if (answer) {
    if (match) Object.assign(match, { ...answer, configured, config });
    else if (answer.resolved) remotes.set(repoRoot, { ...answer, configured, config, askGit });
    return answer.isOrigin ? answer.resolved : null;
  }
  if (refresh || !match || !sameRemote(match.configured, configured)) throw new Error('git failed to read the remote origin of this project. Try again');
  return match.isOrigin === false ? null : match.resolved;
}
