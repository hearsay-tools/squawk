import { taskRouteSegments } from './preview/task-page'

/** What the Activity tab shows: the list, one subagent at `/tasks/:id/activity/agent/:agentId`
 *  (hearsay-tools/squawk#4712), or one supervised task at `/tasks/:id/activity/task/:taskId`
 *  (hearsay-tools/squawk#4713). Any other sub-path is the list. The URL is the one source of the
 *  open agent, so Back and a refresh both work. */
export type ActivityView = { kind: 'list' } | { kind: 'agent'; agentId: string } | { kind: 'task'; taskId: string }

const ACTIVITY_LIST: ActivityView = { kind: 'list' }

/** The Activity view a task route names; the list for any other route. */
export function activityView(pathname: string): ActivityView {
  const [tab, kind, id, ...rest] = taskRouteSegments(pathname)
  if (tab?.toLowerCase() !== 'activity' || id === undefined || rest.length > 0) return ACTIVITY_LIST
  const named = decodeSegment(id)
  if (named === undefined || named === '') return ACTIVITY_LIST
  if (kind === 'agent') return { kind: 'agent', agentId: named }
  return kind === 'task' ? { kind: 'task', taskId: named } : ACTIVITY_LIST
}

/** The Activity list of a task. */
export function activityPath(runId: string): string {
  return `/tasks/${runId}/activity`
}

/** The route of one subagent inside the Activity tab. */
export function activityAgentPath(runId: string, agentId: string): string {
  return `${activityPath(runId)}/agent/${encodeURIComponent(agentId)}`
}

/** The route of one supervised task inside the Activity tab. */
export function activityTaskPath(runId: string, taskId: string): string {
  return `${activityPath(runId)}/task/${encodeURIComponent(taskId)}`
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}
