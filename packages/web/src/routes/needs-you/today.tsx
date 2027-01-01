import { useCallback, useEffect, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useOnHostRecover } from '@/api/host-connection'
import { getFinishedSince } from '@/api/client'
import { useHealth } from '@/api/queries'
import { usageMetricVisibility } from '@/lib/token-metrics'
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

// Two ticks of the existing page clock, allowing for the initial debounce and request.
function useRecovery(now: number, failedAt: number | undefined, refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>) {
  const retry = useCallback(() => {
    if (failedAt !== undefined && !document.hidden) void refetch({ cancelRefetch: false })
  }, [failedAt, refetch])
  useOnHostRecover(retry)
  useEffect(() => {
    if (failedAt === undefined) return
    window.addEventListener('online', retry)
    return () => window.removeEventListener('online', retry)
  }, [failedAt, retry])
  useEffect(() => {
    if (failedAt !== undefined && now - failedAt >= 55_000) retry()
  }, [failedAt, now, retry])
}

export function Today({ projects, workspace, localOnly }: { projects: Project[]; workspace: boolean; localOnly?: boolean }) {
  const health = useHealth()
  const now = useNow(30_000)
  const day = localDay(now)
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
  const failedAt = result.isError ? result.errorUpdatedAt
    : result.data && 'unavailable' in result.data ? result.dataUpdatedAt : undefined
  useRecovery(now, failedAt, refetch)
  if (!result.isSuccess || 'unavailable' in result.data) return null
  const { count, costUsd } = result.data
  const showCost = health.data && usageMetricVisibility(health.data).cost
  return <div><dt>Today</dt><dd>{count} {count === 1 ? 'task' : 'tasks'} finished{showCost && costUsd !== undefined ? ` · $${costUsd.toFixed(2)}` : null}{localOnly && ' · This server only'}</dd></div>
}
