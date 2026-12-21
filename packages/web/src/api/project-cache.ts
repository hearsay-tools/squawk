import type { QueryClient } from '@tanstack/react-query'
import type { HealthResponse, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { queryKeys, workspaceQueryKeys } from './query-keys'

export function bootProjectOf(queryClient: QueryClient): string | undefined {
  // Registry first: sidebar groups key boot as `'default'` from `projects.bootProject`, and
  // both caches are workspace-led (`workspaceQueryKeys.projects` and `queryKeys.health`).
  const registry = queryClient.getQueryData<ProjectsResponse>(workspaceQueryKeys.projects)
  if (registry?.bootProject === null) return undefined
  if (typeof registry?.bootProject === 'string' && registry.bootProject !== '') return registry.bootProject
  return queryClient.getQueryData<HealthResponse>(queryKeys.health)?.bootProject ?? undefined
}

/** The boot project can have both explicitly addressed and unscoped readers. */
export function projectCacheScopes(client: QueryClient, project: string): string[] {
  const boot = bootProjectOf(client)
  return boot && (project === boot || project === 'default') ? [boot, 'default'] : [project]
}
