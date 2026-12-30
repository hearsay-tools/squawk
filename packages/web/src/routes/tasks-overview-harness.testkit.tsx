import * as React from 'react'
import type { CockpitTaskFilterItem, RunSummary, RunnersResponse } from '@open-mercato/cezar-api-client'

import { useReferenceScope } from '@/components/reference-status'
import { remoteRepoBase } from '@/lib/github-repo-base'
import { normalizeExpandedColumns, type NormalizedExpandedColumns, type TaskColumnId } from '@/lib/task-columns'
import type { ListView } from '@/lib/task-groups'
import type { TaskOrigin } from '@/lib/task-origin'
import { FinishedPage } from './finished-page'
import type { ArchivedPages } from './task-list-parts'
import { useProjectFinishedSource } from './tasks-overview'
import type { TasksQueryWriter } from './tasks-overview-url-state'

const nothing = () => undefined
const DEFAULT_COLUMNS = normalizeExpandedColumns(undefined)

/**
 * A project's Finished page over given answers: the page and the project's source, without its
 * queries and mutations. What a test leaves out stays quiet, and the origin is held here.
 */
export function TasksOverview({
  runs,
  view,
  onViewChange,
  onArchiveRead,
  archivePending = false,
  onRename,
  onTogglePin,
  onArchiveRun,
  now,
  showTokens = true,
  showCost = true,
  expandedColumns = DEFAULT_COLUMNS,
  onToggleColumn = nothing,
  columnsPending = false,
  projectName,
  runners,
  error,
  onRetry = nothing,
  archivedPages,
  archivedTotal,
  onArchivedSearch = nothing,
  origin: givenOrigin,
  onOriginChange,
  taskFilters,
  urlQuery = '',
  onQueryChange = nothing,
}: {
  runs: RunSummary[] | undefined
  view: ListView
  onViewChange: (view: ListView) => void
  archivePending?: boolean
  onArchiveRead: (ids: string[]) => void
  onRename: (id: string, title: string) => void
  onTogglePin?: ((run: RunSummary, pinned: boolean) => void) | undefined
  onArchiveRun?: ((run: RunSummary) => Promise<unknown>) | undefined
  now?: number
  showTokens?: boolean
  showCost?: boolean
  projectName?: string | undefined
  runners?: RunnersResponse | undefined
  expandedColumns?: NormalizedExpandedColumns
  onToggleColumn?: (id: TaskColumnId) => void
  columnsPending?: boolean
  error?: string | undefined
  onRetry?: (() => void) | undefined
  archivedPages?: ArchivedPages | undefined
  archivedTotal?: number | undefined
  onArchivedSearch?: (needle: string) => void
  origin?: TaskOrigin
  onOriginChange?: (origin: TaskOrigin) => void
  taskFilters?: readonly CockpitTaskFilterItem[] | undefined
  urlQuery?: string
  onQueryChange?: TasksQueryWriter
}) {
  const [ownOrigin, setOwnOrigin] = React.useState<TaskOrigin>('all')
  const [mountedAt] = React.useState(() => Date.now())
  const actions = React.useMemo(
    () => ({
      archive: onArchiveRun && ((row: { run: RunSummary }) => onArchiveRun(row.run)),
      togglePin: onTogglePin && ((row: { run: RunSummary }, pinned: boolean) => onTogglePin(row.run, pinned)),
      busy: false,
    }),
    [onArchiveRun, onTogglePin],
  )
  const reference = useReferenceScope()
  const source = useProjectFinishedSource({
    runs,
    error,
    retry: onRetry,
    runners,
    taskFilters,
    originsKnown: true,
    url: {
      view,
      setView: onViewChange,
      origin: givenOrigin ?? ownOrigin,
      setOrigin: onOriginChange ?? setOwnOrigin,
      urlQuery,
      writeQuery: onQueryChange,
    },
    archived: { pages: archivedPages, total: archivedTotal, search: onArchivedSearch },
    now: now ?? mountedAt,
    metrics: { tokens: showTokens, cost: showCost },
    columns: { expanded: expandedColumns, toggle: onToggleColumn, pending: columnsPending },
    scope: { label: projectName, pending: false },
    foldScope: 'project',
    references: { projectId: reference.projectId, repoBase: remoteRepoBase(reference.repoBase), requests: [] },
    rename: onRename,
    actions,
  })
  const { targets } = source.bulk
  const bulk = { targets, archivePending, onArchiveRead: () => onArchiveRead(targets.map(row => row.runId)) }
  return <FinishedPage source={{ ...source, bulk }} />
}
