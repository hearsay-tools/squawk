import type { HostProjectsEntry, HostState, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { orderHosts } from '@/lib/host-state'

export interface RemoteCheckout {
  hostId: string
  hostLabel: string
  project: ProjectListEntry
}

type Copy = RemoteCheckout & { state: HostState }

export interface TaskProjectRow {
  key: string
  local: boolean
  project: ProjectListEntry
  copies: Copy[]
  disabled: boolean
}

/** A second checkout anywhere prevents joining even the copies already seen elsewhere. */
function ambiguousRepositories(lists: readonly (readonly ProjectListEntry[])[]) {
  const ambiguous = new Set<string>()
  for (const projects of lists) {
    const seen = new Set<string>()
    for (const { status, repoIdentity } of projects) {
      if (status === 'missing' || !repoIdentity) continue
      if (seen.has(repoIdentity)) ambiguous.add(repoIdentity)
      seen.add(repoIdentity)
    }
  }
  return ambiguous
}

/** Only picker rows are shared. Each destination keeps the host and project that own its draft. */
export function joinTaskProjects(local: readonly ProjectListEntry[], hosts: readonly HostProjectsEntry[]): TaskProjectRow[] {
  const ambiguous = ambiguousRepositories([local, ...hosts.map(host => host.projects ?? [])])
  const rows: TaskProjectRow[] = []
  const joined = new Map<string, TaskProjectRow>()
  function add(project: ProjectListEntry, host?: HostProjectsEntry) {
    const { repoIdentity, status } = project
    if (host && status === 'missing') return
    const key = status !== 'missing' && repoIdentity && !ambiguous.has(repoIdentity) ? repoIdentity : null
    let row = key ? joined.get(key) : undefined
    if (!row) {
      row = {
        key: host ? `${host.id}:${project.id}` : project.id,
        local: !host,
        project,
        copies: [],
        disabled: !!host || status === 'missing',
      }
      rows.push(row)
      if (key) joined.set(key, row)
    }
    if (host) {
      row.copies.push({ hostId: host.id, hostLabel: host.label, state: host.state, project })
      if (host.state === 'connected') row.disabled = false
    }
  }
  for (const project of local) add(project)
  for (const host of orderHosts(hosts)) {
    for (const project of host.projects ?? []) add(project, host)
  }
  return rows
}

/** Prefix matches first, then substrings, retaining the rail and Run on order within each rank. */
export function matchProjects(rows: TaskProjectRow[], search: string) {
  const query = search.trim().toLowerCase()
  if (!query) return rows
  const prefix: TaskProjectRow[] = []
  const rest: TaskProjectRow[] = []
  for (const row of rows) {
    const terms = [row.project.name, row.project.id, ...row.copies.flatMap(copy => [copy.hostLabel, copy.project.name, copy.project.id])]
      .map(term => term.toLowerCase())
    if (terms.some(term => term.startsWith(query))) prefix.push(row)
    else if (terms.some(term => term.includes(query))) rest.push(row)
  }
  return [...prefix, ...rest]
}

/** A stale choice never silently moves to a different checkout of the same repository. */
export function hasCheckout(hosts: readonly HostProjectsEntry[], target: RemoteCheckout) {
  const host = hosts.find(entry => entry.id === target.hostId)
  return host?.state === 'connected' && host.projects?.some(project =>
    project.id === target.project.id && project.status !== 'missing' && project.repoIdentity === target.project.repoIdentity,
  )
}
