import * as React from 'react'
import { Link as RouterLink } from 'react-router'

import { useActivityLive } from '@/api/activity-live'
import { useProjects } from '@/api/queries'
import {
  BoardPage,
  PageShellEmptyState,
  PageShellSparseFooter,
  pageShellDensity,
} from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { orderProjects } from '@/lib/project-order'
import { useProjectOrder } from '@/lib/use-project-order'

import {
  ActivityHeaderActions,
  activityHeaderProps,
} from './activity-header'
import { buildFlow } from './activity-flow-model'
import { projectNotice, readability } from './activity-model'
import { ActivityPulse } from './activity-pulse'
import { ActivitySupervisionView } from './activity-supervision-view'
import { groupProjects, inRailOrder } from './global-model'
import { IdleLine, ProjectPanel } from './global-panel'
import { useActivityMotion } from './use-activity-motion'
import { useServerNow } from './use-server-now'
import './activity-motion.css'

/**
 * `/activity`: the Activity page across every loaded project, ordered by who holds the work
 * (Activity view rules, `activity-flow-model.ts`), with an explicit `Group by project` toggle,
 * unloaded/unavailable project notices and the idle line.
 */

const WORKSPACE = { kind: 'workspace' } as const

/** The project ids in the order the rail shows them, once the registry has answered. */
function useRailIds(): string[] | undefined {
  const registry = useProjects().data?.projects
  const { order } = useProjectOrder()
  return React.useMemo(() => (registry ? orderProjects(registry, order).map((project) => project.id) : undefined), [registry, order])
}

export function GlobalActivityRoute() {
  const activity = useActivityLive(WORKSPACE)
  const railIds = useRailIds()
  const [grouped, setGrouped] = React.useState(false)
  const now = useServerNow(activity.data?.generatedAt, activity.dataUpdatedAt)
  const snapshot = activity.data?.projects
  const ordered = React.useMemo(() => inRailOrder(snapshot ?? [], railIds), [snapshot, railIds])
  const groups = React.useMemo(() => groupProjects(ordered), [ordered])
  const activeProjects = React.useMemo(
    () => groups.panels.filter((project) => projectNotice(project) === undefined),
    [groups.panels],
  )
  const noticeProjects = React.useMemo(
    () => groups.panels.filter((project) => projectNotice(project) !== undefined),
    [groups.panels],
  )
  const unread = React.useMemo(() => ({
    notLoaded: noticeProjects.filter((project) => !project.unavailable).length,
    unavailable: noticeProjects.filter((project) => project.unavailable).length,
  }), [noticeProjects])
  const flow = React.useMemo(() => buildFlow(activeProjects), [activeProjects])
  const projectOrder = React.useMemo(() => ordered.map((project) => project.projectId), [ordered])
  const { motion, feed, paused, reduced } = useActivityMotion(activity.data, 'workspace')

  const totalTasks = activeProjects.reduce((sum, project) => sum + project.tasks.length, 0)
  const density = snapshot ? pageShellDensity(totalTasks + noticeProjects.length) : 'full'

  return (
    <BoardPage
      route="activity-global"
      density={density}
      headerSpacing="compact"
      rootProps={{ 'data-activity-paused': paused ? 'true' : undefined }}
      bodyClassName="gap-2 md:gap-3.5"
      header={activityHeaderProps({
        name: 'All projects',
        now: activity.data ? now : undefined,
        updatedAt: activity.data?.generatedAt,
        stale: activity.isError,
        scopeSwitch: (
          <ActivityHeaderActions
            scope="all"
            projectId={null}
            grouped={grouped}
            onToggleGroup={() => setGrouped((value) => !value)}
          />
        ),
      })}
      sparseFooter={
        snapshot && groups.panels.length > 0 ? (
          <PageShellSparseFooter
            summary={`${activeProjects.length} active ${activeProjects.length === 1 ? 'project' : 'projects'} with live work.`}
            actions={
              <Button variant="outline" size="sm" asChild>
                <RouterLink to="/tasks">View all tasks</RouterLink>
              </Button>
            }
          />
        ) : undefined
      }
    >
      {snapshot ? (
        <ActivityPulse
          flow={flow}
          openRequests={snapshot.reduce((sum, project) => sum + project.requests.length, 0)}
          inReview={snapshot.reduce((sum, project) => sum + project.inReview, 0)}
          tasksTo="/tasks"
          bumps={motion.bumps}
          readable={readability(snapshot)}
          unread={unread}
        />
      ) : null}
      {/* Directly under the summary, so the projects its counts leave out stay above the fold. */}
      {noticeProjects.length > 0 ? (
        <div data-slot="activity-panels" className="flex flex-col gap-3">
          {noticeProjects.map((project) => (
            <ProjectPanel key={project.projectId} project={project} now={now} motion={motion} paused={paused || reduced} />
          ))}
        </div>
      ) : null}
      {/* The header and the scope switch stay while the snapshot loads: the user can switch away. */}
      {activity.isPending ? <p data-slot="activity-loading" role="status" className="text-xs text-muted-foreground">Loading activity…</p> : null}
      {activity.isError && !snapshot ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
          Could not load activity: {activity.error.message}
          <Button size="sm" variant="outline" onClick={() => void activity.refetch()}>Retry</Button>
        </div>
      ) : null}
      {snapshot && groups.panels.length === 0 && groups.idle.length === 0 ? (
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
      {activeProjects.length > 0 || feed.length > 0 ? (
        <ActivitySupervisionView
          projects={activeProjects}
          flow={flow}
          now={now}
          global
          grouped={grouped}
          projectOrder={projectOrder}
          motion={motion}
          feed={feed}
        />
      ) : null}
      <IdleLine projects={groups.idle} belowPanels={groups.panels.length > 0} />
    </BoardPage>
  )
}
