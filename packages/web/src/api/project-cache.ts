import type { QueryClient } from '@tanstack/react-query'
import type { HealthResponse, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { getApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { queryKeys, workspaceQueryKeys } from './query-keys'

export function bootProjectOf(queryClient: QueryClient): string | undefined {
  const registry = queryClient.getQueryData<ProjectsResponse>(workspaceQueryKeys.projects)
  if (registry?.bootProject === null) return undefined
  if (typeof registry?.bootProject === 'string' && registry.bootProject !== '') return registry.bootProject
  return queryClient.getQueryData<HealthResponse>(queryKeys.health)?.bootProject ?? undefined
}

/** Bridge `[boot, 'default']` only for unmounted callers (`getApiScope() === null`). */
export function projectCacheScopes(client: QueryClient, project: string): string[] {
  if (getApiScope() !== null) return [project]
  const boot = bootProjectOf(client)
  return boot && (project === boot || project === 'default') ? [boot, 'default'] : [project]
}
