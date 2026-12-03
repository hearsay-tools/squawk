import { taskRouteSegments } from './preview/task-page'

/** What the Activity tab shows (hearsay-tools/squawk#4712): the list, or one subagent at
 *  `/tasks/:id/activity/agent/:agentId`. Any other sub-path is the list. The URL is the one
 *  source of the open agent, so Back and a refresh both work. */
export type ActivityView = { kind: 'list' } | { kind: 'agent'; agentId: string }

const ACTIVITY_LIST: ActivityView = { kind: 'list' }

/** The Activity view a task route names; the list for any other route. */
export function activityView(pathname: string): ActivityView {
  const [tab, kind, id, ...rest] = taskRouteSegments(pathname)
  if (tab?.toLowerCase() !== 'activity' || kind !== 'agent' || id === undefined || rest.length > 0) return ACTIVITY_LIST
  const agentId = decodeSegment(id)
  return agentId === undefined || agentId === '' ? ACTIVITY_LIST : { kind: 'agent', agentId }
}

/** The Activity list of a task. */
export function activityPath(runId: string): string {
  return `/tasks/${runId}/activity`
}

/** The route of one subagent inside the Activity tab. */
export function activityAgentPath(runId: string, agentId: string): string {
  return `${activityPath(runId)}/agent/${encodeURIComponent(agentId)}`
}

function decodeSegment(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment)
  } catch {
    return undefined
  }
}
