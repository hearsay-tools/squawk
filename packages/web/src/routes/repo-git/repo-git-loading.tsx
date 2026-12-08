import { LoaderCircleIcon } from 'lucide-react'

import { useLocation } from 'react-router'

import { CenteredState } from '@/components/centered-state'
import { SplitPage } from '@/components/page-shell'

import { stripProjectPrefix } from '@/lib/project-router'

import { RepoBackLink } from './repo-back-link'

/** The repo view's loading surface — also the route's `Suspense` fallback (routes.tsx), so it
 *  lives outside the lazy chunk it stands in for, same reason as git-tab-loading.tsx. */
export function RepoGitLoading() {
  // The pages of their own (the uncommitted files, a commit) offer the phone's way back to Git.
  // The list sections draw the section pills instead once the repository answers.
  const { pathname } = useLocation()
  const back = /^\/git\/(?:changes|commits\/[^/]+)\/?$/.test(stripProjectPrefix(pathname))
  return (
    <SplitPage route="repo-git" density="sparse" flushPadding>
      {back ? <RepoBackLink flush /> : null}
      <CenteredState
        icon={<LoaderCircleIcon className="motion-safe:animate-spin" />}
        tone="neutral"
        title="Loading repository…"
        subtitle="Fetching the repo's git state."
      />
    </SplitPage>
  )
}
