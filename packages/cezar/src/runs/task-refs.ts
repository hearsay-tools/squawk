import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-contract/pull-request-urls';

/**
 * PR/issue-number extraction from a task prompt (spec 2026-07-17-task-auto-naming,
 * step 0): the always-available programmatic layer under the LLM namer. Pure and
 * synchronous — it runs inline at `startRun` and its result both prefixes the
 * heuristic title and cross-checks the namer's structured output (the regex wins
 * every disagreement).
 */

export interface TaskRefs {
  prNumber?: number | undefined;
  issueNumber?: number | undefined;
  /** A number present in the task whose kind (PR vs issue) is not determinable —
   *  a bare `469` argument or a plain `#469`. Still usable as a title prefix. */
  ambiguousNumber?: number | undefined;
}

export const MAX_REF = 10_000_000; // sanity bound — GitHub numbers are far below this

function num(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < MAX_REF ? n : undefined;
}

/** First match wins per kind, scanning the whole prompt. */
export function extractTaskRefs(task: string): TaskRefs {
  const refs: TaskRefs = {};
  const text = task ?? '';

  // 1. Explicit URLs — the strongest signal. A PR URL may name any forge host and `/pulls/N`.
  const prUrl = /(?:github\.com|https:\/\/[\w.-]+(?::\d+)?)\/[\w.-]+\/[\w.-]+\/pulls?\/(\d+)/i.exec(text);
  if (prUrl) refs.prNumber = num(prUrl[1]);
  const issueUrl = /github\.com\/[\w.-]+\/[\w.-]+\/issues\/(\d+)/i.exec(text);
  if (issueUrl) refs.issueNumber = num(issueUrl[1]);

  // 2. Worded references — covers the GitHub-tab templates verbatim
  //    ("Address GitHub pull request #N", "Fix GitHub issue #N") and free text
  //    ("pr 437", "PR#437", "review pull request 437", "issue #12").
  if (refs.prNumber === undefined) {
    const pr = /\b(?:pull\s+request|pr)\s*#?\s*(\d+)/i.exec(text);
    if (pr) refs.prNumber = num(pr[1]);
  }
  if (refs.issueNumber === undefined) {
    const issue = /\bissue\s*#?\s*(\d+)/i.exec(text);
    if (issue) refs.issueNumber = num(issue[1]);
  }

  // 3. A task that IS a number — the argument-only skill invocation (`469`).
  if (refs.prNumber === undefined && refs.issueNumber === undefined) {
    const bare = /^\s*#?(\d+)\s*$/.exec(text);
    if (bare) refs.ambiguousNumber = num(bare[1]);
    else {
      // 4. Last resort: the first `#N` anywhere.
      const hash = /#(\d+)\b/.exec(text);
      if (hash) refs.ambiguousNumber = num(hash[1]);
    }
  }
  return refs;
}

/** The single number worth prefixing a title with, strongest kind first. */
export function titleRefNumber(refs: TaskRefs): number | undefined {
  return refs.prNumber ?? refs.issueNumber ?? refs.ambiguousNumber;
}

/**
 * Skill-aware disambiguation for a bare number: `469` handed to a *-review-pr
 * skill is a PR; handed to a *-fix-issue skill it is an issue. Only upgrades
 * `ambiguousNumber` — explicit URL/worded matches are never overridden.
 */
export function refineTaskRefs(refs: TaskRefs, skillName?: string): TaskRefs {
  if (refs.ambiguousNumber === undefined || !skillName) return refs;
  const name = skillName.toLowerCase();
  if (/(^|\W)pr(\W|$)|pull-?request/.test(name)) {
    return { ...refs, prNumber: refs.prNumber ?? refs.ambiguousNumber, ambiguousNumber: undefined };
  }
  if (name.includes('issue')) {
    return { ...refs, issueNumber: refs.issueNumber ?? refs.ambiguousNumber, ambiguousNumber: undefined };
  }
  return refs;
}

/** `https://github.com/open-mercato/cezar/pull/402` → `open-mercato/cezar`, lowercased.
 *  Undefined for anything that is not a `<host>/<owner>/<repo>/<kind>/<n>` forge URL. */
export function refUrlRepo(url: string): string | undefined {
  const parts = url.split('/');
  const owner = parts[parts.length - 4];
  const name = parts[parts.length - 3];
  return owner && name ? `${owner}/${name}`.toLowerCase() : undefined;
}

/**
 * A project repository; a handle without `host` names `github.com`. `remote` is the name the
 * project's configured remote gives it, on the same host, when the forge confirmed another one: a
 * renamed repository has both. `unconfirmed` marks a handle that holds only the remote's name.
 */
export interface RepoScope { owner: string; name: string; host?: string; remote?: { owner: string; name: string }; unconfirmed?: true }

/**
 * A foreign referenced URL needs task-prompt corroboration of its repository. Unknown project
 * handles preserve the degraded rule. This check vets the resolved winner, not the candidate list.
 */
export function isRepoScopedRef(url: string, task: string, handle?: RepoScope | null): boolean {
  if (!handle) return true;
  if (!refUrlRepo(url) || isOwnRepoUrl(url, handle)) return true;
  return promptNamesRepo(url, task);
}

/** Whether a forge URL names `handle`'s repository, by either of its names: the same host, owner and name. */
export function isOwnRepoUrl(url: string, handle: RepoScope): boolean {
  const repo = refUrlRepo(url);
  return repo !== undefined && isOnRepoHost(url, handle) &&
    [handle, handle.remote].some((name) => name && repo === `${name.owner}/${name.name}`.toLowerCase());
}

/** Whether a forge URL is on `handle`'s host, port included. */
export function isOnRepoHost(url: string, handle: RepoScope): boolean {
  return refUrlHost(url) === (handle.host ?? DEFAULT_PULL_REQUEST_HOST).toLowerCase();
}

/** One key per set of names, for a cache or a stamp. Without a rename it is `host/owner/name`. */
export function repoScopeKey(handle: RepoScope): string {
  const own = `${handle.host ?? DEFAULT_PULL_REQUEST_HOST}/${handle.owner}/${handle.name}`;
  return `${own}${handle.remote ? ` ${handle.remote.owner}/${handle.remote.name}` : ''}${handle.unconfirmed ? ' unconfirmed' : ''}`.toLowerCase();
}

/** A forge URL's host with its port, lowercase. */
function refUrlHost(url: string): string | undefined {
  try { return new URL(url).host.toLowerCase(); } catch { return undefined; }
}

/**
 * Positive scope evidence for permanent declarations; legacy discovery still fails open. The
 * prompt names the URL's repository on the URL's host: after `<host>/`, or bare for `github.com`.
 */
export function promptNamesRepo(url: string, task: string): boolean {
  const repo = refUrlRepo(url);
  const host = refUrlHost(url);
  if (!repo || !host) return false;
  // Match whole owner/repository segments: naming acme/service2 must not corroborate
  // acme/service. Slashes remain valid boundaries for full URLs and their /pull or /issues path.
  const escapedRepo = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const match of task.matchAll(new RegExp(`(?<![a-z0-9_.-])${escapedRepo}(?![a-z0-9_.-])`, 'gi'))) {
    const named = /(?:^|[^a-z0-9.:-])([a-z0-9.-]+(?::\d+)?)\/$/i.exec(task.slice(0, match.index))?.[1]?.toLowerCase();
    if (named === host || (named === undefined && host === DEFAULT_PULL_REQUEST_HOST)) return true;
  }
  return false;
}
