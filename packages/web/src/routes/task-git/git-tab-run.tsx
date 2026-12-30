import type { ReactNode } from 'react'
import { useParams } from 'react-router'

import { useChangesReadError } from '@/api/changes-read-error'
import { queryKeys, useRun } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { GitTabLoadError, GitTabLoading } from './git-tab-loading'

/** The task of the URL for Changes and Commits. An outage after the first read keeps the tab. */
export function GitTabRun({ children }: { children: (run: ApiRun) => ReactNode }) {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)
  const error = useChangesReadError(queryKeys.runs.detail(id ?? ''), run.error, run.data !== undefined)

  if (error) return <GitTabLoadError tab="changes" error={error} />
  if (!run.data) return <GitTabLoading tab="changes" />
  return children(run.data)
}
