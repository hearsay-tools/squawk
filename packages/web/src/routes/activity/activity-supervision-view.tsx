import * as React from 'react'
import type { ActivityProject, ActivityRequest } from '@open-mercato/cezar-api-client/contract/activity'

import { ghostsOf } from './activity-board'
import type { FeedEntry } from './activity-feed'
import { ActivityFlow } from './activity-flow'
import { buildFlow, type ActivityFlow as Flow } from './activity-flow-model'
import { peerWaits, runIndex, type RunEntry } from './activity-model'
import { EMPTY_MOTION, type MotionState } from './activity-motion'
import { ActivityRail } from './activity-rail'
import { ActivityOutside } from './activity-outside'

/**
 * The Activity page's body, shared by Project Activity (`/p/:projectId/activity`) and Global
 * Activity (`/activity`), ordered by who holds the work (Activity view rules, `activity-flow-model.ts`):
 *  - `Waiting outside`: tasks that CI, a merge, a timer, a command or a limit starts again.
 *  - `Agents at work`: one tile for each working agent, under the tasks that wait for it.
 *  - Conditional `Open requests` and `Just now` panels (hidden completely when empty).
 */

export interface ActivitySupervisionViewProps {
  /** Readable projects to render. */
  projects: readonly ActivityProject[]
  /** `buildFlow(projects)`, when the caller built it already (the routes do, for the summary band). */
  flow?: Flow | undefined
  now: number
  global: boolean
  grouped: boolean
  projectOrder: readonly string[]
  motion?: MotionState
  feed?: readonly FeedEntry[] | undefined
  emptyMessage?: string | undefined
}

function combinedIndex(projects: readonly ActivityProject[]): Map<string, RunEntry> {
  const index = new Map<string, RunEntry>()
  for (const project of projects) {
    for (const [id, entry] of runIndex(project)) index.set(id, entry)
  }
  return index
}

/** The closed requests whose rail entries still fold out. */
function foldingRequests(projects: readonly ActivityProject[], motion: MotionState): ActivityRequest[] {
  return projects.flatMap((project) => ghostsOf(project, motion).folding)
}

/** Each open or folding request's project name: the global view's rail pills. */
function requestProjectNames(projects: readonly ActivityProject[], motion: MotionState): Map<string, string> {
  const names = new Map<string, string>()
  for (const project of projects) {
    for (const request of [...project.requests, ...ghostsOf(project, motion).folding]) names.set(request.requestId, project.name)
  }
  return names
}

export function ActivitySupervisionView({
  projects,
  flow: built,
  now,
  global,
  grouped,
  projectOrder,
  motion = EMPTY_MOTION,
  feed = [],
  emptyMessage,
}: ActivitySupervisionViewProps) {
  const index = React.useMemo(() => combinedIndex(projects), [projects])
  const indexByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, runIndex(project)] as const)),
    [projects],
  )
  const requestsByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, project.requests] as const)),
    [projects],
  )
  const waitsByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, peerWaits(project.tasks)] as const)),
    [projects],
  )
  const flow = React.useMemo(() => built ?? buildFlow(projects), [built, projects])
  const openRequests = React.useMemo(() => projects.flatMap((project) => project.requests), [projects])
  const folding = React.useMemo(() => foldingRequests(projects, motion), [projects, motion])
  const projectNames = React.useMemo(() => (global ? requestProjectNames(projects, motion) : undefined), [global, projects, motion])

  const isEmpty = flow.outside.length === 0 && flow.cards.length === 0

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {isEmpty && emptyMessage ? (
        <p data-slot="activity-empty" className="py-6 text-[13px] text-muted-foreground">
          {emptyMessage}
        </p>
      ) : null}
      {!isEmpty ? (
        <div data-slot="activity-stage" className="relative flex min-w-0 flex-col gap-6">
          <ActivityOutside
            items={flow.outside}
            behind={flow.behind}
            requestsByProject={requestsByProject}
            waitsByProject={waitsByProject}
            indexByProject={indexByProject}
            now={now}
            global={global}
            grouped={grouped}
            projectOrder={projectOrder}
            motion={motion}
          />
          <ActivityFlow
            cards={flow.cards}
            home={flow.home}
            requestsByProject={requestsByProject}
            waitsByProject={waitsByProject}
            indexByProject={indexByProject}
            now={now}
            global={global}
            grouped={grouped}
            projectOrder={projectOrder}
            motion={motion}
          />
        </div>
      ) : null}
      <ActivityRail
        requests={openRequests}
        closing={folding}
        index={index}
        now={now}
        feed={feed}
        motion={motion}
        projectNames={projectNames}
      />
    </div>
  )
}
