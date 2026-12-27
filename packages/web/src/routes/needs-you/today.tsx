import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getFinishedSince } from '@/api/client'
import { isOwnedWorker } from '@/lib/task-groups'
import type { Project } from './calm'

function localDay() {
  const date = new Date()
  date.setHours(0, 0, 0, 0)
  return date.toISOString()
}

function useDay() {
  const [day, setDay] = useState(localDay)
  useEffect(() => {
    const next = new Date(day)
    next.setDate(next.getDate() + 1)
    const update = () => setDay(localDay())
    const timeout = setTimeout(update, next.getTime() - Date.now())
    document.addEventListener('visibilitychange', update)
    return () => {
      clearTimeout(timeout)
      document.removeEventListener('visibilitychange', update)
    }
  }, [day])
  return day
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
  const day = useDay()
  const projectId = workspace ? undefined : projects[0]?.id
  const signal = finishSignal(projects, day)
  const [settled, setSettled] = useState<string>()
  useEffect(() => {
    const timer = setTimeout(() => setSettled(signal), 250)
    return () => clearTimeout(timer)
  }, [signal])
  const ready = settled === signal && (workspace || !!projectId)
  const result = useQuery({
    queryKey: ['workspace', 'finished-since', projectId, day, signal],
    queryFn: ({ signal }) => getFinishedSince(day, projectId, { signal }),
    enabled: ready,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  })
  if (!ready || !result.isSuccess || result.isFetching || 'unavailable' in result.data) return null
  const { count, costUsd } = result.data
  return <div><dt>Today</dt><dd>{count} {count === 1 ? 'task' : 'tasks'} finished{costUsd === undefined ? null : ` · $${costUsd.toFixed(2)}`}</dd></div>
}
