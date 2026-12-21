import { taskRouteSegments } from './preview/task-page'

/** What the Overview tab shows: the list, or one native subagent at `/tasks/:id/overview/agent/:agentId`
 *  (hearsay-tools/squawk#4712). Supervised workers open on their own `/tasks/:workerId` page
 *  (hearsay-tools/squawk#5641). Any other sub-path is the list. The URL is the one source of the
 *  open agent, so Back and a refresh both work. */
export type ActivityView = { kind: 'list' } | { kind: 'agent'; agentId: string }

const ACTIVITY_LIST: ActivityView = { kind: 'list' }

/** The Activity view a task route names; the list for any other route. */
export function activityView(pathname: string): ActivityView {
  const [tab, kind, id, ...rest] = taskRouteSegments(pathname)
  if (tab?.toLowerCase() !== 'overview' || kind !== 'agent' || id === undefined || rest.length > 0) return ACTIVITY_LIST
  const named = decodeSegment(id)
  if (named === undefined || named === '') return ACTIVITY_LIST
  return { kind: 'agent', agentId: named }
}

/** The Overview tab of a task. */
export function activityPath(runId: string): string {
  return `/tasks/${runId}/overview`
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
