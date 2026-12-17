import * as React from 'react'
import { Link as RouterLink } from 'react-router'
import type { RunnersResponse } from '@open-mercato/cezar-api-client'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { SearchXIcon } from 'lucide-react'

import type { ReferenceStatusRequest } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { Count } from '@/components/data-primitives'
import { PlusIcon, SlidersHorizontalIcon } from '@/components/design-icons'
import { HostBadge } from '@/components/host-state-pill'
import {
  PageShellActionButton,
  PageShellEmptyState,
  PageShellSparseFooter,
  pageShellDensity,
} from '@/components/page-shell'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TaskTable } from '@/components/task-table'
import { Button } from '@/components/ui/button'
import type { GlobalTask, GroupBy, TaskGroup } from '@/lib/global-tasks'
import { hostProjectHref } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import type { NormalizedExpandedColumns } from '@/lib/task-columns'
import { globalTaskToTaskModel } from '@/lib/task-model'
import { ownRepoReferences, taskReferences } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'
import type { FeedEntry } from '@/routes/activity/activity-feed'
import type { ActivityFlow as Flow } from '@/routes/activity/activity-flow-model'
import type { MotionState } from '@/routes/activity/activity-motion'
import { ActivitySupervisionView } from '@/routes/activity/activity-supervision-view'
import { IdleLine, ProjectPanel } from '@/routes/activity/global-panel'
import type { HostIndexStatusEntry } from '@/routes/global-tasks-states'

