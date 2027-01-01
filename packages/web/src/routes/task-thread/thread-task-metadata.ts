import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import type { ApiRun, RunSummary } from '@open-mercato/cezar-api-client'
import { getRuns } from '@/api/client'
import { useHostScope } from '@/api/project-scope-context'
import { queryKeys, useRunRelationships } from '@/api/queries'
import { hostScopedKey } from '@/api/query-keys'
import { projectAddress } from '@/api/run-address'
import { useActiveProjectId } from '@/lib/project-router'

import { recipientBackendsFromRuns, taskTitleEntry, titlesFromRuns, type RecipientBackendMap, type TaskTitleMap } from './conversation-presentation'

/** Query structural sharing keeps token/usage-only list updates out of the transcript. */
const selectThreadRuns = (runs: RunSummary[]) => ({
  titles: Object.fromEntries(runs.map(run => [run.id, taskTitleEntry(run)])),
  backends: Object.fromEntries(runs.map(run => [run.id, run.currentStepBackend ?? run.runner])),
})

/** The titles and backends a transcript names other tasks with: Session's and an agent view's in
 *  the Activity tab read the same maps. */
export function useThreadTaskMetadata(run: ApiRun, projectId?: string): { taskTitles: TaskTitleMap; recipientBackends: RecipientBackendMap } {
  useActiveProjectId()
  const hostId = useHostScope()
  const runs = useQuery({
    queryKey: hostScopedKey(hostId, queryKeys.runs.list(projectId)),
    queryFn: ({ signal }) => getRuns(projectAddress({ projectId, hostId }), { signal }),
    select: selectThreadRuns,
  })
  const delegated = run.delegation?.role === 'root' || run.delegation?.role === 'worker'
  const relationships = useRunRelationships(run.id, { enabled: delegated, projectId })
  const taskTitles = useMemo(
    () => ({ ...titlesFromRuns(run, undefined, relationships.data?.titles), ...runs.data?.titles, [run.id]: taskTitleEntry(run) }),
    [run, runs.data, relationships.data],
  )
  const recipientBackends = useMemo(
    () => ({ ...runs.data?.backends, ...recipientBackendsFromRuns(run, undefined) }),
    [run, runs.data],
  )
  return { taskTitles, recipientBackends }
}
