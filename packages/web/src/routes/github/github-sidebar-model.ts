import {
  GITHUB_SEARCH_MAX,
  type GithubData,
  type GithubItem,
  type GithubSearchData,
} from '@open-mercato/cezar-api-client/contract/github'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { GITHUB_PAGE_SIZE, githubSideExhausted } from '@/api/github-pages'
import { isFinishedOrArchived, isOwnedWorker } from '@/lib/task-groups'
import { isOwnRepoReference, taskReferences } from '@/lib/tasks-table'

import type { GithubFilter, GithubListView, GithubRowId } from './github-filter-names'
export type { GithubFilter } from './github-filter-names'

/**
 * A chip and its list share the rules for the URL, the task join and the counts.
 * Nothing here invents data. A count is `null` (unknown) when its source has not answered, and a
 * lower bound (`atLeast`) when its source is incomplete: a list preset while its side still has
 * pages to load (hearsay-tools/cezarion#1183), and a qualifier search at the server's
 * `GITHUB_SEARCH_MAX` hits. The two tab totals are the server's exact open counts.
 */

/** Rows per side per list page (hearsay-tools/cezarion#1183). */
export { GITHUB_PAGE_SIZE }
export const GITHUB_FILTER_SEARCH_CAP = GITHUB_SEARCH_MAX

/** `gh search prs` qualifiers, passed through the existing `/github/search` route verbatim. */
export const REVIEW_QUERY = 'is:open review-requested:@me'
export const FAILING_QUERY = 'is:open status:failure'

export function isSearchBackedFilter(view: GithubListView, filter: GithubFilter | null): boolean {
  return view === 'prs' && (filter === 'review' || filter === 'failing')
}

export function searchQueryFor(filter: GithubFilter | null): string | null {
  return filter === 'review' ? REVIEW_QUERY : filter === 'failing' ? FAILING_QUERY : null
}

/** The list narrows the URL carries beside `?filter=` (hearsay-tools/squawk#4390): the search
 *  text and each label. A reload or a copied link keeps them. */
export const GITHUB_NARROW_KEYS = ['q', 'label'] as const

/** The URL's narrows as a query string, for links that stay on the same list. Empty values drop. */
export function githubListNarrows(params: URLSearchParams): string {
  const narrows = new URLSearchParams()
  for (const key of GITHUB_NARROW_KEYS) {
    for (const value of params.getAll(key)) if (value !== '') narrows.append(key, value)
  }
  return narrows.toString()
}

/** The list (or, with `number`, detail) path. A selected filter is written explicitly.
 *  `narrows` (from `githubListNarrows`) follows it, so the link opens the same narrowed list. */
export function githubFilterPath(view: GithubListView, filter: GithubFilter | null, number?: number, tail = '', narrows = ''): string {
  const base = view === 'issues' ? '/github' : '/github/prs'
  const path = `${number === undefined ? base : `${view === 'issues' ? '/github/issues' : '/github/prs'}/${number}`}${tail}`
  const search = [filter === null ? '' : `filter=${encodeURIComponent(filter)}`, narrows].filter(Boolean).join('&')
  return search === '' ? path : `${path}?${search}`
}

export function rowIdOf(view: GithubListView, filter: GithubFilter | null): GithubRowId {
  const effective = filter ?? 'all'
  return effective === 'all' ? (view === 'issues' ? 'all' : 'all-prs') : effective
}

export function filterForRow(id: GithubRowId): { view: GithubListView; filter: GithubFilter } {
  if (id === 'all') return { view: 'issues', filter: 'all' }
  if (id === 'all-prs') return { view: 'prs', filter: 'all' }
  return { view: id === 'review' || id === 'mine' || id === 'failing' ? 'prs' : 'issues', filter: id }
}

export interface FilterCount {
  value: number
  /** `atLeast` when the source was capped, so the real number may be higher. */
  bound: 'exact' | 'atLeast'
}

