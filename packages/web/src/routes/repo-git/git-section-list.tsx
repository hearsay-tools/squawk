import { BrushIcon, GitPullRequestArrowIcon } from 'lucide-react'
import type { ComponentType, SVGProps } from 'react'

import { GitBranchIcon, GitCommitHorizontalIcon } from '@/components/design-icons'
import {
  SCREEN_PILL_CLASS, SCREEN_PILL_COUNT_CLASS, SCREEN_PILL_STRIP_CLASS, SIDEBAR_LIST_COUNT_CLASS,
  SIDEBAR_LIST_ICON_CLASS, SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS,
  SIDEBAR_LIST_UNLABELLED_GROUP_CLASS, SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { GIT_SECTION_PATH, type GitSection } from './git-sections'

export type GitListSection = Exclude<GitSection, 'changes'>

const ICONS: Record<GitListSection, ComponentType<SVGProps<SVGSVGElement>>> = {
  main: GitCommitHorizontalIcon,
  'not-landed': GitPullRequestArrowIcon,
  cleanup: BrushIcon,
  branches: GitBranchIcon,
}

/** The section row's label. Recently on names the checked-out branch, because that is the log it
 *  shows; before the repository answers it is plainly "Recent commits". */
export function gitSectionLabel(section: GitSection, branch: string | null): string {
  switch (section) {
    case 'main': return branch ? `Recently on ${branch}` : 'Recent commits'
    case 'not-landed': return 'Not landed'
    case 'cleanup': return 'Cleanup'
    case 'branches': return 'All branches'
    case 'changes': return 'Uncommitted changes'
  }
}

/** The order the board draws them in. */
const ORDER: readonly GitListSection[] = ['main', 'not-landed', 'cleanup', 'branches']

/**
 * The Git sections (issue 06 §3), shared by the desktop sidebar (`variant="sidebar"`, 32px rows)
 * and the phone's pill strip above the open section (`variant="pills"`, hearsay-tools/squawk#5169:
 * 44px pills in one row that scrolls sideways). The open section is lit in both.
 * A null count draws nothing: unknown is never shown as zero.
 */
export function GitSectionList({ branch, counts, variant, active, onNavigate }: {
  branch: string | null
  counts: Record<GitListSection, string | null>
  variant: 'sidebar' | 'pills'
  active?: GitSection | null
  onNavigate?: (() => void) | undefined
}) {
  const pills = variant === 'pills'
  return (
    <nav aria-label="Git sections" data-slot="git-sections" data-variant={variant} className={pills ? SCREEN_PILL_STRIP_CLASS : SIDEBAR_LIST_UNLABELLED_GROUP_CLASS}>
      {ORDER.map((section) => {
        const Icon = ICONS[section]
        const current = active === section
        const count = counts[section]
        return (
          <Link
            key={section}
            to={GIT_SECTION_PATH[section]}
            data-git-section={section}
            aria-current={current ? 'page' : undefined}
            onClick={onNavigate}
            className={pills ? SCREEN_PILL_CLASS : cn(
              // The final board sets the sidebar label at 12.5px; the shared row class still says 13.
              SIDEBAR_LIST_ROW_CLASS, 'text-[12.5px]', SIDEBAR_LIST_ROW_HOVER_CLASS, current && SIDEBAR_SELECTED_CLASS,
            )}
          >
            {pills ? null : <Icon aria-hidden="true" className={SIDEBAR_LIST_ICON_CLASS} />}
            <span data-slot="git-section-label" className={pills ? undefined : 'min-w-0 flex-1 truncate'}>{gitSectionLabel(section, branch)}</span>
            {count ? (
              <span data-slot="git-section-count" className={pills ? SCREEN_PILL_COUNT_CLASS : SIDEBAR_LIST_COUNT_CLASS}>{count}</span>
            ) : null}
          </Link>
        )
      })}
    </nav>
  )
}
