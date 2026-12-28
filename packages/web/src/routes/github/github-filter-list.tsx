import { SCREEN_PILL_CLASS, SCREEN_PILL_COUNT_CLASS, SCREEN_PILL_STRIP_CLASS } from '@/components/nav-row-styles'
import { ISSUE_ROWS, PR_ROWS, type GithubListView, type GithubRowId } from './github-filter-names'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import {
  UNKNOWN_COUNT_TITLE, countTitle, filterForRow, formatCount, githubFilterPath,
} from './github-sidebar-model'
import type { useGithubFilterModel } from './use-github-filter-model'

type Model = ReturnType<typeof useGithubFilterModel>

/** Why a row cannot be opened at all. Loading and failed SEARCHES are not reasons: the list says
 *  those itself. */
function disabledReason(id: GithubRowId, blocked: Model['blocked']): string | null {
  if (id === 'assigned') return blocked.identity ?? blocked.assigned
  if (id === 'mine') return blocked.identity
  if (id === 'no-task' || id === 'has-task') return blocked.tasks
  return null
}

/** The count beside a filter: a known count prints, zero included; an unknown one is a muted
 *  dash, never a blank that reads as zero next to a real 0. */
function FilterCountText({ id, model, className }: { id: GithubRowId; model: Model; className: string }) {
  const count = model.counts[id]
  const text = formatCount(count)
  return text ? (
    <span data-slot="gh-filter-count" title={countTitle(id, count)} className={className}>{text}</span>
  ) : (
    <span data-slot="gh-filter-count-unknown" title={UNKNOWN_COUNT_TITLE} className={cn(className, 'opacity-60')}>
      <span aria-hidden="true">–</span>
      <span className="sr-only">count not known</span>
    </span>
  )
}

/** The pill strip's order: All open first, since it is the list `/github` opens on. */
function allFirst(rows: readonly { id: GithubRowId; label: string }[], all: GithubRowId) {
  return [...rows.filter((row) => row.id === all), ...rows.filter((row) => row.id !== all)]
}
const PILL_ROWS: Record<GithubListView, readonly { id: GithubRowId; label: string }[]> = {
  issues: allFirst(ISSUE_ROWS, 'all'),
  prs: allFirst(PR_ROWS, 'all-prs'),
}

/**
 * The filters at every width for the open list (hearsay-tools/squawk#5169): the view’s chips
 * in one row that scrolls sideways, the open one lit. The list follows on the same screen, so
 * `/github` opens on its issues rather than on a menu. A pill keeps the list's narrows.
 */
export function GithubFilterPills({ model, view, activeId, narrows }: {
  model: Model
  view: GithubListView
  activeId: GithubRowId
  narrows: string
}) {
  return (
    <nav aria-label={view === 'issues' ? 'Issue filters' : 'Pull request filters'} data-slot="gh-filter-pills" className={SCREEN_PILL_STRIP_CLASS}>
      {PILL_ROWS[view].map(({ id, label }) => {
        const reason = disabledReason(id, model.blocked)
        const content = (
          <>
            {label}
            <FilterCountText id={id} model={model} className={SCREEN_PILL_COUNT_CLASS} />
          </>
        )
        if (reason) {
          return (
            <span key={id} data-gh-filter={id} aria-disabled="true" title={reason} className={cn(SCREEN_PILL_CLASS, 'cursor-not-allowed opacity-60')}>
              {content}
              <span className="sr-only">{reason}</span>
            </span>
          )
        }
        const { filter } = filterForRow(id)
        return (
          <Link key={id} to={githubFilterPath(view, filter, undefined, '', narrows)} data-gh-filter={id} aria-current={activeId === id ? 'page' : undefined} className={SCREEN_PILL_CLASS}>
            {content}
          </Link>
        )
      })}
    </nav>
  )
}
