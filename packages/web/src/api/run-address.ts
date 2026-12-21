import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/**
 * Explicit project addressing for requests and caches that live outside `/p/:projectId`
 * (the multi-project sidebar quick-list, global Tasks, and remote hosts).
 *
 * The address names the project the request and its cache entry both belong to, so a mutation
 * on another project's row never inherits whichever project the URL happens to name.
 */
export type ProjectAddress = Readonly<{ projectId: string; hostId?: string | undefined }>
/**
 * The global Tasks page stands outside every `/p/:projectId`, so `queryScope()` would fall back
 * to `'default'` for a row that belongs to another project, and the archive would either 404
 * or (with a colliding id) land on the wrong task. Every caller that is already standing in the
 * run's own project captures the current scope instead.
 *
 * It is also the only way that page can learn a run's steps: its own index ships a deliberately
 * slim entry (no `steps`, no `runner`), and whether a finished task can be reopened is a question
 * only the full record answers.
 *
 * Another project's handoff journal, for a row of All tasks (hearsay-tools/cezarion#1616): the
 * project is named explicitly, since `queryScope()` is unscoped there.
 */
export type RunAddress = ProjectAddress & Readonly<{ runId: string }>

type AddressOptions = {
  projectId?: string | undefined
  hostId?: string | undefined
}

/** Capture before asynchronous work; only callers that explicitly need late scope pass a getter. */
export function projectAddress(options: AddressOptions = {}): ProjectAddress {
  const projectId = options.projectId ?? queryScope()
  return options.hostId === undefined
    ? { projectId }
    : { projectId, hostId: options.hostId }
}

export function runAddress(runId: string, options: AddressOptions = {}): RunAddress {
  return { ...projectAddress(options), runId }
}
