import { CircleDashed, Eye } from 'lucide-react'
import type { ComponentType, SVGProps } from 'react'

import {
  BotIcon, CircleDotIcon, CircleXIcon, GitPullRequestIcon, UserRoundIcon,
} from '@/components/design-icons'
import {
  SCREEN_PILL_CLASS, SCREEN_PILL_COUNT_CLASS, SCREEN_PILL_STRIP_CLASS, SIDEBAR_LIST_COUNT_CLASS,
  SIDEBAR_LIST_GROUP_CLASS, SIDEBAR_LIST_GROUP_LABEL_CLASS, SIDEBAR_LIST_ICON_CLASS, SIDEBAR_LIST_ROW_CLASS,
  SIDEBAR_LIST_ROW_HOVER_CLASS, SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { SECTION_PICKER_CLASS } from '@/components/section-page'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import {
  ISSUE_ROWS, PR_ROWS, UNKNOWN_COUNT_TITLE, countTitle, filterForRow, formatCount, githubFilterPath,
  type GithubListView, type GithubRowId,
} from './github-sidebar-model'
import type { useGithubFilterModel } from './use-github-filter-model'

type Model = ReturnType<typeof useGithubFilterModel>

const ICONS: Record<GithubRowId, ComponentType<SVGProps<SVGSVGElement>>> = {
  assigned: UserRoundIcon,
  'no-task': CircleDashed,
  'has-task': BotIcon,
  all: CircleDotIcon,
  review: Eye,
  mine: GitPullRequestIcon,
  failing: CircleXIcon,
  'all-prs': CircleDotIcon,
}

/** Why a row cannot be opened at all. Loading and failed SEARCHES are not reasons: the list says
 *  those itself. */
function disabledReason(id: GithubRowId, blocked: Model['blocked']): string | null {
  if (id === 'assigned') return blocked.identity ?? blocked.assigned
  if (id === 'mine') return blocked.identity
  if (id === 'no-task' || id === 'has-task') return blocked.tasks
  return null
}

/** The count beside a filter: a known count prints, zero included; an unknown one is a muted
 *  dash, never a blank that reads as zero next to a real 0. One rule for the list and the pills. */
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

/**
 * The two filter groups of the page's first column (32px rows). `activeId` lights one row
 * (`aria-current="page"`).
 */
export function GithubFilterList({ model, activeId, keep }: {
  model: Model
  activeId?: GithubRowId | null
  /** The list on screen: its rows carry its narrows (`githubListNarrows`) to the new filter. */
  keep?: { view: GithubListView; narrows: string } | undefined
}) {
  const groups = [
    { key: 'issues', label: 'Issues', rows: ISSUE_ROWS },
    { key: 'prs', label: 'Pull requests', rows: PR_ROWS },
  ] as const
  return (
    <>
      {groups.map((group) => (
        // Board: the second sidebar group adds 6px of its own to the body's 12px gap (as Settings does).
        <nav key={group.key} aria-label={group.label} data-slot="github-filter-group" data-group={group.key} className={cn(SIDEBAR_LIST_GROUP_CLASS, group.key === 'prs' && 'pt-[6px]')}>
          <h3 className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>{group.label}</h3>
          {group.rows.map(({ id, label }) => {
            const Icon = ICONS[id]
            const active = activeId === id
            const reason = disabledReason(id, model.blocked)
            const className = cn(
              // The final board sets the sidebar label at 12.5px; the shared row class still says 13.
              SIDEBAR_LIST_ROW_CLASS, 'text-[12.5px]',
              reason ? 'cursor-not-allowed opacity-60' : SIDEBAR_LIST_ROW_HOVER_CLASS,
              active && SIDEBAR_SELECTED_CLASS,
            )
            const content = (
              <>
                <Icon aria-hidden="true" className={SIDEBAR_LIST_ICON_CLASS} />
                <span className="truncate">{label}</span>
                <FilterCountText id={id} model={model} className={SIDEBAR_LIST_COUNT_CLASS} />
              </>
            )
            if (reason) {
              return (
                <div key={id} data-gh-filter={id} aria-disabled="true" title={reason} className={className}>
                  {content}
                  <span className="sr-only">{reason}</span>
                </div>
              )
            }
            const { view, filter } = filterForRow(id)
            return (
              <Link key={id} to={githubFilterPath(view, filter, undefined, '', keep?.view === view ? keep.narrows : '')} data-gh-filter={id} aria-current={active ? 'page' : undefined} className={className}>
                {content}
              </Link>
            )
          })}
        </nav>
      ))}
    </>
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
 * The filters of a narrow page for the open list (hearsay-tools/squawk#5169): the view's rows as 44px pills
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
    <nav aria-label={view === 'issues' ? 'Issue filters' : 'Pull request filters'} data-slot="gh-filter-pills" className={cn(SECTION_PICKER_CLASS, SCREEN_PILL_STRIP_CLASS)}>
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
