export type GithubListView = 'issues' | 'prs'

export const ISSUE_FILTERS = ['assigned', 'no-task', 'has-task', 'all'] as const
export const PR_FILTERS = ['review', 'mine', 'failing', 'all'] as const
export type IssueFilter = (typeof ISSUE_FILTERS)[number]
export type PrFilter = (typeof PR_FILTERS)[number]
export type GithubFilter = IssueFilter | PrFilter

/** The row ids (`data-gh-filter`): `all` is the Issues row, `all-prs` its pull-request twin. */
export type GithubRowId = 'assigned' | 'no-task' | 'has-task' | 'all' | 'review' | 'mine' | 'failing' | 'all-prs'

/** `null` = no `filter` param at all; an unknown or foreign-view value falls back to `all`. */
export function parseGithubFilter(view: GithubListView, raw: string | null): GithubFilter | null {
  if (raw === null) return null
  const allowed: readonly string[] = view === 'issues' ? ISSUE_FILTERS : PR_FILTERS
  return allowed.includes(raw) ? (raw as GithubFilter) : 'all'
}

export const ISSUE_ROWS: readonly { id: GithubRowId; label: string }[] = [
  { id: 'assigned', label: 'Assigned to me' },
  { id: 'no-task', label: 'No task yet' },
  { id: 'has-task', label: 'Has a task' },
  { id: 'all', label: 'All open' },
]
/** The board draws three pull-request filters; "All open" is kept on purpose (owner's call,
 *  2026-10-01) as the PR twin of the Issues row, so every open PR is also a filter option. */
export const PR_ROWS: readonly { id: GithubRowId; label: string }[] = [
  { id: 'review', label: 'Review requested' },
  { id: 'mine', label: 'Mine' },
  { id: 'failing', label: 'Checks failing' },
  { id: 'all-prs', label: 'All open' },
]

/** The browser title uses the same labels as the chips. */
export const ACTIVE_FILTER_LABEL: Record<GithubFilter, string> = Object.fromEntries(
  [...ISSUE_ROWS, ...PR_ROWS].map((row) => [row.id, row.label]),
) as Record<GithubFilter, string>
