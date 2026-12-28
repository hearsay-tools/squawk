import {
  GITHUB_SEARCH_MAX,
  type GithubData,
  type GithubItem,
  type GithubSearchData,
} from '@open-mercato/cezar-api-client/contract/github'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { GITHUB_PAGE_SIZE, githubSideExhausted } from '@/api/github-pages'
import { isFinishedOrArchived, isOwnedWorker } from '@/lib/task-groups'
import { taskReferences } from '@/lib/tasks-table'

/**
 * The GitHub view's own sidebar list (#622): which filters exist, what URL each one is, and how
 * its count is derived. Pure and React-free on purpose — the desktop sidebar, the mobile filter
 * screen and the main list all read the SAME rules from here, so a row's count and the list it
 * opens can never disagree about what "Has a task" or "Review requested" means.
 *
 * Nothing here invents data. A count is `null` (unknown) when its source has not answered, and a
 * lower bound (`atLeast`) when its source is incomplete: a list preset while its side still has
 * pages to load (hearsay-tools/cezarion#1183), and a qualifier search at the server's
 * `GITHUB_SEARCH_MAX` hits. The two tab totals are the server's exact open counts.
 */

export type GithubListView = 'issues' | 'prs'

export const ISSUE_FILTERS = ['assigned', 'no-task', 'has-task', 'all'] as const
export const PR_FILTERS = ['review', 'mine', 'failing', 'all'] as const
export type IssueFilter = (typeof ISSUE_FILTERS)[number]
export type PrFilter = (typeof PR_FILTERS)[number]
export type GithubFilter = IssueFilter | PrFilter

/** The row ids (`data-gh-filter`): `all` is the Issues row, `all-prs` its pull-request twin. */
export type GithubRowId = 'assigned' | 'no-task' | 'has-task' | 'all' | 'review' | 'mine' | 'failing' | 'all-prs'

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

/** `null` = no `filter` param at all; an unknown or foreign-view value falls back to `all`. */
export function parseGithubFilter(view: GithubListView, raw: string | null): GithubFilter | null {
  if (raw === null) return null
  const allowed: readonly string[] = view === 'issues' ? ISSUE_FILTERS : PR_FILTERS
  return allowed.includes(raw) ? (raw as GithubFilter) : 'all'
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

/** The list (or, with `number`, detail) path. A filter is always written explicitly so a bare
 *  `/github` keeps its own meaning (the remembered tab on desktop).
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

export const ISSUE_ROWS: readonly { id: GithubRowId; label: string }[] = [
  { id: 'assigned', label: 'Assigned to me' },
  { id: 'no-task', label: 'No task yet' },
  { id: 'has-task', label: 'Has a task' },
  { id: 'all', label: 'All open' },
]
/** The board draws three pull-request filters; "All open" is kept on purpose (owner's call,
 *  2026-10-01) as the PR twin of the Issues row, so every open PR is also a sidebar row. */
export const PR_ROWS: readonly { id: GithubRowId; label: string }[] = [
  { id: 'review', label: 'Review requested' },
  { id: 'mine', label: 'Mine' },
  { id: 'failing', label: 'Checks failing' },
  { id: 'all-prs', label: 'All open' },
]

/** The filter's name as the main header's title says it ("Issues · No task yet"). */
export const ACTIVE_FILTER_LABEL: Record<GithubFilter, string> = Object.fromEntries(
  [...ISSUE_ROWS, ...PR_ROWS].map((row) => [row.id, row.label]),
) as Record<GithubFilter, string>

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

/** `https://host/owner/name/issues/N` → `owner/name` (lower-cased), or null when unparseable. */
function repoOfUrl(url: string): string | null {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean)
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}`.toLowerCase() : null
  } catch {
    return null
  }
}

/**
 * Numbers of this repo's issues that a live task references: non-archived runs of THIS project,
 * read through `taskReferences` (the same rule the chips use), Issue references only.
 *
 * A reference with a URL must name this repository; without a known repo such a reference cannot
 * be verified and is skipped. A bare number is the project's own (`taskReferences` tags it with
 * the project, and is called without a `repoBase` so nothing is synthesized). Transcript
 * candidates are never read — the set is exactly what the task records say, so it can undercount
 * (a task that never named its issue) but never claims a foreign issue.
 */
export function issueNumbersWithTask(
  runs: readonly RunSummary[],
  repo: string | undefined,
  projectId: string | undefined,
): Set<number> {
  return new Set(runs.filter((run) => !run.archived)
    .flatMap((run) => ownIssueNumbers(run, repo, projectId)))
}

function ownIssueNumbers(run: RunSummary, repo: string | undefined, projectId: string | undefined): number[] {
  return ownReferences(run, repo, projectId).filter(ref => ref.kind === 'Issue').map(ref => ref.number)
}

function ownReferences(run: RunSummary, repo: string | undefined, projectId: string | undefined) {
  const own = repo?.toLowerCase()
  return taskReferences(run, undefined, projectId).filter(ref => !ref.url || (own !== undefined && repoOfUrl(ref.url) === own))
}

/** Parent and ordinary task history for an issue, including archived runs. Input is the project's runs
 * query, never the workspace index. The sidebar keeps its non-archived membership rule. */
export function linkedIssueTasks(
  runs: readonly RunSummary[],
  number: number,
  repo: string | undefined,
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
export function newestItemTasks(runs: readonly RunSummary[], repo: string | undefined, projectId: string | undefined) {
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
    all: listed(gh.issuesTotal ?? gh.issues.length, false),
    'all-prs': listed(gh.prsTotal ?? gh.prs.length, false),
    assigned: gh.viewerLogin
      ? listed(gh.issues.filter((issue) => issue.assignees?.some((login) => sameLogin(login, gh.viewerLogin))).length, issuesCapped)
      : null,
    mine: gh.viewerLogin ? listed(gh.prs.filter((item) => sameLogin(item.author, gh.viewerLogin)).length, prsCapped) : null,
    'has-task': withTask === null ? null : listed(withTask, issuesCapped),
    'no-task': withTask === null ? null : listed(gh.issues.length - withTask, issuesCapped),
  }
}
