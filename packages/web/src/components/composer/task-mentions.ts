import type { RunSummary } from '@open-mercato/cezar-api-client'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'

import { getRepoChanges } from '@/api/client'
import { useHostScope, useQueryScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { useArchivedRuns, useRunRelationships, useRuns } from '@/api/queries'
import { fuzzyMatch } from '@/lib/skills'
import { runTitle } from '@/lib/task-groups'
import type { TriggerState } from './composer-text'
import type { ComposerMenuCandidate } from './composer-view'

export const filters = ['All', 'Tasks', 'Files'] as const
export type MentionFilter = typeof filters[number]
type Task = Pick<RunSummary, 'id' | 'title' | 'titleSummary' | 'titleOrigin' | 'archived' | 'seenAt' | 'squawkCode'>

// Keep family members together in numeric order when drilling into a code. Otherwise
// rank exact/prefix matches ahead of title hits and prefer recently viewed tasks.
export function taskCandidates(tasks: readonly Task[], query: string): ComposerMenuCandidate[] {
  const unique = new Map<string, Task>()
  for (const task of tasks) {
    if (!task.squawkCode && !task.archived) continue
    if (!unique.has(task.id)) unique.set(task.id, task)
  }
  const family = /^\d{4,}\./.test(query)
  const rank = (task: Task) => {
    if (task.squawkCode === query) return 0
    if (task.squawkCode?.startsWith(query)) return 1
    if (!family && `${runTitle(task)} ${task.title}`.toLowerCase().includes(query.toLowerCase())) return 2
    return 3
  }
  return [...unique.values()]
    .filter(task => query === '' || rank(task) < 3)
    .sort((a, b) => Number(a.archived) - Number(b.archived)
      || (query ? rank(a) - rank(b) : 0)
      || (family ? a.squawkCode!.localeCompare(b.squawkCode!, 'en', { numeric: true }) : (b.seenAt ?? '').localeCompare(a.seenAt ?? '')))
    .map(task => ({
      value: `task:${task.id}`, insert: task.squawkCode ?? '', label: runTitle(task), emphasized: false,
      task: { id: task.id, archived: task.archived },
    }))
}

function useOlderTasks(query: string, enabled: boolean) {
  const [search, setSearch] = useState('')
  const rootCode = /^(\d{4,})\./.exec(query)?.[1]
  const needle = rootCode ?? query
  useEffect(() => {
    if (!enabled || !needle) return
    const timer = setTimeout(() => setSearch(needle), 180)
    return () => clearTimeout(timer)
  }, [enabled, needle])
  const searching = enabled && needle !== '' && needle === search
  const archived = useArchivedRuns(search, searching)
  const older = searching && !archived.isPlaceholderData ? archived.data?.pages.flatMap(page => page.runs) : []
  return { older, rootCode, pending: searching && archived.isFetching }
}

function useTaskResults(query: string, enabled: boolean) {
  const runs = useRuns(enabled)
  const { older, rootCode, pending } = useOlderTasks(query, enabled)
  const tasks: Task[] = enabled ? [...(runs.data ?? []), ...(older ?? [])] : []
  const root = rootCode && tasks.find(task => task.squawkCode === rootCode)
  const family = useRunRelationships(root ? root.id : '', { enabled: !!root })
  if (root && family.data) {
    const ids = new Set(family.data.workers.map(worker => worker.workerId))
    for (const title of family.data.titles ?? []) {
      if (ids.has(title.id) && title.squawkCode) tasks.push({ ...title, archived: root.archived })
    }
  }
  return { tasks, loading: enabled && (runs.isFetching || pending || (!!root && family.isFetching)) }
}

export function useMentions(trigger: TriggerState | null, enabled: boolean, getFiles?: () => string[]) {
  const [filter, setFilter] = useState<MentionFilter>('All')
  const open = enabled && trigger?.trigger === '@'
  const locked = open && trigger.query.startsWith('@')
  const query = open ? trigger.query.slice(locked ? 1 : 0) : ''
  const current = locked ? 'Tasks' : filter
  useEffect(() => { if (!open) setFilter('All') }, [open])
  const { tasks, loading } = useTaskResults(query, open && current !== 'Files')
  const projectId = useQueryScope()
  const hostId = useHostScope()
  const changes = useQuery({
    queryKey: hostScopedKey(hostId, [projectId, 'repo', 'changes']),
    queryFn: ({ signal }) => getRepoChanges({ signal, projectId, hostId }),
    enabled: open && current !== 'Tasks' && !getFiles,
    retry: false,
  })
  if (!open) return null
  const files = current === 'Tasks' ? [] : getFiles?.() ?? changes.data?.files.map(file => file.path) ?? []
  const paths = files.filter(path => fuzzyMatch(path, query))
    .map(path => ({ value: `file:${path}`, insert: path, label: path, emphasized: false }))
  const results = taskCandidates(tasks, query)
  // Don't bury file results below a long list on bare @.
  const candidates = current === 'All' && paths.length ? [...results.slice(0, 3), ...paths, ...results.slice(3)] : results.concat(paths)
  return { current, locked, setFilter, candidates, loading: loading || (current !== 'Tasks' && changes.isFetching) }
}
