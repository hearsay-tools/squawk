import { Outlet, useLocation, useSearchParams } from 'react-router'

import { useProjectForge } from '@/api/queries'
import { SIDEBAR_LIST_BODY_CLASS } from '@/components/nav-row-styles'
import { SectionPage } from '@/components/section-page'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { stripProjectPrefix } from '@/lib/project-router'

import { GithubFilterList } from './github-filter-list'
import { githubListNarrows, parseGithubFilter, rowIdOf, type GithubListView } from './github-sidebar-model'
import { useGithubFilterModel } from './use-github-filter-model'

/** The view a `/github…` pathname shows: `/github/prs…` is pull requests, everything else issues. */
export function githubViewOf(pathname: string): GithubListView {
  return /^\/github\/prs(?:\/|$)/.test(stripProjectPrefix(pathname)) ? 'prs' : 'issues'
}

/**
 * The GitHub view's filter list, the first column of a wide page (#622): saved-style filters with counts. Selecting one
 * only sets the main list's `?filter=` — the list, detail pane and Hand to agent stay in the main
 * area. A row of the current view keeps the list's narrows; a row of the other view starts clean. `scope` is the explicit project scope (see `useGithubFilterModel`).
 */
export function GithubSidebar({ scope }: { scope: string }) {
  const model = useGithubFilterModel(scope)
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const view = githubViewOf(pathname)
  const active = rowIdOf(view, parseGithubFilter(view, params.get('filter')))
  return (
    <div data-slot="github-sidebar" role="region" aria-label="GitHub" className={SIDEBAR_LIST_BODY_CLASS}>
      <GithubFilterList model={model} activeId={active} keep={{ view, narrows: githubListNarrows(params) }} />
    </div>
  )
}

/** Every GitHub route: the filters beside the list or the open item (`SectionPage`). A project on
 *  another forge has no filters: its page explains why GitHub is not available. */
export function GithubLayout() {
  const scope = queryScope()
  const { forge } = useProjectForge(scope)
  return (
    <SectionPage list={forge?.kind === 'github' ? <GithubSidebar scope={scope} /> : null}>
      <Outlet />
    </SectionPage>
  )
}
