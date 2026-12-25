import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import type { RepoInfo, RepoResponse } from '@open-mercato/cezar-api-client'
import { queryKeys } from '@/api/queries'
import { RefreshCwIcon } from '@/components/design-icons'
import { PageShellActionButton } from '@/components/page-shell'
import { SECTION_PICKER_CLASS } from '@/components/section-page'
import { cn } from '@/lib/utils'

import { GitCheckoutBlock } from './git-checkout-block'
import { GitSectionList, type GitListSection } from './git-section-list'
import { useGitSectionCounts } from './use-git-section-counts'

/**
 * The Git controls above the open section on a page too narrow for the section list
 * (`SectionPage`; issue 06 §3, hearsay-tools/squawk#5169): the checkout block, then the sections as a pill strip with the open one lit. The section's own
 * content follows on the same screen, so `/git` opens on Recently on main rather than on a menu.
 * Rendered by the routed view, so `queryScope()` is already the project on screen.
 */
export function GitSectionPicker({ repo, info, section }: { repo: RepoResponse; info: RepoInfo; section: GitListSection }) {
  const scope = queryScope()
  const counts = useGitSectionCounts(scope, repo, 'pills')
  return (
    <div data-slot="git-phone-sections" className={cn(SECTION_PICKER_CLASS, 'mb-3 flex min-w-0 flex-col gap-[10px]')}>
      <GitCheckoutBlock key={scope} scope={scope} repo={repo} info={info} variant="screen" />
      <GitSectionList branch={info.branch} counts={counts} variant="pills" active={section} />
    </div>
  )
}

/** The phone header's Refresh: reloads the repository and the worktrees the sections count. */
export function GitRefreshButton() {
  const queryClient = useQueryClient()
  const refreshing = useIsFetching({ queryKey: queryKeys.repo }) > 0
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.repo })
    void queryClient.invalidateQueries({ queryKey: queryKeys.worktrees })
  }
  return (
    <PageShellActionButton
      type="button"
      variant="ghost"
      data-slot="git-refresh"
      aria-label="Refresh the repository"
      title="Refresh the repository"
      disabled={refreshing}
      onClick={refresh}
    >
      <RefreshCwIcon size={17} aria-hidden="true" className={cn('size-[17px]', refreshing && 'motion-safe:animate-spin')} />
    </PageShellActionButton>
  )
}
