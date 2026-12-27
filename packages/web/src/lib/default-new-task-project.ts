import type { ProjectsResponse } from '@open-mercato/cezar-api-client'

/** Pick the default project for workspace-level "New task" buttons. */
export function defaultNewTaskProject(registry: ProjectsResponse | undefined): string | null | undefined {
  if (registry === undefined) return undefined
  if (registry.bootProject !== null) return registry.bootProject
  return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
}
