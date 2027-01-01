import type { RunSummary } from '@open-mercato/cezar-api-client'
import { decisionKey, decisionSince } from '@/lib/decision-drafts'
import { byNeed, needsYouGroups, type NeedsYouGroup, type NeedsYouRow } from '@/lib/needs-you-model'
import type { TowerHost } from '@/lib/tower-hosts'
import type { Project } from './calm'

export interface Decision {
  since: string | undefined
  key: string
  /** The other host that the task is on. Absent: the active host. */
  host?: TowerHost | undefined
  projectId: string
  projectName: string
  group: NeedsYouGroup
  row: NeedsYouRow
}

type Task = Pick<Decision, 'host' | 'projectId' | 'projectName' | 'group'>

/** Only a live host is counted (`withTowerHosts`). The page marks every other decision. */
export const isCounted = ({ host }: Pick<Decision, 'host'>): boolean => host === undefined || host.phase === 'live'

const isAway = ({ host }: Pick<Decision, 'host'>): boolean => host?.phase === 'away'

function hostTasks(host: TowerHost): Task[] {
  const names = new Map(host.projects?.map(({ id, name }) => [id, name]))
  // Two projects can hold the same run id, so the row itself is the key.
  const owners = new Map<RunSummary, string>(host.runs.map((run) => [run, run.projectId]))
  return needsYouGroups(host.runs).map((group) => {
    const projectId = owners.get(group.run)!
    return { host, projectId, projectName: names.get(projectId) ?? projectId, group }
  })
}

/**
 * The rows of Tower in one list, over all projects and hosts: required first, then the longest wait.
 * The last known decisions of a host that is not connected come last. Those of one task stay together.
 */
export function towerList(projects: readonly Project[], hosts: readonly TowerHost[]): Decision[] {
  const local = projects.flatMap(({ id, name, runs }) => needsYouGroups(runs).map((group): Task => ({ projectId: id, projectName: name, group })))
  const tasks = [...local, ...hosts.flatMap(hostTasks)].sort((a, b) => Number(isAway(a)) - Number(isAway(b)) || byNeed(a.group, b.group))
  return tasks.flatMap((task) => task.group.rows.map((row): Decision => {
    const { run } = task.group
    // The key of a task of this server has no host, so its drafts and its place stay.
    const key = [task.projectId, run.id, row.id, decisionKey(run, row), ...(task.host ? [task.host.id] : [])]
    return { ...task, key: JSON.stringify(key), row, since: decisionSince(run, row) }
  }))
}