export function formatCount(count: FilterCount | null): string {
  return count === null ? '' : `${count.value}${count.bound === 'atLeast' ? '+' : ''}`
}

/** What an unknown count says on hover: a search, the viewer or the task list did not answer. */
export const UNKNOWN_COUNT_TITLE = 'Count not known: GitHub or the task list has not answered.'

/** Tooltip that says why a count is a lower bound, or why it is missing. */
export function countTitle(id: GithubRowId, count: FilterCount | null): string | undefined {
  if (count?.bound !== 'atLeast') return undefined
  return id === 'review' || id === 'failing'
    ? `At least ${count.value}: GitHub search returns at most ${GITHUB_FILTER_SEARCH_CAP} results.`
    : `At least ${count.value}: only the loaded pages are counted. Scroll to load more.`
}

/** Why "Assigned to me" cannot be applied to this login, or null. */
export const appLoginReason = (viewerLogin: string | undefined): string | null =>
  viewerLogin?.endsWith('[bot]') ? 'This project uses a GitHub App login. GitHub cannot assign issues to it.' : null

const sameLogin = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase()

/** Task URLs can predate a rename. Keep the remote alongside GitHub's current name. */
export type GithubTaskRepo = string | readonly [current: string, remote: string] | { nameOnly: string } | undefined

export function githubTaskRepo(base: string | undefined, repo: string | undefined): GithubTaskRepo {
  if (!base || !repo) return base
  try {
    const remote = new URL(base)
    if (remote.pathname.toLowerCase() === `/${repo.toLowerCase()}`) return base
    return [`${remote.origin}/${repo}`, base]
  } catch {
    return base
  }
}

/**
 * Numbers of this repo's issues that a live task references: non-archived runs of THIS project,
 * read through `taskReferences` (the same rule the chips use), Issue references only.
 *
 * Match the host and repository when known. Only a confirmed absence of a project address
 * allows matching by owner/name alone. A bare number is the project's own (`taskReferences` tags it with
 * the project, and is called without a `repoBase` so nothing is synthesized). Transcript
 * candidates are never read — the set is exactly what the task records say, so it can undercount
 * (a task that never named its issue). Without a host, identical repository names cannot be distinguished.
 */
export function issueNumbersWithTask(
  runs: readonly RunSummary[],
  repo: GithubTaskRepo,
  projectId: string | undefined,
): Set<number> {
  return new Set(runs.filter((run) => !run.archived)
    .flatMap((run) => ownIssueNumbers(run, repo, projectId)))
}

function ownIssueNumbers(run: RunSummary, repo: GithubTaskRepo, projectId: string | undefined): number[] {
  return ownReferences(run, repo, projectId).filter(ref => ref.kind === 'Issue').map(ref => ref.number)
}

function ownReferences(run: RunSummary, repo: GithubTaskRepo, projectId: string | undefined) {
  return taskReferences(run, undefined, projectId).filter(ref => {
    if (typeof repo !== 'object') return isOwnRepoReference(ref, repo)
    if ('nameOnly' in repo) return !ref.url || repoOfUrl(ref.url) === repo.nameOnly
    return repo.some(base => isOwnRepoReference(ref, base))
  })
}

