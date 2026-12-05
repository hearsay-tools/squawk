import * as React from 'react'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import { useActivityLive } from '@/api/activity-live'
import { BoardPage, PageShellEmptyState, PageShellSparseFooter, pageShellDensity } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { useActiveProjectId } from '@/lib/project-router'

import {
  ActivityHeaderActions,
  ActivityQuickLinks,
  activityHeaderProps,
} from './activity-header'
import { ActivityLoading } from './activity-loading'
import { buildFlow } from './activity-flow-model'
import { projectNotice, readability } from './activity-model'
import { ActivityPulse } from './activity-pulse'
import { ActivitySupervisionView } from './activity-supervision-view'
import { useActivityMotion } from './use-activity-motion'
import { useServerNow } from './use-server-now'
import './activity-motion.css'

/**
 * `/p/:projectId/activity` (hearsay-tools/squawk#4376): the Activity page of one
 * project, ordered by who holds the work (docs/areas/web-ui.md, "Activity view").
 */

export function ProjectActivityRoute() {
  const scopeId = queryScope()
  const activity = useActivityLive({ kind: 'project', projectId: scopeId })
  const projectId = useActiveProjectId()
  const [grouped, setGrouped] = React.useState(false)
  const now = useServerNow(activity.data?.generatedAt, activity.dataUpdatedAt)
  const { motion, feed, paused } = useActivityMotion(activity.data, scopeId)
  const project = activity.data?.projects[0]
  const projects = React.useMemo(() => (project ? [project] : []), [project])
  const flow = React.useMemo(() => buildFlow(projects), [projects])

  if (activity.isPending) return <ActivityLoading />
  const notice = project ? projectNotice(project) : undefined
  if (!project) {
    return (
      <BoardPage
        route="activity"
        density="empty"
        header={activityHeaderProps({
          name: projectId ?? 'project',
          scopeSwitch: <ActivityHeaderActions scope="project" projectId={projectId} />,
        })}
      >
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">
          {activity.error ? `Could not load activity: ${activity.error.message}` : 'This project has no activity snapshot.'}
          <Button size="sm" variant="outline" onClick={() => void activity.refetch()}>Retry</Button>
        </div>
      </BoardPage>
    )
  }

  const density = pageShellDensity(project.tasks.length)
  return (
    <BoardPage
      route="activity"
      density={density}
      headerSpacing="compact"
      rootProps={{ 'data-activity-paused': paused ? 'true' : undefined }}
      bodyClassName="gap-3.5"
      header={activityHeaderProps({
        name: project.name,
        now,
        updatedAt: activity.data?.generatedAt,
        stale: activity.isError,
        scopeSwitch: (
          <ActivityHeaderActions
            scope="project"
            projectId={projectId ?? project.projectId}
            projectName={project.name}
            grouped={grouped}
            onToggleGroup={() => setGrouped((value) => !value)}
          />
        ),
      })}
      sparseFooter={
        !notice && project.tasks.length > 0 ? (
          <PageShellSparseFooter
            summary={`${project.tasks.length} active ${project.tasks.length === 1 ? 'task' : 'tasks'} in ${project.name}. Start more work in parallel or inspect all tasks.`}
            actions={<ActivityQuickLinks />}
          />
        ) : undefined
      }
    >
      <ActivityPulse flow={flow} openRequests={project.requests.length} inReview={project.inReview} tasksTo="/" bumps={motion.bumps} readable={readability([project])} />
      {notice ? (
        <p data-slot="activity-project-notice" role="status" className="rounded-xl border border-border bg-card p-5 text-[13px] text-muted-foreground">{notice}</p>
      ) : project.tasks.length === 0 && project.requests.length === 0 && feed.length === 0 ? (
        <PageShellEmptyState
          slot="activity-empty"
          title="No active work in this project."
          description="Tasks waiting for your decision or actively running will appear here live."
          actions={<ActivityQuickLinks primary />}
        />
      ) : (
        <ActivitySupervisionView
          projects={projects}
          flow={flow}
          now={now}
          global={false}
          grouped={grouped}
          projectOrder={[project.projectId]}
          motion={motion}
          feed={feed}
          emptyMessage="No active work in this project."
        />
      )}
    </BoardPage>
  )
}
