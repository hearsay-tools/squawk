import type { RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { hostStorageKey } from './host-storage'

const key = 'cez-last-threads'
type Address = { projectId: string; runId: string }
type Thread = Address & { worker: boolean; opened: number }
type Project = { id: string; runs: readonly RunSummary[]; truncated?: boolean }

function isThread(value: unknown): value is Thread {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 4) return false
  const entry = value as Partial<Thread>
  return typeof entry.projectId === 'string' && !!entry.projectId.trim()
    && typeof entry.runId === 'string' && !!entry.runId.trim()
    && typeof entry.worker === 'boolean' && Number.isSafeInteger(entry.opened)
}

/** Most recent first. Ordering also distinguishes two visits in one clock tick. */
function read(): Thread[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(hostStorageKey(key)) ?? '[]')
    return Array.isArray(value) && value.every(isThread) ? value : []
  } catch { return [] }
}

function write(threads: Thread[]) {
  try {
    localStorage.setItem(hostStorageKey(key), JSON.stringify(threads))
  } catch { /* Storage is optional. */ }
}

export function rememberThread(projectId: string, run: { id: string; delegation?: { role: string } | undefined }) {
  const entry = { projectId, runId: run.id, worker: run.delegation?.role === 'worker', opened: Date.now() }
  write([entry, ...read().filter(thread => thread.projectId !== projectId)])
}

export function lastThread(projectIds: string[]) {
  return read().find(thread => projectIds.includes(thread.projectId))
}

export function returnTask(projects: readonly Project[], answered?: Address) {
  const latest = lastThread(projects.map(project => project.id))
  if (!latest || (latest.projectId === answered?.projectId && latest.runId === answered.runId)) return
  const project = projects.find(item => item.id === latest.projectId)
  const run = project?.runs.find(item => item.id === latest.runId)
  if (run && !run.archived) return { projectId: latest.projectId, run }
}

/** Only confirmed reads. Neither a root-only index nor the project archive window covers workers. */
export function pruneThreads(projects: readonly Project[], readAt = Date.now()) {
  const threads = read()
  const kept = threads.filter(thread => {
    const project = projects.find(item => item.id === thread.projectId)
    if (!project || thread.opened > readAt) return true
    const run = project.runs.find(item => item.id === thread.runId)
    return run ? !run.archived : thread.worker || project.truncated
  })
  if (kept.length !== threads.length) write(kept)
}

/** A shared snapshot is authoritative too, unlike an optimistic cache write. */
export function pruneIndexThreads(index: RunsIndexResponse, registry: ReadonlySet<string> | undefined, readAt?: number) {
  const projects = read().flatMap(({ projectId: id }) => {
    if (index.unread?.includes(id)) return []
    const runs = index.runs.filter(run => run.projectId === id)
    return [{ id, runs, truncated: readAt === undefined || !registry?.has(id) || index.truncated.includes(id) }]
  })
  if (projects.length) pruneThreads(projects, readAt)
}