function repoOfUrl(url: string): string | undefined {
  try {
    const [owner, name] = new URL(url).pathname.split('/').filter(Boolean)
    return owner && name ? `${owner}/${name}`.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

/** Parent and ordinary task history for an issue, including archived runs. Input is the project's runs
 * query, never the workspace index. The sidebar keeps its non-archived membership rule. */
export function linkedIssueTasks(
  runs: readonly RunSummary[],
  number: number,
  repo: GithubTaskRepo,
  projectId: string | undefined,
): RunSummary[] {
  const tasks = new Map<string, RunSummary>()
  for (const run of runs) {
    if (!isOwnedWorker(run) && ownIssueNumbers(run, repo, projectId).includes(number)) tasks.set(run.id, run)
  }
  return [...tasks.values()].sort((a, b) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id))
}

/** A newer result must never hide work still in progress on the same item. */
export function preferredTask(current: RunSummary | undefined, other: RunSummary): RunSummary {
  if (!current) return other
  const finished = isFinishedOrArchived(current)
  if (finished !== isFinishedOrArchived(other)) return finished ? other : current
  return Date.parse(other.createdAt) > Date.parse(current.createdAt) ? other : current
}

/** Join the project's tasks once, not once per row. A task may name several items. */
export function newestItemTasks(runs: readonly RunSummary[], repo: GithubTaskRepo, projectId: string | undefined) {
  const newest = { issue: new Map<number, RunSummary>(), pr: new Map<number, RunSummary>() }
  for (const run of runs) {
    if (run.archived || isOwnedWorker(run)) continue
    for (const { kind, number } of ownReferences(run, repo, projectId)) {
      const tasks = kind === 'PR' ? newest.pr : newest.issue
      tasks.set(number, preferredTask(tasks.get(number), run))
    }
  }
  return newest
}

/** Main-list rows for a search-backed filter: the HITS, in GitHub's order — never an intersection
 *  with the open list, which would drop hits past its cap. A listed row wins over the bare hit
 *  because it carries the diff stat the search does not. */
export function rowsFromSearch(hits: readonly GithubItem[], open: readonly GithubItem[]): GithubItem[] {
  const listed = new Map(open.map((item) => [item.number, item]))
  return hits.map((hit) => listed.get(hit.number) ?? hit)
}

export interface CountInputs {
  gh: GithubData | undefined
  /** `null` while the runs have not answered, so task counts stay unknown rather than zero. */
  tasks: ReadonlySet<number> | null
  review: GithubSearchData | undefined
  failing: GithubSearchData | undefined
}

function fromSearch(data: GithubSearchData | undefined): FilterCount | null {
  if (!data?.available) return null
  return { value: data.items.length, bound: data.truncated ? 'atLeast' : 'exact' }
}

/** Unlike a preset, All open can use the server total even before the last page. */
export function openCount(gh: GithubData, view: GithubListView): FilterCount {
  const total = view === 'prs' ? gh.prsTotal : gh.issuesTotal
  return {
    value: total ?? gh[view].length,
    bound: total === undefined && !githubSideExhausted(gh, view) ? 'atLeast' : 'exact',
  }
}

export function filterCounts({ gh, tasks, review, failing }: CountInputs): Record<GithubRowId, FilterCount | null> {
  const none: Record<GithubRowId, FilterCount | null> = {
    assigned: null, 'no-task': null, 'has-task': null, all: null, review: fromSearch(review),
    mine: null, failing: fromSearch(failing), 'all-prs': null,
  }
  if (!gh?.available) return none
  // A preset counts loaded rows only, so it is a lower bound until its side has no next page.
  const issuesCapped = !githubSideExhausted(gh, 'issues')
  const prsCapped = !githubSideExhausted(gh, 'prs')
  const listed = (value: number, capped: boolean): FilterCount => ({ value, bound: capped ? 'atLeast' : 'exact' })
  const withTask = tasks ? gh.issues.filter((issue) => tasks.has(issue.number)).length : null
  return {
    ...none,
    all: openCount(gh, 'issues'),
    'all-prs': openCount(gh, 'prs'),
    assigned: gh.viewerLogin
      ? listed(gh.issues.filter((issue) => issue.assignees?.some((login) => sameLogin(login, gh.viewerLogin))).length, issuesCapped)
      : null,
    mine: gh.viewerLogin ? listed(gh.prs.filter((item) => sameLogin(item.author, gh.viewerLogin)).length, prsCapped) : null,
    'has-task': withTask === null ? null : listed(withTask, issuesCapped),
    'no-task': withTask === null ? null : listed(gh.issues.length - withTask, issuesCapped),
  }
}
