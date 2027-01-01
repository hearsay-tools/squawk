import type { ProjectsResponse } from '@open-mercato/cezar-api-client'

/** Pick the default project for workspace-level "New task" buttons. */
export function defaultNewTaskProject(registry: ProjectsResponse | undefined): string | null | undefined {
  if (registry === undefined) return undefined
  if (registry.bootProject !== null) return registry.bootProject
  return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
}

/** A panel draft only, never a project URL or a request scope. Project ids cannot contain a colon. */
export const HOSTS_DRAFT = ':hosts'
