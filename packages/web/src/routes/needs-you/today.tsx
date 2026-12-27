import { useEffect, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { getFinishedSince } from '@/api/client'
import { isOwnedWorker } from '@/lib/task-groups'
import { useNow } from '@/lib/use-now'
import type { Project } from './calm'

function localDay(now: number) {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  return date.toISOString()
}

// A change of membership is a signal to read, never the source of the total. An old
// task continued from beyond the archive window can also enter the list still open.
function finishSignal(projects: Project[], day: string) {
  const since = Date.parse(day)
  return JSON.stringify(projects.map(({ id, runs }) => [id, runs.flatMap(run => {
    if (isOwnedWorker(run)) return []
    if (run.status === 'done') return run.finishedAt && Date.parse(run.finishedAt) >= since ? [[run.id, run.finishedAt]] : []
    return !run.archived && Date.parse(run.createdAt) < since ? [[run.id]] : []
  })]))
}

export function Today({ projects, workspace }: { projects: Project[]; workspace: boolean }) {
  const day = localDay(useNow(30_000))
  const projectId = workspace ? undefined : projects[0]?.id
  const signal = finishSignal(projects, day)
  const scope = JSON.stringify(projects.map(project => project.id).sort())
  const client = useQueryClient()
  const queryKey = useMemo(() => ['workspace', 'finished-since', projectId, scope, day], [projectId, scope, day])
  const result = useQuery({
    queryKey,
    queryFn: ({ signal }) => getFinishedSince(day, projectId, { signal }),
    enabled: false,
    gcTime: 0,
    retry: false,
  })
  const { refetch } = result
  useEffect(() => {
    if (!workspace && !projectId) return
    const timer = setTimeout(() => { void refetch() }, 250)
    return () => {
      clearTimeout(timer)
      // A refetch during the first read would otherwise share its pre-completion answer.
      void client.cancelQueries({ queryKey, exact: true })
    }
  }, [client, queryKey, projectId, refetch, signal, workspace])
  if (!result.isSuccess || 'unavailable' in result.data) return null
  const { count, costUsd } = result.data
  return <div><dt>Today</dt><dd>{count} {count === 1 ? 'task' : 'tasks'} finished{costUsd === undefined ? null : ` · $${costUsd.toFixed(2)}`}</dd></div>
}
