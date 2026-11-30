import { useCallback, useMemo } from 'react'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { GithubItem } from '@open-mercato/cezar-api-client'

import { useProjectRuns } from '@/api/queries'
import { runStatusPresentation, type StatusPresentation } from '@/lib/status-semantics'

import { newestIssueTasks } from './github-sidebar-model'

/** The state of the newest live task that names an issue, as the task lists present it. */
export type GithubRowTask = { runId: string; status: StatusPresentation }

/**
 * The task state each issue row shows. It reads the project's runs, the cache the sidebar and the
 * detail page's linked tasks already fill, so the list makes no request of its own for it.
 */
export function useGithubRowTasks(repo: string | undefined): (item: GithubItem) => GithubRowTask | null {
  const scope = queryScope()
  const runs = useProjectRuns(scope, true, scope === 'default').data
  const newest = useMemo(() => (runs ? newestIssueTasks(runs, repo, scope) : null), [runs, repo, scope])
  return useCallback((item: GithubItem) => {
    const run = item.kind === 'issue' ? newest?.get(item.number) : undefined
    return run ? { runId: run.id, status: runStatusPresentation(run) } : null
  }, [newest])
}