function buildReferenceRequests(visible: readonly GlobalTask[]): ReferenceStatusRequest[] {
  const seen = new Set<string>()
  const out: ReferenceStatusRequest[] = []
  for (const task of visible) {
    if (task.hostStale) continue
    for (const ref of ownRepoReferences(task.run, task.project?.repoUrl)) {
      const key = `${task.hostId ?? ''}\u0000${task.run.projectId}\u0000${ref.kind}\u0000${ref.number}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        ...(task.hostId === undefined ? {} : { hostId: task.hostId }),
        projectId: task.run.projectId,
        kind: ref.kind,
        number: ref.number,
      })
    }
  }
  return out
}

export function WorkspaceUnreadNotice({ unread, onRetry }: { unread: readonly string[]; onRetry: () => void }) {
  if (unread.length === 0) return null
  return (
    <div
      role="alert"
      data-slot="workspace-unread-notice"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm"
    >
      <span>Could not read {unread.length} {unread.length === 1 ? 'project' : 'projects'}: {unread.join(', ')}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
    </div>
  )
}

function GroupHeading({ group, groupBy }: { group: TaskGroup; groupBy: GroupBy }) {
  if (groupBy !== 'project') return <>{group.label}</>
  if (group.hostId !== undefined) {
    return (
      <>
        <a
          href={hostProjectHref(group.hostId, group.projectId ?? group.key)}
          data-slot="group-project-link"
          className="hover:text-foreground hover:underline"
        >
          {group.label}
        </a>
        <HostBadge label={group.hostLabel ?? group.hostId} hostId={group.hostId} className="normal-case tracking-normal" />
      </>
    )
  }
  return (
    <RouterLink
      to={scopeTo(group.projectId ?? group.key, '/working')}
      data-slot="group-project-link"
      className="hover:text-foreground hover:underline"
    >
      {group.label}
    </RouterLink>
  )
}

export function WorkingTasksTableSection({
  heading,
  tasks,
  groups,
  groupBy,
  desktop,
  expandedColumns,
  now,
  runners,
  showTokens,
  showCost,
}: {
  heading?: string
  tasks: readonly GlobalTask[]
  groups?: readonly TaskGroup[]
  groupBy: GroupBy
  desktop: boolean
  expandedColumns: NormalizedExpandedColumns
  now: number
  runners: RunnersResponse | undefined
  showTokens: boolean
  showCost: boolean
}) {
  const referenceRequests = React.useMemo(() => buildReferenceRequests(tasks), [tasks])
  const showReferences = React.useMemo(
    () => tasks.some((task) => taskReferences(task.run, task.project?.repoUrl).length > 0),
    [tasks],
  )
  const density = desktop ? ('table' as const) : ('card' as const)
  const toModels = (list: readonly GlobalTask[]) =>
    list.map((task) =>
      globalTaskToTaskModel({
        task,
        queuePosition: null,
        runners,
        now,
        showTokens,
        showCost,
      }),
    )

  if (tasks.length === 0) return null

  return (
    <ReferenceStatusProvider requests={referenceRequests}>
      <div data-slot="working-table-fallback" className="flex flex-col gap-3">
        {heading ? (
          <h2 className="text-xs font-semibold tracking-[0.04em] text-soft-foreground uppercase">
            {heading}
          </h2>
        ) : null}
        {groups && groupBy !== 'none' ? (
          groups.map((group, index) => (
            <section key={group.key} data-slot="task-group" data-group-key={group.key}>
              <h2 className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold tracking-[0.04em] text-soft-foreground uppercase">
                <GroupHeading group={group} groupBy={groupBy} />
                <Count value={group.tasks.length} className="font-mono text-xs font-medium" />
              </h2>
              <TaskTable
                items={toModels(group.tasks)}
                density={density}
                now={now}
                showHeader={index === 0}
                showProject={groupBy !== 'project'}
                showReferences={showReferences}
                expandedColumns={expandedColumns}
                showTokens={showTokens}
                showCost={showCost}
                scopedLinks={false}
                liveUsageSource="snapshot"
                tableSlot="global-tasks-table"
                rowSlot="global-task-row"
                cardSlot="global-task-row"
              />
            </section>
          ))
        ) : (
          <TaskTable
            items={toModels(tasks)}
            density={density}
            now={now}
            showHeader
            showProject
            showReferences={showReferences}
            expandedColumns={expandedColumns}
            showTokens={showTokens}
            showCost={showCost}
            scopedLinks={false}
            liveUsageSource="snapshot"
            tableSlot="global-tasks-table"
            rowSlot="global-task-row"
            cardSlot="global-task-row"
          />
        )}
      </div>
    </ReferenceStatusProvider>
  )
}

export function WorkspaceWorkingFallbackEmpty({
  filtered,
  unloadedHosts,
  unreadProjects,
  onClear,
}: {
  filtered: boolean
  unloadedHosts: readonly HostIndexStatusEntry[]
  unreadProjects: readonly string[]
  onClear: () => void
}) {
  if (filtered) {
    return (
      <CenteredState
        heading="h2"
        icon={<SearchXIcon />}
        tone="neutral"
        title="No matching working tasks"
        subtitle="No working task in any project matches these filters."
        actions={
          <Button variant="outline" data-action="clear-task-filters" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    )
  }
  if (unreadProjects.length > 0 || unloadedHosts.some((host) => host.kind === 'loading' || host.kind === 'offline')) {
    return null
  }
  return (
    <PageShellEmptyState
      slot="activity-empty"
      title="No active work across projects."
      description="Running tasks and outside waits will appear here live."
      actions={
        <Button variant="outline" size="sm" asChild>
          <RouterLink to="/finished">View finished</RouterLink>
        </Button>
      }
    />
  )
}

export function WorkspaceWorkingTableBody({
  isError,
  error,
  onRetry,
  loaded,
  visibleWorkingTasks,
  groupedTasks,
  groupBy,
  desktop,
  expandedColumns,
  now,
  runners,
  showTokens,
  showCost,
  hasFilter,
  unloadedHosts,
  unreadProjects,
  extraHitsCount,
  onClear,
}: {
  isError: boolean
  error: Error | null
  onRetry: () => void
  loaded: boolean
  visibleWorkingTasks: readonly GlobalTask[]
  groupedTasks: readonly TaskGroup[]
  groupBy: GroupBy
  desktop: boolean
  expandedColumns: NormalizedExpandedColumns
  now: number
  runners: RunnersResponse | undefined
  showTokens: boolean
  showCost: boolean
  hasFilter: boolean
  unloadedHosts: readonly HostIndexStatusEntry[]
  unreadProjects: readonly string[]
  extraHitsCount: number
  onClear: () => void
}) {
  if (isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
        Could not load working tasks: {error?.message}
        <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
      </div>
    )
  }
  if (!loaded) {
    return (
      <div role="status" className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
        Loading working tasks…
      </div>
    )
  }
  if (visibleWorkingTasks.length > 0) {
    return (
      <WorkingTasksTableSection
        tasks={visibleWorkingTasks}
        groups={groupedTasks}
        groupBy={groupBy}
        desktop={desktop}
        expandedColumns={expandedColumns}
        now={now}
        runners={runners}
        showTokens={showTokens}
        showCost={showCost}
      />
    )
  }
  if (extraHitsCount > 0) return null
  return (
    <WorkspaceWorkingFallbackEmpty
      filtered={hasFilter}
      unloadedHosts={unloadedHosts}
      unreadProjects={unreadProjects}
      onClear={onClear}
    />
  )
}

function liveBodyEmptyStates({
  snapshot,
  hasFilter,
  fullPanelsCount,
  fullIdleCount,
  uncoveredUnreadCount,
  viewFlow,
  visibleRemoteWorkingCount,
  extraHitsCount,
}: {
  snapshot: readonly ActivityProject[] | undefined
  hasFilter: boolean
  fullPanelsCount: number
  fullIdleCount: number
  uncoveredUnreadCount: number
  viewFlow: Flow
  visibleRemoteWorkingCount: number
  extraHitsCount: number
}) {
  const noProjectsAnywhere =
    Boolean(snapshot) &&
    !hasFilter &&
    fullPanelsCount === 0 &&
    fullIdleCount === 0 &&
    visibleRemoteWorkingCount === 0 &&
    uncoveredUnreadCount === 0
  const filteredEmpty =
    hasFilter &&
    Boolean(snapshot) &&
    viewFlow.outside.length === 0 &&
    viewFlow.cards.length === 0 &&
    visibleRemoteWorkingCount === 0 &&
    extraHitsCount === 0
  return { noProjectsAnywhere, filteredEmpty }
}

export function WorkspaceWorkingLiveBody({
  isPending,
  isError,
  error,
  onRetry,
  snapshot,
  hasFilter,
  fullPanelsCount,
  fullIdleCount,
  uncoveredUnreadCount,
  includeLocal,
  activeProjects,
  viewFlow,
  viewPanelsCount,
  viewIdle,
  groupBy,
  projectOrder,
  now,
  motion,
  feed,
  visibleRemoteWorking,
  extraHitsCount,
  unloadedHosts,
  unreadProjects,
  desktop,
  expandedColumns,
  runners,
  showTokens,
  showCost,
  onClear,
}: {
  isPending: boolean
  isError: boolean
  error: Error | null
  onRetry: () => void
  snapshot: readonly ActivityProject[] | undefined
  hasFilter: boolean
  fullPanelsCount: number
  fullIdleCount: number
  uncoveredUnreadCount: number
  includeLocal: boolean
  activeProjects: readonly ActivityProject[]
  viewFlow: Flow
  viewPanelsCount: number
  viewIdle: readonly ActivityProject[]
  groupBy: GroupBy
  projectOrder: readonly string[]
  now: number
  motion: MotionState
  feed: readonly FeedEntry[]
  visibleRemoteWorking: readonly GlobalTask[]
  extraHitsCount: number
  unloadedHosts: readonly HostIndexStatusEntry[]
  unreadProjects: readonly string[]
  desktop: boolean
  expandedColumns: NormalizedExpandedColumns
  runners: RunnersResponse | undefined
  showTokens: boolean
  showCost: boolean
  onClear: () => void
}) {
  const { noProjectsAnywhere, filteredEmpty } = liveBodyEmptyStates({
    snapshot,
    hasFilter,
    fullPanelsCount,
    fullIdleCount,
    uncoveredUnreadCount,
    viewFlow,
    visibleRemoteWorkingCount: visibleRemoteWorking.length,
    extraHitsCount,
  })
  const showSupervision = includeLocal && (activeProjects.length > 0 || (!hasFilter && feed.length > 0))

  return (
    <>
      {isPending ? (
        <p data-slot="activity-loading" role="status" className="text-xs text-muted-foreground">
          Loading activity…
        </p>
      ) : null}
      {isError && !snapshot ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
          Could not load activity: {error?.message}
          <Button size="sm" variant="outline" onClick={onRetry}>Retry</Button>
        </div>
      ) : null}
      {noProjectsAnywhere ? (
        <PageShellEmptyState
          slot="activity-empty"
          title="No projects to show."
          description="Register a project in Workspace tools to monitor live agent work across repositories."
          actions={
            <Button variant="outline" size="sm" asChild>
              <RouterLink to="/tools">Open workspace tools</RouterLink>
            </Button>
          }
        />
      ) : null}
      {showSupervision ? (
        <ActivitySupervisionView
          projects={activeProjects}
          flow={viewFlow}
          now={now}
          global
          grouped={groupBy === 'project'}
          projectOrder={projectOrder}
          motion={motion}
          feed={hasFilter ? [] : feed}
        />
      ) : null}
      {visibleRemoteWorking.length > 0 ? (
        <WorkingTasksTableSection
          heading="Remote hosts"
          tasks={visibleRemoteWorking}
          groupBy="none"
          desktop={desktop}
          expandedColumns={expandedColumns}
          now={now}
          runners={runners}
          showTokens={showTokens}
          showCost={showCost}
        />
      ) : null}
      {filteredEmpty ? (
        <WorkspaceWorkingFallbackEmpty
          filtered
          unloadedHosts={unloadedHosts}
          unreadProjects={unreadProjects}
          onClear={onClear}
        />
      ) : null}
      {!hasFilter ? <IdleLine projects={viewIdle} belowPanels={viewPanelsCount > 0} /> : null}
    </>
  )
}

export function FiltersToggleButton({
  open,
  narrowing,
  onClick,
}: {
  open: boolean
  narrowing: number
  onClick: () => void
}) {
  return (
    <Button
      variant="outline"
      data-slot="filters-toggle"
      data-active={open || narrowing > 0}
      className={cn(
        'max-md:px-2.5',
        (open || narrowing > 0) &&
          'border-accent-strong bg-accent-strong/10 text-accent-text hover:bg-accent-strong/15 hover:text-accent-text',
      )}
      aria-expanded={open}
      aria-controls="global-tasks-filters"
      onClick={onClick}
    >
      <SlidersHorizontalIcon aria-hidden="true" />
      <span className="max-md:sr-only">Filters</span>
      {narrowing > 0 ? <Count variant="accent" data-slot="filters-count" aria-hidden="true" value={narrowing} /> : null}
    </Button>
  )
}

export function workspaceWorkingSparseFooter(
  activityEnabled: boolean,
  hasSnapshot: boolean,
  hasFilter: boolean,
  panelsCount: number,
  activeProjectsCount: number,
) {
  if (!activityEnabled || !hasSnapshot || hasFilter || panelsCount <= 0) return undefined
  return (
    <PageShellSparseFooter
      summary={`${activeProjectsCount} active ${activeProjectsCount === 1 ? 'project' : 'projects'} with live work.`}
      actions={
        <Button variant="outline" size="sm" asChild>
          <RouterLink to="/finished">View finished</RouterLink>
        </Button>
      }
    />
  )
}

export function workspaceWorkingDensity({
  activityEnabled,
  hasSnapshot,
  totalLiveTasks,
  noticeCount,
  remoteCount,
  indexLoaded,
  visibleCount,
}: {
  activityEnabled: boolean
  hasSnapshot: boolean
  totalLiveTasks: number
  noticeCount: number
  remoteCount: number
  indexLoaded: boolean
  visibleCount: number
}) {
  if (activityEnabled) {
    return hasSnapshot ? pageShellDensity(totalLiveTasks + noticeCount + remoteCount) : 'full'
  }
  return indexLoaded ? pageShellDensity(visibleCount) : 'full'
}

export function WorkspaceNewTaskAction({ project }: { project: string | null | undefined }) {
  if (project === null) return undefined
  return (
    <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
      <RouterLink to={scopeTo(project ?? 'default', '/new')}>
        <PlusIcon aria-hidden="true" />
        New task
      </RouterLink>
    </PageShellActionButton>
  )
}

export function WorkspaceNoticePanels({
  enabled,
  projects,
  now,
  motion,
  paused,
}: {
  enabled: boolean
  projects: readonly ActivityProject[]
  now: number
  motion: MotionState
  paused: boolean
}) {
  if (!enabled || projects.length === 0) return null
  return (
    <div data-slot="activity-panels" className="flex flex-col gap-3">
      {projects.map((project) => (
        <ProjectPanel key={project.projectId} project={project} now={now} motion={motion} paused={paused} />
      ))}
    </div>
  )
}
